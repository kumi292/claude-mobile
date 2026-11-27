import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROJECTS = join(homedir(), '.claude', 'projects');
const TAIL_BYTES = 256 * 1024;

/**
 * 会話の最後のメッセージ (user / assistant) の時刻。
 * 起動中の CLI は会話がなくても管理用の記録 (session-owner など) を追記するため、ファイルの更新時刻は使えない
 */
const cache = new Map<string, { mtimeMs: number; size: number; at: number | null }>();

const readTail = async (path: string, size: number): Promise<string> => {
  const start = Math.max(0, size - TAIL_BYTES);
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
};

const lastMessageAt = (text: string): number | null => {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? '';
    if (!l.includes('"timestamp"')) continue;
    try {
      const r = JSON.parse(l) as Record<string, unknown>;
      if ((r['type'] === 'user' || r['type'] === 'assistant') && typeof r['timestamp'] === 'string') {
        const t = Date.parse(r['timestamp']);
        if (Number.isFinite(t)) return t;
      }
    } catch {
      // 途中から読んだ先頭行などは無視
    }
  }
  return null;
};

/** セッションID → 最後のメッセージの時刻。読めないものは含めない */
export const lastActivities = async (sessionIds: readonly string[]): Promise<Map<string, number>> => {
  const want = new Set(sessionIds);
  const out = new Map<string, number>();
  const dirs = await readdir(PROJECTS).catch(() => [] as string[]);
  for (const d of dirs) {
    const files = await readdir(join(PROJECTS, d)).catch(() => [] as string[]);
    for (const f of files) {
      const sid = f.endsWith('.jsonl') ? f.slice(0, -6) : null;
      if (sid === null || !want.has(sid)) continue;
      const path = join(PROJECTS, d, f);
      const st = await stat(path).catch(() => null);
      if (st === null) continue;
      const c = cache.get(path);
      let at: number | null;
      if (c !== undefined && c.mtimeMs === st.mtimeMs && c.size === st.size) at = c.at;
      else {
        at = lastMessageAt(await readTail(path, st.size).catch(() => ''));
        cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, at });
      }
      if (at !== null) out.set(sid, at);
    }
  }
  return out;
};
