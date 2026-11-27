import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CAPTURE = new URL('./zsh/capture.zsh', import.meta.url).pathname;
const INIT = new URL('./zsh/capture-init.zsh', import.meta.url).pathname;
const DUMP_DIR = join(homedir(), '.cache', 'claude-mobile');
const TIMEOUT_MS = 2000;
const MAX_ITEMS = 200;

export type Completion = { value: string; description: string | null };

/**
 * 入力中の行に対する zsh の補完候補 (行の最後の単語の置き換え候補)。
 * 補完専用の zsh (-f: ~/.zshrc は読まない) で計算するので、エイリアスやその場で定義した関数は出ない
 */
export const completeLine = async (line: string, cwd: string, env: Readonly<Record<string, string>>): Promise<Completion[]> => {
  await mkdir(DUMP_DIR, { recursive: true });
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      'zsh',
      ['-f', CAPTURE, INIT, line],
      { cwd, env: { ...env, CM_ZCOMPDUMP: join(DUMP_DIR, 'zcompdump') }, timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, out, stderr) => {
        // 候補なしのときも終了コードは 0 以外になりうる。出力があれば使う
        if (err !== null && out === '') {
          reject(new Error(err.killed ? '補完がタイムアウトしました' : `補完に失敗しました: ${(stderr || err.message).trim()}`));
          return;
        }
        resolve(out);
      },
    );
  });
  const seen = new Set<string>();
  return stdout
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l !== '')
    .flatMap((l): Completion[] => {
      const i = l.indexOf(' -- ');
      const value = i < 0 ? l : l.slice(0, i);
      if (value === '' || seen.has(value)) return [];
      seen.add(value);
      return [{ value, description: i < 0 ? null : l.slice(i + 4).trim() || null }];
    })
    .slice(0, MAX_ITEMS);
};
