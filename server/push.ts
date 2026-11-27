import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { WebPushError, sendNotification, setVapidDetails, type PushSubscription } from 'web-push';
import type { CliNotifyEvent } from './cli.ts';

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

const STORE_PATH = join(homedir(), '.local/share/claude-mobile/push.json');
const MAX_SUBSCRIPTIONS = 10;
// 送信先はブラウザ各社のプッシュサービスに限る (任意の URL へ送らせない)
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

type Stored = PushSubscription & { createdAt: number };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** クライアントから届いた購読情報を検証する */
export const parseSubscription = (v: unknown): PushSubscription => {
  if (!isRecord(v) || typeof v['endpoint'] !== 'string' || !isRecord(v['keys'])) throw new Error('購読情報が不正です');
  const { p256dh, auth } = v['keys'];
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh === '' || auth === '') throw new Error('購読情報の鍵が不正です');
  let url: URL;
  try {
    url = new URL(v['endpoint']);
  } catch {
    throw new Error('購読情報の endpoint が不正です');
  }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.some((re) => re.test(url.hostname))) {
    throw new Error(`対応していないプッシュサービスです: ${url.hostname}`);
  }
  return { endpoint: v['endpoint'], keys: { p256dh, auth } };
};

const TEXT: Record<CliNotifyEvent['kind'], (ev: CliNotifyEvent) => string> = {
  permission: (ev) => `${ev.toolName ?? 'ツール'} の実行許可を求めています`,
  question: () => '質問に回答してください',
  done: () => '応答が完了しました',
  error: () => 'エラーで停止しました',
};

export type Pusher = ReturnType<typeof createPusher>;

export const createPusher = async (deps: {
  publicKey: string;
  privateKey: string;
  subject: string;
  log: Log;
  /** アプリで前面表示中のセッションか (表示中なら通知しない) */
  isFocused: (sessionId: string) => boolean;
}) => {
  setVapidDetails(deps.subject, deps.publicKey, deps.privateKey);

  const load = async (): Promise<Stored[]> => {
    const raw = await readFile(STORE_PATH, 'utf8').catch((e: unknown) => {
      if (isRecord(e) && e['code'] === 'ENOENT') return '[]';
      throw e;
    });
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error(`${STORE_PATH} の形式が不正です`);
    return parsed.flatMap((s): Stored[] => {
      try {
        return [{ ...parseSubscription(s), createdAt: isRecord(s) && typeof s['createdAt'] === 'number' ? s['createdAt'] : 0 }];
      } catch {
        return [];
      }
    });
  };

  let subs = await load();

  const save = async (): Promise<void> => {
    await mkdir(dirname(STORE_PATH), { recursive: true });
    const tmp = `${STORE_PATH}.tmp`;
    await writeFile(tmp, JSON.stringify(subs, null, 2), { mode: 0o600 });
    await rename(tmp, STORE_PATH);
  };

  const subscribe = async (sub: PushSubscription): Promise<void> => {
    subs = [...subs.filter((s) => s.endpoint !== sub.endpoint), { ...sub, createdAt: Date.now() }].slice(-MAX_SUBSCRIPTIONS);
    await save();
  };

  const unsubscribe = async (endpoint: string): Promise<void> => {
    subs = subs.filter((s) => s.endpoint !== endpoint);
    await save();
  };

  const has = (endpoint: string): boolean => subs.some((s) => s.endpoint === endpoint);

  const sendAll = async (payload: Record<string, unknown>): Promise<{ sent: number; failed: number }> => {
    const body = JSON.stringify(payload);
    const total = subs.length;
    const gone: string[] = [];
    let failed = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          await sendNotification(s, body, { TTL: 3600, urgency: 'high', timeout: 10_000 });
        } catch (e) {
          failed++;
          if (e instanceof WebPushError && (e.statusCode === 404 || e.statusCode === 410)) {
            gone.push(s.endpoint); // 購読が無効になった (アプリ削除など)
          } else {
            deps.log.warn({ err: e instanceof Error ? e.message : String(e), status: e instanceof WebPushError ? e.statusCode : null, body: e instanceof WebPushError ? e.body : null }, 'push send failed');
          }
        }
      }),
    );
    if (gone.length > 0) {
      subs = subs.filter((s) => !gone.includes(s.endpoint));
      await save();
      deps.log.info({ removed: gone.length }, 'removed expired push subscriptions');
    }
    return { sent: total - failed, failed };
  };

  const notify = (ev: CliNotifyEvent): void => {
    if (subs.length === 0 || deps.isFocused(ev.sessionId)) return;
    const title = ev.cwd === null ? 'Claude' : basename(ev.cwd) || ev.cwd;
    sendAll({ title, body: TEXT[ev.kind](ev), sessionId: ev.sessionId, tag: `${ev.sessionId}:${ev.kind}` }).catch((e: unknown) =>
      deps.log.error({ err: e instanceof Error ? e.message : String(e) }, 'push notify failed'),
    );
  };

  const test = (): Promise<{ sent: number; failed: number }> => sendAll({ title: 'Claude Mobile', body: 'テスト通知です', sessionId: null, tag: 'test' });

  return { publicKey: deps.publicKey, subscribe, unsubscribe, has, notify, test };
};
