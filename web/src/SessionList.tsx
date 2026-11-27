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

type Props = {
  tmuxSessions: TmuxSessionInfo[] | null;
  onRefreshTmux: () => void;
  onOpenTmux: (session: string) => void;
  home: string;
  sessions: SessionSummary[] | null;
  busy: boolean;
  onRefresh: () => void;
  onNew: (cwd: string) => void;
  onOpenRunning: (sessionId: string) => void;
  onResume: (sessionId: string) => void;
};

export const SessionList = ({ home, sessions, busy, onRefresh, onNew, onOpenRunning, onResume, tmuxSessions, onRefreshTmux, onOpenTmux }: Props) => {
  useEffect(() => {
    onRefreshTmux();
    const timer = setInterval(onRefreshTmux, 10_000);
    return () => clearInterval(timer);
  }, []);
  const now = Date.now();
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [notify, setNotify] = useState(false);
  useEffect(onRefresh, []);
  const running = (sessions ?? []).filter((s) => s.cli !== null);
  // Claude が動いていない tmux セッション (Claude のあるものは Claude 画面のシェル切り替えから開く)
  const cliTmux = new Set(running.map((s) => s.cli?.tmuxSession).filter((x): x is string => x != null));
  const others = (tmuxSessions ?? []).filter((t) => !cliTmux.has(t.name));
  const past = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (sessions ?? []).filter((s) => s.cli === null && (f === '' || s.title.toLowerCase().includes(f) || (s.cwd ?? '').toLowerCase().includes(f)));
  }, [sessions, filter]);
  return (
    <div class="page">
      <header class="bar">
        <h1>Claude Mobile</h1>
        <button type="button" class="icon-btn" onClick={() => setNotify(true)} aria-label="通知"><Icon name="bell" /></button>
        <button type="button" class="icon-btn" onClick={() => {
            onRefresh();
            onRefreshTmux();
          }} aria-label="更新"><Icon name="refresh" /></button>
      </header>
      {notify && <NotifySheet onClose={() => setNotify(false)} />}
      <div class="scroll">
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
        {others.length > 0 && (
          <section class="card">
            <h2>その他の tmux セッション</h2>
            <ul class="sessions">
              {others.map((t) => (
                <TmuxItem key={t.name} t={t} home={home} now={now} onOpen={() => onOpenTmux(t.name)} />
              ))}
            </ul>
          </section>
        )}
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
      </div>
    </div>
  );
};
