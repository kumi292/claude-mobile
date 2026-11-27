import { homedir } from 'node:os';
import { join } from 'node:path';
import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import { lastActivities } from './last-activity.ts';
import type { CliState, SessionSummary } from './protocol.ts';

export const expandHome = (p: string): string => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

/** ディスク上のセッション一覧に、起動中の CLI (cliStates) の情報を付ける */
export const listSessionSummaries = async (cliStates: readonly CliState[]): Promise<SessionSummary[]> => {
  const infos = await listSessions({ limit: 60 });
  // 並びと「◯分前」は最後のメッセージの時刻で決める (ファイルの更新時刻は会話がなくても進む)
  const lastAt = await lastActivities(infos.map((i) => i.sessionId));
  const cliBySession = new Map(cliStates.map((c) => [c.sessionId, c]));
  const fromDisk = infos.map(
    (i): SessionSummary => ({
      sessionId: i.sessionId,
      title: i.customTitle ?? i.summary ?? i.firstPrompt ?? '(無題)',
      cwd: i.cwd ?? null,
      lastModified: lastAt.get(i.sessionId) ?? i.lastModified,
      cli: cliBySession.get(i.sessionId) ?? null,
    }),
  );
  // まだトランスクリプトがない (またはリスト上限外の) 起動中 CLI も載せる
  const listed = new Set(infos.map((i) => i.sessionId));
  const extra = cliStates
    .filter((c) => !listed.has(c.sessionId))
    .map((c): SessionSummary => ({ sessionId: c.sessionId, title: '(新規セッション)', cwd: c.cwd, lastModified: Date.now(), cli: c }));
  return [...extra, ...fromDisk].sort((a, b) => b.lastModified - a.lastModified);
};
