import { homedir } from 'node:os';
import type { WebSocket } from 'ws';
import type { ClaudeManager } from './claude.ts';
import type { CliManager } from './cli.ts';
import { isAllowedKey } from './tmux.ts';
import { listSessionPanes, listTmuxSessions, type TermManager } from './term.ts';
import { searchHistory } from './history.ts';
import { removeTargets } from './remove.ts';
import { SELECTABLE_MODES, type CliTarget, type ClientMsg, type DeleteTarget, type CommandInfo, type ModelOption, type SelectableMode, type ServerMsg } from './protocol.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const reqStr = (o: Record<string, unknown>, k: string): string => {
  const v = o[k];
  if (typeof v !== 'string' || v === '') throw new Error(`${k} が不正です`);
  return v;
};
/** タスクID・エージェントID (英数字のみ) */
const reqId = (o: Record<string, unknown>, k: string): string => {
  const v = reqStr(o, k);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new Error(`${k} が不正です`);
  return v;
};
const reqNum = (o: Record<string, unknown>, k: string): number => {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${k} が不正です`);
  return v;
};
const optStr = (o: Record<string, unknown>, k: string): string | null => {
  const v = o[k];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new Error(`${k} が不正です`);
  return v;
};

const parseTarget = (v: unknown): CliTarget => {
  if (!isRecord(v)) throw new Error('target が不正です');
  if (typeof v['sessionId'] === 'string' && v['sessionId'] !== '') return { sessionId: v['sessionId'] };
  if (typeof v['paneId'] === 'string' && /^%\d+$/.test(v['paneId'])) return { paneId: v['paneId'] };
  throw new Error('target が不正です');
};

const parseMode = (mode: string | null): SelectableMode | null => {
  if (mode === null) return null;
  if (!(SELECTABLE_MODES as readonly string[]).includes(mode)) throw new Error(`選択できないモードです: ${mode}`);
  return mode as SelectableMode;
};

export const parseClientMsg = (raw: string): ClientMsg => {
  const o: unknown = JSON.parse(raw);
  if (!isRecord(o)) throw new Error('メッセージがオブジェクトではありません');
  switch (o['type']) {
    case 'ping':
    case 'sessions.list':
    case 'usage.refresh':
      return { type: o['type'] };
    case 'client.focus':
      return { type: 'client.focus', sessionId: optStr(o, 'sessionId') };
    case 'tmux.list':
      return { type: 'tmux.list' };
    case 'delete.run': {
      const raw = o['targets'];
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) throw new Error('targets が不正です');
      const targets = raw.map((t): DeleteTarget => {
        if (!isRecord(t)) throw new Error('target が不正です');
        if (t['kind'] === 'tmux') return { kind: 'tmux', session: reqStr(t, 'session') };
        if (t['kind'] === 'cli' || t['kind'] === 'past') return { kind: t['kind'], sessionId: reqStr(t, 'sessionId') };
        throw new Error('target の種類が不正です');
      });
      return { type: 'delete.run', targets, clientRef: reqStr(o, 'clientRef') };
    }
    case 'shell.history': {
      const prefix = o['prefix'];
      if (typeof prefix !== 'string' || prefix.length > 1000) throw new Error('prefix が不正です');
      return { type: 'shell.history', prefix };
    }
    case 'term.open': {
      const pane = optStr(o, 'pane');
      if (pane !== null && !/^%\d+$/.test(pane)) throw new Error('pane が不正です');
      return { type: 'term.open', termId: reqId(o, 'termId'), session: reqStr(o, 'session'), pane, cols: reqNum(o, 'cols'), rows: reqNum(o, 'rows') };
    }
    case 'tmux.panes':
      return { type: 'tmux.panes', session: reqStr(o, 'session') };
    case 'term.input': {
      const data = o['data'];
      if (typeof data !== 'string' || data.length > 64 * 1024) throw new Error('data が不正です');
      return { type: 'term.input', termId: reqId(o, 'termId'), data };
    }
    case 'term.resize':
      return { type: 'term.resize', termId: reqId(o, 'termId'), cols: reqNum(o, 'cols'), rows: reqNum(o, 'rows') };
    case 'term.close':
    case 'term.history':
      return { type: o['type'], termId: reqId(o, 'termId') };
    case 'term.complete': {
      const line = o['line'];
      if (typeof line !== 'string' || line.length > 4000 || line.includes('\n')) throw new Error('line が不正です');
      return { type: 'term.complete', termId: reqId(o, 'termId'), line };
    }
    case 'live.open':
      return { type: 'live.open', sessionId: optStr(o, 'sessionId'), cwd: optStr(o, 'cwd'), mode: parseMode(optStr(o, 'mode')), clientRef: reqStr(o, 'clientRef') };
    case 'live.takeover':
      return {
        type: 'live.takeover',
        sessionId: reqStr(o, 'sessionId'),
        force: o['force'] === true,
        mode: parseMode(optStr(o, 'mode')),
        clientRef: reqStr(o, 'clientRef'),
      };
    case 'live.input':
      return { type: 'live.input', liveId: reqStr(o, 'liveId'), text: reqStr(o, 'text') };
    case 'live.interrupt':
    case 'live.close':
      return { type: o['type'], liveId: reqStr(o, 'liveId') };
    case 'live.mode': {
      const mode = parseMode(reqStr(o, 'mode'));
      if (mode === null) throw new Error('mode が不正です');
      return { type: 'live.mode', liveId: reqStr(o, 'liveId'), mode };
    }
    case 'cli.watch':
    case 'cli.unwatch':
    case 'cli.commands':
    case 'cli.expandSuggestion':
      return { type: o['type'], sessionId: reqStr(o, 'sessionId') };
    case 'cli.subagent':
      return { type: 'cli.subagent', sessionId: reqStr(o, 'sessionId'), agentId: reqId(o, 'agentId') };
    case 'cli.taskOutput':
    case 'cli.stopTask':
      return { type: o['type'], sessionId: reqStr(o, 'sessionId'), taskId: reqId(o, 'taskId') };
    case 'cli.screen':
      return { type: 'cli.screen', target: parseTarget(o['target']) };
    case 'cli.input': {
      const text = o['text'];
      if (typeof text !== 'string' || text.trim() === '') throw new Error('text が空です');
      return { type: 'cli.input', sessionId: reqStr(o, 'sessionId'), text };
    }
    case 'cli.keys': {
      const keys = o['keys'];
      if (!Array.isArray(keys) || keys.length === 0 || keys.length > 20 || !keys.every((k) => typeof k === 'string' && isAllowedKey(k))) {
        throw new Error('keys が不正です');
      }
      return { type: 'cli.keys', target: parseTarget(o['target']), keys: keys as string[] };
    }
    case 'cli.mode': {
      const mode = parseMode(reqStr(o, 'mode'));
      if (mode === null) throw new Error('mode が不正です');
      return { type: 'cli.mode', sessionId: reqStr(o, 'sessionId'), mode };
    }
    case 'cli.new':
      return { type: 'cli.new', cwd: reqStr(o, 'cwd'), clientRef: reqStr(o, 'clientRef') };
    case 'cli.shell':
    {
      const prefer = optStr(o, 'preferPane');
      if (prefer !== null && !/^%\d+$/.test(prefer)) throw new Error('preferPane が不正です');
      return { type: 'cli.shell', sessionId: reqStr(o, 'sessionId'), clientRef: reqStr(o, 'clientRef'), preferPane: prefer };
    }
    case 'cli.resume':
      return { type: 'cli.resume', sessionId: reqStr(o, 'sessionId'), clientRef: reqStr(o, 'clientRef') };
    case 'cli.permission':
    case 'permission.respond': {
      const decision = reqStr(o, 'decision');
      if (decision !== 'allow' && decision !== 'allowAlways' && decision !== 'deny') throw new Error('decision が不正です');
      const answers = o['answers'];
      if (answers !== undefined && !(isRecord(answers) && Object.values(answers).every((v) => typeof v === 'string'))) {
        throw new Error('answers が不正です');
      }
      const common = {
        requestId: reqStr(o, 'requestId'),
        decision,
        ...(optStr(o, 'message') !== null ? { message: optStr(o, 'message') ?? '' } : {}),
        ...(answers !== undefined ? { answers: answers as Record<string, string> } : {}),
      } as const;
      return o['type'] === 'cli.permission'
        ? { type: 'cli.permission', sessionId: reqStr(o, 'sessionId'), ...common }
        : { type: 'permission.respond', liveId: reqStr(o, 'liveId'), ...common };
    }
    default:
      throw new Error(`未知のメッセージ種別: ${String(o['type'])}`);
  }
};

export const createHub = () => {
  const sockets = new Set<WebSocket>();
  const send = (s: WebSocket, msg: ServerMsg): void => {
    if (s.readyState === s.OPEN) s.send(JSON.stringify(msg));
  };
  return {
    add: (s: WebSocket) => sockets.add(s),
    size: (): number => sockets.size,
    remove: (s: WebSocket) => sockets.delete(s),
    send,
    broadcast: (msg: ServerMsg) => sockets.forEach((s) => send(s, msg)),
  };
};

/** 接続ごとの状態 (切断時に監視を解除するため) */
export type ConnCtx = { readonly watching: Set<string>; readonly terms: Set<string>; focus: string | null };
export type ListCommands = (cwd: string) => Promise<{ commands: CommandInfo[]; models: ModelOption[] }>;

export const handleClientMsg = async (
  msg: ClientMsg,
  reply: (m: ServerMsg) => void,
  claude: ClaudeManager,
  cli: CliManager,
  ctx: ConnCtx,
  listCommands: ListCommands,
  refreshUsage: () => Promise<void>,
  term: TermManager,
): Promise<void> => {
  switch (msg.type) {
    case 'cli.shell': {
      const st = cli.get(msg.sessionId);
      if (st === null) throw new Error('このセッションは起動していません');
      if (st.tmuxSession === null) throw new Error('tmux 外で起動したセッションのため、シェルを開けません');
      const pane = await term.pickShellPane(st.tmuxSession, st.cwd ?? homedir(), msg.preferPane);
      return reply({ type: 'cli.shellReady', clientRef: msg.clientRef, sessionId: msg.sessionId, session: st.tmuxSession, pane });
    }
    case 'tmux.panes': {
      return reply({ type: 'tmux.panes', session: msg.session, items: await listSessionPanes(msg.session) });
    }
    case 'shell.history':
      return reply({ type: 'shell.history', prefix: msg.prefix, items: await searchHistory(msg.prefix) });
    case 'delete.run': {
      const results = await removeTargets(msg.targets, {
        running: (sid) => {
          const st = cli.get(sid);
          return st === null ? null : { pid: st.pid, paneId: st.paneId };
        },
      });
      await cli.refresh();
      reply({ type: 'delete.done', clientRef: msg.clientRef, results });
      reply({ type: 'sessions', items: await claude.list(cli.states()) });
      return reply({ type: 'tmux.sessions', items: await listTmuxSessions() });
    }
    case 'tmux.list':
      return reply({ type: 'tmux.sessions', items: await listTmuxSessions() });
    case 'term.open':
      ctx.terms.add(msg.termId);
      try {
        await term.open({
          id: msg.termId,
          session: msg.session,
          pane: msg.pane,
          cols: msg.cols,
          rows: msg.rows,
          onData: (data) => reply({ type: 'term.data', termId: msg.termId, data }),
          onExit: (message) => {
            ctx.terms.delete(msg.termId);
            reply({ type: 'term.exit', termId: msg.termId, message });
          },
        });
      } catch (e) {
        ctx.terms.delete(msg.termId);
        reply({ type: 'term.exit', termId: msg.termId, message: e instanceof Error ? e.message : String(e) });
      }
      return;
    case 'term.input':
      return term.input(msg.termId, msg.data);
    case 'term.resize':
      return term.resize(msg.termId, msg.cols, msg.rows);
    case 'term.close':
      ctx.terms.delete(msg.termId);
      return term.close(msg.termId);
    case 'term.complete':
      return reply({ type: 'term.complete', termId: msg.termId, line: msg.line, items: await term.complete(msg.termId, msg.line) });
    case 'term.history':
      return reply({ type: 'term.history', termId: msg.termId, text: await term.history(msg.termId) });
    case 'client.focus':
      ctx.focus = msg.sessionId;
      return;
    case 'usage.refresh':
      return refreshUsage();
    case 'ping':
      return reply({ type: 'pong', serverTime: Date.now() });
    case 'sessions.list':
      await cli.refresh();
      return reply({ type: 'sessions', items: await claude.list(cli.states()) });
    case 'cli.watch':
      if (!ctx.watching.has(msg.sessionId)) {
        ctx.watching.add(msg.sessionId);
        return cli.watch(msg.sessionId);
      }
      return cli.watch(msg.sessionId).then(() => cli.unwatch(msg.sessionId)); // 再同期のみ
    case 'cli.commands': {
      const st = cli.get(msg.sessionId);
      if (st?.cwd == null) throw new Error('セッションの作業ディレクトリが不明です');
      const meta = await listCommands(st.cwd);
      return reply({ type: 'cli.commands', sessionId: msg.sessionId, items: meta.commands, models: meta.models });
    }
    case 'cli.expandSuggestion':
      return reply({ type: 'cli.suggestionText', sessionId: msg.sessionId, text: await cli.expandSuggestion(msg.sessionId) });
    case 'cli.mode':
      return cli.setMode(msg.sessionId, msg.mode);
    case 'cli.subagent':
      return reply({ type: 'cli.subagent', sessionId: msg.sessionId, agentId: msg.agentId, messages: await cli.subagent(msg.sessionId, msg.agentId) });
    case 'cli.taskOutput': {
      const out = await cli.taskOutput(msg.sessionId, msg.taskId);
      return reply({ type: 'cli.taskOutput', sessionId: msg.sessionId, taskId: msg.taskId, ...out });
    }
    case 'cli.stopTask':
      return cli.stopTask(msg.sessionId, msg.taskId);
    case 'cli.unwatch':
      if (ctx.watching.delete(msg.sessionId)) cli.unwatch(msg.sessionId);
      return;
    case 'cli.input':
      return cli.input(msg.sessionId, msg.text);
    case 'cli.keys':
      return cli.keys(msg.target, msg.keys.filter(isAllowedKey));
    case 'cli.screen': {
      const { text, width } = await cli.screen(msg.target);
      return reply({ type: 'cli.screen', target: msg.target, text, width });
    }
    case 'cli.new': {
      const r = await cli.newSession(msg.cwd);
      return reply({ type: 'cli.created', clientRef: msg.clientRef, ...r });
    }
    case 'cli.resume': {
      const r = await cli.resume(msg.sessionId);
      return reply({ type: 'cli.created', clientRef: msg.clientRef, ...r });
    }
    case 'cli.permission':
      return cli.respond(msg.sessionId, msg.requestId, msg.decision, msg.message, msg.answers);
    case 'live.open':
      return reply({ type: 'live.opened', liveId: await claude.open(msg.sessionId, msg.cwd, msg.mode), clientRef: msg.clientRef });
    case 'live.takeover':
      return reply({ type: 'live.opened', liveId: await claude.takeover(msg.sessionId, msg.force, msg.mode), clientRef: msg.clientRef });
    case 'live.input':
      return claude.send(msg.liveId, msg.text);
    case 'live.interrupt':
      return claude.interrupt(msg.liveId);
    case 'live.close':
      return claude.close(msg.liveId);
    case 'live.mode':
      return claude.setMode(msg.liveId, msg.mode);
    case 'permission.respond':
      return claude.respond(msg.liveId, msg.requestId, msg.decision, msg.message, msg.answers);
  }
};

export const helloMsg = (): ServerMsg => ({ type: 'hello', serverTime: Date.now(), home: homedir() });
