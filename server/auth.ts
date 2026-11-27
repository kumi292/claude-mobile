import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const SESSION_COOKIE = 'cm_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/** 長さに依存しない定数時間比較 */
export const tokenMatches = (expected: string, given: unknown): boolean =>
  typeof given === 'string' && timingSafeEqual(digest(expected), digest(given));

/** 署名付きCookieの中身は発行時刻。署名鍵はAUTH_TOKENから派生するため、トークン変更で全セッション失効 */
export const issueSession = (reply: FastifyReply, now: number, secure: boolean): void => {
  reply.setCookie(SESSION_COOKIE, String(now), {
    path: '/',
    secure, // HTTPS (tailscale serve 経由) のときだけ付ける
    httpOnly: true,
    sameSite: 'strict',
    signed: true,
    maxAge: SESSION_TTL_MS / 1000,
  });
};

export const clearSession = (reply: FastifyReply): void => {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
};

export const isAuthenticated = (req: FastifyRequest, now: number): boolean => {
  const raw = req.cookies[SESSION_COOKIE];
  if (raw === undefined) return false;
  const unsigned = req.unsignCookie(raw);
  if (!unsigned.valid || unsigned.value === null) return false;
  const issuedAt = Number(unsigned.value);
  return Number.isFinite(issuedAt) && issuedAt <= now && now - issuedAt < SESSION_TTL_MS;
};

/** WebSocketのクロスサイト接続(CSWSH)対策: Originのホストがリクエスト先と一致すること */
export const sameOrigin = (req: FastifyRequest): boolean => {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin === undefined || host === undefined) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
};
