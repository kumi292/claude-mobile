import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

export const UPLOAD_ROOT = join(homedir(), '.local', 'share', 'claude-mobile', 'uploads');
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 一時置き場 (使い続けるファイルはプロジェクトへコピーする前提)

const p2 = (n: number): string => String(n).padStart(2, '0');

/** パス区切りや制御文字を除いたファイル名。空なら既定名 */
const safeName = (name: string): string => {
  const cleaned = name.replace(/[/\\\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
  return cleaned === '' ? 'upload' : cleaned;
};

/** アップロードを日付ディレクトリに保存し、絶対パスを返す */
export const saveUpload = async (filename: string, stream: Readable, now: Date): Promise<string> => {
  const dir = join(UPLOAD_ROOT, `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}-${safeName(filename)}`);
  await pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  return path;
};

/** 保存期間を過ぎた日付ディレクトリを削除する */
export const purgeOldUploads = async (now: number): Promise<string[]> => {
  const dirs = await readdir(UPLOAD_ROOT).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const d of dirs) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const st = await stat(join(UPLOAD_ROOT, d)).catch(() => null);
    if (st !== null && now - st.mtimeMs > RETENTION_MS) {
      await rm(join(UPLOAD_ROOT, d), { recursive: true });
      removed.push(d);
    }
  }
  return removed;
};

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export type ImageFileResult = { ok: true; mediaType: string; data: Buffer } | { ok: false; status: number; error: string };

/** 画像ファイルを読む。拡張子で画像形式に限定し、シンボリックリンクは実体で判定する */
export const readImageFile = async (input: string): Promise<ImageFileResult> => {
  const expanded = input.startsWith('~/') ? join(homedir(), input.slice(2)) : input;
  if (!expanded.startsWith('/')) return { ok: false, status: 400, error: '絶対パスを指定してください' };
  const real = await realpath(expanded).catch(() => null);
  if (real === null) return { ok: false, status: 404, error: 'ファイルが見つかりません' };
  const ext = real.slice(real.lastIndexOf('.')).toLowerCase();
  const mediaType = IMAGE_TYPES[ext];
  if (mediaType === undefined) return { ok: false, status: 415, error: '画像ファイルではありません' };
  const st = await stat(real);
  if (!st.isFile()) return { ok: false, status: 400, error: 'ファイルではありません' };
  if (st.size > MAX_IMAGE_BYTES) return { ok: false, status: 413, error: '画像が大きすぎます (上限20MB)' };
  return { ok: true, mediaType, data: await readFile(real) };
};
