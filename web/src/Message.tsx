import type { UiBlock, UiMessage } from '../../server/protocol.ts';
import { CopyButton, CopyPre } from './CopyButton.tsx';
import { DiffView, diffFromFileDiff, diffFromTool } from './DiffView.tsx';
import { ThumbRow, fileUrl, imageMentions, isImagePath } from './ImageThumb.tsx';
import { Markdown } from './Markdown.tsx';
import { parseJsonObject, toolSummary } from './util.ts';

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
