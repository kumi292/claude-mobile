import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HISTORY_PATH = join(homedir(), '.zsh_history');
const MAX_RESULTS = 30;

/**
 * zsh の履歴ファイルは非 ASCII のバイトを「0x83 + (byte ^ 0x20)」に置き換えて保存する (metafy)。元のバイト列に戻す
 */
export const unmetafy = (buf: Buffer): Buffer => {
  const out = Buffer.alloc(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i] ?? 0;
    if (b === 0x83 && i + 1 < buf.length) out[j++] = (buf[++i] ?? 0) ^ 0x20;
    else out[j++] = b;
  }
  return out.subarray(0, j);
};

/** 拡張形式 (": 開始時刻:経過;コマンド") と通常形式の両方を読む。複数行のコマンドは行末の \ で続く */
export const parseHistory = (text: string): string[] => {
  const cmds: string[] = [];
  let cur: string | null = null;
  for (const raw of text.split('\n')) {
    const line: string = cur === null ? raw.replace(/^: \d+:\d+;/, '') : raw;
    const joined: string = cur === null ? line : `${cur}\n${line}`;
    if (line.endsWith('\\')) {
      cur = joined.slice(0, -1);
      continue;
    }
    cur = null;
    if (joined.trim() !== '') cmds.push(joined);
  }
  return cmds;
};

/** 新しい順・重複なし */
const uniqueNewestFirst = (cmds: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = cmds.length - 1; i >= 0; i--) {
    const c = cmds[i] ?? '';
    if (!seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
};

let cache: { mtimeMs: number; size: number; items: string[] } | null = null;

const load = async (): Promise<string[]> => {
  const st = await stat(HISTORY_PATH).catch(() => null);
  if (st === null) return [];
  if (cache !== null && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.items;
  const items = uniqueNewestFirst(parseHistory(unmetafy(await readFile(HISTORY_PATH)).toString('utf8')));
  cache = { mtimeMs: st.mtimeMs, size: st.size, items };
  return items;
};

/** prefix で始まる過去のコマンド (新しい順)。prefix が空なら最近のコマンド。入力と同じものは除く */
export const searchHistory = async (prefix: string): Promise<string[]> =>
  (await load()).filter((c) => c.startsWith(prefix) && c !== prefix && !c.includes('\n')).slice(0, MAX_RESULTS);
