import { homedir } from 'node:os';
import type { WebSocket } from 'ws';
import type { ClaudeManager } from './claude.ts';
import type { CliManager } from './cli.ts';
import { isAllowedKey } from './tmux.ts';
import { SELECTABLE_MODES, type CliTarget, type ClientMsg, type CommandInfo, type ModelOption, type SelectableMode, type ServerMsg } from './protocol.ts';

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
export type ConnCtx = { readonly watching: Set<string>; focus: string | null };
export type ListCommands = (cwd: string) => Promise<{ commands: CommandInfo[]; models: ModelOption[] }>;

export const handleClientMsg = async (
  msg: ClientMsg,
  reply: (m: ServerMsg) => void,
  claude: ClaudeManager,
  cli: CliManager,
  ctx: ConnCtx,
  listCommands: ListCommands,
  refreshUsage: () => Promise<void>,
): Promise<void> => {
  switch (msg.type) {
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
