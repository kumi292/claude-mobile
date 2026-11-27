import { useEffect, useReducer, useRef, useState } from 'preact/hooks';
import type { SelectableMode, TmuxPaneInfo } from '../../server/protocol.ts';
import { checkAuth, login, type AuthState } from './api.ts';
import { Chat } from './Chat.tsx';
import { CliChat, PaneOnly } from './CliChat.tsx';
import { SessionList } from './SessionList.tsx';
import { TerminalView } from './Terminal.tsx';
import { readLastPane, saveLastPane } from './lastPane.ts';
import { useSocket, type Send } from './socket.ts';
import { initialStore, reducer, type Store } from './store.ts';

const MODE_KEY = 'cm.mode';
const savePreferredMode = (m: SelectableMode): void => {
  try {
    localStorage.setItem(MODE_KEY, m);
  } catch {
    // ストレージ不可 (プライベートモード等) は既定値で動く
  }
};

const Login = ({ onDone }: { onDone: () => void }) => {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    try {
      (await login(token.trim())) ? onDone() : setError('トークンが違います');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <form class="page login" onSubmit={submit}>
      <h1>Claude Mobile</h1>
      <input type="password" autocomplete="current-password" placeholder="アクセストークン" value={token} onInput={(e) => setToken(e.currentTarget.value)} />
      <div class="row"><button type="submit">ログイン</button></div>
      {error !== null && <p class="ng">{error}</p>}
    </form>
  );
};

const Main = ({ onUnauthorized }: { onUnauthorized: () => void }) => {
  const [store, dispatch] = useReducer(reducer, initialStore);
  const storeRef = useRef<Store>(store);
  storeRef.current = store;

  const send = useSocket(
    dispatch,
    (s) => {
      s({ type: 'sessions.list' });
      s({ type: 'tmux.list' });
    },
    onUnauthorized,
  );

  const request = (make: (clientRef: string) => Parameters<Send>[0], what: string): void => {
    const clientRef = crypto.randomUUID();
    dispatch({ type: 'opening', clientRef });
    if (!send(make(clientRef))) dispatch({ type: 'localError', text: `未接続のため${what}できません` });
  };

  // 表示中の CLI セッションを監視 (再接続時も張り直す)
  const route = store.route;
  const watchKey = route.kind === 'cli' && store.conn === 'open' ? route.sessionId : null;
  useEffect(() => {
    if (watchKey === null) return;
    send({ type: 'cli.watch', sessionId: watchKey });
    return () => void send({ type: 'cli.unwatch', sessionId: watchKey });
  }, [watchKey]);

  // 前面で表示中のセッションをサーバーに伝える (そのセッションの通知を止めるため)
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  useEffect(() => {
    const on = (): void => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  const focusId = route.kind === 'cli' && visible ? route.sessionId : null;
  useEffect(() => {
    if (store.conn === 'open') send({ type: 'client.focus', sessionId: focusId });
  }, [focusId, store.conn]);

  // 通知のタップで開く: 起動時は ?session=、起動済みなら Service Worker からのメッセージ
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const sid = params.get('session');
    if (sid !== null && sid !== '') {
      dispatch({ type: 'route', route: { kind: 'cli', sessionId: sid } });
      history.replaceState(null, '', '/');
    }
    if (!('serviceWorker' in navigator)) return;
    const onMsg = (e: MessageEvent<unknown>): void => {
      const d = e.data;
      if (typeof d === 'object' && d !== null && 'type' in d && d.type === 'open-session' && 'sessionId' in d && typeof d.sessionId === 'string') {
        dispatch({ type: 'route', route: { kind: 'cli', sessionId: d.sessionId } });
      }
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    return () => navigator.serviceWorker.removeEventListener('message', onMsg);
  }, []);

  // 一覧表示中は定期的に更新
  useEffect(() => {
    if (route.kind !== 'list' || store.conn !== 'open') return;
    const t = setInterval(() => send({ type: 'sessions.list' }), 10_000);
    return () => clearInterval(t);
  }, [route.kind, store.conn]);

  /** ペインの選択: Claude のペインならその Claude 画面へ、それ以外はターミナルで開く (選択・拡大) */
  const pickPane =
    (session: string) =>
    (p: TmuxPaneInfo): void => {
      if (p.command === 'claude') {
        // ペインIDで、どの Claude かを特定する (1つの tmux セッションに複数ありうる)
        const st = Object.values(storeRef.current.cli).find((v) => v.state?.paneId === p.paneId)?.state;
        if (st != null) {
          dispatch({ type: 'route', route: { kind: 'cli', sessionId: st.sessionId } });
          return;
        }
      }
      saveLastPane(session, p.paneId);
      dispatch({ type: 'route', route: { kind: 'term', session, pane: p.paneId } });
    };

  const back = (): void => {
    dispatch({ type: 'leave' });
    send({ type: 'sessions.list' });
  };

  // 一覧の起動中情報は、届いている最新の cli.state で上書き
  const sessions =
    store.sessions?.map((x) => {
      const v = store.cli[x.sessionId];
      return v === undefined ? x : { ...x, cli: v.state };
    }) ?? null;

  const toasts = store.errors.length > 0 && (
    <div class="toasts">
      {store.errors.map((e) => (
        <div class="toast" key={e.id} onClick={() => dispatch({ type: 'dismissError', id: e.id })}>
          {e.text}
        </div>
      ))}
    </div>
  );

  const body = (() => {
    switch (route.kind) {
      case 'cli':
        return (
          <CliChat
            sessionId={route.sessionId}
            view={store.cli[route.sessionId]}
            home={store.home}
            connected={store.conn === 'open'}
            screen={store.screen}
            onBack={back}
            onSend={(text) => send({ type: 'cli.input', sessionId: route.sessionId, text })}
            onKeys={(keys) => void send({ type: 'cli.keys', target: { sessionId: route.sessionId }, keys })}
            requestScreen={() => void send({ type: 'cli.screen', target: { sessionId: route.sessionId } })}
            onResume={() => request((clientRef) => ({ type: 'cli.resume', sessionId: route.sessionId, clientRef }), '再開')}
            commands={store.commands[route.sessionId] ?? null}
            models={store.models[route.sessionId] ?? null}
            requestCommands={() => void send({ type: 'cli.commands', sessionId: route.sessionId })}
            onMode={(mode) => void send({ type: 'cli.mode', sessionId: route.sessionId, mode })}
            usage={store.usage}
            onRefreshUsage={() => void send({ type: 'usage.refresh' })}
            subagents={store.subagents}
            taskOutputs={store.taskOutputs}
            requestSubagent={(agentId) => void send({ type: 'cli.subagent', sessionId: route.sessionId, agentId })}
            requestTaskOutput={(taskId) => void send({ type: 'cli.taskOutput', sessionId: route.sessionId, taskId })}
            stopTask={(taskId) => void send({ type: 'cli.stopTask', sessionId: route.sessionId, taskId })}
            expandSuggestion={() => void send({ type: 'cli.expandSuggestion', sessionId: route.sessionId })}
            onOpenShell={() => {
              const tmuxSession = store.cli[route.sessionId]?.state?.tmuxSession ?? null;
              request((clientRef) => ({ type: 'cli.shell', sessionId: route.sessionId, clientRef, preferPane: tmuxSession === null ? null : readLastPane(tmuxSession) }), 'シェルを開く');
            }}
            opening={store.pendingOpen !== null}
            {...(() => {
              const tmuxSession = store.cli[route.sessionId]?.state?.tmuxSession ?? null;
              return {
                siblingClaudes:
                  tmuxSession === null ? 0 : Object.values(store.cli).filter((v) => v.state?.tmuxSession === tmuxSession && v.state.sessionId !== route.sessionId).length,
                panes: tmuxSession !== null && store.tmuxPanes?.session === tmuxSession ? store.tmuxPanes.items : null,
                requestPanes: () => void (tmuxSession !== null && send({ type: 'tmux.panes', session: tmuxSession })),
                onPickPane: tmuxSession === null ? () => undefined : pickPane(tmuxSession),
              };
            })()}
            expandedSuggestion={store.expandedSuggestion?.sessionId === route.sessionId ? store.expandedSuggestion : null}
            respond={(requestId, decision, message, answers) =>
              void send({
                type: 'cli.permission',
                sessionId: route.sessionId,
                requestId,
                decision,
                ...(message !== undefined && message !== '' ? { message } : {}),
                ...(answers !== undefined ? { answers } : {}),
              })
            }
          />
        );
      case 'pane':
        return (
          <PaneOnly
            paneId={route.paneId}
            screen={store.screen}
            onBack={back}
            onKeys={(keys) => void send({ type: 'cli.keys', target: { paneId: route.paneId }, keys })}
            requestScreen={() => void send({ type: 'cli.screen', target: { paneId: route.paneId } })}
          />
        );
      case 'term':
        return (
          <TerminalView
            key={`${route.session}:${route.pane ?? ''}`}
            shellHistory={store.shellHistory}
            claudes={Object.values(store.cli)
              .flatMap((v) => (v.state !== null && v.state.tmuxSession === route.session ? [v.state] : []))
              .map((st) => ({ sessionId: st.sessionId, running: st.status === 'running' }))}
            onOpenClaude={(sessionId) => dispatch({ type: 'route', route: { kind: 'cli', sessionId } })}
            session={route.session}
            pane={route.pane}
            panes={store.tmuxPanes?.session === route.session ? store.tmuxPanes.items : null}
            requestPanes={() => void send({ type: 'tmux.panes', session: route.session })}
            onPickPane={pickPane(route.session)}
            cwd={store.tmuxSessions?.find((t) => t.name === route.session)?.cwd ?? null}
            home={store.home}
            connected={store.conn === 'open'}
            send={send}
            onBack={() => {
              back();
              send({ type: 'tmux.list' });
            }}
          />
        );
      case 'sdk': {
        // Phase 2 の SDK 方式 (現在は一覧から開けない。残置)
        const liveId = store.current;
        const view = liveId === null ? undefined : store.lives[liveId];
        if (liveId === null || view === undefined) return null;
        return (
          <Chat
            view={view}
            home={store.home}
            connected={store.conn === 'open'}
            onBack={back}
            onSend={(text) => send({ type: 'live.input', liveId, text })}
            onInterrupt={() => void send({ type: 'live.interrupt', liveId })}
            onMode={(mode) => {
              savePreferredMode(mode);
              send({ type: 'live.mode', liveId, mode });
            }}
            onClose={() => {
              send({ type: 'live.close', liveId });
              back();
            }}
            respond={(requestId, decision, message, answers) =>
              void send({
                type: 'permission.respond',
                liveId,
                requestId,
                decision,
                ...(message !== undefined && message !== '' ? { message } : {}),
                ...(answers !== undefined ? { answers } : {}),
              })
            }
          />
        );
      }
      case 'list':
        return (
          <SessionList
            home={store.home}
            sessions={sessions}
            busy={store.pendingOpen !== null}
            onRefresh={() => void send({ type: 'sessions.list' })}
            onNew={(cwd) => request((clientRef) => ({ type: 'cli.new', cwd, clientRef }), '起動')}
            onOpenRunning={(sessionId) => dispatch({ type: 'route', route: { kind: 'cli', sessionId } })}
            onResume={(sessionId) => request((clientRef) => ({ type: 'cli.resume', sessionId, clientRef }), '再開')}
            tmuxSessions={store.tmuxSessions}
            deleting={store.deleting !== null}
            onDelete={(targets) => {
              const clientRef = crypto.randomUUID();
              dispatch({ type: 'deleting', clientRef });
              if (!send({ type: 'delete.run', targets, clientRef })) {
                dispatch({ type: 'deleting', clientRef: null });
                dispatch({ type: 'localError', text: '未接続のため削除できません' });
              }
            }}
            onRefreshTmux={() => void send({ type: 'tmux.list' })}
            onOpenTmux={(session) => dispatch({ type: 'route', route: { kind: 'term', session, pane: null } })}
          />
        );
    }
  })();

  return (
    <>
      {toasts}
      {body}
    </>
  );
};

export const App = () => {
  const [auth, setAuth] = useState<AuthState>('checking');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    checkAuth().then(setAuth, (err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);
  if (error !== null) return <p class="ng">{error}</p>;
  if (auth === 'checking') return <p class="muted">確認中…</p>;
  return auth === 'in' ? <Main onUnauthorized={() => setAuth('out')} /> : <Login onDone={() => setAuth('in')} />;
};
