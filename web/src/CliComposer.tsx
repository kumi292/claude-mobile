import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CommandInfo } from '../../server/protocol.ts';
import { Icon } from './Icon.tsx';
import { Sheet } from './Sheet.tsx';

export const MODE_TEXT: Record<string, string> = {
  default: '確認あり',
  acceptEdits: '編集は自動',
  plan: 'プラン',
  auto: 'auto',
  bypassPermissions: '確認なし',
};

type Upload = { name: string; state: 'uploading' | 'error'; error?: string };

const uploadFiles = async (files: File[]): Promise<string[]> => {
  const fd = new FormData();
  files.forEach((f) => fd.append('file', f, f.name));
  const res = await fetch('/api/upload', { method: 'POST', body: fd });
  const j = (await res.json().catch(() => ({}))) as { paths?: string[]; error?: string };
  if (!res.ok || j.paths === undefined) throw new Error(j.error ?? `アップロードに失敗しました (HTTP ${res.status})`);
  return j.paths;
};

/** パスに空白などがあると @メンションが途切れるため引用符で囲む */
const mention = (path: string): string => (/[\s"']/.test(path) ? `@"${path}"` : `@${path}`);

const CommandPicker = ({ items, onPick, onClose }: { items: CommandInfo[] | null; onPick: (c: CommandInfo) => void; onClose: () => void }) => {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const f = q.trim().toLowerCase().replace(/^\//, '');
    return (items ?? []).filter((c) => f === '' || c.name.toLowerCase().includes(f) || c.description.toLowerCase().includes(f));
  }, [items, q]);
  return (
    <Sheet onClose={onClose}>
      {(close) => (
        <>
          <div class="sheet-head">
            <input value={q} onInput={(e) => setQ(e.currentTarget.value)} placeholder="コマンド・スキルを検索" autocapitalize="off" autocorrect="off" spellcheck={false} />
            <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" /></button>
          </div>
          <ul class="cmd-list">
            {items === null && <li class="muted small">読み込み中…</li>}
            {shown.map((c) => (
              <li key={c.name}>
                <button type="button" class="cmd" onClick={() => { onPick(c); close(); }}>
                  <span class="cmd-name">/{c.name}{c.argumentHint !== '' && <span class="muted"> {c.argumentHint}</span>}</span>
                  {c.description !== '' && <span class="cmd-desc">{c.description}</span>}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </Sheet>
  );
};

type Props = {
  disabled: boolean;
  placeholder: string;
  running: boolean;
  onSend: (text: string) => boolean;
  onInterrupt: () => void;
  commands: CommandInfo[] | null;
  requestCommands: () => void;
  suggestion: string | null;
  // 案が省略されている (… で終わる) ときに全文を取りに行く。届いた全文は expandedSuggestion で渡される
  expandSuggestion: () => void;
  expandedSuggestion: { text: string; at: number } | null;
  mode: string | null;
  onModeClick: () => void;
  usageLabel: string | null;
  onUsageClick: () => void;
};

export const CliComposer = ({ disabled, placeholder, running, onSend, onInterrupt, commands, requestCommands, suggestion, expandSuggestion, expandedSuggestion, mode, onModeClick, usageLabel, onUsageClick }: Props) => {
  const [text, setText] = useState('');
  const [picker, setPicker] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // 再接続中などで無効になるとき、フォーカスを残すとキーボードだけが残り、変換候補が出ない状態になりうる
  useEffect(() => {
    if (disabled && document.activeElement === ref.current) ref.current?.blur();
  }, [disabled]);

  const insert = (s: string, atStart: boolean): void => {
    setText((t) => (atStart ? `${s}${t.replace(/^\/\S*\s*/, '')}` : t === '' || t.endsWith(' ') || t.endsWith('\n') ? `${t}${s}` : `${t} ${s}`));
    requestAnimationFrame(() => ref.current?.focus());
  };

  // 全文が届いたら入力欄に入れる (届くまでの間は案のボタンを無効にする)
  const [expanding, setExpanding] = useState(false);
  const seenExpanded = useRef(expandedSuggestion?.at ?? 0);
  useEffect(() => {
    if (expandedSuggestion === null || expandedSuggestion.at === seenExpanded.current) return;
    seenExpanded.current = expandedSuggestion.at;
    setExpanding(false);
    if (text === '') insert(expandedSuggestion.text, false);
  }, [expandedSuggestion]);
  useEffect(() => {
    if (!expanding) return;
    const t = setTimeout(() => setExpanding(false), 5000); // 失敗時はエラー表示が出るので、ボタンだけ戻す
    return () => clearTimeout(t);
  }, [expanding]);
  const applySuggestion = (s: string): void => {
    if (!s.endsWith('\u2026')) {
      insert(s, false);
      return;
    }
    setExpanding(true);
    expandSuggestion();
  };

  const submit = (): void => {
    const t = text.trim();
    if (t !== '' && onSend(t)) setText('');
  };

  const onFiles = async (list: FileList | null): Promise<void> => {
    const files = list === null ? [] : [...list];
    if (files.length === 0) return;
    setUploads(files.map((f) => ({ name: f.name, state: 'uploading' })));
    try {
      const paths = await uploadFiles(files);
      // アップロード先は7日で消える一時置き場なので、Claude にもそう伝える
      insert(`${paths.map((p) => `${mention(p)} （一時ファイル）`).join(' ')} `, false);
      setUploads([]);
    } catch (e) {
      setUploads([{ name: files.map((f) => f.name).join(', '), state: 'error', error: e instanceof Error ? e.message : String(e) }]);
    } finally {
      if (fileRef.current !== null) fileRef.current.value = '';
    }
  };

  const busyUpload = uploads.some((u) => u.state === 'uploading');

  return (
    <div class="composer-wrap">
      {uploads.length > 0 && (
        <div class={`upload-status ${uploads.some((u) => u.state === 'error') ? 'ng' : 'muted'}`} onClick={() => !busyUpload && setUploads([])}>
          {uploads.map((u) => (u.state === 'uploading' ? `アップロード中: ${u.name}` : `${u.error ?? '失敗'} (タップで閉じる)`)).join(' / ')}
        </div>
      )}
      {!disabled && (
        <div class="composer-meta">
          <button type="button" class={`mode-chip mode-${mode ?? 'unknown'}`} onClick={onModeClick}>
            {MODE_TEXT[mode ?? ''] ?? 'モード不明'}
          </button>
          {usageLabel !== null && (
            <button type="button" class="usage-chip" onClick={onUsageClick}>
              {usageLabel}
            </button>
          )}
        </div>
      )}
      {suggestion !== null && text === '' && !disabled && (
        <button type="button" class="suggestion" disabled={expanding} onClick={() => applySuggestion(suggestion)}>
          <span class="suggestion-label">提案</span>
          <span class="suggestion-text">{suggestion}</span>
        </button>
      )}
      <div class="composer">
        <button type="button" class="icon-btn" disabled={disabled || busyUpload} onClick={() => fileRef.current?.click()} aria-label="ファイルを添付">
          <Icon name="attach" />
        </button>
        <button
          type="button"
          class="icon-btn"
          disabled={disabled}
          onClick={() => {
            if (commands === null) requestCommands();
            setPicker(true);
          }}
          aria-label="コマンド・スキル"
        >
          <Icon name="slash" />
        </button>
        <textarea
          ref={ref}
          rows={1}
          value={text}
          placeholder={placeholder}
          disabled={disabled}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {running ? (
          <button type="button" class="icon-btn danger-btn" onClick={onInterrupt} aria-label="中断">
            <Icon name="stop" />
          </button>
        ) : null}
        <button type="button" class="icon-btn send-btn" disabled={disabled || text.trim() === ''} onClick={submit} aria-label="送信">
          <Icon name="send" />
        </button>
      </div>
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => void onFiles(e.currentTarget.files)} />
      {picker && (
        <CommandPicker
          items={commands}
          onClose={() => setPicker(false)}
          onPick={(c) => insert(`/${c.name} `, true)}
        />
      )}
    </div>
  );
};
