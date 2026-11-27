import Fastify, { type FastifyBaseLogger } from 'fastify';
import { tokenMatches } from './auth.ts';

/** Claude Code のフック入力 (必要なフィールドのみ。未知のフィールドは無視) */
export type HookInput = {
  hook_event_name: string;
  session_id: string;
  transcript_path: string;
  cwd: string;
  [k: string]: unknown;
};

const isHookInput = (v: unknown): v is HookInput => {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o['hook_event_name'] === 'string' && typeof o['session_id'] === 'string' && typeof o['transcript_path'] === 'string' && typeof o['cwd'] === 'string';
};

/** フックへの応答。{} は「判断なし」(CLI は通常どおり動作) */
export type HookOutput = Record<string, unknown>;
export type HookHandler = (input: HookInput, signal: AbortSignal) => Promise<HookOutput>;

/**
 * CLI からの HTTP フックを受ける。127.0.0.1 のみで待ち受け、トークンで認証する。
 * どんな失敗でも CLI 側は onFailure: continue で動作継続する前提。
 */
export const startHookServer = async (opts: { port: number; token: string; log: FastifyBaseLogger; handle: HookHandler }) => {
  const app = Fastify({ loggerInstance: opts.log.child({ component: 'hooks' }), bodyLimit: 4 * 1024 * 1024 });
  app.post('/hook', async (req, reply) => {
    if (!tokenMatches(opts.token, req.headers['x-claude-mobile-token'])) {
      req.log.warn('hook: invalid token');
      return reply.code(401).send({});
    }
    if (!isHookInput(req.body)) {
      req.log.warn('hook: malformed input');
      return reply.code(400).send({});
    }
    const ctl = new AbortController();
    // 注意: req.raw の 'close' は本文の読み終わりでも発火するため、応答側で切断を検知する
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) ctl.abort();
    });
    return opts.handle(req.body, ctl.signal);
  });
  await app.listen({ host: '127.0.0.1', port: opts.port });
  return app;
};
