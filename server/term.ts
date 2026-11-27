import { randomBytes } from 'node:crypto';
import { spawn as spawnPty, type IPty } from 'node-pty';
import { runTmux } from './tmux.ts';
import { completeLine, type Completion } from './complete.ts';
import type { TmuxPaneInfo, TmuxSessionInfo, TmuxWindowInfo } from './protocol.ts';

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

/** アプリが表示用に作るセッション (セッショングループの一員)。一覧には出さない */
const VIEW_PREFIX = 'cm-view-';
const MIN_COLS = 20;
const MIN_ROWS = 5;
const MAX_COLS = 400;
const MAX_ROWS = 200;
const HISTORY_LINES = 3000;
const SHELL_WINDOW = 'shell';

const isNoServer = (e: unknown): boolean => e instanceof Error && /no server running|error connecting/.test(e.message);

/** tmux セッションの一覧 (表示用セッションを除く) */
export const listTmuxSessions = async (): Promise<TmuxSessionInfo[]> => {
  let sessions: string;
  let windows: string;
  try {
    [sessions, windows] = await Promise.all([
      runTmux(['list-sessions', '-F', '#{session_name}\t#{session_created}\t#{session_attached}\t#{session_activity}']),
      runTmux(['list-windows', '-a', '-F', '#{session_name}\t#{window_index}\t#{window_name}\t#{window_active}\t#{window_panes}\t#{pane_current_command}\t#{pane_current_path}']),
    ]);
  } catch (e) {
    if (isNoServer(e)) return [];
    throw e;
  }
  const winsOf = new Map<string, TmuxWindowInfo[]>();
  for (const l of windows.split('\n')) {
    const [session, index, name, active, panes, command, cwd] = l.split('\t');
    if (session === undefined || index === undefined || cwd === undefined) continue;
    const list = winsOf.get(session) ?? [];
    list.push({ index: Number(index), name: name ?? '', active: active === '1', panes: Number(panes), command: command ?? '', cwd });
    winsOf.set(session, list);
  }
  return sessions
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith(VIEW_PREFIX))
    .flatMap((l): TmuxSessionInfo[] => {
      const [name, created, attached, activity] = l.split('\t');
      if (name === undefined) return [];
      const wins = winsOf.get(name) ?? [];
      const active = wins.find((w) => w.active) ?? wins[0];
      return [
        {
          name,
          createdAt: Number(created) * 1000,
          activityAt: Number(activity) * 1000,
          attachedClients: Number(attached),
          cwd: active?.cwd ?? null,
          windows: wins,
        },
      ];
    })
    .sort((a, b) => b.activityAt - a.activityAt);
};

/** 対象のセッションが存在するか (= で完全一致。前方一致で別のセッションに付かないように) */
const hasSession = async (name: string): Promise<boolean> => {
  try {
    await runTmux(['has-session', '-t', `=${name}`]);
    return true;
  } catch {
    return false;
  }
};

/** セッション内の全ペイン (ウィンドウ順) */
export const listSessionPanes = async (session: string): Promise<TmuxPaneInfo[]> => {
  const out = await runTmux([
    'list-panes', '-s', '-t', `=${session}`, '-F',
    '#{pane_id}\t#{window_index}\t#{window_name}\t#{pane_index}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_active}\t#{window_active}\t#{window_activity}',
  ]);
  return out
    .split('\n')
    .filter((l) => l !== '')
    .flatMap((l): TmuxPaneInfo[] => {
      const [paneId, wi, wn, pi, cmd, cwd, pa, wa, act] = l.split('\t');
      if (paneId === undefined || !/^%\d+$/.test(paneId)) return [];
      return [
        {
          paneId,
          windowIndex: Number(wi),
          windowName: wn ?? '',
          paneIndex: Number(pi),
          command: cmd ?? '',
          cwd: cwd ?? '',
          active: pa === '1',
          windowActive: wa === '1',
          windowActivityAt: Number(act) * 1000,
        },
      ];
    });
};

/** Claude CLI のペインか (tmux から見たコマンド名) */
export const isClaudePane = (p: TmuxPaneInfo): boolean => p.command === 'claude';

/** スマホで選んだペインのために変えた状態 (切断・切り替え時に戻す) */
type Focus = { windowId: string; prevPane: string; zoomedByUs: boolean };

type Term = {
  readonly id: string;
  readonly view: string; // 表示用セッション名
  readonly pty: IPty;
  readonly windows: Set<string>; // スマホ優先のサイズにしたウィンドウ (window_id)
  focus: Focus | null;
};

export type TermManager = ReturnType<typeof createTermManager>;

export const createTermManager = (deps: { env: Readonly<Record<string, string>>; log: Log }) => {
  const terms = new Map<string, Term>();
  // 同じウィンドウを複数の端末で開いている場合に備えて数える
  const sizedWindows = new Map<string, number>();

  /**
   * スマホ優先: 接続中はウィンドウのサイズを「接続中のクライアントのうち最小」にする。
   * 既定の latest (最後に操作した側) のままだと、PC でキーを押すたびに PC のサイズに戻るため
   */
  const preferPhoneSize = async (t: Term): Promise<void> => {
    const ids = (await runTmux(['list-windows', '-t', `=${t.view}`, '-F', '#{window_id}']).catch(() => ''))
      .split('\n')
      .filter((x) => /^@\d+$/.test(x));
    for (const id of ids) {
      if (t.windows.has(id)) continue;
      t.windows.add(id);
      sizedWindows.set(id, (sizedWindows.get(id) ?? 0) + 1);
      await runTmux(['set-option', '-w', '-t', id, 'window-size', 'smallest']).catch((e: unknown) =>
        deps.log.warn({ err: e instanceof Error ? e.message : String(e), window: id }, 'set window-size failed'),
      );
    }
  };

  /** 切断時にウィンドウのサイズ設定を元 (グローバル設定) に戻す */
  const restoreSize = async (t: Term): Promise<void> => {
    for (const id of t.windows) {
      const n = (sizedWindows.get(id) ?? 1) - 1;
      if (n > 0) {
        sizedWindows.set(id, n);
        continue;
      }
      sizedWindows.delete(id);
      await runTmux(['set-option', '-w', '-u', '-t', id, 'window-size']).catch(() => undefined); // ウィンドウが閉じられていれば何もしない
    }
    t.windows.clear();
  };

  /**
   * 選んだペインを表示する: そのウィンドウを表示し、ペインを選択して拡大する。
   * 選択・拡大はウィンドウ単位の状態なので PC 側にも反映される (切断時に restoreFocus で戻す)
   */
  const focusPane = async (t: Term, paneId: string): Promise<void> => {
    await restoreFocus(t);
    const [windowId, windowIndex, panes, zoomed] = (await runTmux(['display-message', '-p', '-t', paneId, '#{window_id}\t#{window_index}\t#{window_panes}\t#{window_zoomed_flag}']))
      .trim()
      .split('\t');
    if (windowId === undefined || windowIndex === undefined) throw new Error(`ペインが見つかりません: ${paneId}`);
    const prevPane = (await runTmux(['display-message', '-p', '-t', windowId, '#{pane_id}'])).trim();
    await runTmux(['select-window', '-t', `=${t.view}:${windowIndex}`]);
    let zoomedByUs = false;
    if (Number(panes) > 1) {
      if (zoomed === '1') {
        await runTmux(['select-pane', '-Z', '-t', paneId]); // 拡大中なら拡大を保ったまま切り替える
      } else {
        await runTmux(['select-pane', '-t', paneId]);
        await runTmux(['resize-pane', '-Z', '-t', paneId]);
        zoomedByUs = true;
      }
    }
    t.focus = { windowId, prevPane, zoomedByUs };
  };

  const restoreFocus = async (t: Term): Promise<void> => {
    const f = t.focus;
    if (f === null) return;
    t.focus = null;
    try {
      if (f.zoomedByUs && (await runTmux(['display-message', '-p', '-t', f.windowId, '#{window_zoomed_flag}'])).trim() === '1') {
        await runTmux(['resize-pane', '-Z', '-t', f.windowId]);
      }
      if (/^%\d+$/.test(f.prevPane)) await runTmux(['select-pane', '-t', f.prevPane]);
    } catch (e) {
      // ウィンドウ・ペインが閉じられていれば戻すものはない
      deps.log.info({ err: e instanceof Error ? e.message : String(e) }, 'restore pane focus skipped');
    }
  };

  const clampSize = (cols: number, rows: number): { cols: number; rows: number } => ({
    cols: Math.min(MAX_COLS, Math.max(MIN_COLS, Math.floor(cols))),
    rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.floor(rows))),
  });

  const open = async (opts: {
    id: string;
    session: string;
    pane: string | null;
    cols: number;
    rows: number;
    onData: (data: string) => void;
    onExit: (message: string) => void;
  }): Promise<void> => {
    if (terms.has(opts.id)) throw new Error('この端末IDはすでに使われています');
    if (opts.session.startsWith(VIEW_PREFIX) || !(await hasSession(opts.session))) throw new Error(`tmux セッションがありません: ${opts.session}`);
    if (opts.pane !== null && !(await listSessionPanes(opts.session)).some((p) => p.paneId === opts.pane)) {
      throw new Error(`このセッションにペインがありません: ${opts.pane}`);
    }
    const view = `${VIEW_PREFIX}${randomBytes(4).toString('hex')}`;
    const { cols, rows } = clampSize(opts.cols, opts.rows);
    // セッショングループに表示用セッションを足して接続する (PC 側とは別のウィンドウを表示できる)。
    // 切断したら表示用セッションは自動で消える
    // -u: クライアント側を UTF-8 として扱う (未指定だと日本語が _ で表示される)
    const args = ['-u', 'new-session', '-t', `=${opts.session}`, '-s', view, ';', 'set-option', 'destroy-unattached', 'on'];
    const env: Record<string, string> = { ...deps.env, TERM: 'xterm-256color' };
    delete env['TMUX'];
    delete env['TMUX_PANE'];
    const pty = spawnPty('tmux', args, { name: 'xterm-256color', cols, rows, cwd: deps.env['HOME'] ?? '/', env });
    const t: Term = { id: opts.id, view, pty, windows: new Set(), focus: null };
    terms.set(opts.id, t);
    pty.onData(opts.onData);
    pty.onExit(({ exitCode }) => {
      if (!terms.has(opts.id)) return; // close() による終了
      terms.delete(opts.id);
      void restoreFocus(t).then(() => restoreSize(t));
      opts.onExit(exitCode === 0 ? 'セッションから切断されました' : `tmux が終了しました (code ${exitCode})`);
    });
    deps.log.info({ id: opts.id, session: opts.session, view, cols, rows }, 'term opened');
    // 表示用セッションができるまで少し待ってから、ペインの表示とサイズ設定
    setTimeout(() => {
      const pane = opts.pane;
      // ペインの指定がなければ、そのセッションで選択中のペインを拡大表示する (ペインが1つなら拡大しない)
      const target = pane !== null ? Promise.resolve(pane) : runTmux(['display-message', '-p', '-t', `=${view}:`, '#{pane_id}']).then((o) => o.trim());
      target
        .then((p) => (/^%\d+$/.test(p) ? focusPane(t, p) : undefined))
        .catch((e: unknown) => deps.log.warn({ err: e instanceof Error ? e.message : String(e), pane }, 'focus pane failed'))
        .then(() => preferPhoneSize(t))
        .catch((e: unknown) => deps.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'prefer phone size failed'));
    }, 300);
  };

  const get = (id: string): Term => {
    const t = terms.get(id);
    if (t === undefined) throw new Error('端末が開いていません (再接続してください)');
    return t;
  };

  const input = (id: string, data: string): void => {
    get(id).pty.write(data);
  };

  const resize = async (id: string, cols: number, rows: number): Promise<void> => {
    const t = get(id);
    const s = clampSize(cols, rows);
    t.pty.resize(s.cols, s.rows);
    await preferPhoneSize(t); // 開いた後に増えたウィンドウも対象にする
  };

  const close = async (id: string): Promise<void> => {
    const t = terms.get(id);
    if (t === undefined) return;
    terms.delete(id);
    await restoreFocus(t);
    await restoreSize(t);
    t.pty.kill(); // クライアントが切断され、表示用セッションは destroy-unattached で消える
    deps.log.info({ id, view: t.view }, 'term closed');
  };

  /** 表示中のペインの履歴を色付きで取る (-J: tmux 上の折り返しをつなぐ) */
  const history = async (id: string): Promise<string> => {
    const t = get(id);
    const pane = (await runTmux(['display-message', '-p', '-t', `=${t.view}:`, '#{pane_id}'])).trim();
    if (!/^%\d+$/.test(pane)) throw new Error('表示中のペインが見つかりません');
    const text = await runTmux(['capture-pane', '-p', '-e', '-J', '-t', pane, '-S', `-${HISTORY_LINES}`]);
    return text.replace(/\n+$/, '');
  };

  /** 表示中のペインの今のディレクトリで、行の補完候補を計算する */
  const complete = async (id: string, line: string): Promise<Completion[]> => {
    const t = get(id);
    const cwd = (await runTmux(['display-message', '-p', '-t', `=${t.view}:`, '#{pane_current_path}'])).trim();
    return completeLine(line, cwd !== '' ? cwd : (deps.env['HOME'] ?? '/'), deps.env);
  };

  const closeAll = async (): Promise<void> => {
    await Promise.all([...terms.keys()].map(close));
  };

  /**
   * Claude の tmux セッションで、Claude 以外のペインを選ぶ。前回スマホで開いたもの → 最近使われたウィンドウの
   * アクティブなペインの順。なければ Claude と同じディレクトリでシェル用ウィンドウを作る (-d: PC の表示は切り替えない)
   */
  const pickShellPane = async (session: string, cwd: string, prefer: string | null): Promise<string> => {
    if (!(await hasSession(session))) throw new Error(`tmux セッションがありません: ${session}`);
    const cands = (await listSessionPanes(session)).filter((p) => !isClaudePane(p));
    if (prefer !== null && cands.some((p) => p.paneId === prefer)) return prefer;
    const best = [...cands].sort((a, b) => b.windowActivityAt - a.windowActivityAt || Number(b.active) - Number(a.active))[0];
    if (best !== undefined) return best.paneId;
    const out = (await runTmux(['new-window', '-d', '-P', '-F', '#{pane_id}', '-t', `=${session}:`, '-n', SHELL_WINDOW, '-c', cwd])).trim();
    if (!/^%\d+$/.test(out)) throw new Error(`tmux new-window の出力を解析できません: ${out}`);
    deps.log.info({ session, pane: out, cwd }, 'created shell window');
    return out;
  };

  return { open, input, resize, close, closeAll, history, pickShellPane, complete };
};
