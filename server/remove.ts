import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DeleteResult, DeleteTarget } from './protocol.ts';
import { runTmux } from './tmux.ts';

const PROJECTS = join(homedir(), '.claude', 'projects');
const TRASH = join(homedir(), '.local', 'share', 'claude-mobile', 'trash');
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const exists = async (p: string): Promise<boolean> => (await stat(p).catch(() => null)) !== null;

/** 会話の記録 (<id>.jsonl) と付属フォルダ (<id>/: サブエージェント等) をゴミ箱へ移す。7日後に完全に削除される */
const trashTranscript = async (sessionId: string): Promise<void> => {
  if (!SESSION_ID.test(sessionId)) throw new Error('セッションIDが不正です');
  const projects = await readdir(PROJECTS);
  let project: string | null = null;
  for (const p of projects) {
    if (await exists(join(PROJECTS, p, `${sessionId}.jsonl`))) {
      project = p;
      break;
    }
  }
  if (project === null) throw new Error('会話の記録が見つかりません');
  const dest = join(TRASH, `${new Date().toISOString().replace(/[:.]/g, '-')}_${sessionId}`);
  await mkdir(dest, { recursive: true });
  // 戻すときのために元の場所を残す
  await writeFile(join(dest, 'restore.json'), JSON.stringify({ project: join(PROJECTS, project), sessionId, trashedAt: Date.now() }, null, 2));
  await rename(join(PROJECTS, project, `${sessionId}.jsonl`), join(dest, `${sessionId}.jsonl`));
  const dir = join(PROJECTS, project, sessionId);
  if (await exists(dir)) await rename(dir, join(dest, sessionId));
};

/** ゴミ箱で7日を過ぎたものを完全に削除する */
export const purgeTrash = async (now: number): Promise<string[]> => {
  const items = await readdir(TRASH).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const d of items) {
    const st = await stat(join(TRASH, d)).catch(() => null);
    if (st !== null && now - st.mtimeMs > RETENTION_MS) {
      await rm(join(TRASH, d), { recursive: true });
      removed.push(d);
    }
  }
  return removed;
};

export type RemoveDeps = {
  /** 起動中の CLI (削除対象の確認用) */
  readonly running: (sessionId: string) => { pid: number; paneId: string | null } | null;
};

const removeOne = async (t: DeleteTarget, deps: RemoveDeps): Promise<void> => {
  switch (t.kind) {
    case 'tmux':
      // = で完全一致 (前方一致で別のセッションを消さない)
      await runTmux(['kill-session', '-t', `=${t.session}`]);
      return;
    case 'cli': {
      // Claude のペインだけを閉じる (同じ tmux セッションの他のウィンドウ・ペインは残す)
      const r = deps.running(t.sessionId);
      if (r === null) throw new Error('このセッションはすでに終了しています');
      if (r.paneId !== null) await runTmux(['kill-pane', '-t', r.paneId]);
      else process.kill(r.pid, 'SIGTERM');
      return;
    }
    case 'past':
      if (deps.running(t.sessionId) !== null) throw new Error('起動中のセッションです。先に終了してください');
      await trashTranscript(t.sessionId);
      return;
  }
};

/** 選ばれたものを順に削除する。1件の失敗で他を止めない */
export const removeTargets = async (targets: readonly DeleteTarget[], deps: RemoveDeps): Promise<DeleteResult[]> => {
  const results: DeleteResult[] = [];
  for (const t of targets) {
    try {
      await removeOne(t, deps);
      results.push({ target: t, ok: true, error: null });
    } catch (e) {
      results.push({ target: t, ok: false, error: errMsg(e) });
    }
  }
  return results;
};
