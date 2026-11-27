import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** /proc/<pid>/stat の状態が T (停止) / t (トレース停止) か */
const isStopped = async (pid: number): Promise<boolean> => {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
  if (stat === null) return false;
  // 2番目の欄 (コマンド名) は空白や括弧を含みうるので、最後の ')' の後ろから読む
  const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  return state === 'T' || state === 't';
};

/** 起動中の Claude Code プロセス (~/.claude/sessions/<pid>.json。非公開フォーマットのため防御的に読む) */
export type RunningClaude = {
  readonly pid: number;
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly status: string; // 'idle' | 'busy' など
  readonly statusUpdatedAt: number; // ミリ秒。不明なら 0
  readonly kind: string | null; // 'interactive' など
  readonly stopped: boolean; // Ctrl+Z 等で一時停止中 (処理はしていない)
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const scanRunning = async (onWarn: (msg: string) => void): Promise<RunningClaude[]> => {
  const dir = join(homedir(), '.claude', 'sessions');
  const files = await readdir(dir).catch((e: unknown) => {
    onWarn(`~/.claude/sessions を読めません: ${e instanceof Error ? e.message : String(e)}`);
    return [] as string[];
  });
  const items = await Promise.all(
    files
      .filter((f) => f.endsWith('.json'))
      .map(async (f): Promise<RunningClaude | null> => {
        try {
          const j = JSON.parse(await readFile(join(dir, f), 'utf8')) as Record<string, unknown>;
          const { pid, sessionId, cwd, status, kind, statusUpdatedAt } = j;
          if (typeof pid !== 'number' || typeof sessionId !== 'string' || !isAlive(pid)) return null;
          return {
            pid,
            sessionId,
            cwd: typeof cwd === 'string' ? cwd : null,
            status: typeof status === 'string' ? status : 'unknown',
            statusUpdatedAt: typeof statusUpdatedAt === 'number' ? statusUpdatedAt : 0,
            kind: typeof kind === 'string' ? kind : null,
            stopped: await isStopped(pid),
          };
        } catch {
          return null; // 書き込み途中・終了済みの残骸
        }
      }),
  );
  return items.filter((x): x is RunningClaude => x !== null);
};

/**
 * 同じセッションIDの CLI が複数あるとき (Ctrl+Z で止めたまま --continue で開き直した等) は1つに絞る。
 * 一時停止していないものを優先し、その中で状態の記録が新しいものを使う
 */
export const pickPerSession = (items: readonly RunningClaude[]): RunningClaude[] => {
  const rank = (r: RunningClaude): [number, number] => [r.stopped ? 0 : 1, r.statusUpdatedAt];
  const better = (a: RunningClaude, b: RunningClaude): boolean => {
    const [sa, ta] = rank(a);
    const [sb, tb] = rank(b);
    return sa !== sb ? sa > sb : ta > tb;
  };
  const best = new Map<string, RunningClaude>();
  for (const r of items) {
    const cur = best.get(r.sessionId);
    if (cur === undefined || better(r, cur)) best.set(r.sessionId, r);
  }
  return [...best.values()];
};
