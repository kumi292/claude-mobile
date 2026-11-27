import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

export type Pane = {
  readonly paneId: string; // 例: %12
  readonly panePid: number;
  readonly sessionName: string;
  readonly width: number;
  readonly height: number;
};

/** tmux から送ってよいキー (send-keys のキー名)。任意文字列は sendText を使う */
export const ALLOWED_KEYS = ['Escape', 'Enter', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'Space', 'BSpace', 'C-c', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;
export type AllowedKey = (typeof ALLOWED_KEYS)[number];
export const isAllowedKey = (k: string): k is AllowedKey => (ALLOWED_KEYS as readonly string[]).includes(k);

const tmux = async (args: string[]): Promise<string> => {
  try {
    const { stdout } = await run('tmux', args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new Error(`tmux ${args[0]} に失敗: ${(err.stderr ?? err.message ?? String(e)).trim()}`);
  }
};

export const listPanes = async (): Promise<Pane[]> => {
  let out: string;
  try {
    out = await tmux(['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}\t#{session_name}\t#{pane_width}\t#{pane_height}']);
  } catch (e) {
    // tmux サーバー未起動は「ペインなし」
    if (e instanceof Error && /no server running|error connecting/.test(e.message)) return [];
    throw e;
  }
  return out
    .split('\n')
    .filter((l) => l !== '')
    .flatMap((l): Pane[] => {
      const [paneId, pid, sessionName, w, h] = l.split('\t');
      if (paneId === undefined || pid === undefined || sessionName === undefined) return [];
      return [{ paneId, panePid: Number(pid), sessionName, width: Number(w), height: Number(h) }];
    });
};

const parentPid = async (pid: number): Promise<number | null> => {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    // "pid (comm) state ppid ..." — comm に空白や括弧が入りうるので最後の ')' 以降を読む
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ppid = Number(rest[1]);
    return Number.isInteger(ppid) && ppid > 1 ? ppid : null;
  } catch {
    return null;
  }
};

/** プロセスの祖先をたどって、それを含む tmux ペインを探す */
export const findPaneForPid = async (pid: number, panes: readonly Pane[]): Promise<Pane | null> => {
  const byPid = new Map(panes.map((p) => [p.panePid, p]));
  let cur: number | null = pid;
  for (let depth = 0; cur !== null && depth < 8; depth++) {
    const hit = byPid.get(cur);
    if (hit !== undefined) return hit;
    cur = await parentPid(cur);
  }
  return null;
};

/** 文字列をペーストとして送り、Enter で確定する (改行を含んでも途中送信されない) */
export const sendText = async (paneId: string, text: string, submit: boolean): Promise<void> => {
  const buf = `cm-${process.pid}-${Date.now()}`;
  await new Promise<void>((resolve, reject) => {
    const p = spawn('tmux', ['load-buffer', '-b', buf, '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tmux load-buffer に失敗: ${stderr.trim()}`))));
    p.stdin.end(text);
  });
  await tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', paneId]);
  if (submit) {
    await new Promise((r) => setTimeout(r, 150)); // ペースト処理を待ってから送信
    await tmux(['send-keys', '-t', paneId, 'Enter']);
  }
};

/** サーバー内部用 (クライアントからの任意キーは sendKeys の許可リストを通す) */
export const sendRawKeys = async (paneId: string, keys: readonly string[]): Promise<void> => {
  await tmux(['send-keys', '-t', paneId, ...keys]);
};

export const sendKeys = async (paneId: string, keys: readonly AllowedKey[]): Promise<void> => {
  for (const k of keys) await tmux(['send-keys', '-t', paneId, k]);
};

/** ペインの表示内容 (プレーンテキスト)。history 行ぶん遡る */
export const capturePane = async (paneId: string, history: number, withStyle = false): Promise<string> =>
  tmux(['capture-pane', '-p', '-J', ...(withStyle ? ['-e'] : []), '-t', paneId, '-S', String(-Math.max(0, history))]);

/** 新しい tmux セッションで claude を起動し、そのペインを返す */
export const newClaudeSession = async (opts: {
  name: string;
  cwd: string;
  claudePath: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}): Promise<Pane> => {
  const envArgs = ['PATH', 'LANG', 'LC_ALL'].flatMap((k) => (opts.env[k] !== undefined ? ['-e', `${k}=${opts.env[k]}`] : []));
  const out = await tmux([
    'new-session', '-d', '-P', '-F', '#{pane_id}\t#{pane_pid}',
    '-s', opts.name, '-c', opts.cwd, '-x', '100', '-y', '40',
    ...envArgs, '--', opts.claudePath, ...opts.args,
  ]);
  const [paneId, pid] = out.trim().split('\t');
  if (paneId === undefined || pid === undefined) throw new Error(`tmux new-session の出力を解析できません: ${out}`);
  return { paneId, panePid: Number(pid), sessionName: opts.name, width: 100, height: 40 };
};

/** ターミナル機能 (term.ts) から使う */
export { tmux as runTmux };
