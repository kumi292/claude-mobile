import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expandHome } from './sessions.ts';

const LIMIT = 50;

/** 入力途中のパスに対するディレクトリ候補 (シェルのTab補完相当)。返す値は入力と同じ表記 (~ 始まりなら ~ のまま) */
export const completeDirs = async (input: string): Promise<string[]> => {
  const raw = input === '' ? '~/' : input;
  const endsWithSlash = raw.endsWith('/');
  const parentRaw = endsWithSlash ? raw : dirname(raw) === '.' ? '' : `${dirname(raw)}/`;
  const partial = endsWithSlash ? '' : basename(raw);
  // 相対パスはSSHログイン直後と同じくホーム基準
  const parentAbs = resolve(homedir(), expandHome(parentRaw === '' ? '.' : parentRaw.replace(/\/$/, '') || '/'));
  const entries = await readdir(parentAbs, { withFileTypes: true }).catch((e: unknown) => {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return [];
    throw e;
  });
  return entries
    .filter((d) => d.isDirectory() || d.isSymbolicLink())
    .map((d) => d.name)
    .filter((n) => n.startsWith(partial) && (partial.startsWith('.') || !n.startsWith('.')))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, LIMIT)
    .map((n) => join(parentRaw === '' ? '' : parentRaw, n) + '/');
};
