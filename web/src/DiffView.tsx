import { structuredPatch } from 'diff';
import { useMemo, useState } from 'preact/hooks';
import type { FileDiff } from '../../server/protocol.ts';
import { Icon } from './Icon.tsx';
import { reducedMotion } from './motion.ts';

type Hunk = { header: string; lines: string[] };
export type DiffData = { path: string; label: string; hunks: Hunk[]; added: number; removed: number };

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const hunksOf = (oldStr: string, newStr: string): Hunk[] =>
  structuredPatch('a', 'b', oldStr, newStr, '', '', { context: 3 }).hunks.map((h) => ({
    header: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
    // Edit の断片は末尾改行がないことが多く、その注記行は表示の邪魔なので除く
    lines: h.lines.filter((l) => !l.startsWith('\\')),
  }));

const count = (hunks: Hunk[], mark: '+' | '-'): number => hunks.reduce((n, h) => n + h.lines.filter((l) => l.startsWith(mark)).length, 0);

/** Bash 等の実行で CLI が検出したファイル差分 (hunk 形式) から作る */
export const diffFromFileDiff = (fd: FileDiff): DiffData => {
  const hunks = fd.hunks.map((h) => ({ header: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, lines: h.lines }));
  return { path: fd.path, label: 'Updated', hunks, added: count(hunks, '+'), removed: count(hunks, '-') };
};

/** Edit / MultiEdit / Write の入力から差分を作る。対象外のツールは null */
export const diffFromTool = (name: string, input: Record<string, unknown>): DiffData | null => {
  const path = str(input['file_path']);
  let hunks: Hunk[];
  let label: string;
  switch (name) {
    case 'Edit':
      hunks = hunksOf(str(input['old_string']), str(input['new_string']));
      label = input['replace_all'] === true ? 'Edit (全置換)' : 'Edit';
      break;
    case 'MultiEdit': {
      const edits = Array.isArray(input['edits']) ? input['edits'] : [];
      hunks = edits.flatMap((e) => (typeof e === 'object' && e !== null ? hunksOf(str((e as Record<string, unknown>)['old_string']), str((e as Record<string, unknown>)['new_string'])) : []));
      label = `MultiEdit (${edits.length}箇所)`;
      break;
    }
    case 'Write':
      hunks = hunksOf('', str(input['content']));
      label = 'Write';
      break;
    default:
      return null;
  }
  return { path, label, hunks, added: count(hunks, '+'), removed: count(hunks, '-') };
};

const shortFile = (p: string): string => {
  const parts = p.split('/').filter((x) => x !== '');
  return parts.length <= 2 ? p : `…/${parts.slice(-2).join('/')}`;
};

/** 折りたたみ式の差分表示。初期状態は1行の要約のみ */
export const DiffView = ({ data, error, defaultOpen = false }: { data: DiffData; error?: string | undefined; defaultOpen?: boolean }) => {
  const [open, setOpen] = useState(defaultOpen);
  const [closing, setClosing] = useState(false);
  const toggle = (): void => {
    if (!open) return setOpen(true);
    if (reducedMotion()) return setOpen(false);
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      setOpen(false);
    }, 200);
  };
  const body = useMemo(
    () =>
      open
        ? data.hunks.map((h, i) => (
            <div key={i}>
              <div class="diff-hunk">{h.header}</div>
              {h.lines.map((l, j) => (
                <div key={j} class={l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : 'diff-ctx'}>
                  {l === '' ? ' ' : l}
                </div>
              ))}
            </div>
          ))
        : null,
    [open, data],
  );
  return (
    <div class={`diff ${error !== undefined ? 'error' : ''}`}>
      <button type="button" class="diff-summary" onClick={toggle}>
        <span class="diff-icon"><Icon name={open && !closing ? 'chevronDown' : 'chevronRight'} size={14} /></span>
        <span class="tool-name">{data.label}</span>
        <span class="diff-path" title={data.path}>{shortFile(data.path)}</span>
        <span class="diff-stat">
          <span class="diff-plus">+{data.added}</span> <span class="diff-minus">−{data.removed}</span>
        </span>
      </button>
      {open && <div class={`diff-body ${closing ? 'closing' : ''}`}>{body}</div>}
      {error !== undefined && <pre class="code result">{error}</pre>}
    </div>
  );
};
