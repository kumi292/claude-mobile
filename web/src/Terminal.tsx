import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Icon, type IconName } from './Icon.tsx';
import { subscribeTerm, type Send } from './socket.ts';
import { shortPath, tailPath } from './util.ts';
import { parseAnsi } from './ansi.ts';
import { ModeSwitch } from './ModeSwitch.tsx';
import { Sheet } from './Sheet.tsx';
import { saveLastPane } from './lastPane.ts';
import type { TmuxPaneInfo } from '../../server/protocol.ts';

const FONT_KEY = 'cm.termFont';
const saveFont = (n: number): void => {
  try {
    localStorage.setItem(FONT_KEY, String(n));
  } catch {
    // 保存できなくても、この画面では変わる
  }
};
const readFont = (): number => {
  try {
    const n = Number(localStorage.getItem(FONT_KEY));
    return n >= 9 && n <= 20 ? n : 12;
  } catch {
    return 12;
  }
};

type Key = { label: string; icon?: IconName; seq: (appCursor: boolean) => string; ctrl?: true };
// キーの列。矢印はアプリケーションカーソルモード (vim 等) で送る列が変わる
const KEYS: Key[] = [
  { label: 'Esc', seq: () => '\x1b' },
  { label: 'Tab', seq: () => '\t' },
  { label: 'Ctrl', seq: () => '', ctrl: true },
  { label: '^C', seq: () => '\x03' },
  { label: '上', icon: 'arrowUp', seq: (a) => (a ? '\x1bOA' : '\x1b[A') },
  { label: '下', icon: 'arrowDown', seq: (a) => (a ? '\x1bOB' : '\x1b[B') },
  { label: '左', icon: 'arrowLeft', seq: (a) => (a ? '\x1bOD' : '\x1b[D') },
  { label: '右', icon: 'arrowRight', seq: (a) => (a ? '\x1bOC' : '\x1b[C') },
  { label: '|', seq: () => '|' },
  { label: '~', seq: () => '~' },
  { label: '/', seq: () => '/' },
  { label: '-', seq: () => '-' },
];

/** Ctrl を押した状態の1文字 (a〜z と一部記号) を制御文字にする */
const withCtrl = (s: string): string => {
  if (s.length !== 1) return s;
  const c = s.toLowerCase().charCodeAt(0);
  if (c >= 97 && c <= 122) return String.fromCharCode(c - 96);
  if (s === '[') return '\x1b';
  if (s === '\\') return '\x1c';
  if (s === ']') return '\x1d';
  return s;
};

/** tmux の履歴をスマホ側だけで表示する (PC 側の画面はスクロール状態にならない)。長押しで選択・コピーできる */
const HistoryView = ({ text, fontSize, onClose }: { text: string; fontSize: number; onClose: () => void }) => {
  const spans = useMemo(() => parseAnsi(text), [text]);
  const ref = useRef<HTMLDivElement>(null);
  // 最新 (一番下) までスクロールした状態から、さらに上へスワイプしたら通常表示に戻る
  const pull = useRef<{ y: number; atEnd: boolean } | null>(null);
  const atEnd = (): boolean => {
    const el = ref.current;
    return el !== null && el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (el !== null) el.scrollTop = el.scrollHeight; // 最新の位置から遡る
  }, [text]);
  return (
    <div class="term-history">
      <div class="term-history-head">
        <span>履歴（最大3000行）· 長押しでコピー · 最下部から上へスワイプで戻る</span>
        <button type="button" class="secondary" onClick={onClose}>最新に戻る</button>
      </div>
      <div
        class="term-history-body"
        ref={ref}
        onTouchStart={(e) => (pull.current = { y: e.touches[0]?.clientY ?? 0, atEnd: atEnd() })}
        onTouchMove={(e) => {
          const p = pull.current;
          const y = e.touches[0]?.clientY;
          if (p === null || y === undefined || !p.atEnd || !atEnd()) return;
          if (p.y - y > 60) {
            pull.current = null;
            onClose();
          }
        }}
        onTouchEnd={() => (pull.current = null)}
      >
        <pre style={{ fontSize: `${fontSize}px` }}>
          {spans.map((sp, i) => (sp.style === '' ? sp.text : <span key={i} style={sp.style}>{sp.text}</span>))}
        </pre>
      </div>
    </div>
  );
};

const CHIP_GAP = 6;
const CHIP_PAD = 22; // 左右の余白と枠線
const MAX_CHIPS = 6;
const MIN_CHIPS = 3;
/** 等幅フォント 13px での文字幅の目安 (全角は約2倍) */
const textWidth = (s: string): number => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) < 0x2e80 ? 7.9 : 13.2), 0);

/**
 * 2行に収まるだけ候補を並べる (最大6個)。長いコマンドばかりで3個に満たないときは、
 * 3個を半分幅に詰めて末尾を … で省略する
 */
const fitChips = (items: readonly string[], width: number): { list: string[]; compact: boolean } => {
  let row = 0;
  let x = 0;
  let n = 0;
  for (const it of items.slice(0, MAX_CHIPS)) {
    const w = Math.min(width, CHIP_PAD + textWidth(it));
    if (x > 0 && x + CHIP_GAP + w > width) {
      row++;
      x = 0;
    }
    if (row >= 2) break;
    x += (x > 0 ? CHIP_GAP : 0) + w;
    n++;
  }
  if (n >= MIN_CHIPS || items.length <= n) return { list: items.slice(0, n), compact: false };
  return { list: items.slice(0, MIN_CHIPS), compact: true };
};

const HistoryChips = ({ items, onPick }: { items: readonly string[]; onPick: (cmd: string) => void }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const { list, compact } = fitChips(items, Math.max(0, width - 16));
  return (
    <div class={`term-chips ${compact ? 'compact' : ''}`} ref={ref}>
      {list.map((c) => (
        <button type="button" key={c} class="term-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => onPick(c)} title={c}>
          {c}
        </button>
      ))}
    </div>
  );
};

const paneLabel = (p: TmuxPaneInfo, multi: boolean): string => `${p.windowIndex}${multi ? `.${p.paneIndex}` : ''}`;

/** ウィンドウ・ペインの選択。Claude のペインを選ぶと Claude 画面に戻る */
export const PaneSheet = ({
  panes: all,
  only,
  current,
  home,
  onPick,
  onClose,
}: {
  panes: TmuxPaneInfo[] | null;
  // claude: Claude のペインだけ / shell: それ以外だけ
  only: 'claude' | 'shell';
  current: string | null;
  home: string;
  onPick: (p: TmuxPaneInfo) => void;
  onClose: () => void;
}) => {
  const panes = all?.filter((p) => (p.command === 'claude') === (only === 'claude')) ?? null;
  const multi = new Set(all?.filter((p) => p.paneIndex > 0).map((p) => p.windowIndex) ?? []); // 番号の表記は絞り込み前の全ペインで決める
  return (
    <Sheet onClose={onClose}>
      {(close) => (
        <>
          <div class="sheet-head">
            <strong>{only === 'claude' ? 'Claude を選ぶ' : 'シェルのペインを選ぶ'}</strong>
            <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
          </div>
          <div class="sheet-body">
            {panes === null ? (
              <p class="muted">読み込み中…</p>
            ) : (
              <ul class="pane-list">
                {panes.map((p) => (
                  <li key={p.paneId}>
                    <button
                      type="button"
                      class={`pane-item ${p.paneId === current ? 'on' : ''}`}
                      onClick={() => {
                        onPick(p);
                        close();
                      }}
                    >
                      <span class="pane-no">{paneLabel(p, multi.has(p.windowIndex))}</span>
                      <span class="pane-main">
                        <span class="pane-cmd">{p.command === 'claude' ? 'Claude' : p.command}</span>
                        <span class="muted small">{p.windowName !== p.command ? `${p.windowName} · ` : ''}{shortPath(p.cwd, home)}</span>
                      </span>
                      {p.paneId === current && <Icon name="check" size={18} />}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p class="muted small">ペインを選ぶと、スマホで開いている間はそのペインを選択・拡大します（PC側の表示にも反映され、切断すると元に戻ります）。</p>
          </div>
        </>
      )}
    </Sheet>
  );
};

type Completion = { value: string; description: string | null };

/** 行の最後の単語の開始位置 (\ でエスケープした空白は単語の一部) */
const lastWordStart = (line: string): number => {
  for (let i = line.length - 1; i >= 0; i--) {
    if (line[i] === ' ' && line[i - 1] !== '\\') return i + 1;
  }
  return 0;
};
/** シェルで特別な意味を持つ文字をエスケープする (先頭の ~ はホームとして残す) */
const shellEscape = (v: string): string => v.replace(/([ \t'"\\$&;|<>()*?[\]!{}`])/g, '\\$1');
const commonPrefix = (xs: readonly string[]): string =>
  xs.reduce((p, x) => {
    let i = 0;
    while (i < p.length && i < x.length && p[i] === x[i]) i++;
    return p.slice(0, i);
  }, xs[0] ?? '');

/** Tab 補完の候補。2行に収まる分を出し、残りは「他 n件」で広げる */
const CompletionChips = ({ items, onPick }: { items: readonly Completion[]; onPick: (c: Completion) => void }) => {
  const [expanded, setExpanded] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 2行に収まる個数 (「他 n件」ボタンの分を空けておく)
  const fit = (() => {
    const w = Math.max(0, width - 16);
    let row = 0;
    let x = 0;
    let n = 0;
    for (const it of items) {
      const cw = Math.min(w, CHIP_PAD + textWidth(it.value));
      const limit = row === 1 ? w - 80 : w;
      if (x > 0 && x + CHIP_GAP + cw > limit) {
        row++;
        x = 0;
      }
      if (row >= 2) break;
      x += (x > 0 ? CHIP_GAP : 0) + cw;
      n++;
    }
    return Math.max(1, n);
  })();
  const shown = expanded ? items : items.slice(0, fit);
  return (
    <div class={`term-chips completion ${expanded ? 'expanded' : ''}`} ref={ref}>
      {shown.map((c) => (
        <button type="button" key={c.value} class="term-chip" onPointerDown={(e) => e.preventDefault()} onClick={() => onPick(c)} title={c.description ?? c.value}>
          {c.value}
          {expanded && c.description !== null && <span class="chip-desc">{c.description}</span>}
        </button>
      ))}
      {!expanded && items.length > fit && (
        <button type="button" class="term-chip more" onPointerDown={(e) => e.preventDefault()} onClick={() => setExpanded(true)}>
          他 {items.length - fit}件
        </button>
      )}
    </div>
  );
};

type Props = {
  pane: string | null;
  panes: TmuxPaneInfo[] | null;
  requestPanes: () => void;
  onPickPane: (p: TmuxPaneInfo) => void;
  // 同じ tmux セッションで動いている Claude (あれば切り替えを出す)
  // 同じ tmux セッションで動いている Claude (複数ありうる)
  claudes: { sessionId: string; running: boolean }[];
  onOpenClaude: (sessionId: string) => void;
  shellHistory: { prefix: string; items: string[] } | null;
  session: string;
  cwd: string | null;
  home: string;
  connected: boolean;
  send: Send;
  onBack: () => void;
};

export const TerminalView = ({ session, pane, panes, requestPanes, onPickPane, cwd, home, connected, send, onBack, shellHistory, claudes, onOpenClaude }: Props) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const idRef = useRef<string | null>(null);
  const ctrlRef = useRef(false);
  const directRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  const [direct, setDirect] = useState(false);
  const [size, setSize] = useState<{ cols: number; rows: number } | null>(null);
  const [exited, setExited] = useState<string | null>(null);
  const [line, setLine] = useState('');
  const [attempt, setAttempt] = useState(0);
  const lineRef = useRef<HTMLInputElement>(null);
  const [history, setHistory] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const touchY = useRef<number | null>(null);
  const [lineFocused, setLineFocused] = useState(false);
  const [font, setFont] = useState(readFont);
  const [showFont, setShowFont] = useState(false);
  /** 文字サイズを変える (9〜20px)。画面に入る文字数が変わるので tmux にも伝える */
  const changeFont = (d: number): void => {
    const next = Math.min(20, Math.max(9, font + d));
    if (next === font) return;
    setFont(next);
    saveFont(next);
    const term = termRef.current;
    if (term === null) return;
    term.options.fontSize = next;
    fitRef.current?.fit();
    const id = idRef.current;
    if (id !== null) {
      send({ type: 'term.resize', termId: id, cols: term.cols, rows: term.rows });
      setSize({ cols: term.cols, rows: term.rows });
    }
  };
  const [completion, setCompletion] = useState<{ line: string; items: Completion[] } | null>(null);
  const [completing, setCompleting] = useState(false);
  const lineValueRef = useRef('');
  lineValueRef.current = line;
  const [showPanes, setShowPanes] = useState<'claude' | 'shell' | null>(null);
  useEffect(() => {
    if (pane !== null) saveLastPane(session, pane);
  }, [session, pane]);
  // 開いているペイン (指定がなければ、そのセッションで選択中のもの)
  const currentPane = pane ?? panes?.find((p) => p.windowActive && p.active)?.paneId ?? null;
  const curLabel = (() => {
    const p = panes?.find((x) => x.paneId === currentPane);
    return p === undefined ? null : `${p.windowIndex}.${p.paneIndex} ${p.command}`;
  })();
  const openPanes = (only: 'claude' | 'shell'): void => {
    requestPanes();
    setShowPanes(only);
  };

  // 入力中の文字で始まる過去のコマンドを取る (空なら最近のコマンド)
  useEffect(() => {
    if (!lineFocused || !connected) return;
    const t = setTimeout(() => send({ type: 'shell.history', prefix: line }), 120);
    return () => clearTimeout(t);
  }, [line, lineFocused, connected]);
  const chips = lineFocused && !direct && completion === null && shellHistory !== null && shellHistory.prefix === line ? shellHistory.items : [];

  /** 最後の単語を候補で置き換える (確定した候補なら空白を足す) */
  const replaceWord = (base: string, value: string, done: boolean): string => {
    const head = base.slice(0, lastWordStart(base));
    const v = shellEscape(value);
    return `${head}${v}${done && !value.endsWith('/') ? ' ' : ''}`;
  };

  const onCompleted = (forLine: string, items: Completion[]): void => {
    setCompleting(false);
    if (lineValueRef.current !== forLine) return; // 待つ間に入力が変わった
    const only = items.length === 1 ? items[0] : undefined;
    if (only !== undefined) {
      setLine(replaceWord(forLine, only.value, true));
      setCompletion(null);
      return;
    }
    // 共通部分まで先に補う
    const prefix = commonPrefix(items.map((c) => c.value));
    const word = forLine.slice(lastWordStart(forLine)).replace(/\\(.)/g, '$1');
    const next = items.length > 1 && prefix.length > word.length ? replaceWord(forLine, prefix, false) : forLine;
    setLine(next);
    setCompletion({ line: next, items });
  };

  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  const requestCompletion = (): void => {
    const id = idRef.current;
    if (id === null || completing) return;
    setCompleting(true);
    send({ type: 'term.complete', termId: id, line });
  };


  const openHistory = (): void => {
    const id = idRef.current;
    if (id === null || historyLoading) return;
    setHistoryLoading(true);
    send({ type: 'term.history', termId: id });
  };

  const write = (data: string): void => {
    const id = idRef.current;
    if (id !== null) send({ type: 'term.input', termId: id, data });
  };

  // xterm の用意 (画面ごとに1回)
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const term = new XTerm({
      fontFamily: 'ui-monospace, Menlo, monospace',
      fontSize: readFont(),
      cursorBlink: false,
      scrollback: 0, // 履歴は tmux 側が持つ
      theme: { background: '#0d1117', foreground: '#e6edf3', cursor: '#e6edf3' },
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    // 行入力モードでは画面をタップしてもキーボードを出さない
    term.textarea?.setAttribute('inputmode', 'none');
    // キー入力と端末からの応答 (問い合わせへの返答など) はすべて送る
    const sub = term.onData((d) => {
      if (ctrlRef.current) {
        ctrlRef.current = false;
        setCtrl(false);
        write(withCtrl(d));
        return;
      }
      write(d);
    });
    return () => {
      sub.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, []);

  // 接続ごとに端末を開く (再接続したら開き直す)
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!connected || term === null || fit === null) return;
    fit.fit();
    const id = `t${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    idRef.current = id;
    setExited(null);
    term.reset();
    const unsub = subscribeTerm(id, (m) => {
      if (m.type === 'term.data') term.write(m.data);
      else if (m.type === 'term.history') {
        setHistoryLoading(false);
        setHistory(m.text);
      } else if (m.type === 'term.complete') {
        onCompletedRef.current(m.line, m.items);
      } else {
        idRef.current = null;
        setExited(m.message);
      }
    });
    send({ type: 'term.open', termId: id, session, pane, cols: term.cols, rows: term.rows });
    requestPanes();
    send({ type: 'tmux.list' }); // 作業ディレクトリ表示用 (新しく作ったセッションは一覧にまだない)
    setSize({ cols: term.cols, rows: term.rows });
    // 画面サイズの変化 (キーボードの表示など) に合わせる
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fit.fit();
        if (idRef.current === id) {
          send({ type: 'term.resize', termId: id, cols: term.cols, rows: term.rows });
          setSize({ cols: term.cols, rows: term.rows });
        }
      }, 120);
    });
    if (hostRef.current !== null) ro.observe(hostRef.current);
    return () => {
      ro.disconnect();
      clearTimeout(timer);
      unsub();
      if (idRef.current === id) send({ type: 'term.close', termId: id });
      idRef.current = null;
    };
  }, [connected, session, pane, attempt]);

  const toggleDirect = (): void => {
    const next = !direct;
    directRef.current = next;
    setDirect(next);
    const ta = termRef.current?.textarea;
    if (ta == null) return;
    if (next) {
      ta.removeAttribute('inputmode');
      termRef.current?.focus();
    } else {
      ta.setAttribute('inputmode', 'none');
      ta.blur();
      requestAnimationFrame(() => lineRef.current?.focus());
    }
  };

  // キーの列はキーボードを開かない (開いていれば onPointerDown の preventDefault でそのまま保つ)
  const pressKey = (k: Key): void => {
    if (k.ctrl === true) {
      const next = !ctrlRef.current;
      ctrlRef.current = next;
      setCtrl(next);
      return;
    }
    const seq = k.seq(termRef.current?.modes.applicationCursorKeysMode ?? false);
    if (ctrlRef.current) {
      ctrlRef.current = false;
      setCtrl(false);
      write(withCtrl(seq));
    } else write(seq);
  };

  const submitLine = (): void => {
    write(`${line}\r`);
    setLine('');
    setCompletion(null);
  };

  return (
    <div class="page term-page">
      <div class="bar-wrap">
      <header class="bar">
        <button type="button" class="icon-btn" onClick={onBack} aria-label="戻る"><Icon name="back" /></button>
        <div class="bar-title">
          <div class="cwd">{session}</div>
          <div class="muted small">
            {cwd !== null ? tailPath(shortPath(cwd, home)) : ''}
            {size !== null && ` · ${size.cols}×${size.rows}`}
            {!connected && <span class="ng"> · 再接続中</span>}
          </div>
        </div>
        <button type="button" class="icon-btn font-btn" onClick={() => setShowFont(!showFont)} aria-label="文字サイズ" aria-expanded={showFont}>Aa</button>
        <button type="button" class="icon-btn" onClick={() => (history === null ? openHistory() : setHistory(null))} aria-label="履歴をスクロール表示" aria-pressed={history !== null} disabled={historyLoading}>
          <Icon name="history" />
        </button>
      </header>
      {showFont && (
        <div class="font-row">
          <span class="muted small">文字サイズ</span>
          <button type="button" class="secondary" onClick={() => changeFont(-1)} disabled={font <= 9} aria-label="小さく">A−</button>
          <span class="font-val">{font}px</span>
          <button type="button" class="secondary" onClick={() => changeFont(1)} disabled={font >= 20} aria-label="大きく">A+</button>
        </div>
      )}
      {showPanes !== null && <PaneSheet panes={panes} only={showPanes} current={currentPane} home={home} onPick={onPickPane} onClose={() => setShowPanes(null)} />}
      {claudes.length > 0 ? (
        <ModeSwitch
          current="shell"
          claudeRunning={claudes.some((c) => c.running)}
          paneLabel={curLabel}
          onClaude={() => {
            // Claude が1つならそのまま戻る。複数あれば選んでもらう
            const only = claudes.length === 1 ? claudes[0] : undefined;
            if (only !== undefined) onOpenClaude(only.sessionId);
            else openPanes('claude');
          }}
          onShell={() => openPanes('shell')}
        />
      ) : (
        (panes?.length ?? 0) > 1 && (
          <button type="button" class="pane-switch" onClick={() => openPanes('shell')} aria-label="ペインを切り替える">
            <Icon name="terminal" size={16} />
            <span class="pane-chip">{curLabel ?? 'ペイン'}</span>
            <Icon name="chevronDown" size={14} />
          </button>
        )
      )}
      </div>
      <div
        class="term-host-wrap"
        // 下にスワイプ (= 上へスクロールしようとする) で履歴表示を開く
        onTouchStart={(e) => (touchY.current = e.touches[0]?.clientY ?? null)}
        onTouchMove={(e) => {
          const y0 = touchY.current;
          const y = e.touches[0]?.clientY;
          if (y0 !== null && y !== undefined && y - y0 > 40 && history === null) {
            touchY.current = null;
            openHistory();
          }
        }}
      >
        <div class="term-host" ref={hostRef} />
        {history !== null && <HistoryView text={history} fontSize={font} onClose={() => setHistory(null)} />}
        {exited !== null && (
          <div class="term-exited">
            <p>{exited}</p>
            <div class="row">
              <button type="button" onClick={() => setAttempt((n) => n + 1)}>再接続</button>
              <button type="button" class="secondary" onClick={onBack}>一覧へ</button>
            </div>
          </div>
        )}
      </div>
      {direct && (
        <div class="term-direct-bar">
          <Icon name="keyboard" size={16} />
          <span>直接入力: キーを1つずつ送信</span>
          <button type="button" class="link" onClick={toggleDirect}>行入力に戻る</button>
        </div>
      )}
      {direct && (
      <div class="term-keys">
        {KEYS.map((k) => (
          <button
            type="button"
            key={k.label}
            class={`term-key ${k.ctrl === true && ctrl ? 'on' : ''}`}
            aria-label={k.label}
            aria-pressed={k.ctrl === true ? ctrl : undefined}
            // ボタンを押してもキーボード (入力欄・端末) のフォーカスを外さない
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => pressKey(k)}
          >
            {k.icon !== undefined ? <Icon name={k.icon} size={16} /> : k.label}
          </button>
        ))}
      </div>
      )}
      {!direct && completion !== null && (
        completion.items.length === 0 ? (
          <div class="term-chips"><span class="muted small">候補はありません</span></div>
        ) : (
          <CompletionChips
            key={completion.line}
            items={completion.items}
            onPick={(c) => {
              setLine(replaceWord(completion.line, c.value, true));
              setCompletion(null);
              requestAnimationFrame(() => lineRef.current?.focus());
            }}
          />
        )
      )}
      {chips.length > 0 && (
        <HistoryChips
          items={chips}
          onPick={(c) => {
            setLine(c);
            requestAnimationFrame(() => lineRef.current?.focus());
          }}
        />
      )}
      {!direct && (
        <form
          class="term-line"
          onSubmit={(e) => {
            e.preventDefault();
            submitLine();
          }}
        >
          <input
            ref={lineRef}
            value={line}
            onInput={(e) => {
              setLine(e.currentTarget.value);
              setCompletion(null);
            }}
            onFocus={() => setLineFocused(true)}
            onBlur={() => setLineFocused(false)}
            placeholder="コマンドを入力"
            autocapitalize="off"
            autocorrect="off"
            autocomplete="off"
            spellcheck={false}
            enterkeyhint="send"
            aria-label="コマンド"
          />
          <button type="button" class="icon-btn term-mode-btn term-ctrlc" onPointerDown={(e) => e.preventDefault()} onClick={requestCompletion} disabled={completing} aria-label="補完 (Tab)">Tab</button>
          {/* 行入力でも、実行中のコマンドを止める手段は必要 */}
          <button type="button" class="icon-btn term-mode-btn term-ctrlc" onPointerDown={(e) => e.preventDefault()} onClick={() => write('\x03')} aria-label="中断 (Ctrl+C)">^C</button>
          <button type="button" class="icon-btn term-mode-btn" onClick={toggleDirect} aria-label="直接入力モードに切り替え"><Icon name="keyboard" /></button>
          <button type="submit" class="term-send" aria-label="実行"><Icon name="enter" size={18} /></button>
        </form>
      )}
    </div>
  );
};
