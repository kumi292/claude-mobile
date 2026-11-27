import { CopyButton, CopyPre } from './CopyButton.tsx';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { BgItem, UiBlock, UiMessage } from '../../server/protocol.ts';
import { Message, type ToolResult } from './Message.tsx';
import { Icon } from './Icon.tsx';
import { useClosable } from './motion.ts';
import { Sheet } from './Sheet.tsx';

const STATUS_TEXT: Record<string, string> = {
  running: '実行中',
  completed: '完了',
  failed: '失敗',
  killed: '停止',
  stopped: '停止',
  published: '公開済み',
  exited: '終了',
};
const statusText = (s: string): string => STATUS_TEXT[s] ?? s;

/** 一覧に出すもの: 実行中のものだけ (完了・失敗・停止・終了・公開済みのアーティファクトは出さない) */
export const visibleItems = (items: readonly BgItem[]): BgItem[] => items.filter((i) => i.status === 'running');

export const runningCount = (items: readonly BgItem[]): number => items.filter((i) => i.status === 'running').length;

/** 一定間隔で取り直す (実行中のあいだだけ) */
const usePoll = (fetch: () => void, active: boolean, ms: number): void => {
  const ref = useRef(fetch);
  ref.current = fetch;
  useEffect(() => {
    ref.current();
    if (!active) return;
    const t = setInterval(() => ref.current(), ms);
    return () => clearInterval(t);
  }, [active]);
};

/** サブエージェントの会話 (読み取り専用・全画面) */
const AgentView = ({ item, messages, request, onClose }: { item: BgItem; messages: UiMessage[] | undefined; request: () => void; onClose: () => void }) => {
  const { closing, close } = useClosable(onClose);
  const scrollRef = useRef<HTMLDivElement>(null);
  usePoll(request, item.status === 'running', 2000);
  useEffect(() => {
    const el = scrollRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [messages?.length]);
  const results = new Map(
    (messages ?? []).flatMap((m) => m.blocks.flatMap((b: UiBlock): [string, ToolResult][] => (b.kind === 'tool_result' ? [[b.toolUseId, b]] : []))),
  );
  return (
    <div class={`overlay-page ${closing ? 'closing' : ''}`}>
      <header class="bar">
        <button type="button" class="icon-btn" onClick={close} aria-label="戻る"><Icon name="back" /></button>
        <div class="bar-title">
          <div class="cwd">{item.title}</div>
          <div class="muted small">サブエージェント{item.detail !== null ? ` · ${item.detail}` : ''} · {statusText(item.status)}</div>
        </div>
      </header>
      <div class="scroll chat" ref={scrollRef}>
        {messages === undefined && <p class="muted">読み込み中…</p>}
        {(messages ?? []).map((m) => (
          <Message key={m.uuid} m={m} results={results} />
        ))}
      </div>
    </div>
  );
};

/** バックグラウンドのシェルの出力 (実行中は1秒ごとに更新) */
const ShellView = ({
  item,
  output,
  request,
  onStop,
  onClose,
}: {
  item: BgItem;
  output: { text: string; truncated: boolean } | undefined;
  request: () => void;
  onStop: () => void;
  onClose: () => void;
}) => {
  const preRef = useRef<HTMLPreElement>(null);
  const [confirm, setConfirm] = useState(false);
  usePoll(request, item.status === 'running', 1000);
  useEffect(() => {
    const el = preRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [output?.text]);
  return (
    <Sheet onClose={onClose}>
      {(close) => (
        <>
          <div class="sheet-head">
            <strong class="ellipsis">{item.title}</strong>
            <span class={`status-pill st-${item.status}`}>{statusText(item.status)}</span>
            <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
          </div>
          <div class="sheet-body">
            {item.detail !== null && <CopyPre class="code" text={item.detail} />}
            <div class="copy-wrap">
              <pre class="screen shell-out" ref={preRef}>
                {output === undefined ? '読み込み中…' : `${output.truncated ? '…(先頭を省略)\n' : ''}${output.text || '(出力なし)'}`}
              </pre>
              {output !== undefined && output.text !== '' && <CopyButton text={output.text} label="出力をコピー" />}
            </div>
            {item.status === 'running' &&
              (confirm ? (
                <div class="row">
                  <span class="small">このシェルを止めますか？</span>
                  <button type="button" class="danger" onClick={() => { onStop(); setConfirm(false); }}>止める</button>
                  <button type="button" class="secondary" onClick={() => setConfirm(false)}>やめる</button>
                </div>
              ) : (
                <div class="row">
                  <button type="button" class="danger" onClick={() => setConfirm(true)}>
                    <Icon name="stop" size={16} /> 停止
                  </button>
                </div>
              ))}
          </div>
        </>
      )}
    </Sheet>
  );
};

type Props = {
  items: BgItem[];
  subagents: Record<string, UiMessage[]>;
  outputs: Record<string, { text: string; truncated: boolean }>;
  sessionId: string;
  requestSubagent: (agentId: string) => void;
  requestOutput: (taskId: string) => void;
  stopTask: (taskId: string) => void;
  onClose: () => void;
};

/** バックグラウンド処理の一覧 */
export const BackgroundSheet = ({ items, subagents, outputs, sessionId, requestSubagent, requestOutput, stopTask, onClose }: Props) => {
  const [openAgent, setOpenAgent] = useState<string | null>(null);
  const [openShell, setOpenShell] = useState<string | null>(null);
  const sections: { kind: BgItem['kind']; label: string }[] = [
    { kind: 'agent', label: 'サブエージェント' },
    { kind: 'shell', label: 'シェル' },
    { kind: 'artifact', label: 'アーティファクト' },
  ];
  const agent = items.find((i) => i.kind === 'agent' && i.id === openAgent);
  const shell = items.find((i) => i.kind === 'shell' && i.id === openShell);
  const shown = visibleItems(items);
  const icon = (k: BgItem['kind']) => (k === 'agent' ? 'agent' : k === 'shell' ? 'terminal' : 'external');
  return (
    <>
      <Sheet onClose={onClose}>
        {(close) => (
          <>
            <div class="sheet-head">
              <strong>バックグラウンド</strong>
              <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
            </div>
            <div class="sheet-body">
              {shown.length === 0 && <p class="muted small">実行中のバックグラウンド処理はありません</p>}
              {sections.map(({ kind, label }) => {
                const list = shown.filter((i) => i.kind === kind).reverse(); // 新しい順
                if (list.length === 0) return null;
                return (
                  <section key={kind}>
                    <h2>{label}</h2>
                    <ul class="bg-list">
                      {list.map((it) => {
                        const body = (
                          <>
                            <Icon name={icon(it.kind)} size={18} />
                            <span class="bg-main">
                              <span class="bg-title">{it.title}</span>
                              {it.kind !== 'artifact' && it.detail !== null && <span class="bg-detail">{it.detail}</span>}
                              {it.url !== null && <span class="bg-detail">{it.url}</span>}
                            </span>
                            <span class={`status-pill st-${it.status}`}>{statusText(it.status)}</span>
                          </>
                        );
                        return (
                          <li key={it.id}>
                            {it.kind === 'artifact' && it.url !== null ? (
                              <a class="bg-item" href={it.url} target="_blank" rel="noopener noreferrer">{body}</a>
                            ) : (
                              <button type="button" class="bg-item" onClick={() => (it.kind === 'agent' ? setOpenAgent(it.id) : setOpenShell(it.id))}>
                                {body}
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                );
              })}
            </div>
          </>
        )}
      </Sheet>
      {agent !== undefined && (
        <AgentView item={agent} messages={subagents[`${sessionId}:${agent.id}`]} request={() => requestSubagent(agent.id)} onClose={() => setOpenAgent(null)} />
      )}
      {shell !== undefined && (
        <ShellView
          item={shell}
          output={outputs[`${sessionId}:${shell.id}`]}
          request={() => requestOutput(shell.id)}
          onStop={() => stopTask(shell.id)}
          onClose={() => setOpenShell(null)}
        />
      )}
    </>
  );
};
