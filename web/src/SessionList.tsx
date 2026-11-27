import { useEffect, useMemo, useState } from 'preact/hooks';
import type { SessionSummary, TmuxSessionInfo } from '../../server/protocol.ts';
import { Icon } from './Icon.tsx';
import { NotifySheet } from './Notify.tsx';
import { relTime, shortPath } from './util.ts';

const NewSession = ({ onStart, busy, title = '新規セッション' }: { onStart: (cwd: string) => void; busy: boolean; title?: string }) => {
  const [cwd, setCwd] = useState('~/');
  const [cands, setCands] = useState<string[]>([]);
  useEffect(() => {
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/dirs?prefix=${encodeURIComponent(cwd)}`, { signal: ctl.signal })
        .then((r) => (r.ok ? (r.json() as Promise<{ items: string[] }>) : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((j) => setCands(j.items))
        .catch((e: unknown) => {
          if (!(e instanceof DOMException && e.name === 'AbortError')) setCands([]);
        });
    }, 150);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [cwd]);
  return (
    <section class="card">
      <h2>{title}</h2>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          onStart(cwd);
        }}
      >
        <input value={cwd} onInput={(e) => setCwd(e.currentTarget.value)} autocapitalize="off" autocorrect="off" spellcheck={false} placeholder="作業ディレクトリ" />
        <button type="submit" disabled={busy}>開始</button>
      </form>
      {cands.length > 0 && (
        <div class="chips">
          {cands.map((c) => (
            <button type="button" class="chip" key={c} onClick={() => setCwd(c)}>
              {c.replace(/\/$/, '').split('/').pop()}/
            </button>
          ))}
        </div>
      )}
    </section>
  );
};

const STATUS: Record<string, { label: string; cls: string }> = {
  running: { label: '処理中', cls: 'run' },
  waiting: { label: '確認待ち', cls: 'warn' },
  idle: { label: '待機中', cls: 'ok' },
  unknown: { label: '起動中', cls: 'ok' },
};

const SessionItem = ({ s, home, now, onOpen }: { s: SessionSummary; home: string; now: number; onOpen: (s: SessionSummary) => void }) => {
  const st = s.cli === null ? null : (STATUS[s.cli.status] ?? STATUS['unknown']!);
  return (
    <li>
      <button type="button" class="session" onClick={() => onOpen(s)}>
        <span class="title">{s.title}</span>
        <span class="meta">
          {shortPath(s.cwd, home)} · {relTime(s.lastModified, now)}
          {st !== null && <span class={`badge ${st.cls}`}>{st.label}</span>}
          {s.cli !== null && s.cli.paneId === null && <span class="badge muted-badge">閲覧のみ</span>}
        </span>
      </button>
    </li>
  );
};

const TAB_KEY = 'cm.listTab';
type Tab = 'claude' | 'shell';
const readTab = (): Tab => {
  try {
    return localStorage.getItem(TAB_KEY) === 'shell' ? 'shell' : 'claude';
  } catch {
    return 'claude';
  }
};
const saveTab = (t: Tab): void => {
  try {
    localStorage.setItem(TAB_KEY, t);
  } catch {
    // 保存できなくても動作には影響しない
  }
};

/** Claude だけが動いているセッション (claude() 関数が作ったもの) は Claude タブ側で扱う */
const isClaudeOnly = (t: TmuxSessionInfo): boolean => t.windows.length > 0 && t.windows.every((w) => w.command === 'claude' && w.panes === 1);

const TmuxItem = ({ t, home, now, onOpen }: { t: TmuxSessionInfo; home: string; now: number; onOpen: () => void }) => {
  const panes = t.windows.reduce((n, w) => n + w.panes, 0);
  const cmds = [...new Set(t.windows.map((w) => w.command))].join(' / ');
  return (
    <li>
      <button type="button" class="session" onClick={onOpen}>
        <span class="title">
          {t.name}
          {t.attachedClients > 0 && <span class="badge ok">PCで接続中</span>}
          {panes > t.windows.length && <span class="badge muted-badge">{panes}ペイン</span>}
        </span>
        <span class="meta">
          {shortPath(t.cwd, home)} · {cmds} · {t.windows.length}ウィンドウ · {relTime(t.activityAt, now)}
        </span>
      </button>
    </li>
  );
};

const ShellTab = ({ home, items, busy, onNew, onOpen }: { home: string; items: TmuxSessionInfo[] | null; busy: boolean; onNew: (cwd: string) => void; onOpen: (session: string) => void }) => {
  const now = Date.now();
  const list = (items ?? []).filter((t) => !isClaudeOnly(t));
  return (
    <>
      <NewSession onStart={onNew} busy={busy} title="新しいシェル" />
      <section class="card">
        <h2>tmux セッション</h2>
        {items === null ? (
          <p class="muted">読み込み中…</p>
        ) : list.length === 0 ? (
          <p class="muted small">tmux セッションはありません</p>
        ) : (
          <ul class="sessions">
            {list.map((t) => (
              <TmuxItem key={t.name} t={t} home={home} now={now} onOpen={() => onOpen(t.name)} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
};

type Props = {
  tmuxSessions: TmuxSessionInfo[] | null;
  onRefreshTmux: () => void;
  onNewShell: (cwd: string) => void;
  onOpenTmux: (session: string) => void;
  home: string;
  sessions: SessionSummary[] | null;
  busy: boolean;
  onRefresh: () => void;
  onNew: (cwd: string) => void;
  onOpenRunning: (sessionId: string) => void;
  onResume: (sessionId: string) => void;
};

export const SessionList = ({ home, sessions, busy, onRefresh, onNew, onOpenRunning, onResume, tmuxSessions, onRefreshTmux, onNewShell, onOpenTmux }: Props) => {
  const [tab, setTab] = useState<Tab>(readTab);
  const switchTab = (t: Tab): void => {
    setTab(t);
    saveTab(t);
  };
  useEffect(() => {
    if (tab !== 'shell') return;
    onRefreshTmux();
    const timer = setInterval(onRefreshTmux, 10_000);
    return () => clearInterval(timer);
  }, [tab]);
  const now = Date.now();
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [notify, setNotify] = useState(false);
  useEffect(onRefresh, []);
  const running = (sessions ?? []).filter((s) => s.cli !== null);
  const past = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (sessions ?? []).filter((s) => s.cli === null && (f === '' || s.title.toLowerCase().includes(f) || (s.cwd ?? '').toLowerCase().includes(f)));
  }, [sessions, filter]);
  return (
    <div class="page">
      <header class="bar">
        <h1>Claude Mobile</h1>
        <button type="button" class="icon-btn" onClick={() => setNotify(true)} aria-label="通知"><Icon name="bell" /></button>
        <button type="button" class="icon-btn" onClick={tab === 'shell' ? onRefreshTmux : onRefresh} aria-label="更新"><Icon name="refresh" /></button>
      </header>
      <div class="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'claude'} class={tab === 'claude' ? 'on' : ''} onClick={() => switchTab('claude')}>Claude</button>
        <button type="button" role="tab" aria-selected={tab === 'shell'} class={tab === 'shell' ? 'on' : ''} onClick={() => switchTab('shell')}>シェル</button>
      </div>
      {notify && <NotifySheet onClose={() => setNotify(false)} />}
      <div class="scroll">
        {tab === 'shell' ? (
          <ShellTab home={home} items={tmuxSessions} busy={busy} onNew={onNewShell} onOpen={onOpenTmux} />
        ) : (
        <>
        <NewSession onStart={onNew} busy={busy} />
        <section class="card">
          <h2>起動中</h2>
          {sessions === null ? (
            <p class="muted">読み込み中…</p>
          ) : running.length === 0 ? (
            <p class="muted small">起動中のCLIはありません</p>
          ) : (
            <ul class="sessions">
              {running.map((s) => (
                <SessionItem key={s.sessionId} s={s} home={home} now={now} onOpen={(x) => onOpenRunning(x.sessionId)} />
              ))}
            </ul>
          )}
        </section>
        <section class="card">
          <h2>過去のセッション</h2>
          <input value={filter} onInput={(e) => setFilter(e.currentTarget.value)} placeholder="絞り込み" />
          <ul class="sessions">
            {past.map((s) => (
              <li key={s.sessionId}>
                <button type="button" class="session" onClick={() => setConfirm(confirm === s.sessionId ? null : s.sessionId)}>
                  <span class="title">{s.title}</span>
                  <span class="meta">{shortPath(s.cwd, home)} · {relTime(s.lastModified, now)}</span>
                </button>
                {confirm === s.sessionId && (
                  <div class="row">
                    <button type="button" disabled={busy} onClick={() => onResume(s.sessionId)}>tmuxで再開</button>
                    <button type="button" class="secondary" onClick={() => setConfirm(null)}>やめる</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
        </>
        )}
      </div>
    </div>
  );
};
