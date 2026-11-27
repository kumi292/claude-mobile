import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 起動中の Claude Code プロセス (~/.claude/sessions/<pid>.json。非公開フォーマットのため防御的に読む) */
export type RunningClaude = {
  readonly pid: number;
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly status: string; // 'idle' | 'busy' など
  readonly statusUpdatedAt: number; // ミリ秒。不明なら 0
  readonly kind: string | null; // 'interactive' など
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
          };
        } catch {
          return null; // 書き込み途中・終了済みの残骸
        }
      }),
  );
  return items.filter((x): x is RunningClaude => x !== null);
};
