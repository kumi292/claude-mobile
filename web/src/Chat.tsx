import { useEffect, useRef, useState } from 'preact/hooks';
import { SELECTABLE_MODES, type SelectableMode, type UiBlock, type UiMessage } from '../../server/protocol.ts';
import { CopyButton, CopyPre } from './CopyButton.tsx';
import { DiffView, diffFromFileDiff, diffFromTool } from './DiffView.tsx';
import { Icon } from './Icon.tsx';
import { ThumbRow, fileUrl, imageMentions, isImagePath } from './ImageThumb.tsx';
import { Markdown } from './Markdown.tsx';
import { PermissionCard, type Respond } from './Permission.tsx';
import type { LiveView } from './store.ts';
import { MODE_LABELS, parseJsonObject, shortPath, tailPath, toolSummary } from './util.ts';

export type ToolResult = Extract<UiBlock, { kind: 'tool_result' }>;

const ToolUse = ({ block, result }: { block: Extract<UiBlock, { kind: 'tool_use' }>; result: ToolResult | undefined }) => {
  const input = parseJsonObject(block.input);
  const diff = diffFromTool(block.name, input);
  // ファイル変更は差分を折りたたみ表示 (結果はエラー時のみ表示)。SVG は現在のファイルを画像でも表示
  if (diff !== null) {
    return (
      <>
        <DiffView data={diff} error={result?.isError ? result.text : undefined} />
        {isImagePath(diff.path) && !result?.isError && <ThumbRow srcs={[{ src: fileUrl(diff.path), label: diff.path }]} />}
      </>
    );
  }
  // スクリーンショット等の画像は折りたたみの外に出して見えるようにする
  const shots = (result?.images ?? []).map((src) => ({ src }));
  return (
    <>
    <details class={`tool ${result?.isError ? 'error' : ''}`}>
      <summary>
        <span class="tool-name">{block.name}</span> <span class="tool-sum">{toolSummary(block.name, input)}</span>
        {result === undefined && <span class="spinner" />}
      </summary>
      <CopyPre class="code" text={block.input} />
      {result !== undefined && result.text !== '' && <CopyPre class="code result" text={result.text} />}
    </details>
    <ThumbRow srcs={shots} />
    {/* Bash 等でファイルが変わった場合も、CLI と同じく差分を出す */}
    {(result?.fileDiffs ?? []).map((fd) => (
      <DiffView key={fd.path} data={diffFromFileDiff(fd)} />
    ))}
    </>
  );
};

export const Message = ({ m, results, enter = false }: { m: UiMessage; results: Map<string, ToolResult>; enter?: boolean }) => {
  // tool_result は対応する tool_use 側にまとめて表示するので、ここでは除く
  const visible = m.blocks.filter((b) => !(b.kind === 'tool_result' && results.has(b.toolUseId)));
  if (visible.length === 0) return null;
  return (
    <div class={`msg ${m.role} ${enter ? 'enter' : ''}`}>
      {visible.map((b, i) => {
        switch (b.kind) {
          case 'text':
            return m.role === 'user' ? (
              <div key={i}>
                <div class="user-text">{b.text}</div>
                <ThumbRow srcs={imageMentions(b.text).map((p) => ({ src: fileUrl(p), label: p }))} />
                <div class="msg-actions"><CopyButton class="msg-copy" text={b.text} label="メッセージをコピー" /></div>
              </div>
            ) : (
              <div key={i}>
                <Markdown text={b.text} />
                <div class="msg-actions"><CopyButton class="msg-copy" text={b.text} label="メッセージをコピー" /></div>
              </div>
            );
          case 'thinking':
            return (
              <details key={i} class="thinking">
                <summary>思考</summary>
                <Markdown text={b.text} />
              </details>
            );
          case 'tool_use':
            return <ToolUse key={i} block={b} result={results.get(b.id)} />;
          case 'tool_result':
            return (
              <div key={i}>
                {b.text !== '' && <CopyPre class="code result" text={b.text} />}
                <ThumbRow srcs={b.images.map((src) => ({ src }))} />
              </div>
            );
          case 'image':
            return <ThumbRow key={i} srcs={[{ src: b.src }]} />;
          case 'command':
            return <div key={i} class="cmd-chip">{b.text}</div>;
          case 'command_output':
            return <CopyPre key={i} class={`code cmd-out ${b.isError ? 'ng' : ''}`} text={b.text} />;
          case 'recap':
            return (
              <div key={i} class="recap">
                <div class="recap-label">振り返り</div>
                <Markdown text={b.text} />
              </div>
            );
          case 'notice':
            return <div key={i} class="muted small notice-line">{b.text}</div>;
          case 'other':
            return <div key={i} class="muted small">[{b.label}]</div>;
        }
      })}
    </div>
  );
};

export const Composer = ({ onSend, running, onInterrupt, disabled, placeholder }: { onSend: (t: string) => boolean; running: boolean; onInterrupt: () => void; disabled: boolean; placeholder?: string }) => {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);
  const submit = () => {
    const t = text.trim();
    if (t !== '' && onSend(t)) setText('');
  };
  return (
    <div class="composer">
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={placeholder ?? "メッセージを入力"}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          // 物理キーボード用: Cmd/Ctrl+Enter で送信 (IME変換中は無視)
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {running && (
        <button type="button" class="danger" onClick={onInterrupt}>中断</button>
      )}
      <button type="button" disabled={disabled || text.trim() === ''} onClick={submit}>送信</button>
    </div>
  );
};

type Props = {
  view: LiveView;
  home: string;
  connected: boolean;
  onBack: () => void;
  onSend: (text: string) => boolean;
  onInterrupt: () => void;
  onMode: (mode: SelectableMode) => void;
  onClose: () => void;
  respond: Respond;
};

export const Chat = ({ view, home, connected, onBack, onSend, onInterrupt, onMode, onClose, respond }: Props) => {
  const { state, messages, delta, notices } = view;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const results = new Map(
    messages.flatMap((m) => m.blocks.flatMap((b): [string, ToolResult][] => (b.kind === 'tool_result' ? [[b.toolUseId, b]] : []))),
  );
  useEffect(() => {
    const el = scrollRef.current;
    if (el !== null && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, delta, state.pending.length]);
  const lastNotice = notices[notices.length - 1];
  const running = state.state === 'running';
  return (
    <div class="page">
      <header class="bar">
        <button type="button" class="icon-btn" onClick={onBack} aria-label="戻る"><Icon name="back" /></button>
        <div class="bar-title">
          <div class="cwd" title={state.cwd}>{tailPath(shortPath(state.cwd, home))}</div>
          <div class="muted small">
            {running ? '実行中…' : state.state === 'starting' ? '起動中…' : '待機中'}
            {state.model !== null && ` · ${state.model}`}
            {!connected && <span class="ng"> · 再接続中</span>}
          </div>
        </div>
        <select value={state.mode ?? ''} onChange={(e) => onMode(e.currentTarget.value as SelectableMode)}>
          {state.mode !== null && !(SELECTABLE_MODES as readonly string[]).includes(state.mode) && <option value={state.mode}>{state.mode}</option>}
          {state.mode === null && <option value="">(設定に従う)</option>}
          {SELECTABLE_MODES.map((m) => (
            <option key={m} value={m}>{MODE_LABELS[m]}</option>
          ))}
        </select>
      </header>
      <div
        class="scroll chat"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {messages.length === 0 && <p class="muted">メッセージを送るとセッションが始まります。</p>}
        {messages.map((m) => (
          <Message key={m.uuid} m={m} results={results} />
        ))}
        {delta !== '' && <div class="msg assistant streaming">{delta}</div>}
        {state.pending.map((p) => (
          <PermissionCard key={p.requestId} req={p} respond={respond} />
        ))}
        {lastNotice !== undefined && !running && (
          <div class={`notice ${lastNotice.ok === false ? 'ng' : 'muted'}`}>{lastNotice.text}</div>
        )}
        <div class="row end">
          <button type="button" class="link" onClick={onClose}>セッションを終了 (PCで再開する前に)</button>
        </div>
      </div>
      <Composer onSend={onSend} running={running} onInterrupt={onInterrupt} disabled={!connected} />
    </div>
  );
};
