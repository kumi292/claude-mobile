import { execFile } from 'node:child_process';
import { open, readlink, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { BgItem } from './protocol.ts';

const run = promisify(execFile);
const MAX_ITEMS = 50;
const MAX_OUTPUT_BYTES = 64 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((c) => (isRecord(c) && typeof c['text'] === 'string' ? c['text'] : isRecord(c) ? textOf(c['content']) : '')).join('\n')
      : '';

const tag = (s: string, name: string): string | null => s.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? null;

export type BgResult = {
  items: BgItem[];
  /** シェルのタスクID → 出力ファイルのパス */
  outputs: Map<string, string>;
};

/**
 * トランスクリプトのレコードを順に受け取り、バックグラウンド処理を集める。
 * いずれも非公開フォーマット (toolUseResult・task-notification) のため、読めないものは無視する
 */
export const createBgCollector = () => {
  const toolUses = new Map<string, { name: string; input: Record<string, unknown> }>();
  const items = new Map<string, BgItem>();
  const outputs = new Map<string, string>();

  const upsert = (item: BgItem): void => {
    items.delete(item.id); // 最新のものを末尾へ
    items.set(item.id, item);
  };

  const add = (rec: Record<string, unknown>): void => {
    const msg = isRecord(rec['message']) ? rec['message'] : {};
    const content = msg['content'];
    if (rec['type'] === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (isRecord(b) && b['type'] === 'tool_use' && typeof b['id'] === 'string') {
          toolUses.set(b['id'], { name: str(b['name']), input: isRecord(b['input']) ? b['input'] : {} });
        }
      }
      return;
    }
    if (rec['type'] !== 'user') return;

    // 完了通知 (シェル・サブエージェント共通)
    const text = textOf(content);
    if (text.includes('<task-notification>')) {
      const id = tag(text, 'task-id');
      const status = tag(text, 'status');
      const item = id === null ? undefined : items.get(id);
      if (item !== undefined && status !== null) items.set(item.id, { ...item, status });
    }

    const tur = rec['toolUseResult'];
    if (!isRecord(tur)) return;
    const tr = Array.isArray(content) ? content.find((c): c is Record<string, unknown> => isRecord(c) && c['type'] === 'tool_result') : undefined;
    const use = tr === undefined ? undefined : toolUses.get(str(tr['tool_use_id']));

    if (typeof tur['backgroundTaskId'] === 'string') {
      const id = tur['backgroundTaskId'];
      const command = str(use?.input['command']);
      const description = str(use?.input['description']);
      upsert({ kind: 'shell', id, title: description || command || id, detail: command || null, status: 'running', url: null });
      const path = textOf(tr?.['content']).match(/Output is being written to: (\S+?\.output)/)?.[1];
      if (path !== undefined) outputs.set(id, path);
    } else if (typeof tur['agentId'] === 'string') {
      const async = tur['isAsync'] === true;
      upsert({
        kind: 'agent',
        id: tur['agentId'],
        title: str(tur['description']) || str(use?.input['description']) || 'サブエージェント',
        detail: str(use?.input['subagent_type']) || null,
        status: async ? 'running' : str(tur['status']) || 'completed',
        url: null,
      });
    } else if (typeof tur['url'] === 'string' && typeof tur['artifact_id'] === 'string') {
      upsert({ kind: 'artifact', id: tur['artifact_id'], title: str(tur['title']) || tur['url'], detail: null, status: 'published', url: tur['url'] });
    } else if (isRecord(tur['artifact_delete']) && tur['artifact_delete']['deleted'] === true) {
      // 削除したアーティファクトは一覧から外す (リンクが開けないため)
      const url = str(tur['artifact_delete']['url']);
      for (const item of [...items.values()]) {
        if (item.kind === 'artifact' && item.url === url) items.delete(item.id);
      }
    }
  };

  const result = (): BgResult => ({ items: [...items.values()].slice(-MAX_ITEMS), outputs });
  return { add, result };
};

/** シェルの出力ファイルとして妥当なパスか (このセッションの tasks/ 内に限る) */
export const isTaskOutputPath = (path: string, sessionId: string): boolean =>
  /^\/tmp\/claude-\d+\//.test(path) && path.includes(`/${sessionId}/tasks/`) && path.endsWith('.output') && !path.includes('..');

/** 出力ファイルの末尾を読む */
export const readTaskOutput = async (path: string): Promise<{ text: string; truncated: boolean }> => {
  const st = await stat(path);
  const start = Math.max(0, st.size - MAX_OUTPUT_BYTES);
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    // 途中から読んだ場合は最初の (欠けた) 行を捨てる
    return { text: start > 0 ? text.slice(text.indexOf('\n') + 1) : text, truncated: start > 0 };
  } finally {
    await fh.close();
  }
};

/** CLI の子プロセスのうち、標準出力が出力ファイルを指すもの (=そのバックグラウンドのシェル) */
export const findTaskProcess = async (cliPid: number, outputPath: string): Promise<number | null> => {
  const { stdout } = await run('ps', ['-o', 'pid=', '--ppid', String(cliPid)]).catch(() => ({ stdout: '' }));
  for (const pid of stdout.split('\n').map((s) => Number(s.trim())).filter((n) => n > 0)) {
    const target = await readlink(`/proc/${pid}/fd/1`).catch(() => null);
    if (target === outputPath) return pid;
  }
  return null;
};
