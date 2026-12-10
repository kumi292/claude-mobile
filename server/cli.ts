import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { getSessionInfo, getSessionMessages, getSubagentMessages, type PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import { createBgCollector, findTaskProcess, isTaskOutputPath, readTaskOutput, type BgResult } from './background.ts';
import { expandHome } from './sessions.ts';
import type { HookInput, HookOutput } from './hooks.ts';
import { normalizeMessage, normalizeSystemRecord } from './normalize.ts';
import type { BgItem, CliState, CliStatus, CliTarget, FileDiff, FileDiffHunk, SelectableMode, SpinnerInfo, PermissionDecision, PermissionRequest, ServerMsg, UiMessage } from './protocol.ts';
import { pickPerSession, scanRunning, type RunningClaude } from './running.ts';
import { capturePane, findPaneForPid, listPanes, newClaudeSession, sendKeys, sendRawKeys, sendText, type AllowedKey, type Pane } from './tmux.ts';

const SCAN_INTERVAL_MS = 3000;
const WATCH_POLL_MS = 1000;
const HISTORY_LIMIT = 300;
const PERMISSION_TIMEOUT_MS = 1790 * 1000; // settings.json の timeout(1800s) より少し短く
const SCREEN_HISTORY_LINES = 60;

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

export type CliManagerDeps = {
  readonly claudePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly broadcast: (msg: ServerMsg) => void;
  readonly log: Log;
  /** SDK (Phase 2 方式) で管理中のセッション。フックの許可要求は SDK 側で処理するので素通しする */
  /** 通知すべき出来事 (許可・質問の要求、応答完了、エラー停止) */
  readonly notify: (ev: CliNotifyEvent) => void;
};

export type CliNotifyEvent = {
  sessionId: string;
  cwd: string | null;
  kind: 'permission' | 'question' | 'done' | 'error';
  toolName: string | null;
};

type Proc = RunningClaude & { pane: Pane | null };

type Pending = PermissionRequest & {
  sessionId: string;
  inputKey: string; // PostToolUse との突き合わせ用
  suggestions: PermissionUpdate[] | undefined;
  settle: (out: HookOutput) => void;
};

type Watch = {
  sessionId: string;
  subscribers: number;
  timer: ReturnType<typeof setInterval>;
  lastSig: string; // mtime+size
  known: Set<string>;
  busy: boolean;
};

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * user として記録されるが、本人の発言ではないもの (表示しない):
 * 圧縮時の要約 (圧縮したことは compact_boundary の通知で出す)、
 * サブエージェントや他のセッションからの伝言 (origin.kind = peer)、バックグラウンド作業の完了通知 (task-notification)
 */
const HIDDEN_ORIGINS: ReadonlySet<unknown> = new Set(['peer', 'task-notification']);
const isHiddenUserRecord = (rec: Record<string, unknown>): boolean => {
  if (rec['isCompactSummary'] === true) return true;
  const origin = rec['origin'];
  return isRecord(origin) && HIDDEN_ORIGINS.has(origin['kind']);
};

const MAX_DIFF_LINES = 2000; // 巨大な差分で画面が重くならないように

/** user レコードの toolUseResult.bashEditDiff (非公開フォーマットのため防御的に読む) */
const parseBashEditDiff = (rec: Record<string, unknown>): { toolUseId: string; files: FileDiff[] } | null => {
  const tur = rec['toolUseResult'];
  if (!isRecord(tur) || !isRecord(tur['bashEditDiff']) || !Array.isArray(tur['bashEditDiff']['files'])) return null;
  const msg = rec['message'];
  const content = isRecord(msg) && Array.isArray(msg['content']) ? msg['content'] : [];
  const tr = content.find((c): c is Record<string, unknown> => isRecord(c) && c['type'] === 'tool_result');
  if (tr === undefined || typeof tr['tool_use_id'] !== 'string') return null;
  let budget = MAX_DIFF_LINES;
  const files = tur['bashEditDiff']['files'].flatMap((f): FileDiff[] => {
    if (!isRecord(f) || typeof f['filePath'] !== 'string' || !Array.isArray(f['hunks'])) return [];
    const hunks = f['hunks'].flatMap((h): FileDiffHunk[] => {
      if (!isRecord(h) || !Array.isArray(h['lines']) || budget <= 0) return [];
      const num = (k: string): number => (typeof h[k] === 'number' ? (h[k] as number) : 0);
      const lines = h['lines'].filter((l): l is string => typeof l === 'string').slice(0, budget);
      budget -= lines.length;
      return [{ oldStart: num('oldStart'), oldLines: num('oldLines'), newStart: num('newStart'), newLines: num('newLines'), lines }];
    });
    return [{ path: f['filePath'], hunks }];
  });
  return files.length === 0 ? null : { toolUseId: tr['tool_use_id'], files };
};

/** 画面最下部のモード表示 (例: "⏵⏵ auto mode on") から権限モードを読む */
const modeFromScreen = (screen: string): string | null => {
  const tail = screen.split('\n').slice(-6).join('\n');
  if (/bypass permissions on/i.test(tail)) return 'bypassPermissions';
  if (/auto mode on/i.test(tail)) return 'auto';
  if (/plan mode on/i.test(tail)) return 'plan';
  if (/accept edits on/i.test(tail)) return 'acceptEdits';
  if (/manual mode on/i.test(tail)) return 'default';
  return null;
};

const SGR = /(\u001b\[[0-9;]*m)/;

/**
 * 入力欄 (❯ の行から次の罫線まで) に、通常色で書かれた文字 (=入力済みの文字) があるか。
 * 薄い色の「次の指示の案」は入力ではないので数えない
 */
const inputHasText = (styledScreen: string): boolean => {
  const lines = styledScreen.split('\n');
  const plainOf = (l: string | undefined): string => (l ?? '').replace(/\u001b\[[0-9;]*m/g, '');
  const start = lines.findLastIndex((l) => l.includes('\u276f'));
  // 入力欄は上下を罫線で挟まれている。直上が罫線でなければ (確認ダイアログ表示中など) 触らない
  if (start < 1 || !/^\s*─{5,}/.test(plainOf(lines[start - 1]))) return false;
  let dim = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const plain = line.replace(/\u001b\[[0-9;]*m/g, '');
    if (i > start && /^\s*─{5,}/.test(plain)) break; // 入力欄の下の罫線
    const body = i === start ? line.slice(line.indexOf('\u276f') + 1) : line;
    for (const part of body.split(SGR)) {
      const sgr = part.match(/^\u001b\[([0-9;]*)m$/);
      if (sgr !== null) {
        const codes = sgr[1] ?? '';
        if (codes === '' || codes === '0' || codes === '22') dim = false;
        if (/(^|;)2(;|$)/.test(codes)) dim = true;
        continue;
      }
      if (!dim && part.trim() !== '') return true;
    }
  }
  return false;
};

/** 入力欄に薄い色で出ている「次の指示の案」。画面幅に収まらないと CLI が末尾を "…" で省略する */
const suggestionFromScreen = (styledScreen: string): string | null => {
  const line = styledScreen.split('\n').slice(-8).find((l) => l.includes('\u276f')); // ❯
  if (line === undefined) return null;
  const after = line.slice(line.indexOf('\u276f') + 1);
  // SGR ごとに分割し、薄い色で描かれた部分を集める
  let dim = false;
  let text = '';
  for (const part of after.split(/(\u001b\[[0-9;]*m)/)) {
    const sgr = part.match(/^\u001b\[([0-9;]*)m$/);
    if (sgr !== null) {
      const codes = sgr[1] ?? '';
      if (codes === '' || codes === '0' || codes === '39' || codes === '22') dim = false;
      if (/(^|;)2(;|$)/.test(codes) || /38;5;(23[6-9]|24\d|25[0-5])/.test(codes) || /(^|;)90(;|$)/.test(codes)) dim = true;
      continue;
    }
    if (dim) text += part;
  }
  const t = text.replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
};

/**
 * 入力欄に入っている文字 (通常色の部分) を読む。CLI は入力欄の中で折り返すので行をつなぎ直す。
 * 折り返しで消えた空白は、前後が英数字のときだけ補う (英単語の途中での折り返しは区別できない)
 */
const inputTextFromScreen = (styledScreen: string): string => {
  const strip = (l: string): string => l.replace(/\u001b\[[0-9;]*m/g, '');
  const lines = styledScreen.split('\n');
  const start = lines.findLastIndex((l) => l.includes('\u276f'));
  if (start < 0) return '';
  const parts: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const plain = strip(lines[i] ?? '');
    if (i > start && /^\s*─{5,}/.test(plain)) break;
    parts.push((i === start ? plain.slice(plain.indexOf('\u276f') + 1) : plain).trim());
  }
  return parts
    .filter((x) => x !== '')
    .reduce((acc, cur) => (acc === '' ? cur : /[A-Za-z0-9.,!?)]$/.test(acc) && /^[A-Za-z0-9(]/.test(cur) ? `${acc} ${cur}` : `${acc}${cur}`), '');
};

/** 画面下部の処理中表示を読む。例: "✶ Razzle-dazzling… (15s · ↓ 1.1k tokens)" */
const spinnerFromScreen = (screen: string): SpinnerInfo | null => {
  const lines = screen.split('\n').slice(-12).reverse();
  for (const l of lines) {
    const m = l.match(/^\s*\S\s+([A-Za-z][\w'-]*(?:\s[\w'-]+)?)…\s*(?:\(([^)]*)\))?/);
    if (m === null) continue;
    const parts = (m[2] ?? '').split('·').map((x) => x.trim()).filter((x) => x !== '');
    const elapsed = parts.find((x) => /^(\d+h\s*)?(\d+m\s*)?\d+s$/.test(x)) ?? null;
    const tokens = parts.find((x) => /tokens?$/.test(x))?.replace(/\s*tokens?$/, '') ?? null;
    const detail = parts.find((x) => x !== elapsed && !/tokens?$/.test(x) && !/esc to interrupt/.test(x)) ?? null;
    return { word: m[1] ?? '', elapsed, tokens, detail };
  }
  return null;
};

const statusFromJson = (s: string): CliStatus => (s === 'idle' ? 'idle' : s === 'busy' ? 'running' : 'unknown');

/** tmux のセッション名に使えない文字を除く */
const tmuxName = (cwd: string): string => {
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, '0');
  const base = basename(cwd).replace(/[.:\s]/g, '_') || 'root';
  return `claude-${base}-${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
};

export const createCliManager = (deps: CliManagerDeps) => {
  let procs = new Map<string, Proc>(); // sessionId -> proc
  const hookStatus = new Map<string, { status: CliStatus; at: number }>();
  const lastModel = new Map<string, string>();
  const modelOverride = new Map<string, string>(); // /model 送信直後〜次の返答まで
  const effortOf = new Map<string, string>();
  const suggestionOf = new Map<string, string>();
  const modeOf = new Map<string, string>();
  const contextOf = new Map<string, number>();
  const spinnerOf = new Map<string, SpinnerInfo>();
  const bgOf = new Map<string, BgResult>(); // 表示中セッションのバックグラウンド処理 (トランスクリプトから)
  const bgStatus = new Map<string, string>(); // フック・プロセス確認による最新の状態 (タスクID → 状態)
  // 表示中セッションのトランスクリプト内の画像 (base64)。/api/image で返す
  const images = new Map<string, Map<string, { mediaType: string; data: string }>>();
  const transcriptPaths = new Map<string, string>();
  const pending = new Map<string, Pending>(); // requestId -> pending
  const watches = new Map<string, Watch>();
  let lastStateJson = new Map<string, string>();
  const createdPanes = new Set<string>(); // このサーバーが起動したペイン (セッション登録前でも操作を許可)

  const pendingOf = (sessionId: string): PermissionRequest[] =>
    [...pending.values()]
      .filter((p) => p.sessionId === sessionId)
      .map(({ requestId, toolName, input, canAlwaysAllow }) => ({ requestId, toolName, input, canAlwaysAllow }));

  /** 完了通知の方が確定的なので、トランスクリプトで running のものだけフック等の状態で上書きする */
  const backgroundOf = (sessionId: string): BgItem[] =>
    (bgOf.get(sessionId)?.items ?? []).map((it) => (it.status === 'running' && bgStatus.has(it.id) ? { ...it, status: bgStatus.get(it.id) ?? it.status } : it));

  const toState = (p: Proc): CliState => {
    const reqs = pendingOf(p.sessionId);
    const hs = hookStatus.get(p.sessionId);
    // Esc で中断したときなど Stop フックが来ない場合があるので、CLI 自身の記録の方が新しければそちらを使う
    // 一時停止中の CLI は記録が busy のままでも処理していない
    const fromJson = p.stopped ? 'idle' : statusFromJson(p.status);
    const useHook = hs !== undefined && (p.statusUpdatedAt === 0 || hs.at >= p.statusUpdatedAt || fromJson === 'unknown');
    const status: CliStatus = reqs.length > 0 ? 'waiting' : useHook ? hs.status : fromJson;
    return {
      sessionId: p.sessionId,
      pid: p.pid,
      cwd: p.cwd,
      paneId: p.pane?.paneId ?? null,
      tmuxSession: p.pane?.sessionName ?? null,
      status,
      model: modelOverride.get(p.sessionId) ?? lastModel.get(p.sessionId) ?? null,
      effort: effortOf.get(p.sessionId) ?? null,
      suggestion: suggestionOf.get(p.sessionId) ?? null,
      mode: modeOf.get(p.sessionId) ?? null,
      contextTokens: contextOf.get(p.sessionId) ?? null,
      spinner: status === 'running' ? (spinnerOf.get(p.sessionId) ?? null) : null,
      background: backgroundOf(p.sessionId),
      pending: reqs,
    };
  };

  /** 状態が変わったセッションだけ通知する */
  const publish = (): void => {
    const next = new Map<string, string>();
    for (const p of procs.values()) {
      const st = toState(p);
      const json = JSON.stringify(st);
      next.set(p.sessionId, json);
      if (lastStateJson.get(p.sessionId) !== json) deps.broadcast({ type: 'cli.state', cli: st });
    }
    for (const sid of lastStateJson.keys()) {
      if (!next.has(sid)) deps.broadcast({ type: 'cli.ended', sessionId: sid });
    }
    lastStateJson = next;
  };

  const scan = async (): Promise<void> => {
    const [running, panes] = await Promise.all([scanRunning((m) => deps.log.warn({}, m)), listPanes()]);
    const withPane = await Promise.all(
      pickPerSession(running).map(async (r): Promise<Proc> => ({ ...r, pane: await findPaneForPid(r.pid, panes) })),
    );
    procs = new Map(withPane.map((p) => [p.sessionId, p]));
    // 終了したセッションのフック由来の状態は捨てる
    for (const sid of hookStatus.keys()) if (!procs.has(sid)) hookStatus.delete(sid);
    for (const m of [lastModel, modelOverride, effortOf, suggestionOf, modeOf, contextOf, spinnerOf]) for (const sid of m.keys()) if (!procs.has(sid)) m.delete(sid);
    publish();
  };

  const scanSafe = (): void => {
    scan().catch((e: unknown) => deps.log.error({ err: errMsg(e) }, 'cli scan failed'));
  };
  const scanTimer = setInterval(scanSafe, SCAN_INTERVAL_MS);
  scanSafe();

  // ---- トランスクリプト監視 ----

  const findTranscript = async (sessionId: string): Promise<string | null> => {
    const cached = transcriptPaths.get(sessionId);
    if (cached !== undefined) return cached;
    const root = join(homedir(), '.claude', 'projects');
    const dirs = await readdir(root).catch(() => [] as string[]);
    for (const d of dirs) {
      const f = join(root, d, `${sessionId}.jsonl`);
      if ((await stat(f).catch(() => null)) !== null) {
        transcriptPaths.set(sessionId, f);
        return f;
      }
    }
    return null;
  };

  const loadMessages = async (sessionId: string): Promise<UiMessage[]> => {
    const msgs = await getSessionMessages(sessionId);
    // 直近の返答のモデル名 (<synthetic> などの内部値は除く)
    const model = msgs
      .filter((m) => m.type === 'assistant' && m.parent_tool_use_id === null)
      .map((m) => (isRecord(m.message) && typeof m.message['model'] === 'string' ? m.message['model'] : ''))
      .filter((x) => x.startsWith('claude-'))
      .pop();
    // 直近の返答時点のコンテキスト量 = 入力 + キャッシュ読み込み + キャッシュ作成
    const usage = msgs
      .filter((m) => m.type === 'assistant' && m.parent_tool_use_id === null)
      .map((m) => (isRecord(m.message) && isRecord(m.message['usage']) ? m.message['usage'] : null))
      .filter((u): u is Record<string, unknown> => u !== null)
      .pop();
    if (usage !== undefined) {
      const n = (k: string): number => (typeof usage[k] === 'number' ? (usage[k] as number) : 0);
      const ctx = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens');
      if (ctx > 0 && contextOf.get(sessionId) !== ctx) {
        contextOf.set(sessionId, ctx);
        queueMicrotask(publish);
      }
    }
    if (model !== undefined && lastModel.get(sessionId) !== model) {
      lastModel.set(sessionId, model);
      modelOverride.delete(sessionId); // 実際の返答のモデルが分かったので仮表示をやめる
      queueMicrotask(publish);
    }
    const store = new Map<string, { mediaType: string; data: string }>();
    const base = msgs
      .filter((m) => m.parent_tool_use_id === null && m.type !== 'system')
      .map((m) => {
        let n = 0;
        const sink = (mediaType: string, data: string): string => {
          const key = `${m.uuid}-${n++}`;
          store.set(key, { mediaType, data });
          return `/api/image/${encodeURIComponent(sessionId)}/${encodeURIComponent(key)}`;
        };
        return { ui: normalizeMessage(m.uuid, m.type === 'assistant' ? 'assistant' : 'user', m.message, sink), uuid: m.uuid };
      });
    images.set(sessionId, store);
    const { extras, lineOf, bashDiffs, hidden } = await loadSystemRecords(sessionId);
    for (const b of base) if (hidden.has(b.uuid)) b.ui = null;
    // Bash 等の結果に CLI が付けたファイル差分を、対応する tool_result に載せる
    const withDiffs = (ui: UiMessage): UiMessage =>
      ui.blocks.some((b) => b.kind === 'tool_result' && bashDiffs.has(b.toolUseId))
        ? {
            ...ui,
            blocks: ui.blocks.map((b) => {
              const d = b.kind === 'tool_result' ? bashDiffs.get(b.toolUseId) : undefined;
              return d === undefined || b.kind !== 'tool_result' ? b : { ...b, fileDiffs: d };
            }),
          }
        : ui;
    for (const b of base) if (b.ui !== null) b.ui = withDiffs(b.ui);
    // system レコードはファイル上の位置で並べる: それより前にある最後のメッセージの直後に入れる
    // (parentUuid は表示しない種類のレコードを指すことがあり、当てにならない)
    const after = new Map<string, UiMessage[]>();
    const head: UiMessage[] = [];
    for (const { line, ui } of extras) {
      let anchor: string | null = null;
      for (const b of base) {
        const l = lineOf.get(b.uuid);
        if (l !== undefined && l < line) anchor = b.uuid;
      }
      if (anchor === null) head.push(ui);
      else after.set(anchor, [...(after.get(anchor) ?? []), ui]);
    }
    return [...head, ...base.flatMap((b) => [...(b.ui === null ? [] : [b.ui]), ...(after.get(b.uuid) ?? [])])];
  };

  /**
   * SDK の getSessionMessages が返さない情報をトランスクリプトから直接読む:
   * system レコード (振り返り等)、各レコードの行番号、Bash 結果のファイル差分 (toolUseResult.bashEditDiff)
   */
  const loadSystemRecords = async (
    sessionId: string,
  ): Promise<{
    extras: { line: number; ui: UiMessage }[];
    lineOf: Map<string, number>;
    bashDiffs: Map<string, FileDiff[]>;
    hidden: Set<string>;
  }> => {
    const path = await findTranscript(sessionId);
    if (path === null) return { extras: [], lineOf: new Map(), bashDiffs: new Map(), hidden: new Set() };
    const lines = (await readFile(path, 'utf8')).split('\n');
    const lineOf = new Map<string, number>();
    const extras: { line: number; ui: UiMessage }[] = [];
    const bashDiffs = new Map<string, FileDiff[]>();
    const hidden = new Set<string>();
    const bg = createBgCollector();
    lines.forEach((text, line) => {
      if (text === '') return;
      let rec: unknown;
      try {
        rec = JSON.parse(text);
      } catch {
        return; // 書き込み途中の最終行
      }
      if (!isRecord(rec)) return;
      // 本文中に uuid を含む文字列があり得るので、正規表現ではなく最上位のフィールドを読む
      if (typeof rec['uuid'] === 'string' && !lineOf.has(rec['uuid'])) lineOf.set(rec['uuid'], line);
      if (rec['isSidechain'] !== true) bg.add(rec);
      // Claude の処理中に届いた伝言は queued_command の添付として記録され、表示上は source_uuid のメッセージになる
      const att = rec['attachment'];
      if (rec['type'] === 'attachment' && isRecord(att) && att['type'] === 'queued_command' && isHiddenUserRecord(att)) {
        if (typeof att['source_uuid'] === 'string') hidden.add(att['source_uuid']);
        if (typeof rec['uuid'] === 'string') hidden.add(rec['uuid']);
      }
      if (rec['type'] === 'user') {
        if (isHiddenUserRecord(rec) && typeof rec['uuid'] === 'string') hidden.add(rec['uuid']);
        const diffs = parseBashEditDiff(rec);
        if (diffs !== null) bashDiffs.set(diffs.toolUseId, diffs.files);
        return;
      }
      if (rec['type'] !== 'system') return;
      const ui = normalizeSystemRecord(rec);
      if (ui !== null) extras.push({ line, ui });
    });
    const bgResult = bg.result();
    if (JSON.stringify(bgResult.items) !== JSON.stringify(bgOf.get(sessionId)?.items ?? [])) {
      bgOf.set(sessionId, bgResult);
      queueMicrotask(publish);
    } else {
      bgOf.set(sessionId, bgResult);
    }
    return { extras, lineOf, bashDiffs, hidden };
  };

  const pollWatch = async (w: Watch, force: boolean): Promise<void> => {
    if (w.busy) return;
    w.busy = true;
    try {
      const path = await findTranscript(w.sessionId);
      const st = path === null ? null : await stat(path).catch(() => null);
      const sig = st === null ? 'none' : `${st.mtimeMs}:${st.size}`;
      if (!force && sig === w.lastSig) return;
      w.lastSig = sig;
      const all = st === null ? [] : await loadMessages(w.sessionId);
      if (force) {
        w.known = new Set(all.map((m) => m.uuid));
        deps.broadcast({ type: 'cli.messages', sessionId: w.sessionId, messages: all.slice(-HISTORY_LIMIT), reset: true });
        return;
      }
      const fresh = all.filter((m) => !w.known.has(m.uuid));
      fresh.forEach((m) => w.known.add(m.uuid));
      if (fresh.length > 0) deps.broadcast({ type: 'cli.messages', sessionId: w.sessionId, messages: fresh, reset: false });
    } catch (e) {
      deps.log.warn({ sessionId: w.sessionId, err: errMsg(e) }, 'transcript poll failed');
    } finally {
      w.busy = false;
    }
  };

  /** 実行中扱いのシェル・サブエージェントが本当に動いているかを5秒ごとに確認する (完了通知が遅れることがあるため) */
  const lastShellCheck = new Map<string, number>();
  const checkShells = async (sessionId: string): Promise<void> => {
    const now = Date.now();
    if (now - (lastShellCheck.get(sessionId) ?? 0) < 5000) return;
    lastShellCheck.set(sessionId, now);
    const p = procs.get(sessionId);
    const bg = bgOf.get(sessionId);
    if (p === undefined || bg === undefined) return;
    let changed = false;
    const transcript = transcriptPaths.get(sessionId) ?? (await findTranscript(sessionId));
    for (const it of backgroundOf(sessionId)) {
      if (it.status !== 'running') continue;
      if (it.kind === 'shell') {
        const path = bg.outputs.get(it.id);
        if (path !== undefined && (await findTaskProcess(p.pid, path)) === null) {
          // 成否は完了通知が履歴に書かれるまで分からないので「終了」とだけ扱う
          bgStatus.set(it.id, 'exited');
          changed = true;
        }
      } else if (it.kind === 'agent' && transcript !== null) {
        // サブエージェントの meta.json の finished (非公開フォーマット)
        const meta = join(transcript.replace(/\.jsonl$/, ''), 'subagents', `agent-${it.id}.meta.json`);
        const j: unknown = await readFile(meta, 'utf8').then(JSON.parse, () => null);
        if (isRecord(j) && j['finished'] === true) {
          bgStatus.set(it.id, 'completed');
          changed = true;
        }
      }
    }
    if (changed) publish();
  };

  /** 処理中は CLI の進行表示 (経過時間・消費トークン) を1秒ごとに読む */
  const pollSpinner = async (sessionId: string): Promise<void> => {
    const p = procs.get(sessionId);
    if (p?.pane == null || toState(p).status !== 'running') {
      if (spinnerOf.delete(sessionId)) publish();
      return;
    }
    const read = spinnerFromScreen(await capturePane(p.pane.paneId, 0).catch(() => ''));
    const prev = spinnerOf.get(sessionId);
    // ツール実行中は CLI がトークン数を出さないので、同じ処理中は直前の値を残す
    const sp = read === null ? null : { ...read, tokens: read.tokens ?? prev?.tokens ?? null };
    if (JSON.stringify(sp) === JSON.stringify(prev ?? null)) return;
    if (sp === null) spinnerOf.delete(sessionId);
    else spinnerOf.set(sessionId, sp);
    publish();
  };

  const watch = async (sessionId: string): Promise<void> => {
    const existing = watches.get(sessionId);
    if (existing !== undefined) {
      existing.subscribers++;
      await pollWatch(existing, true);
    } else {
      const w: Watch = {
        sessionId,
        subscribers: 1,
        lastSig: '',
        known: new Set(),
        busy: false,
        timer: setInterval(() => {
          void pollWatch(w, false);
          void pollSpinner(sessionId);
          void checkShells(sessionId);
        }, WATCH_POLL_MS),
      };
      watches.set(sessionId, w);
      await pollWatch(w, true);
    }
    const p = procs.get(sessionId);
    if (p !== undefined && p.pane !== null && (!effortOf.has(sessionId) || !modeOf.has(sessionId))) {
      // フック未着 (サーバー起動直後など) は CLI の画面最下部の表示から読む
      const screen = await capturePane(p.pane.paneId, 0).catch(() => '');
      const m = screen.match(/\b(low|medium|high|xhigh|max)\s+·\s+\/effort\b/);
      if (m?.[1] !== undefined && !effortOf.has(sessionId)) effortOf.set(sessionId, m[1]);
      const mode = modeFromScreen(screen);
      if (mode !== null && !modeOf.has(sessionId)) modeOf.set(sessionId, mode);
    }
    if (p !== undefined) deps.broadcast({ type: 'cli.state', cli: toState(p) });
  };

  const unwatch = (sessionId: string): void => {
    const w = watches.get(sessionId);
    if (w === undefined) return;
    w.subscribers--;
    if (w.subscribers <= 0) {
      clearInterval(w.timer);
      watches.delete(sessionId);
      images.delete(sessionId);
      bgOf.delete(sessionId);
    }
  };

  // ---- 次の指示の案 (CLI の入力欄に薄い色で出る) ----

  /**
   * 画面最下部の入力行 (❯ の行) を色付きで読み、薄い色 (灰色系・dim) の文字だけを案とみなす。
   * 通常色の文字は PC で入力中の下書きなので扱わない
   */
  const readSuggestion = async (sessionId: string): Promise<void> => {
    const p = procs.get(sessionId);
    if (p?.pane == null) return;
    const found = suggestionFromScreen(await capturePane(p.pane.paneId, 0, true).catch(() => ''));
    const prev = suggestionOf.get(sessionId) ?? null;
    if (found === prev) return;
    if (found === null) suggestionOf.delete(sessionId);
    else suggestionOf.set(sessionId, found);
    publish();
  };

  /** 案の生成には少し時間がかかるので、応答完了後に何度か読みに行く */
  const scheduleSuggestion = (sessionId: string): void => {
    for (const ms of [1500, 4000, 8000]) {
      setTimeout(() => {
        if (hookStatus.get(sessionId)?.status === 'idle') {
          readSuggestion(sessionId).catch((e: unknown) => deps.log.warn({ err: errMsg(e) }, 'read suggestion failed'));
        }
      }, ms);
    }
  };

  // ---- フック ----

  const settleWhere = (pred: (p: Pending) => boolean): void => {
    [...pending.values()].filter(pred).forEach((p) => p.settle({}));
  };

  const setStatus = (sessionId: string, status: CliStatus): void => {
    hookStatus.set(sessionId, { status, at: Date.now() });
  };

  const inputKey = (toolName: string, input: unknown): string => `${toolName}:${JSON.stringify(input ?? null)}`;

  const handlePermissionRequest = (input: HookInput, signal: AbortSignal): Promise<HookOutput> =>
    new Promise((resolveHook) => {
      const toolName = typeof input['tool_name'] === 'string' ? input['tool_name'] : 'unknown';
      const toolInput = isRecord(input['tool_input']) ? input['tool_input'] : {};
      const suggestions = Array.isArray(input['permission_suggestions']) ? (input['permission_suggestions'] as PermissionUpdate[]) : undefined;
      const requestId = randomUUID();
      let done = false;
      const timer = setTimeout(() => req.settle({}), PERMISSION_TIMEOUT_MS);
      const req: Pending = {
        requestId,
        sessionId: input.session_id,
        toolName,
        input: toolInput,
        canAlwaysAllow: (suggestions?.length ?? 0) > 0,
        inputKey: inputKey(toolName, toolInput),
        suggestions,
        settle: (out) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          pending.delete(requestId);
          resolveHook(out);
          publish();
        },
      };
      pending.set(requestId, req);
      deps.notify({
        sessionId: input.session_id,
        cwd: typeof input['cwd'] === 'string' ? input['cwd'] : null,
        kind: toolName === 'AskUserQuestion' ? 'question' : 'permission',
        toolName,
      });
      signal.addEventListener('abort', () => req.settle({}), { once: true });
      if (!procs.has(input.session_id)) scanSafe();
      publish();
    });

  /** フック受信。PermissionRequest 以外は即座に「判断なし」を返す */
  const handleHook = async (input: HookInput, signal: AbortSignal): Promise<HookOutput> => {
    const sid = input.session_id;
    transcriptPaths.set(sid, input.transcript_path);
    if (typeof input['permission_mode'] === 'string') modeOf.set(sid, input['permission_mode']);
    const effort = input['effort'];
    if (isRecord(effort) && typeof effort['level'] === 'string') effortOf.set(sid, effort['level']);
    switch (input.hook_event_name) {
      case 'PermissionRequest':
        return handlePermissionRequest(input, signal);
      case 'UserPromptSubmit':
        // PC 側で新しい入力があれば、未回答の許可要求は無効
        settleWhere((p) => p.sessionId === sid);
        suggestionOf.delete(sid);
        setStatus(sid, 'running');
        break;
      case 'PreToolUse':
        setStatus(sid, 'running');
        suggestionOf.delete(sid);
        break;
      case 'PostToolUse':
      case 'PostToolUseFailure': {
        // PC 側で回答済み → 同じツール呼び出しの許可要求を片付ける
        const key = inputKey(String(input['tool_name']), input['tool_input']);
        settleWhere((p) => p.sessionId === sid && p.inputKey === key);
        setStatus(sid, 'running');
        break;
      }
      case 'Notification':
        if (input['notification_type'] === 'idle_prompt') setStatus(sid, 'idle');
        break;
      case 'Stop':
      case 'StopFailure':
        // 応答完了時点のバックグラウンド処理の状態
        if (Array.isArray(input['background_tasks'])) {
          for (const t of input['background_tasks']) {
            if (isRecord(t) && typeof t['id'] === 'string' && typeof t['status'] === 'string') bgStatus.set(t['id'], t['status']);
          }
        }
        settleWhere((p) => p.sessionId === sid);
        setStatus(sid, 'idle');
        scheduleSuggestion(sid);
        deps.notify({
          sessionId: sid,
          cwd: typeof input['cwd'] === 'string' ? input['cwd'] : null,
          kind: input.hook_event_name === 'Stop' ? 'done' : 'error',
          toolName: null,
        });
        break;
      case 'SessionEnd':
        settleWhere((p) => p.sessionId === sid);
        hookStatus.delete(sid);
        break;
      case 'SubagentStart':
        if (typeof input['agent_id'] === 'string') bgStatus.set(input['agent_id'], 'running');
        break;
      case 'SubagentStop':
        if (typeof input['agent_id'] === 'string') bgStatus.set(input['agent_id'], 'completed');
        break;
      default:
        break;
    }
    if (!procs.has(sid) || input.hook_event_name === 'SessionEnd') scanSafe();
    publish();
    const w = watches.get(sid);
    if (w !== undefined) void pollWatch(w, false); // ポーリングを待たずに反映
    return {};
  };

  // ---- 操作 ----

  const paneOf = (sessionId: string): string => {
    const p = procs.get(sessionId);
    if (p === undefined) throw new Error('このセッションは起動していません');
    if (p.pane === null) throw new Error('tmux 外で起動したセッションのため操作できません (閲覧のみ)');
    return p.pane.paneId;
  };

  /** 操作対象のペインを解決する。ペインID指定はこのサーバーが起動したものに限る */
  const resolvePane = async (target: CliTarget): Promise<{ paneId: string; width: number }> => {
    if ('sessionId' in target) {
      const p = procs.get(target.sessionId);
      if (p?.pane == null) throw new Error(p === undefined ? 'このセッションは起動していません' : 'tmux 外で起動したセッションのため操作できません (閲覧のみ)');
      return { paneId: p.pane.paneId, width: p.pane.width };
    }
    if (!createdPanes.has(target.paneId)) throw new Error('このペインは操作できません');
    const pane = (await listPanes()).find((x) => x.paneId === target.paneId);
    if (pane === undefined) {
      createdPanes.delete(target.paneId);
      throw new Error('ペインが終了しています');
    }
    return { paneId: pane.paneId, width: pane.width };
  };

  const respond = (sessionId: string, requestId: string, decision: PermissionDecision, message?: string, answers?: Record<string, string>): void => {
    const p = pending.get(requestId);
    if (p === undefined || p.sessionId !== sessionId) throw new Error('この許可リクエストは処理済みです (PC側で回答された可能性があります)');
    const out = (d: Record<string, unknown>): HookOutput => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } });
    if (decision === 'deny') {
      p.settle(out({ behavior: 'deny', message: message?.trim() || 'ユーザーが拒否しました' }));
      return;
    }
    p.settle(
      out({
        behavior: 'allow',
        ...(answers !== undefined ? { updatedInput: { ...p.input, answers } } : {}),
        ...(decision === 'allowAlways' && p.suggestions !== undefined ? { updatedPermissions: p.suggestions } : {}),
      }),
    );
  };

  /** 新規起動後、CLI が ~/.claude/sessions に登録されるまで待つ (信頼確認ダイアログ中は登録されない) */
  const waitForSession = async (panePid: number, timeoutMs: number): Promise<string | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = (await scanRunning(() => undefined)).find((r) => r.pid === panePid);
      if (hit !== undefined) return hit.sessionId;
      await new Promise((r) => setTimeout(r, 300));
    }
    return null;
  };

  const start = async (cwd: string, args: string[]): Promise<{ sessionId: string | null; paneId: string }> => {
    const pane = await newClaudeSession({ name: tmuxName(cwd), cwd, claudePath: deps.claudePath, args, env: deps.env });
    deps.log.info({ cwd, args, paneId: pane.paneId }, 'started claude in tmux');
    createdPanes.add(pane.paneId);
    const sessionId = await waitForSession(pane.panePid, 8000);
    await scan();
    return { sessionId, paneId: pane.paneId };
  };

  return {
    handleHook,
    watch,
    unwatch,
    respond,

    states: (): CliState[] => [...procs.values()].map(toState),
    image: (sessionId: string, key: string): { mediaType: string; data: Buffer } | null => {
      const img = images.get(sessionId)?.get(key);
      return img === undefined ? null : { mediaType: img.mediaType, data: Buffer.from(img.data, 'base64') };
    },
    get: (sessionId: string): CliState | null => {
      const p = procs.get(sessionId);
      return p === undefined ? null : toState(p);
    },
    refresh: scan,

    async input(sessionId: string, text: string): Promise<void> {
      suggestionOf.delete(sessionId);
      const paneId = paneOf(sessionId);
      // 中断すると CLI は元の指示を入力欄に戻すので、そのまま貼るとつながって送られる。先に空にする
      for (let i = 0; i < 20 && inputHasText(await capturePane(paneId, 0, true)); i++) {
        await sendRawKeys(paneId, ['C-u', 'BSpace']);
        await new Promise((r) => setTimeout(r, 60));
      }
      await sendText(paneId, text, true);
      // /model・/effort はすぐ表示に反映する (実際の値は次の返答・フックで上書きされる)
      const m = text.trim().match(/^\/(model|effort)\s+(\S+)$/);
      if (m?.[1] === 'model' && m[2] !== undefined) modelOverride.set(sessionId, m[2]);
      if (m?.[1] === 'effort' && m[2] !== undefined && /^(low|medium|high|xhigh|max)$/.test(m[2])) effortOf.set(sessionId, m[2]);
      if (m !== null) publish();
    },

    /**
     * 省略された「次の指示の案」の全文を取る。CLI の Tab で案を入力欄に入れ (入力欄では省略されない)、
     * 読み取ってから入力欄を空に戻す
     */
    async expandSuggestion(sessionId: string): Promise<string> {
      const paneId = paneOf(sessionId);
      const before = await capturePane(paneId, 0, true);
      if (inputHasText(before)) throw new Error('CLI の入力欄に文字が入っているため、案の全文を取れません');
      if (suggestionFromScreen(before) === null) throw new Error('次の指示の案が表示されていません');
      await sendKeys(paneId, ['Tab']);
      let text = '';
      for (let i = 0; i < 10 && text === ''; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const screen = await capturePane(paneId, 0, true);
        if (inputHasText(screen)) text = inputTextFromScreen(screen);
      }
      for (let i = 0; i < 20 && inputHasText(await capturePane(paneId, 0, true)); i++) {
        await sendRawKeys(paneId, ['C-u', 'BSpace']);
        await new Promise((r) => setTimeout(r, 60));
      }
      if (text === '') throw new Error('案の全文を読み取れませんでした');
      return text;
    },

    async keys(target: CliTarget, keys: readonly AllowedKey[]): Promise<void> {
      await sendKeys((await resolvePane(target)).paneId, keys);
      // Esc での中断は Stop フックが来ないことがあるので、少し後に CLI の記録から状態を取り直す
      if ('sessionId' in target && keys.includes('Escape')) {
        for (const ms of [800, 2500]) setTimeout(scanSafe, ms);
      }
    },

    /** Shift+Tab を送り、画面のモード表示が目的のモードになるまで繰り返す */
    async setMode(sessionId: string, target: SelectableMode): Promise<void> {
      const paneId = paneOf(sessionId);
      for (let i = 0; i < 7; i++) {
        const current = modeFromScreen(await capturePane(paneId, 0));
        if (current !== null) modeOf.set(sessionId, current);
        if (current === target) {
          publish();
          return;
        }
        await sendKeys(paneId, ['BTab']);
        await new Promise((r) => setTimeout(r, 350));
      }
      publish();
      throw new Error(`権限モードを ${target} に切り替えられませんでした (CLI の画面で確認してください)`);
    },

    async screen(target: CliTarget): Promise<{ text: string; width: number }> {
      const { paneId, width } = await resolvePane(target);
      return { text: await capturePane(paneId, SCREEN_HISTORY_LINES), width };
    },

    async newSession(cwdInput: string): Promise<{ sessionId: string | null; paneId: string }> {
      const cwd = resolve(homedir(), expandHome(cwdInput));
      const st = await stat(cwd).catch(() => null);
      if (st === null || !st.isDirectory()) throw new Error(`ディレクトリが存在しません: ${cwd}`);
      return start(cwd, []);
    },

    async resume(sessionId: string): Promise<{ sessionId: string | null; paneId: string }> {
      const running = procs.get(sessionId);
      if (running !== undefined) {
        if (running.pane === null) throw new Error('このセッションは tmux 外の CLI で開かれています。CLI を終了してから再開してください');
        return { sessionId, paneId: running.pane.paneId };
      }
      const info = await getSessionInfo(sessionId);
      if (info?.cwd === undefined) throw new Error(`セッションの作業ディレクトリが不明です: ${sessionId}`);
      return start(info.cwd, ['--resume', sessionId]);
    },

    async subagent(sessionId: string, agentId: string): Promise<UiMessage[]> {
      const msgs = await getSubagentMessages(sessionId, agentId);
      return msgs
        .filter((m) => m.type !== 'system')
        .map((m) => normalizeMessage(m.uuid, m.type === 'assistant' ? 'assistant' : 'user', m.message))
        .filter((m): m is UiMessage => m !== null)
        .slice(-200);
    },

    async taskOutput(sessionId: string, taskId: string): Promise<{ text: string; truncated: boolean }> {
      const path = bgOf.get(sessionId)?.outputs.get(taskId);
      if (path === undefined || !isTaskOutputPath(path, sessionId)) throw new Error('このタスクの出力が見つかりません');
      return readTaskOutput(path);
    },

    /** バックグラウンドのシェルを止める: CLI の子プロセスのうち出力先が一致するもののプロセスグループに SIGTERM */
    async stopTask(sessionId: string, taskId: string): Promise<void> {
      const p = procs.get(sessionId);
      const path = bgOf.get(sessionId)?.outputs.get(taskId);
      if (p === undefined) throw new Error('このセッションは起動していません');
      if (path === undefined || !isTaskOutputPath(path, sessionId)) throw new Error('このタスクの出力先が分かりません');
      const pid = await findTaskProcess(p.pid, path);
      if (pid === null) {
        bgStatus.set(taskId, 'completed');
        publish();
        throw new Error('すでに終了しています');
      }
      deps.log.info({ sessionId, taskId, pid }, 'stopping background task');
      process.kill(-pid, 'SIGTERM');
      bgStatus.set(taskId, 'killed');
      publish();
    },

    close(): void {
      clearInterval(scanTimer);
      watches.forEach((w) => clearInterval(w.timer));
      [...pending.values()].forEach((p) => p.settle({}));
    },
  };
};

export type CliManager = ReturnType<typeof createCliManager>;
