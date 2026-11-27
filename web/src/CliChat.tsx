import { useEffect, useRef, useState } from 'preact/hooks';
import type { CommandInfo, ModelOption, PlanUsage, SelectableMode, UiBlock, UiMessage, UsageWindow } from '../../server/protocol.ts';
import { Message, type ToolResult } from './Message.tsx';
import { BackgroundSheet, runningCount, visibleItems } from './Background.tsx';
import { CliComposer, MODE_TEXT } from './CliComposer.tsx';
import { Icon } from './Icon.tsx';
import { ModeSwitch } from './ModeSwitch.tsx';
import { PaneSheet } from './Terminal.tsx';
import type { TmuxPaneInfo } from '../../server/protocol.ts';
import { scrollToBottom } from './motion.ts';
import { Sheet } from './Sheet.tsx';
import { Spinner } from './Spinner.tsx';
import { PermissionCard, type Respond } from './Permission.tsx';
import { ScreenPanel } from './ScreenPanel.tsx';
import type { CliView, Screen } from './store.ts';
import { shortPath, tailPath } from './util.ts';

const STATUS_LABEL = { running: '処理中…', waiting: '確認待ち', idle: '待機中', unknown: '状態不明' } as const;

/** 一覧の上段に出すエイリアス。その他はフルIDで下段に出す */
const MAIN_ALIASES = ['default', 'opus', 'fable', 'sonnet', 'haiku'];

/** 現在のモデル (ID か、切替直後のエイリアス) に対応する選択肢 */
const findModel = (models: ModelOption[], current: string | null): ModelOption | undefined =>
  current === null
    ? undefined
    : models.find((m) => m.value === current && MAIN_ALIASES.includes(m.value)) ??
      models.find((m) => m.resolved === current.replace(/\[.*\]$/, '') && m.value !== 'default') ??
      models.find((m) => m.value === current);

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** claude-opus-5-5 → Opus 5.5、エイリアス (opus) → Opus */
const modelLabel = (id: string | null): string => {
  if (id === null) return 'モデル';
  const m = id.match(/^claude-([a-z]+)-(\d+)-(\d+)/);
  return m === null ? cap(id.replace(/\[.*\]$/, '')) : `${cap(m[1]!)} ${m[2]}.${m[3]}`;
};

const ModelSheet = ({ current, effort, models, onPick, onClose }: { current: string | null; effort: string | null; models: ModelOption[] | null; onPick: (cmd: string) => void; onClose: () => void }) => {
  const [showAll, setShowAll] = useState(false);
  const cur = models === null ? undefined : findModel(models, current);
  const main = (models ?? []).filter((m) => MAIN_ALIASES.includes(m.value));
  const others = (models ?? []).filter((m) => !MAIN_ALIASES.includes(m.value));
  const chip = (m: ModelOption, close: () => void) => (
    <button
      type="button"
      class={`chip big ${cur?.value === m.value ? 'selected' : ''}`}
      key={m.value}
      onClick={() => {
        onPick(`/model ${m.value}`);
        close();
      }}
    >
      {m.value === 'default' ? '既定' : m.displayName}
    </button>
  );
  return (
    <Sheet onClose={onClose}>
      {(close) => (
        <>
          <div class="sheet-head">
            <strong>モデル・推論の強さ</strong>
            <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
          </div>
          <div class="sheet-body">
            <div class="muted small">現在: {cur?.displayName ?? modelLabel(current)} · effort {effort ?? '不明'}</div>
            <h2>モデル</h2>
            {models === null ? (
              <p class="muted small">読み込み中…</p>
            ) : (
              <>
                <div class="chips">{main.map((m) => chip(m, close))}</div>
                {others.length > 0 && (
                  <button type="button" class="link" onClick={() => setShowAll(!showAll)}>
                    {showAll ? '他のモデルを隠す' : `他のモデル (${others.length})`}
                  </button>
                )}
                {showAll && <div class="chips">{others.map((m) => chip(m, close))}</div>}
              </>
            )}
            <h2>推論の強さ (effort)</h2>
            {cur === undefined ? (
              <p class="muted small">{models === null ? '読み込み中…' : '現在のモデルが分からないため選べません (一度メッセージを送ると判明します)'}</p>
            ) : cur.efforts === null ? (
              <p class="muted small">{cur.displayName} はエフォートの指定に対応していません</p>
            ) : (
              <div class="chips">
                {cur.efforts.map((e) => (
                  <button
                    type="button"
                    class={`chip big ${effort === e ? 'selected' : ''}`}
                    key={e}
                    onClick={() => {
                      onPick(`/effort ${e}`);
                      close();
                    }}
                  >
                    {e}
                  </button>
                ))}
              </div>
            )}
            <p class="muted small">CLI の /model・/effort を送ります。CLI と同じく、新しいセッションの既定値としても保存されます。</p>
          </div>
        </>
      )}
    </Sheet>
  );
};

const MODE_OPTIONS: { mode: SelectableMode; desc: string }[] = [
  { mode: 'default', desc: 'ツールの実行ごとに確認する' },
  { mode: 'acceptEdits', desc: 'ファイル編集は自動で許可、それ以外は確認' },
  { mode: 'plan', desc: '計画だけ立て、実行はしない' },
  { mode: 'auto', desc: 'AI が安全と判断したものは自動で許可' },
];

const ModeSheet = ({ current, onPick, onClose }: { current: string | null; onPick: (m: SelectableMode) => void; onClose: () => void }) => (
  <Sheet onClose={onClose}>
    {(close) => (
      <>
        <div class="sheet-head">
          <strong>権限モード</strong>
          <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
        </div>
        <ul class="cmd-list">
          {MODE_OPTIONS.map((o) => (
            <li key={o.mode}>
              <button
                type="button"
                class={`cmd ${current === o.mode ? 'cmd-selected' : ''}`}
                onClick={() => {
                  onPick(o.mode);
                  close();
                }}
              >
                <span class="cmd-name">{MODE_TEXT[o.mode]}</span>
                <span class="cmd-desc">{o.desc}</span>
              </button>
            </li>
          ))}
        </ul>
      </>
    )}
  </Sheet>
);

const isRecap = (m: UiMessage): boolean => m.blocks.some((b) => b.kind === 'recap');
const isUserTurn = (m: UiMessage): boolean => m.role === 'user' && m.blocks.some((b) => b.kind === 'text' || b.kind === 'command');

/**
 * 振り返り (recap) は最新の1件だけ表示し、その後に会話が始まっていれば消す
 */
const lastIndex = <T,>(xs: readonly T[], pred: (x: T) => boolean): number => {
  for (let i = xs.length - 1; i >= 0; i--) if (pred(xs[i] as T)) return i;
  return -1;
};

const visibleMessages = (all: UiMessage[]): UiMessage[] => {
  const lastRecap = lastIndex(all, isRecap);
  const lastUser = lastIndex(all, isUserTurn);
  const keep = lastRecap > lastUser ? lastRecap : -1;
  return all.filter((m, i) => !isRecap(m) || i === keep);
};

/** 512345 → 512k */
export const fmtTokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

const fmtTime = (iso: string | null): string => {
  if (iso === null) return '不明';
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString('ja-JP', sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const usageLabelOf = (ctx: number | null, u: PlanUsage | null): string | null => {
  const parts = [
    ...(ctx !== null ? [`ctx ${fmtTokens(ctx)}`] : []),
    ...(u?.fiveHour != null ? [`5h ${Math.round(u.fiveHour.percent)}%`] : []),
    ...(u?.sevenDay != null ? [`7d ${Math.round(u.sevenDay.percent)}%`] : []),
  ];
  return parts.length === 0 ? null : parts.join(' · ');
};

const Bar = ({ label, w }: { label: string; w: UsageWindow | null }) =>
  w === null ? null : (
    <div class="usage-row">
      <div class="usage-row-head">
        <span>{label}</span>
        <span>
          <strong>{Math.round(w.percent)}%</strong> <span class="muted small">リセット {fmtTime(w.resetsAt)}</span>
        </span>
      </div>
      <div class="usage-bar">
        <div class={`usage-fill ${w.percent >= 80 ? 'hot' : ''}`} style={{ width: `${Math.min(100, Math.max(0, w.percent))}%` }} />
      </div>
    </div>
  );

const UsageSheet = ({ ctx, usage, onRefresh, onClose }: { ctx: number | null; usage: PlanUsage | null; onRefresh: () => void; onClose: () => void }) => {
  useEffect(onRefresh, []); // 開いたときに最新値を取り直す (サーバー側で2分に1回まで)
  return (
    <Sheet onClose={onClose}>
      {(close) => (
        <>
          <div class="sheet-head">
            <strong>使用量</strong>
            <button type="button" class="icon-btn" onClick={onRefresh} aria-label="更新"><Icon name="refresh" /></button>
            <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
          </div>
          <div class="sheet-body">
            <h2>このセッション</h2>
            <p>コンテキスト: <strong>{ctx === null ? '不明' : `${ctx.toLocaleString()} トークン`}</strong></p>
            <h2>プラン (アカウント全体)</h2>
            {usage === null ? (
              <p class="muted small">取得できていません</p>
            ) : (
              <>
                <Bar label="5時間" w={usage.fiveHour} />
                <Bar label="7日" w={usage.sevenDay} />
                <Bar label="7日 (Opus)" w={usage.sevenDayOpus} />
                <Bar label="7日 (Sonnet)" w={usage.sevenDaySonnet} />
                <p class="muted small">
                  取得: {new Date(usage.fetchedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  {usage.source === 'cache' ? ' (CLI のキャッシュ)' : ''}
                </p>
              </>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
};

type Props = {
  sessionId: string;
  view: CliView | undefined;
  home: string;
  connected: boolean;
  screen: Screen | null;
  onBack: () => void;
  onSend: (text: string) => boolean;
  onKeys: (keys: string[]) => void;
  requestScreen: () => void;
  onResume: () => void;
  respond: Respond;
  commands: CommandInfo[] | null;
  models: ModelOption[] | null;
  requestCommands: () => void;
  onMode: (mode: SelectableMode) => void;
  usage: PlanUsage | null;
  onRefreshUsage: () => void;
  subagents: Record<string, UiMessage[]>;
  taskOutputs: Record<string, { text: string; truncated: boolean }>;
  requestSubagent: (agentId: string) => void;
  requestTaskOutput: (taskId: string) => void;
  stopTask: (taskId: string) => void;
  expandSuggestion: () => void;
  expandedSuggestion: { text: string; at: number } | null;
  onOpenShell: () => void;
  opening: boolean;
  // 同じ tmux セッションの他の Claude の数と、ペインの選択
  siblingClaudes: number;
  panes: TmuxPaneInfo[] | null;
  requestPanes: () => void;
  onPickPane: (p: TmuxPaneInfo) => void;
};

export const CliChat = ({ sessionId, view, home, connected, screen, onBack, onSend, onKeys, requestScreen, onResume, respond, commands, models, requestCommands, onMode, usage, onRefreshUsage, subagents, taskOutputs, requestSubagent, requestTaskOutput, stopTask, expandSuggestion, expandedSuggestion, onOpenShell, opening, siblingClaudes, panes, requestPanes, onPickPane }: Props) => {
  const [showPanes, setShowPanes] = useState(false);
  const [showBg, setShowBg] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showMode, setShowMode] = useState(false);
  const [showScreen, setShowScreen] = useState(false);
  const [showModel, setShowModel] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const state = view?.state ?? null;
  const messages = visibleMessages(view?.messages ?? []);
  const pending = state?.pending ?? [];
  const results = new Map(
    messages.flatMap((m) => m.blocks.flatMap((b: UiBlock): [string, ToolResult][] => (b.kind === 'tool_result' ? [[b.toolUseId, b]] : []))),
  );
  // 履歴の初回表示は一瞬で、その後の追加は滑らかに一番下へ
  const initialScrolled = useRef(false);
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null || view?.loaded !== true) return;
    if (!initialScrolled.current) {
      initialScrolled.current = true;
      scrollToBottom(el, false);
      return;
    }
    if (stick.current) requestAnimationFrame(() => scrollToBottom(el, true));
  }, [view?.loaded, messages.length, pending.length, showScreen, state?.status]);
  // 初回表示より後に届いたメッセージだけ登場アニメーションを付ける
  const firstCount = useRef<number | null>(null);
  if (firstCount.current === null && view?.loaded === true) firstCount.current = messages.length;

  // Claude の返答が届いたら、読んでいる位置に関係なく一番下までスクロールする
  const assistantCount = messages.filter((m) => m.role === 'assistant' && m.blocks.some((b) => b.kind === 'text')).length;
  const prevAssistant = useRef<number | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    const prev = prevAssistant.current;
    prevAssistant.current = assistantCount;
    if (el === null || prev === null || assistantCount <= prev) return;
    requestAnimationFrame(() => scrollToBottom(el, true));
    stick.current = true;
  }, [assistantCount]);

  // 対話型のスラッシュコマンド (/usage など) は画面にしか出ないので、
  // 送信後2秒以内に履歴へ出力が現れなければ画面パネルを開く
  const [slashSentAt, setSlashSentAt] = useState<{ at: number; count: number } | null>(null);
  useEffect(() => {
    if (slashSentAt === null) return;
    const t = setTimeout(() => {
      const fresh = messages.slice(slashSentAt.count);
      const hasOutput = fresh.some((m) => m.blocks.some((b) => b.kind === 'command_output' || (m.role === 'assistant' && b.kind === 'text')));
      if (!hasOutput) setShowScreen(true);
      setSlashSentAt(null);
    }, 2000);
    return () => clearTimeout(t);
  }, [slashSentAt, messages.length]);
  const send = (text: string): boolean => {
    const ok = onSend(text);
    if (ok) {
      // 送信したら最下部へ。送った文が履歴に反映されたときも追従する
      stick.current = true;
      const el = scrollRef.current;
      if (el !== null) requestAnimationFrame(() => scrollToBottom(el, true));
    }
    if (ok && text.startsWith('/')) setSlashSentAt({ at: Date.now(), count: messages.length });
    return ok;
  };

  const operable = state !== null && state.paneId !== null;
  const running = state?.status === 'running';
  // フックで捕まえられない確認 (初回の信頼確認など) は画面で答える
  const needsScreen = state?.status === 'waiting' && pending.length === 0;

  return (
    <div class="page">
      <div class="bar-wrap">
      <header class="bar">
        <button type="button" class="icon-btn" onClick={onBack} aria-label="戻る"><Icon name="back" /></button>
        <div class="bar-title">
          <div class="cwd" title={state?.cwd ?? ''}>{tailPath(shortPath(state?.cwd ?? null, home))}</div>
          <div class="muted small">
            {state === null ? '終了済み' : STATUS_LABEL[state.status]}
            {state !== null && state.paneId === null && ' · 閲覧のみ (tmux外)'}
            {state?.tmuxSession != null && ` · ${state.tmuxSession}`}
            {!connected && <span class="ng"> · 再接続中</span>}
          </div>
        </div>
        {operable && (
          <button
            type="button"
            class="model-btn"
            onClick={() => {
              if (models === null) requestCommands();
              setShowModel(true);
            }}
            aria-label="モデル"
          >
            <span class="model-name">{modelLabel(state?.model ?? null)}</span>
            {state?.effort != null && <span class="model-effort">{state.effort}</span>}
          </button>
        )}
        {visibleItems(state?.background ?? []).length > 0 && (
          <button type="button" class="icon-btn bg-btn" onClick={() => setShowBg(true)} aria-label="バックグラウンド">
            <Icon name="layers" />
            {runningCount(state?.background ?? []) > 0 && <span class="bg-badge">{runningCount(state?.background ?? [])}</span>}
          </button>
        )}
        {operable && (
          <button type="button" class={`icon-btn ${showScreen ? 'active' : ''}`} onClick={() => setShowScreen(!showScreen)} aria-label="tmux画面">
            <Icon name="terminal" />
          </button>
        )}
      </header>
      {operable && state?.tmuxSession != null && (
        <ModeSwitch
          current="claude"
          claudeRunning={false}
          busy={opening}
          claudeMenu={siblingClaudes > 0}
          onClaude={() => {
            requestPanes();
            setShowPanes(true);
          }}
          onShell={onOpenShell}
        />
      )}
      {showPanes && <PaneSheet panes={panes} only="claude" current={state?.paneId ?? null} home={home} onPick={onPickPane} onClose={() => setShowPanes(false)} />}
      </div>
      <div
        class="scroll chat"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {view?.loaded !== true && <p class="muted">読み込み中…</p>}
        {view?.loaded === true && messages.length === 0 && <p class="muted">まだメッセージはありません。</p>}
        {messages.map((m, i) => (
          <Message key={m.uuid} m={m} results={results} enter={firstCount.current !== null && i >= firstCount.current} />
        ))}
        {pending.map((p) => (
          <PermissionCard key={p.requestId} req={p} respond={respond} />
        ))}
        {running && pending.length === 0 && <Spinner info={state?.spinner ?? null} />}
        {needsScreen && !showScreen && (
          <div class="warnbox">
            CLIが確認を求めています。
            <button type="button" class="link" onClick={() => setShowScreen(true)}>画面を開いて回答</button>
          </div>
        )}
        {state === null && (
          <div class="warnbox">
            CLIは終了しています。
            <div class="row">
              <button type="button" onClick={onResume}>tmuxで再開</button>
            </div>
          </div>
        )}
      </div>
      {showScreen && operable && (
        <ScreenPanel key="screen" target={{ sessionId }} screen={screen} request={requestScreen} sendKeys={onKeys} onClose={() => setShowScreen(false)} />
      )}
      <CliComposer
        onSend={send}
        running={running}
        onInterrupt={() => onKeys(['Escape'])}
        disabled={!connected || !operable}
        placeholder={operable ? 'メッセージを入力' : state === null ? '終了済み' : '閲覧のみ (tmux外のCLI)'}
        commands={commands}
        requestCommands={requestCommands}
        suggestion={state?.status === 'idle' ? (state.suggestion ?? null) : null}
        expandSuggestion={expandSuggestion}
        expandedSuggestion={expandedSuggestion}
        mode={state?.mode ?? null}
        onModeClick={() => setShowMode(true)}
        usageLabel={usageLabelOf(state?.contextTokens ?? null, usage)}
        onUsageClick={() => setShowUsage(true)}
      />
      {showUsage && <UsageSheet ctx={state?.contextTokens ?? null} usage={usage} onRefresh={onRefreshUsage} onClose={() => setShowUsage(false)} />}
      {showBg && (
        <BackgroundSheet
          items={state?.background ?? []}
          subagents={subagents}
          outputs={taskOutputs}
          sessionId={sessionId}
          requestSubagent={requestSubagent}
          requestOutput={requestTaskOutput}
          stopTask={stopTask}
          onClose={() => setShowBg(false)}
        />
      )}
      {showMode && <ModeSheet current={state?.mode ?? null} onPick={onMode} onClose={() => setShowMode(false)} />}
      {showModel && (
        <ModelSheet
          current={state?.model ?? null}
          effort={state?.effort ?? null}
          models={models}
          onClose={() => setShowModel(false)}
          onPick={(cmd) => void send(cmd)}
        />
      )}
    </div>
  );
};

/** 起動直後でセッション未登録のペイン (初回の信頼確認など) */
export const PaneOnly = ({ paneId, screen, onBack, onKeys, requestScreen }: { paneId: string; screen: Screen | null; onBack: () => void; onKeys: (k: string[]) => void; requestScreen: () => void }) => (
  <div class="page">
    <header class="bar">
      <button type="button" class="icon-btn" onClick={onBack} aria-label="戻る"><Icon name="back" /></button>
      <div class="bar-title">
        <div class="cwd">CLI 起動中</div>
        <div class="muted small">初回の確認があれば画面で回答してください</div>
      </div>
    </header>
    <div class="scroll" />
    <ScreenPanel target={{ paneId }} screen={screen} request={requestScreen} sendKeys={onKeys} />
  </div>
);
