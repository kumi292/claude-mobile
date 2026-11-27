import type { CliState, CliTarget, CommandInfo, ModelOption, PlanUsage, LiveState, ServerMsg, SessionSummary, TmuxPaneInfo, TmuxSessionInfo, UiMessage } from '../../server/protocol.ts';

export type Conn = 'connecting' | 'open' | 'closed';

export type LiveView = {
  state: LiveState;
  messages: UiMessage[];
  delta: string;
  notices: { id: number; text: string; ok: boolean | null }[];
};

export type CliView = {
  state: CliState | null; // null = 終了済み
  messages: UiMessage[];
  loaded: boolean; // 履歴の初回読み込み済み
};

export type Screen = { target: CliTarget; text: string; width: number; at: number };

/** 表示中の画面 */
export type Route = { kind: 'list' } | { kind: 'cli'; sessionId: string } | { kind: 'pane'; paneId: string } | { kind: 'sdk' } | { kind: 'term'; session: string; pane: string | null };


export type Store = {
  route: Route;
  cli: Record<string, CliView>;
  commands: Record<string, CommandInfo[]>;
  models: Record<string, ModelOption[]>;
  usage: PlanUsage | null;
  subagents: Record<string, UiMessage[]>; // `${sessionId}:${agentId}`
  taskOutputs: Record<string, { text: string; truncated: boolean }>; // `${sessionId}:${taskId}`
  screen: Screen | null;
  // 省略された「次の指示の案」の全文 (届いたら入力欄に入れる)
  expandedSuggestion: { sessionId: string; text: string; at: number } | null;
  conn: Conn;
  home: string;
  sessions: SessionSummary[] | null;
  tmuxSessions: TmuxSessionInfo[] | null;
  shellHistory: { prefix: string; items: string[] } | null;
  tmuxPanes: { session: string; items: TmuxPaneInfo[] } | null;
  deleting: string | null; // 応答待ちの delete.run の clientRef
  lives: Record<string, LiveView>;
  current: string | null; // 表示中の liveId
  pendingOpen: string | null; // 応答待ちの live.open の clientRef
  errors: { id: number; text: string }[];
};

export type Action =
  | { type: 'conn'; conn: Conn }
  | { type: 'server'; msg: ServerMsg }
  | { type: 'opening'; clientRef: string }
  | { type: 'leave' }
  | { type: 'route'; route: Route }
  | { type: 'dismissError'; id: number }
  | { type: 'localError'; text: string }
  | { type: 'deleting'; clientRef: string | null };

export const initialStore: Store = {
  route: { kind: 'list' },
  cli: {},
  commands: {},
  models: {},
  usage: null,
  subagents: {},
  taskOutputs: {},
  screen: null,
  expandedSuggestion: null,
  conn: 'connecting',
  home: '',
  sessions: null,
  tmuxSessions: null,
  shellHistory: null,
  tmuxPanes: null,
  deleting: null,
  lives: {},
  current: null,
  pendingOpen: null,
  errors: [],
};

let seq = 0;
const nextId = (): number => ++seq;

const emptyView = (state: LiveState): LiveView => ({ state, messages: [], delta: '', notices: [] });

const updateLive = (s: Store, liveId: string, f: (v: LiveView) => LiveView): Store => {
  const v = s.lives[liveId];
  return v === undefined ? s : { ...s, lives: { ...s.lives, [liveId]: f(v) } };
};

const mergeMessages = (prev: UiMessage[], next: UiMessage[]): UiMessage[] => {
  const known = new Set(prev.map((m) => m.uuid));
  const fresh = next.filter((m) => !known.has(m.uuid));
  return fresh.length === 0 ? prev : [...prev, ...fresh];
};

const emptyCli = (state: CliState | null): CliView => ({ state, messages: [], loaded: false });

const updateCli = (s: Store, sessionId: string, f: (v: CliView) => CliView): Store => ({
  ...s,
  cli: { ...s.cli, [sessionId]: f(s.cli[sessionId] ?? emptyCli(null)) },
});

const onServer = (s: Store, msg: ServerMsg): Store => {
  switch (msg.type) {
    case 'cli.state': {
      const next = updateCli(s, msg.cli.sessionId, (v) => ({ ...v, state: msg.cli }));
      // 起動直後(ペイン表示中)にセッションが登録されたら会話画面へ切り替える
      return s.route.kind === 'pane' && msg.cli.paneId === s.route.paneId ? { ...next, route: { kind: 'cli', sessionId: msg.cli.sessionId } } : next;
    }
    case 'usage':
      return { ...s, usage: msg.usage };
    case 'cli.subagent':
      return { ...s, subagents: { ...s.subagents, [`${msg.sessionId}:${msg.agentId}`]: msg.messages } };
    case 'cli.taskOutput':
      return { ...s, taskOutputs: { ...s.taskOutputs, [`${msg.sessionId}:${msg.taskId}`]: { text: msg.text, truncated: msg.truncated } } };
    case 'cli.commands':
      return { ...s, commands: { ...s.commands, [msg.sessionId]: msg.items }, models: { ...s.models, [msg.sessionId]: msg.models } };
    case 'shell.history':
      return { ...s, shellHistory: { prefix: msg.prefix, items: msg.items } };
    case 'cli.shellReady':
      return msg.clientRef === s.pendingOpen ? { ...s, pendingOpen: null, route: { kind: 'term', session: msg.session, pane: msg.pane } } : s;
    case 'tmux.panes':
      return { ...s, tmuxPanes: { session: msg.session, items: msg.items } };
    case 'delete.done': {
      const failed = msg.results.filter((r) => !r.ok);
      const label = (t: (typeof msg.results)[number]['target']): string => (t.kind === 'tmux' ? t.session : t.sessionId.slice(0, 8));
      return {
        ...s,
        deleting: s.deleting === msg.clientRef ? null : s.deleting,
        errors: [...s.errors, ...failed.map((r) => ({ id: nextId(), text: `削除できませんでした (${label(r.target)}): ${r.error ?? ''}` }))],
      };
    }
    case 'tmux.sessions':
      return { ...s, tmuxSessions: msg.items };
    case 'term.data':
    case 'term.exit':
    case 'term.history':
    case 'term.complete':
      return s; // socket.ts で端末に直接渡す
    case 'cli.suggestionText':
      return { ...s, expandedSuggestion: { sessionId: msg.sessionId, text: msg.text, at: Date.now() } };
    case 'cli.ended':
      return updateCli(s, msg.sessionId, (v) => ({ ...v, state: null }));
    case 'cli.messages':
      return updateCli(s, msg.sessionId, (v) => ({
        ...v,
        loaded: true,
        messages: msg.reset ? msg.messages : mergeMessages(v.messages, msg.messages),
      }));
    case 'cli.screen':
      return { ...s, screen: { target: msg.target, text: msg.text, width: msg.width, at: Date.now() } };
    case 'cli.created':
      if (msg.clientRef !== s.pendingOpen) return s;
      return {
        ...s,
        pendingOpen: null,
        route: msg.sessionId !== null ? { kind: 'cli', sessionId: msg.sessionId } : { kind: 'pane', paneId: msg.paneId },
      };
    case 'hello':
      return { ...s, home: msg.home };
    case 'pong':
      return s;
    case 'error':
      return { ...s, pendingOpen: null, deleting: null, errors: [...s.errors, { id: nextId(), text: msg.message }] };
    case 'sessions':
      return { ...s, sessions: msg.items };
    case 'live.opened':
      return msg.clientRef === s.pendingOpen ? { ...s, current: msg.liveId, pendingOpen: null, route: { kind: 'sdk' } } : s;
    case 'live.state': {
      const { live } = msg;
      if (live.state === 'closed') {
        const { [live.liveId]: _gone, ...rest } = s.lives;
        return { ...s, lives: rest, current: s.current === live.liveId ? null : s.current };
      }
      const v = s.lives[live.liveId];
      return { ...s, lives: { ...s.lives, [live.liveId]: v === undefined ? emptyView(live) : { ...v, state: live } } };
    }
    case 'live.messages':
      return updateLive(s, msg.liveId, (v) => ({
        ...v,
        messages: msg.reset ? msg.messages : mergeMessages(v.messages, msg.messages),
        delta: msg.messages.some((m) => m.role === 'assistant') ? '' : v.delta,
      }));
    case 'live.delta':
      return updateLive(s, msg.liveId, (v) => ({ ...v, delta: v.delta + msg.text }));
    case 'live.result':
      return updateLive(s, msg.liveId, (v) => ({
        ...v,
        delta: '',
        notices: [...v.notices, { id: nextId(), text: msg.ok ? `完了 (${msg.detail})` : `終了: ${msg.detail}`, ok: msg.ok }],
      }));
    case 'live.notice':
      return updateLive(s, msg.liveId, (v) => ({ ...v, notices: [...v.notices, { id: nextId(), text: msg.text, ok: null }] }));
  }
};

export const reducer = (s: Store, a: Action): Store => {
  switch (a.type) {
    case 'conn':
      return { ...s, conn: a.conn };
    case 'server':
      return onServer(s, a.msg);
    case 'opening':
      return { ...s, pendingOpen: a.clientRef };
    case 'leave':
      return { ...s, current: null, route: { kind: 'list' }, screen: null };
    case 'route':
      return { ...s, route: a.route, screen: null };
    case 'dismissError':
      return { ...s, errors: s.errors.filter((e) => e.id !== a.id) };
    case 'deleting':
      return { ...s, deleting: a.clientRef };
    case 'localError':
      return { ...s, errors: [...s.errors, { id: nextId(), text: a.text }] };
  }
};
