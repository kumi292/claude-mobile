import { lastActivities } from './last-activity.ts';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  getSessionInfo,
  getSessionMessages,
  listSessions,
  query,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { normalizeMessage } from './normalize.ts';
import { createPushQueue, type PushQueue } from './push-queue.ts';
import type { CliState, LiveState, PermissionRequest, SelectableMode, ServerMsg, SessionSummary, UiMessage } from './protocol.ts';
import { scanRunning } from './running.ts';

const HISTORY_LIMIT = 300;
const IDLE_CLOSE_MS = 60 * 60 * 1000;

type Pending = PermissionRequest & {
  suggestions: PermissionUpdate[] | undefined;
  settle: (r: PermissionResult) => void;
};

type Live = {
  readonly liveId: string;
  readonly cwd: string;
  readonly query: Query;
  readonly input: PushQueue<SDKUserMessage>;
  readonly pending: Map<string, Pending>;
  sessionId: string | null;
  state: LiveState['state'];
  mode: string | null;
  model: string | null;
  lastActivity: number;
};

export type ClaudeManagerDeps = {
  readonly claudePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly broadcast: (msg: ServerMsg) => void;
  readonly log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };
};

export const expandHome = (p: string): string => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

const toLiveState = (l: Live): LiveState => ({
  liveId: l.liveId,
  sessionId: l.sessionId,
  cwd: l.cwd,
  state: l.state,
  mode: l.mode,
  model: l.model,
  pending: [...l.pending.values()].map(({ requestId, toolName, input, canAlwaysAllow }) => ({ requestId, toolName, input, canAlwaysAllow })),
});

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const createClaudeManager = (deps: ClaudeManagerDeps) => {
  const lives = new Map<string, Live>();

  const emitState = (l: Live): void => deps.broadcast({ type: 'live.state', live: toLiveState(l) });
  const touch = (l: Live): void => {
    l.lastActivity = Date.now();
  };

  const loadHistory = async (sessionId: string, cwd: string): Promise<UiMessage[]> => {
    const msgs = await getSessionMessages(sessionId, { dir: cwd });
    return msgs
      .filter((m) => m.parent_tool_use_id === null && m.type !== 'system')
      .map((m) => normalizeMessage(m.uuid, m.type === 'assistant' ? 'assistant' : 'user', m.message))
      .filter((m): m is UiMessage => m !== null)
      .slice(-HISTORY_LIMIT);
  };

  const sendHistory = async (l: Live): Promise<void> => {
    if (l.sessionId === null) {
      deps.broadcast({ type: 'live.messages', liveId: l.liveId, messages: [], reset: true });
      return;
    }
    const messages = await loadHistory(l.sessionId, l.cwd);
    deps.broadcast({ type: 'live.messages', liveId: l.liveId, messages, reset: true });
  };

  const handleSdkMessage = (l: Live, m: SDKMessage): void => {
    touch(l);
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          l.sessionId = m.session_id;
          l.mode = m.permissionMode;
          l.model = m.model;
          emitState(l);
        } else if (m.subtype === 'compact_boundary') {
          deps.broadcast({ type: 'live.notice', liveId: l.liveId, text: '会話を圧縮しました' });
        } else if (m.subtype === 'api_retry') {
          deps.broadcast({ type: 'live.notice', liveId: l.liveId, text: 'APIエラーのため再試行中…' });
        }
        return;
      case 'stream_event': {
        if (m.parent_tool_use_id !== null) return;
        const ev = m.event;
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          deps.broadcast({ type: 'live.delta', liveId: l.liveId, text: ev.delta.text });
        }
        return;
      }
      case 'assistant':
      case 'user': {
        if (m.parent_tool_use_id !== null) return; // サブエージェント内部は表示しない
        const ui = normalizeMessage(m.uuid ?? randomUUID(), m.type, m.message);
        if (ui !== null) deps.broadcast({ type: 'live.messages', liveId: l.liveId, messages: [ui], reset: false });
        return;
      }
      case 'result': {
        l.state = 'idle';
        const secs = (m.duration_ms / 1000).toFixed(1);
        deps.broadcast(
          m.subtype === 'success'
            ? { type: 'live.result', liveId: l.liveId, ok: true, detail: `${secs}s` }
            : { type: 'live.result', liveId: l.liveId, ok: false, detail: `${m.subtype} (${secs}s)` },
        );
        emitState(l);
        return;
      }
      default:
        return;
    }
  };

  const runLoop = async (l: Live): Promise<void> => {
    try {
      for await (const m of l.query) handleSdkMessage(l, m);
    } catch (e) {
      deps.log.error({ liveId: l.liveId, err: errMsg(e) }, 'claude query failed');
      deps.broadcast({ type: 'error', liveId: l.liveId, message: `Claudeプロセスが異常終了: ${errMsg(e)}` });
    } finally {
      l.state = 'closed';
      l.pending.forEach((p) => p.settle({ behavior: 'deny', message: 'session closed' }));
      l.pending.clear();
      lives.delete(l.liveId);
      emitState(l);
    }
  };

  const resolveCwd = async (sessionId: string | null, cwd: string | null): Promise<string> => {
    if (sessionId !== null) {
      const info = await getSessionInfo(sessionId);
      if (info === undefined) throw new Error(`セッションが見つかりません: ${sessionId}`);
      if (info.cwd === undefined) throw new Error('セッションの作業ディレクトリが不明です');
      return info.cwd;
    }
    const dir = resolve(homedir(), expandHome(cwd ?? '~')); // 相対パスはホーム基準
    const st = await stat(dir).catch(() => null);
    if (st === null || !st.isDirectory()) throw new Error(`ディレクトリが存在しません: ${dir}`);
    return dir;
  };

  const open = async (sessionId: string | null, cwdInput: string | null, mode: SelectableMode | null): Promise<string> => {
    const existing = sessionId === null ? undefined : [...lives.values()].find((l) => l.sessionId === sessionId);
    if (existing !== undefined) {
      emitState(existing);
      await sendHistory(existing);
      return existing.liveId;
    }
    const cwd = await resolveCwd(sessionId, cwdInput);
    const liveId = randomUUID();
    const input = createPushQueue<SDKUserMessage>();
    const pending = new Map<string, Pending>();

    const canUseTool = (
      toolName: string,
      toolInput: Record<string, unknown>,
      opts: { signal: AbortSignal; suggestions?: PermissionUpdate[] },
    ): Promise<PermissionResult> =>
      new Promise((settle) => {
        const requestId = randomUUID();
        const req: Pending = {
          requestId,
          toolName,
          input: toolInput,
          canAlwaysAllow: (opts.suggestions?.length ?? 0) > 0,
          suggestions: opts.suggestions,
          settle: (r) => {
            pending.delete(requestId);
            settle(r);
            const l = lives.get(liveId);
            if (l !== undefined) emitState(l);
          },
        };
        pending.set(requestId, req);
        opts.signal.addEventListener('abort', () => req.settle({ behavior: 'deny', message: 'aborted' }), { once: true });
        const l = lives.get(liveId);
        if (l !== undefined) emitState(l);
      });

    const q = query({
      prompt: input,
      options: {
        cwd,
        ...(sessionId !== null ? { resume: sessionId } : {}),
        // 未指定なら CLI と同じく settings の defaultMode に従う
        ...(mode !== null ? { permissionMode: mode } : {}),
        pathToClaudeCodeExecutable: deps.claudePath,
        env: { ...deps.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'claude-mobile/0.1' },
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
        includePartialMessages: true,
        canUseTool,
        stderr: (data) => deps.log.warn({ liveId, stderr: data.trimEnd() }, 'claude stderr'),
      },
    });
    const l: Live = { liveId, cwd, query: q, input, pending, sessionId, state: 'idle', mode, model: null, lastActivity: Date.now() };
    lives.set(liveId, l);
    void runLoop(l);
    deps.log.info({ liveId, sessionId, cwd }, 'live session opened');
    emitState(l);
    await sendHistory(l);
    return liveId;
  };

  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** SSH上のCLIを終了させてからこのサーバーで再開する (履歴の分岐を防ぐ) */
  const takeover = async (sessionId: string, force: boolean, mode: SelectableMode | null): Promise<string> => {
    const r = (await scanRunning((m) => deps.log.warn({}, m))).find((x) => x.sessionId === sessionId);
    if (r !== undefined) {
      if (r.status !== 'idle' && !force) {
        throw new Error(`CLI側が処理中です (status: ${r.status})。中断して引き継ぐか、完了を待ってください`);
      }
      deps.log.info({ sessionId, pid: r.pid, status: r.status }, 'terminating CLI for takeover');
      process.kill(r.pid, 'SIGTERM');
      const deadline = Date.now() + 10_000;
      while (isAlive(r.pid)) {
        if (Date.now() > deadline) throw new Error(`CLI (PID ${r.pid}) が10秒以内に終了しませんでした`);
        await new Promise((res) => setTimeout(res, 200));
      }
    }
    return open(sessionId, null, mode);
  };

  const get = (liveId: string): Live => {
    const l = lives.get(liveId);
    if (l === undefined) throw new Error('セッションは終了しています。開き直してください');
    return l;
  };

  return {
    open,
    takeover,

    send(liveId: string, text: string): void {
      const l = get(liveId);
      touch(l);
      const uuid = randomUUID();
      l.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid } as SDKUserMessage);
      deps.broadcast({ type: 'live.messages', liveId, messages: [{ uuid, role: 'user', blocks: [{ kind: 'text', text }] }], reset: false });
      l.state = 'running';
      emitState(l);
    },

    async interrupt(liveId: string): Promise<void> {
      await get(liveId).query.interrupt();
    },

    async setMode(liveId: string, mode: SelectableMode): Promise<void> {
      const l = get(liveId);
      await l.query.setPermissionMode(mode);
      l.mode = mode;
      emitState(l);
    },

    respond(liveId: string, requestId: string, decision: 'allow' | 'allowAlways' | 'deny', message?: string, answers?: Record<string, string>): void {
      const l = get(liveId);
      const p = l.pending.get(requestId);
      if (p === undefined) throw new Error('この許可リクエストは既に処理済みです');
      touch(l);
      if (decision === 'deny') {
        p.settle({ behavior: 'deny', message: message?.trim() || 'ユーザーが拒否しました' });
        return;
      }
      p.settle({
        behavior: 'allow',
        updatedInput: answers === undefined ? p.input : { ...p.input, answers },
        ...(decision === 'allowAlways' && p.suggestions !== undefined ? { updatedPermissions: p.suggestions } : {}),
      });
    },

    close(liveId: string): void {
      const l = get(liveId);
      l.input.end();
      l.query.close();
    },

    /** ディスク上のセッション一覧に、起動中の CLI (cliStates) と SDK セッションの情報を付ける */
    async list(cliStates: readonly CliState[]): Promise<SessionSummary[]> {
      const infos = await listSessions({ limit: 60 });
      // 並びと「◯分前」は最後のメッセージの時刻で決める (ファイルの更新時刻は会話がなくても進む)
      const lastAt = await lastActivities(infos.map((i) => i.sessionId));
      const liveBySession = new Map([...lives.values()].flatMap((l) => (l.sessionId === null ? [] : [[l.sessionId, l.liveId] as const])));
      const cliBySession = new Map(cliStates.map((c) => [c.sessionId, c]));
      const fromDisk = infos.map(
        (i): SessionSummary => ({
          sessionId: i.sessionId,
          title: i.customTitle ?? i.summary ?? i.firstPrompt ?? '(無題)',
          cwd: i.cwd ?? null,
          lastModified: lastAt.get(i.sessionId) ?? i.lastModified,
          cli: cliBySession.get(i.sessionId) ?? null,
          liveId: liveBySession.get(i.sessionId) ?? null,
        }),
      );
      // まだトランスクリプトがない (またはリスト上限外の) 起動中 CLI も載せる
      const listed = new Set(infos.map((i) => i.sessionId));
      const extra = cliStates
        .filter((c) => !listed.has(c.sessionId))
        .map((c): SessionSummary => ({ sessionId: c.sessionId, title: '(新規セッション)', cwd: c.cwd, lastModified: Date.now(), cli: c, liveId: null }));
      return [...extra, ...fromDisk].sort((a, b) => b.lastModified - a.lastModified);
    },

    sdkSessionIds: (): Set<string> => new Set([...lives.values()].flatMap((l) => (l.sessionId === null ? [] : [l.sessionId]))),

    states: (): LiveState[] => [...lives.values()].map(toLiveState),

    sendHistoryFor: async (liveId: string): Promise<void> => sendHistory(get(liveId)),

    reapIdle(now: number): void {
      [...lives.values()]
        .filter((l) => l.state === 'idle' && l.pending.size === 0 && now - l.lastActivity > IDLE_CLOSE_MS)
        .forEach((l) => {
          deps.log.info({ liveId: l.liveId }, 'closing idle session');
          l.input.end();
          l.query.close();
        });
    },

    closeAll(): void {
      lives.forEach((l) => {
        l.input.end();
        l.query.close();
      });
    },
  };
};

export type ClaudeManager = ReturnType<typeof createClaudeManager>;
