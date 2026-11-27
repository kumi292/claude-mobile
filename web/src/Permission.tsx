import { useState } from 'preact/hooks';
import type { PermissionRequest } from '../../server/protocol.ts';
import { DiffView, diffFromTool } from './DiffView.tsx';
import { Markdown } from './Markdown.tsx';
import { toolSummary } from './util.ts';

export type Respond = (requestId: string, decision: 'allow' | 'allowAlways' | 'deny', message?: string, answers?: Record<string, string>) => void;

type Question = { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] };

const asQuestions = (input: Record<string, unknown>): Question[] => {
  const qs = input['questions'];
  if (!Array.isArray(qs)) return [];
  return qs.flatMap((q): Question[] => {
    if (typeof q !== 'object' || q === null) return [];
    const r = q as Record<string, unknown>;
    if (typeof r['question'] !== 'string' || !Array.isArray(r['options'])) return [];
    const options = r['options'].flatMap((o): Question['options'] => {
      if (typeof o !== 'object' || o === null) return [];
      const label = (o as Record<string, unknown>)['label'];
      const description = (o as Record<string, unknown>)['description'];
      return typeof label === 'string' ? [{ label, ...(typeof description === 'string' ? { description } : {}) }] : [];
    });
    return [{ question: r['question'], ...(typeof r['header'] === 'string' ? { header: r['header'] } : {}), multiSelect: r['multiSelect'] === true, options }];
  });
};

const AskQuestions = ({ req, respond }: { req: PermissionRequest; respond: Respond }) => {
  const questions = asQuestions(req.input);
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const toggle = (q: Question, label: string) =>
    setPicked((p) => {
      const cur = p[q.question] ?? [];
      return { ...p, [q.question]: q.multiSelect ? (cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]) : [label] };
    });
  const answers = Object.fromEntries(
    questions.map((q) => [q.question, [...(picked[q.question] ?? []), ...(other[q.question]?.trim() ? [other[q.question]!.trim()] : [])].join(', ')]),
  );
  const complete = questions.every((q) => (answers[q.question] ?? '') !== '');
  return (
    <div class="perm">
      <div class="perm-title">Claudeからの質問</div>
      {questions.map((q) => (
        <div class="question" key={q.question}>
          {q.header !== undefined && <div class="muted small">{q.header}</div>}
          <Markdown text={q.question} />
          <div class="options">
            {q.options.map((o) => (
              <button type="button" key={o.label} class={`option ${(picked[q.question] ?? []).includes(o.label) ? 'selected' : ''}`} onClick={() => toggle(q, o.label)}>
                <span>{o.label}</span>
                {o.description !== undefined && <span class="muted small">{o.description}</span>}
              </button>
            ))}
          </div>
          <input placeholder="その他 (自由入力)" value={other[q.question] ?? ''} onInput={(e) => setOther((p) => ({ ...p, [q.question]: e.currentTarget.value }))} />
        </div>
      ))}
      <div class="row">
        <button type="button" disabled={!complete} onClick={() => respond(req.requestId, 'allow', undefined, answers)}>回答する</button>
        <button type="button" class="secondary" onClick={() => respond(req.requestId, 'deny', 'ユーザーは回答せずチャットで続けます')}>スキップ</button>
      </div>
    </div>
  );
};

const Detail = ({ req }: { req: PermissionRequest }) => {
  const i = req.input;
  const s = (k: string): string | null => (typeof i[k] === 'string' ? (i[k] as string) : null);
  switch (req.toolName) {
    case 'ExitPlanMode':
      return <div class="plan"><Markdown text={s('plan') ?? ''} /></div>;
    case 'Bash':
      return (
        <>
          {s('description') !== null && <div class="muted small">{s('description')}</div>}
          <pre class="code">{s('command')}</pre>
        </>
      );
    case 'Edit':
    case 'MultiEdit':
    case 'Write': {
      const d = diffFromTool(req.toolName, i);
      return d === null ? null : (
        <>
          <div class="path">{s('file_path')}</div>
          <DiffView data={d} />
        </>
      );
    }
    default:
      return (
        <>
          <div class="path">{toolSummary(req.toolName, i)}</div>
          <details>
            <summary class="muted small">入力の詳細</summary>
            <pre class="code">{JSON.stringify(i, null, 2)}</pre>
          </details>
        </>
      );
  }
};

export const PermissionCard = ({ req, respond }: { req: PermissionRequest; respond: Respond }) => {
  const [reason, setReason] = useState('');
  if (req.toolName === 'AskUserQuestion') return <AskQuestions req={req} respond={respond} />;
  const isPlan = req.toolName === 'ExitPlanMode';
  return (
    <div class="perm">
      <div class="perm-title">{isPlan ? 'プランの承認' : `許可の確認: ${req.toolName}`}</div>
      <Detail req={req} />
      <input placeholder={isPlan ? '修正の指示 (拒否時に送信)' : '拒否の理由・代わりの指示 (任意)'} value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
      <div class="row wrap">
        <button type="button" onClick={() => respond(req.requestId, 'allow')}>{isPlan ? '承認' : '許可'}</button>
        {req.canAlwaysAllow && (
          <button type="button" class="secondary" onClick={() => respond(req.requestId, 'allowAlways')}>常に許可</button>
        )}
        <button type="button" class="danger" onClick={() => respond(req.requestId, 'deny', reason)}>{isPlan ? '修正を指示' : '拒否'}</button>
      </div>
    </div>
  );
};
