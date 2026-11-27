import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { loadConfig } from './config.ts';
import { clearSession, isAuthenticated, issueSession, sameOrigin, tokenMatches } from './auth.ts';
import { createClaudeManager } from './claude.ts';
import { createCliManager } from './cli.ts';
import { createCommandLister } from './commands.ts';
import { purgeOldUploads, readImageFile, saveUpload } from './uploads.ts';
import { createUsageWatcher } from './usage.ts';
import fastifyMultipart from '@fastify/multipart';
import { completeDirs } from './dirs.ts';
import { createPusher, parseSubscription } from './push.ts';
import { createTermManager } from './term.ts';
import { purgeTrash } from './remove.ts';
import type { ConnCtx } from './ws.ts';
import { startHookServer } from './hooks.ts';
import { captureLoginEnv } from './login-env.ts';
import { createHub, handleClientMsg, helloMsg, parseClientMsg } from './ws.ts';

const config = loadConfig(process.env);
const app = Fastify({ logger: { level: 'info' }, trustProxy: false });
const loginEnv = await captureLoginEnv();
app.log.info({ PATH: loginEnv['PATH'] }, 'captured login shell env');
const hub = createHub();
// 接続ごとの状態 (前面表示中のセッションを通知の抑止に使う)
const conns = new Set<ConnCtx>();
const pusher = await createPusher({
  ...config.vapid,
  log: app.log,
  isFocused: (sid) => [...conns].some((c) => c.focus === sid),
});
const claude = createClaudeManager({ claudePath: config.claudePath, env: loginEnv, broadcast: hub.broadcast, log: app.log });
const cli = createCliManager({
  claudePath: config.claudePath,
  env: loginEnv,
  broadcast: hub.broadcast,
  log: app.log,
  isSdkSession: (sid) => claude.sdkSessionIds().has(sid),
  notify: pusher.notify,
});
const term = createTermManager({ env: loginEnv, log: app.log });
const usage = createUsageWatcher({
  claudePath: config.claudePath,
  env: loginEnv,
  onChange: (u) => hub.broadcast({ type: 'usage', usage: u }),
  log: app.log,
});
// アプリを開いている間は、プランの使用率を3分ごとに取り直す
const usageTimer = setInterval(() => {
  if (hub.size() > 0) void usage.refresh();
}, 3 * 60 * 1000);
const listCommands = createCommandLister({ claudePath: config.claudePath, env: loginEnv });
const purge = (): void => {
  purgeOldUploads(Date.now()).then(
    (removed) => removed.length > 0 && app.log.info({ removed }, 'purged old uploads'),
    (e: unknown) => app.log.error({ err: e instanceof Error ? e.message : String(e) }, 'purge uploads failed'),
  );
};
purge();
const purgeTrashSafe = (): void => {
  purgeTrash(Date.now()).then(
    (removed) => removed.length > 0 && app.log.info({ removed }, 'purged trash'),
    (e: unknown) => app.log.error({ err: e instanceof Error ? e.message : String(e) }, 'purge trash failed'),
  );
};
purgeTrashSafe();
const trashTimer = setInterval(purgeTrashSafe, 24 * 60 * 60 * 1000);
const purgeTimer = setInterval(purge, 24 * 60 * 60 * 1000);
const reaper = setInterval(() => claude.reapIdle(Date.now()), 5 * 60 * 1000);

await app.register(fastifyCookie, {
  secret: createHash('sha256').update(`cookie:${config.authToken}`).digest('hex'),
});
await app.register(fastifyMultipart, { limits: { fileSize: 50 * 1024 * 1024, files: 10 } });
await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

// /api/* と /ws は認証必須 (login を除く)
app.addHook('onRequest', async (req, reply) => {
  const url = req.url.split('?')[0] ?? '';
  const needsAuth = (url.startsWith('/api/') && url !== '/api/login') || url === '/ws';
  if (needsAuth && !isAuthenticated(req, Date.now())) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
});

app.post<{ Body: { token?: unknown } }>('/api/login', async (req, reply) => {
  if (!tokenMatches(config.authToken, req.body?.token)) {
    await sleep(1000); // 総当たり緩和
    req.log.warn({ ip: req.ip }, 'login failed');
    return reply.code(401).send({ error: 'invalid token' });
  }
  issueSession(reply, Date.now(), req.headers.origin?.startsWith('https://') === true);
  return { ok: true };
});

app.post('/api/logout', async (_req, reply) => {
  clearSession(reply);
  return { ok: true };
});

app.get('/api/me', async () => ({ ok: true }));

// スマホからのファイルアップロード。保存先の絶対パスを返す (メッセージに @パス で添付する)
app.post('/api/upload', async (req, reply) => {
  const paths: string[] = [];
  for await (const part of req.files()) {
    const path = await saveUpload(part.filename, part.file, new Date());
    if (part.file.truncated) {
      await rm(path, { force: true }); // 途中までのファイルは残さない
      return reply.code(413).send({ error: `ファイルが大きすぎます (上限50MB): ${part.filename}` });
    }
    paths.push(path);
  }
  if (paths.length === 0) return reply.code(400).send({ error: 'ファイルがありません' });
  req.log.info({ paths }, 'uploaded');
  return { paths };
});

// トランスクリプト内の画像 (スクリーンショット・Claude が読んだ画像など)
app.get<{ Params: { sessionId: string; key: string } }>('/api/image/:sessionId/:key', async (req, reply) => {
  const img = cli.image(req.params.sessionId, req.params.key);
  if (img === null) return reply.code(404).send({ error: '画像が見つかりません (セッションを開き直してください)' });
  return reply.header('content-type', img.mediaType).header('cache-control', 'private, max-age=86400').send(img.data);
});

// サーバー上の画像ファイル (アップロード・Claude が作った SVG など)。画像形式・20MB以下に限る
app.get<{ Querystring: { path?: string } }>('/api/file', async (req, reply) => {
  const r = await readImageFile(typeof req.query.path === 'string' ? req.query.path : '');
  if (!r.ok) return reply.code(r.status).send({ error: r.error });
  return reply
    .header('content-type', r.mediaType)
    .header('cache-control', 'private, max-age=60')
    .header('x-content-type-options', 'nosniff')
    // SVG を直接開かれてもスクリプトを実行させない
    .header('content-security-policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:")
    .send(r.data);
});

// ブラウザ側の起動時エラーの記録 (iPhone でのデバッグ用)
app.post<{ Body: { msg?: unknown; ua?: unknown } }>('/api/client-log', { bodyLimit: 16 * 1024 }, async (req) => {
  req.log.warn({ msg: String(req.body?.msg ?? '').slice(0, 4000), ua: String(req.body?.ua ?? '').slice(0, 300) }, 'client error');
  return { ok: true };
});

// プッシュ通知の購読
app.get('/api/push/key', async () => ({ publicKey: pusher.publicKey }));
app.post<{ Body: { endpoint?: unknown } }>('/api/push/status', async (req) => ({
  subscribed: typeof req.body?.endpoint === 'string' && pusher.has(req.body.endpoint),
}));
app.post<{ Body: { subscription?: unknown } }>('/api/push/subscribe', async (req, reply) => {
  let sub;
  try {
    sub = parseSubscription(req.body?.subscription);
  } catch (e) {
    return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
  }
  await pusher.subscribe(sub);
  req.log.info({ host: new URL(sub.endpoint).hostname }, 'push subscribed');
  return { ok: true };
});
app.post<{ Body: { endpoint?: unknown } }>('/api/push/unsubscribe', async (req) => {
  if (typeof req.body?.endpoint === 'string') await pusher.unsubscribe(req.body.endpoint);
  return { ok: true };
});
app.post('/api/push/test', async () => pusher.test());

app.get<{ Querystring: { prefix?: string } }>('/api/dirs', async (req) => ({
  items: await completeDirs(typeof req.query.prefix === 'string' ? req.query.prefix : ''),
}));

app.register(async (scope) => {
  scope.get('/ws', { websocket: true }, (socket, req) => {
    if (!sameOrigin(req)) {
      req.log.warn({ origin: req.headers.origin }, 'ws origin mismatch');
      socket.close(1008, 'origin mismatch');
      return;
    }
    hub.add(socket);
    hub.send(socket, helloMsg());
    claude.states().forEach((live) => hub.send(socket, { type: 'live.state', live }));
    cli.states().forEach((c) => hub.send(socket, { type: 'cli.state', cli: c }));
    const u = usage.current();
    if (u !== null) hub.send(socket, { type: 'usage', usage: u });
    const ctx: ConnCtx = { watching: new Set<string>(), terms: new Set<string>(), focus: null };
    conns.add(ctx);
    // 応答のない接続 (iPhone がバックグラウンドで通信を止めた等) を切る。切断で端末も閉じ、tmux はスマホ未接続の扱いに戻る
    let alive = true;
    socket.on('pong', () => (alive = true));
    const heartbeat = setInterval(() => {
      if (!alive) {
        req.log.info({}, 'ws heartbeat timeout');
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, 15_000);
    socket.on('close', () => {
      clearInterval(heartbeat);
      ctx.terms.forEach((id) => void term.close(id));
      conns.delete(ctx);
      hub.remove(socket);
      ctx.watching.forEach((sid) => cli.unwatch(sid));
    });
    socket.on('message', (data) => {
      const reply = (m: Parameters<typeof hub.send>[1]) => hub.send(socket, m);
      let msg;
      try {
        msg = parseClientMsg(data.toString());
      } catch (e) {
        reply({ type: 'error', message: `不正なメッセージ: ${e instanceof Error ? e.message : String(e)}` });
        return;
      }
      handleClientMsg(msg, reply, claude, cli, ctx, listCommands, usage.refresh, term).catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        req.log.warn({ type: msg.type, err: message }, 'ws handler error');
        reply({ type: 'error', message, ...('liveId' in msg ? { liveId: msg.liveId } : {}) });
      });
    });
  });
});

// wildcard: true (既定) にして、再ビルドで増えたファイルも再起動なしで配信する
await app.register(fastifyStatic, { root: config.webRoot });
// SPA のページ遷移だけ index.html を返す。アセット等の欠落は 404 (HTML を JS として返すと画面が真っ白になる)
app.setNotFoundHandler((req, reply) => {
  const path = req.url.split('?')[0] ?? '';
  const isPage = req.method === 'GET' && !path.startsWith('/api/') && !path.startsWith('/assets/') && !/\.[a-z0-9]+$/i.test(path);
  return isPage ? reply.sendFile('index.html') : reply.code(404).send({ error: 'not found' });
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, 'shutting down');
  clearInterval(reaper);
  clearInterval(purgeTimer);
  clearInterval(trashTimer);
  claude.closeAll();
  cli.close();
  await term.closeAll();
  usage.close();
  clearInterval(usageTimer);
  await app.close();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.bindHost, port: config.port });

const hookApp = await startHookServer({
  port: config.hookPort,
  token: config.hookToken,
  log: app.log,
  handle: (input, signal) => cli.handleHook(input, signal),
});
process.once('beforeExit', () => void hookApp.close());
