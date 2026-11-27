export const shortPath = (p: string | null, home: string): string =>
  p === null ? '?' : home !== '' && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p;

export const relTime = (ms: number, now: number): string => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  return `${Math.floor(s / 86400)}日前`;
};

export const MODE_LABELS: Record<string, string> = {
  default: '確認あり',
  acceptEdits: '編集は自動',
  plan: 'プラン',
  auto: 'auto',
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const parseJsonObject = (s: string): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(s);
    return isRecord(v) ? v : {};
  } catch {
    return {};
  }
};

/** ツール呼び出しの1行要約 */
export const toolSummary = (name: string, input: Record<string, unknown>): string => {
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === 'string' && v !== '') return v;
    }
    const first = Object.values(input).find((v): v is string => typeof v === 'string');
    return first ?? '';
  };
  switch (name) {
    case 'Bash':
      return pick('command');
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return pick('file_path', 'notebook_path');
    case 'Grep':
    case 'Glob':
      return pick('pattern');
    case 'WebFetch':
      return pick('url');
    case 'WebSearch':
      return pick('query');
    case 'Agent':
    case 'Task':
      return pick('description', 'prompt');
    default:
      return pick();
  }
};

/** 長いパスは末尾2階層だけ残す (ヘッダー表示用) */
export const tailPath = (p: string, max = 32): string => {
  if (p.length <= max) return p;
  const parts = p.split('/').filter((x) => x !== '');
  return `…/${parts.slice(-2).join('/')}`;
};
