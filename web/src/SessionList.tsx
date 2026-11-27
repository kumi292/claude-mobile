import { useEffect, useMemo, useState } from 'preact/hooks';
import type { DeleteTarget, SessionSummary, TmuxSessionInfo } from '../../server/protocol.ts';
import { Sheet } from './Sheet.tsx';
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

/** 選択モードのときの選択状態 (undefined なら選択モードではない) */
type Sel = { checked: boolean; toggle: () => void } | undefined;

const Check = ({ sel }: { sel: Sel }) =>
  sel === undefined ? null : (
    <span class={`sel-check ${sel.checked ? 'on' : ''}`} aria-hidden="true">
      {sel.checked && <Icon name="check" size={14} />}
    </span>
  );

const SessionItem = ({ s, home, now, onOpen, sel }: { s: SessionSummary; home: string; now: number; onOpen: (s: SessionSummary) => void; sel: Sel }) => {
  const st = s.cli === null ? null : (STATUS[s.cli.status] ?? STATUS['unknown']!);
  return (
    <li class={sel !== undefined ? 'selectable' : ''}>
      <Check sel={sel} />
      <button type="button" class="session" aria-pressed={sel?.checked} onClick={() => (sel !== undefined ? sel.toggle() : onOpen(s))}>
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

const TmuxItem = ({ t, home, now, onOpen, sel }: { t: TmuxSessionInfo; home: string; now: number; onOpen: () => void; sel: Sel }) => {
  const panes = t.windows.reduce((n, w) => n + w.panes, 0);
  const cmds = [...new Set(t.windows.map((w) => w.command))].join(' / ');
  return (
    <li class={sel !== undefined ? 'selectable' : ''}>
      <Check sel={sel} />
      <button type="button" class="session" aria-pressed={sel?.checked} onClick={() => (sel !== undefined ? sel.toggle() : onOpen())}>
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

type Pick = { key: string; target: DeleteTarget; title: string; effect: string; warn: string | null };

/** 削除の確認。対象と、それぞれ何が起きるかを並べる */
const DeleteSheet = ({ picks, busy, onConfirm, onClose }: { picks: Pick[]; busy: boolean; onConfirm: () => void; onClose: () => void }) => (
  <Sheet onClose={onClose}>
    {(close) => (
      <>
        <div class="sheet-head">
          <strong>{picks.length}件を削除しますか</strong>
          <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
        </div>
        <div class="sheet-body">
          <ul class="del-list">
            {picks.map((p) => (
              <li key={p.key}>
                <div class="del-title">{p.title}</div>
                <div class="muted small">{p.effect}</div>
                {p.warn !== null && <div class="ng small">{p.warn}</div>}
              </li>
            ))}
          </ul>
          <div class="row end">
            <button type="button" class="secondary" onClick={close}>やめる</button>
            <button type="button" class="danger" disabled={busy} onClick={onConfirm}>削除する</button>
          </div>
        </div>
      </>
    )}
  </Sheet>
);

type Props = {
  onDelete: (targets: DeleteTarget[]) => void;
  deleting: boolean;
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

export const SessionList = ({ home, sessions, busy, onRefresh, onNew, onOpenRunning, onResume, tmuxSessions, onRefreshTmux, onOpenTmux, onDelete, deleting }: Props) => {
  // 削除は「選択」→ チェック → 確認の3段階 (誤って消さないため)
  const [selecting, setSelecting] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const selOf = (key: string): Sel =>
    selecting
      ? {
          checked: checked.has(key),
          toggle: () =>
            setChecked((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            }),
        }
      : undefined;
  const endSelect = (): void => {
    setSelecting(false);
    setChecked(new Set());
    setConfirming(false);
  };
  // 削除が終わったら選択モードを抜ける
  const [wasDeleting, setWasDeleting] = useState(false);
  useEffect(() => {
    if (wasDeleting && !deleting) endSelect();
    setWasDeleting(deleting);
  }, [deleting]);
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
  const picks: Pick[] = [
    ...running.flatMap((x): Pick[] =>
      checked.has(`cli:${x.sessionId}`)
        ? [
            {
              key: `cli:${x.sessionId}`,
              target: { kind: 'cli', sessionId: x.sessionId },
              title: x.title,
              effect: x.cli?.paneId != null ? 'Claude を終了します（そのペインを閉じます。同じ tmux の他のウィンドウ・ペインは残ります）。会話の記録は残ります' : 'Claude を終了します。会話の記録は残ります',
              warn: x.cli?.status === 'running' ? '処理中です。途中で止まります' : null,
            },
          ]
        : [],
    ),
    ...others.flatMap((t): Pick[] =>
      checked.has(`tmux:${t.name}`)
        ? [
            {
              key: `tmux:${t.name}`,
              target: { kind: 'tmux', session: t.name },
              title: t.name,
              effect: `tmux セッションを終了します（中のプログラムも終了: ${[...new Set(t.windows.map((w) => w.command))].join(', ')}）`,
              warn: t.attachedClients > 0 ? 'PC から接続中です' : null,
            },
          ]
        : [],
    ),
    ...(sessions ?? []).flatMap((x): Pick[] =>
      x.cli === null && checked.has(`past:${x.sessionId}`)
        ? [{ key: `past:${x.sessionId}`, target: { kind: 'past', sessionId: x.sessionId }, title: x.title, effect: '会話の記録をゴミ箱に移します（7日後に完全に削除）', warn: null }]
        : [],
    ),
  ];

  return (
    <div class="page">
      <header class="bar">
        <h1>Claude Mobile</h1>
        <button type="button" class="link sel-toggle" onClick={() => (selecting ? endSelect() : setSelecting(true))}>
          {selecting ? 'キャンセル' : '選択'}
        </button>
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
                <SessionItem key={s.sessionId} s={s} home={home} now={now} onOpen={(x) => onOpenRunning(x.sessionId)} sel={selOf(`cli:${s.sessionId}`)} />
              ))}
            </ul>
          )}
        </section>
        {others.length > 0 && (
          <section class="card">
            <h2>その他の tmux セッション</h2>
            <ul class="sessions">
              {others.map((t) => (
                <TmuxItem key={t.name} t={t} home={home} now={now} onOpen={() => onOpenTmux(t.name)} sel={selOf(`tmux:${t.name}`)} />
              ))}
            </ul>
          </section>
        )}
        <section class="card">
          <h2>過去のセッション</h2>
          <input value={filter} onInput={(e) => setFilter(e.currentTarget.value)} placeholder="絞り込み" />
          <ul class="sessions">
            {past.map((s) => (
              <li key={s.sessionId} class={selecting ? 'selectable' : ''}>
                <Check sel={selOf(`past:${s.sessionId}`)} />
                <button
                  type="button"
                  class="session"
                  aria-pressed={selecting ? checked.has(`past:${s.sessionId}`) : undefined}
                  onClick={() => (selecting ? selOf(`past:${s.sessionId}`)?.toggle() : setConfirm(confirm === s.sessionId ? null : s.sessionId))}
                >
                  <span class="title">{s.title}</span>
                  <span class="meta">{shortPath(s.cwd, home)} · {relTime(s.lastModified, now)}</span>
                </button>
                {!selecting && confirm === s.sessionId && (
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
      {selecting && (
        <div class="sel-bar">
          <span>{picks.length}件を選択</span>
          <button type="button" class="danger" disabled={picks.length === 0 || deleting} onClick={() => setConfirming(true)}>
            削除
          </button>
        </div>
      )}
      {confirming && picks.length > 0 && (
        <DeleteSheet picks={picks} busy={deleting} onConfirm={() => onDelete(picks.map((p) => p.target))} onClose={() => setConfirming(false)} />
      )}
    </div>
  );
};
