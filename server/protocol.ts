// サーバー⇔クライアント間のメッセージ定義 (web 側からも import する)

export type CommandInfo = { name: string; description: string; argumentHint: string };
export type UsageWindow = { percent: number; resetsAt: string | null };
/** プランの使用率 (5時間・7日)。source: cache=CLIのキャッシュ, live=取り直した値 */
export type PlanUsage = {
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  sevenDayOpus: UsageWindow | null;
  sevenDaySonnet: UsageWindow | null;
  fetchedAt: number;
  source: 'cache' | 'live';
};

/** バックグラウンド処理: サブエージェント・バックグラウンドのシェル・公開したアーティファクト */
export type BgItem = {
  kind: 'agent' | 'shell' | 'artifact';
  id: string; // agentId / backgroundTaskId / artifact_id
  title: string; // 説明・コマンド・ページ名
  detail: string | null; // エージェントの種類・シェルのコマンドなど
  status: string; // running / completed / failed / killed / published など
  url: string | null; // アーティファクトのURL
};

/** tmux のウィンドウ (アクティブなペインのコマンド・ディレクトリ) */
export type TmuxWindowInfo = { index: number; name: string; active: boolean; panes: number; command: string; cwd: string };
/** 削除の対象: tmux セッション / 起動中の Claude (ペインを閉じる) / 過去のセッション (記録をゴミ箱へ) */
export type DeleteTarget = { kind: 'tmux'; session: string } | { kind: 'cli'; sessionId: string } | { kind: 'past'; sessionId: string };
export type DeleteResult = { target: DeleteTarget; ok: boolean; error: string | null };

/** tmux のペイン */
export type TmuxPaneInfo = {
  paneId: string;
  windowIndex: number;
  windowName: string;
  paneIndex: number;
  command: string;
  cwd: string;
  active: boolean; // ウィンドウ内で選択中
  windowActive: boolean;
  windowActivityAt: number;
};
/** tmux セッション (アプリの表示用セッションを除く) */
export type TmuxSessionInfo = {
  name: string;
  createdAt: number;
  activityAt: number;
  attachedClients: number; // PC 等から接続中のクライアント数
  cwd: string | null;
  windows: TmuxWindowInfo[];
};

/** CLI の処理中表示 例: "✶ Razzle-dazzling… (15s · ↓ 1.1k tokens)" */
export type SpinnerInfo = { word: string; elapsed: string | null; tokens: string | null; detail: string | null };

/** 選べるモデル。efforts が null ならエフォート非対応 */
export type ModelOption = { value: string; resolved: string; displayName: string; efforts: string[] | null };

export const SELECTABLE_MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const;
export type SelectableMode = (typeof SELECTABLE_MODES)[number];

export type FileDiffHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };
export type FileDiff = { path: string; hunks: FileDiffHunk[] };

export type UiBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool_use'; id: string; name: string; input: string }
  // images: 画像のURL。fileDiffs: Bash 等でファイルが変わったときに CLI が記録した差分
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; text: string; images: string[]; fileDiffs?: FileDiff[] }
  | { kind: 'command'; text: string } // ユーザーが実行したスラッシュコマンド・!シェル
  | { kind: 'command_output'; text: string; isError: boolean }
  | { kind: 'notice'; text: string }
  | { kind: 'recap'; text: string } // 離席中の振り返り (away_summary)
  | { kind: 'image'; src: string }
  | { kind: 'other'; label: string };

export type UiMessage = {
  uuid: string;
  role: 'user' | 'assistant';
  blocks: UiBlock[];
};

export type CliStatus = 'running' | 'waiting' | 'idle' | 'unknown';

/** tmux 等で起動中の CLI セッション */
export type CliState = {
  sessionId: string;
  pid: number;
  cwd: string | null;
  paneId: string | null; // tmux 外なら null (閲覧のみ)
  tmuxSession: string | null;
  status: CliStatus;
  model: string | null; // 直近の返答のモデルID、またはアプリから切り替えた直後のエイリアス (opus 等)
  effort: string | null; // low / medium / high / xhigh / max
  suggestion: string | null; // CLI の入力欄に薄く出る「次の指示の案」
  contextTokens: number | null; // 直近の返答時点のコンテキスト量 (入力+キャッシュ)
  spinner: SpinnerInfo | null; // 処理中に CLI が表示している進行状況 (表示中のセッションのみ)
  background: BgItem[]; // バックグラウンド処理 (表示中のセッションのみ)
  mode: string | null; // 権限モード (default / acceptEdits / plan / auto / bypassPermissions)
  pending: PermissionRequest[];
};

export type SessionSummary = {
  sessionId: string;
  title: string;
  cwd: string | null;
  lastModified: number;
  cli: CliState | null; // CLI で起動中
  liveId: string | null; // このサーバーのSDKで稼働中
};

export type PermissionRequest = {
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  canAlwaysAllow: boolean;
};

export type LiveState = {
  liveId: string;
  sessionId: string | null;
  cwd: string;
  state: 'starting' | 'idle' | 'running' | 'closed';
  mode: string | null;
  model: string | null;
  pending: PermissionRequest[];
};

export type CliTarget = { sessionId: string } | { paneId: string };

export type PermissionDecision = 'allow' | 'allowAlways' | 'deny';

export type ClientMsg =
  | { type: 'ping' }
  | { type: 'usage.refresh' }
  // 前面で表示中のセッション (非表示・一覧表示中は null)。表示中のセッションは通知しない
  | { type: 'client.focus'; sessionId: string | null }
  | { type: 'cli.watch'; sessionId: string }
  | { type: 'cli.commands'; sessionId: string }
  | { type: 'cli.expandSuggestion'; sessionId: string }
  | { type: 'tmux.list' }
  // termId: クライアントが決める端末ID。pane: 表示するペイン (選択・拡大する。null なら現在の表示のまま)
  | { type: 'term.open'; termId: string; session: string; pane: string | null; cols: number; rows: number }
  | { type: 'tmux.panes'; session: string }
  | { type: 'term.input'; termId: string; data: string }
  | { type: 'term.resize'; termId: string; cols: number; rows: number }
  | { type: 'term.close'; termId: string }
  | { type: 'term.history'; termId: string }
  // 行入力の Tab 補完 (表示中のペインのディレクトリで計算)
  | { type: 'term.complete'; termId: string; line: string }
  | { type: 'shell.history'; prefix: string }
  | { type: 'delete.run'; targets: DeleteTarget[]; clientRef: string }
  // Claude の tmux セッション内のシェル用ウィンドウを開く (なければ作る)
  | { type: 'cli.shell'; sessionId: string; clientRef: string; preferPane: string | null }
  | { type: 'cli.subagent'; sessionId: string; agentId: string }
  | { type: 'cli.taskOutput'; sessionId: string; taskId: string }
  | { type: 'cli.stopTask'; sessionId: string; taskId: string }
  | { type: 'cli.mode'; sessionId: string; mode: SelectableMode }
  | { type: 'cli.unwatch'; sessionId: string }
  | { type: 'cli.input'; sessionId: string; text: string }
  // target: 起動中セッションの sessionId、またはセッション登録前 (初回の信頼確認中など) のペインID
  | { type: 'cli.keys'; target: CliTarget; keys: string[] }
  | { type: 'cli.screen'; target: CliTarget }
  | { type: 'cli.new'; cwd: string; clientRef: string }
  | { type: 'cli.resume'; sessionId: string; clientRef: string }
  | {
      type: 'cli.permission';
      sessionId: string;
      requestId: string;
      decision: PermissionDecision;
      message?: string;
      answers?: Record<string, string>;
    }
  | { type: 'sessions.list' }
  | { type: 'live.open'; sessionId: string | null; cwd: string | null; mode: SelectableMode | null; clientRef: string }
  | { type: 'live.takeover'; sessionId: string; force: boolean; mode: SelectableMode | null; clientRef: string }
  | { type: 'live.input'; liveId: string; text: string }
  | { type: 'live.interrupt'; liveId: string }
  | { type: 'live.close'; liveId: string }
  | { type: 'live.mode'; liveId: string; mode: SelectableMode }
  | {
      type: 'permission.respond';
      liveId: string;
      requestId: string;
      decision: 'allow' | 'allowAlways' | 'deny';
      message?: string;
      answers?: Record<string, string>;
    };

export type ServerMsg =
  | { type: 'hello'; serverTime: number; home: string }
  | { type: 'usage'; usage: PlanUsage }
  | { type: 'cli.state'; cli: CliState }
  | { type: 'cli.ended'; sessionId: string }
  | { type: 'cli.suggestionText'; sessionId: string; text: string }
  | { type: 'tmux.sessions'; items: TmuxSessionInfo[] }
  | { type: 'term.data'; termId: string; data: string }
  | { type: 'term.exit'; termId: string; message: string }
  // 表示中のペインの履歴 (色付き。tmux が保持している分)
  | { type: 'term.history'; termId: string; text: string }
  // ~/.zsh_history から、prefix で始まるコマンド (新しい順)
  | { type: 'shell.history'; prefix: string; items: string[] }
  | { type: 'delete.done'; clientRef: string; results: DeleteResult[] }
  | { type: 'term.complete'; termId: string; line: string; items: { value: string; description: string | null }[] }
  | { type: 'cli.shellReady'; clientRef: string; sessionId: string; session: string; pane: string }
  | { type: 'tmux.panes'; session: string; items: TmuxPaneInfo[] }
  | { type: 'cli.subagent'; sessionId: string; agentId: string; messages: UiMessage[] }
  | { type: 'cli.taskOutput'; sessionId: string; taskId: string; text: string; truncated: boolean }
  | { type: 'cli.commands'; sessionId: string; items: CommandInfo[]; models: ModelOption[] }
  | { type: 'cli.messages'; sessionId: string; messages: UiMessage[]; reset: boolean }
  | { type: 'cli.screen'; target: CliTarget; text: string; width: number }
  | { type: 'cli.created'; clientRef: string; sessionId: string | null; paneId: string }
  | { type: 'pong'; serverTime: number }
  | { type: 'error'; message: string; liveId?: string }
  | { type: 'sessions'; items: SessionSummary[] }
  | { type: 'live.opened'; liveId: string; clientRef: string }
  | { type: 'live.state'; live: LiveState }
  | { type: 'live.messages'; liveId: string; messages: UiMessage[]; reset: boolean }
  | { type: 'live.delta'; liveId: string; text: string }
  | { type: 'live.result'; liveId: string; ok: boolean; detail: string }
  | { type: 'live.notice'; liveId: string; text: string };
