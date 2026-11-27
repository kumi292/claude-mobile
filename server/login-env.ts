import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MARKER = '__CLAUDE_MOBILE_ENV_START__';

/**
 * SSHログイン時と同じ環境変数を得るため、ログイン+対話シェルで env を出力させて取り込む。
 * (systemd user サービスの環境は PATH 等が最小限のため)
 */
export const captureLoginEnv = async (): Promise<Readonly<Record<string, string>>> => {
  const shell = userInfo().shell ?? '/bin/sh';
  const { stdout } = await run(shell, ['-l', '-i', '-c', `printf '${MARKER}\\0'; env -0`], {
    cwd: userInfo().homedir,
    env: { HOME: userInfo().homedir, USER: userInfo().username, LOGNAME: userInfo().username, SHELL: shell, TERM: 'dumb' },
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const start = stdout.indexOf(`${MARKER}\0`);
  if (start < 0) throw new Error(`ログインシェル(${shell})の環境変数を取得できませんでした`);
  const entries = stdout
    .slice(start + MARKER.length + 1)
    .split('\0')
    .flatMap((line): [string, string][] => {
      const eq = line.indexOf('=');
      return eq > 0 ? [[line.slice(0, eq), line.slice(eq + 1)]] : [];
    })
    // 対話シェル固有・プロセス固有の値は引き継がない
    .filter(([k]) => !['_', 'SHLVL', 'OLDPWD', 'PWD', 'TERM'].includes(k));
  return Object.freeze(Object.fromEntries(entries));
};
