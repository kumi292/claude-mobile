import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Icon, type IconName } from './Icon.tsx';
import { subscribeTerm, type Send } from './socket.ts';
import { shortPath, tailPath } from './util.ts';
import { parseAnsi } from './ansi.ts';

const FONT_KEY = 'cm.termFont';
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
const HistoryView = ({ text, onClose }: { text: string; onClose: () => void }) => {
  const spans = useMemo(() => parseAnsi(text), [text]);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el !== null) el.scrollTop = el.scrollHeight; // 最新の位置から遡る
  }, [text]);
  return (
    <div class="term-history">
      <div class="term-history-head">
        <span>履歴（最大3000行）· 長押しでコピー</span>
        <button type="button" class="secondary" onClick={onClose}>最新に戻る</button>
      </div>
      <div class="term-history-body" ref={ref}>
        <pre>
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

type Props = {
  shellHistory: { prefix: string; items: string[] } | null;
  session: string;
  window: number | null;
  cwd: string | null;
  home: string;
  connected: boolean;
  send: Send;
  onBack: () => void;
};

export const TerminalView = ({ session, window: win, cwd, home, connected, send, onBack, shellHistory }: Props) => {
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

  // 入力中の文字で始まる過去のコマンドを取る (空なら最近のコマンド)
  useEffect(() => {
    if (!lineFocused || !connected) return;
    const t = setTimeout(() => send({ type: 'shell.history', prefix: line }), 120);
    return () => clearTimeout(t);
  }, [line, lineFocused, connected]);
  const chips = lineFocused && !direct && shellHistory !== null && shellHistory.prefix === line ? shellHistory.items : [];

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
      } else {
        idRef.current = null;
        setExited(m.message);
      }
    });
    send({ type: 'term.open', termId: id, session, window: win, cols: term.cols, rows: term.rows });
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
  }, [connected, session, win, attempt]);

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

  const pressKey = (k: Key): void => {
    if (k.ctrl === true) {
      const next = !ctrlRef.current;
      ctrlRef.current = next;
      setCtrl(next);
      if (directRef.current) termRef.current?.focus();
      return;
    }
    const seq = k.seq(termRef.current?.modes.applicationCursorKeysMode ?? false);
    if (ctrlRef.current) {
      ctrlRef.current = false;
      setCtrl(false);
      write(withCtrl(seq));
    } else write(seq);
    if (directRef.current) termRef.current?.focus();
  };

  const submitLine = (): void => {
    write(`${line}\r`);
    setLine('');
  };

  return (
    <div class="page term-page">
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
        <button type="button" class="icon-btn" onClick={() => (history === null ? openHistory() : setHistory(null))} aria-label="履歴をスクロール表示" aria-pressed={history !== null} disabled={historyLoading}>
          <Icon name="history" />
        </button>
      </header>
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
        {history !== null && <HistoryView text={history} onClose={() => setHistory(null)} />}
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
            onInput={(e) => setLine(e.currentTarget.value)}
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
          {/* 行入力でも、実行中のコマンドを止める手段は必要 */}
          <button type="button" class="icon-btn term-mode-btn term-ctrlc" onPointerDown={(e) => e.preventDefault()} onClick={() => write('\x03')} aria-label="中断 (Ctrl+C)">^C</button>
          <button type="button" class="icon-btn term-mode-btn" onClick={toggleDirect} aria-label="直接入力モードに切り替え"><Icon name="keyboard" /></button>
          <button type="submit" class="term-send" aria-label="実行"><Icon name="enter" size={18} /></button>
        </form>
      )}
    </div>
  );
};
