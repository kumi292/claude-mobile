import type { UiBlock, UiMessage } from './protocol.ts';

const MAX_TEXT = 20_000; // ツール結果など巨大なテキストの送信上限

const truncate = (s: string, max = MAX_TEXT): string =>
  s.length <= max ? s : `${s.slice(0, max)}\n… (${s.length - max} 文字省略)`;

/** JSON 全体ではなく各文字列を切り詰める (表示側で JSON.parse できるように) */
const truncateDeep = (v: unknown): unknown =>
  typeof v === 'string'
    ? truncate(v)
    : Array.isArray(v)
      ? v.map(truncateDeep)
      : typeof v === 'object' && v !== null
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, truncateDeep(x)]))
        : v;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 画像データを保存して表示用URLを返す関数。省略時は画像を [image] と表示する */
export type ImageSink = (mediaType: string, base64: string) => string;

const imageSource = (c: unknown): { mediaType: string; data: string } | null => {
  if (!isRecord(c) || c['type'] !== 'image' || !isRecord(c['source'])) return null;
  const src = c['source'];
  return src['type'] === 'base64' && typeof src['data'] === 'string' ? { mediaType: str(src['media_type']) || 'image/png', data: src['data'] } : null;
};

const toolResultParts = (content: unknown, sink: ImageSink | undefined): { text: string; images: string[] } => {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  const images: string[] = [];
  const texts = content.map((c) => {
    if (isRecord(c) && c['type'] === 'text') return str(c['text']);
    const img = imageSource(c);
    if (img !== null && sink !== undefined) {
      images.push(sink(img.mediaType, img.data));
      return '';
    }
    return isRecord(c) ? `[${str(c['type'])}]` : '';
  });
  return { text: texts.filter((t) => t !== '').join('\n'), images };
};

const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;
const tag = (src: string, name: string): string | null => {
  const m = src.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m === null ? null : (m[1] ?? '').replace(ANSI, '').trim();
};

/**
 * CLI がトランスクリプトに残すタグ付きテキスト (スラッシュコマンド・!シェル・通知) を表示用に変換。
 * 該当しなければ undefined、表示しないものは null
 */
const fromTaggedText = (text: string): UiBlock | null | undefined => {
  const t = text.trim();
  if (!t.startsWith('<')) return undefined;
  if (t.startsWith('<local-command-caveat>')) return null;
  const name = tag(t, 'command-name');
  if (name !== null) {
    const args = tag(t, 'command-args') ?? '';
    return { kind: 'command', text: args === '' ? name : `${name} ${args}` };
  }
  const stdout = tag(t, 'local-command-stdout');
  const stderr = tag(t, 'local-command-stderr');
  if (stdout !== null || stderr !== null) {
    const out = [stdout, stderr].filter((x): x is string => x !== null && x !== '' && x !== '(no content)').join('\n');
    return out === '' ? null : { kind: 'command_output', text: truncate(out), isError: (stderr ?? '') !== '' };
  }
  const bashIn = tag(t, 'bash-input');
  if (bashIn !== null) return { kind: 'command', text: `! ${bashIn}` };
  const bashOut = tag(t, 'bash-stdout');
  const bashErr = tag(t, 'bash-stderr');
  if (bashOut !== null || bashErr !== null) {
    const out = [bashOut, bashErr].filter((x): x is string => x !== null && x !== '').join('\n');
    return out === '' ? null : { kind: 'command_output', text: truncate(out), isError: (bashErr ?? '') !== '' };
  }
  if (t.startsWith('<task-notification>')) {
    const summary = tag(t, 'summary') ?? tag(t, 'status') ?? '';
    return { kind: 'notice', text: `バックグラウンドタスク: ${summary}`.slice(0, 300) };
  }
  return undefined;
};

/** 以前の版 (ペーストで送っていた頃) の複数行入力は CLI が <pasted_content> で囲んで記録している。表示では外す */
const unwrapPasted = (text: string): string =>
  text.replace(/<pasted_content id="[^"]*">\n?([\s\S]*?)\n?<\/pasted_content id="[^"]*">/g, '$1').trim();

const textBlock = (text: string): UiBlock | null => {
  const tagged = fromTaggedText(text);
  return tagged === undefined ? { kind: 'text', text: text.includes('<pasted_content') ? unwrapPasted(text) : text } : tagged;
};

const toBlock = (b: unknown, sink: ImageSink | undefined): UiBlock | null => {
  if (!isRecord(b)) return null;
  switch (b['type']) {
    case 'image': {
      const img = imageSource(b);
      return img !== null && sink !== undefined ? { kind: 'image', src: sink(img.mediaType, img.data) } : { kind: 'other', label: 'image' };
    }
    case 'text':
      return textBlock(str(b['text']));
    case 'thinking':
      return str(b['thinking']) === '' ? null : { kind: 'thinking', text: truncate(str(b['thinking'])) };
    case 'redacted_thinking':
      return null;
    case 'tool_use':
    case 'server_tool_use':
      return { kind: 'tool_use', id: str(b['id']), name: str(b['name']), input: JSON.stringify(truncateDeep(b['input'] ?? {}), null, 2) };
    case 'tool_result': {
      const { text, images } = toolResultParts(b['content'], sink);
      return { kind: 'tool_result', toolUseId: str(b['tool_use_id']), isError: b['is_error'] === true, text: truncate(text), images };
    }
    default:
      return { kind: 'other', label: str(b['type']) || 'unknown' };
  }
};

/** SDKメッセージ/トランスクリプトの message (Anthropic API 形式) を表示用に変換 */
export const normalizeMessage = (uuid: string, role: 'user' | 'assistant', message: unknown, sink?: ImageSink): UiMessage | null => {
  if (!isRecord(message)) return null;
  const content = message['content'];
  const blocks =
    typeof content === 'string'
      ? [textBlock(content)].filter((b): b is UiBlock => b !== null)
      : Array.isArray(content)
        ? content.map((b) => toBlock(b, sink)).filter((b): b is UiBlock => b !== null)
        : [];
  return blocks.length === 0 ? null : { uuid, role, blocks };
};

/**
 * トランスクリプトの system レコード (SDK の getSessionMessages は本文を返さないため生の行から読む)。
 * 表示するものだけ UiMessage にする
 */
export const normalizeSystemRecord = (rec: Record<string, unknown>): UiMessage | null => {
  const uuid = str(rec['uuid']);
  const content = str(rec['content']);
  if (uuid === '') return null;
  switch (rec['subtype']) {
    case 'away_summary': {
      const text = content.replace(/\s*\(disable recaps in \/config\)\s*$/, '').trim();
      return text === '' ? null : { uuid, role: 'assistant', blocks: [{ kind: 'recap', text }] };
    }
    case 'local_command': {
      const b = textBlock(content);
      return b === null ? null : { uuid, role: 'user', blocks: [b] };
    }
    case 'compact_boundary':
      return { uuid, role: 'assistant', blocks: [{ kind: 'notice', text: '会話を圧縮しました' }] };
    default:
      return null;
  }
};
