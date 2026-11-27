import { useState } from 'preact/hooks';
import { copyText } from './copy.ts';
import { Icon } from './Icon.tsx';

/** テキストをコピーするボタン。成功・失敗を一時的にアイコンで示す */
export const CopyButton = ({ text, class: cls = 'copy-btn', label = 'コピー' }: { text: string; class?: string; label?: string }) => {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const done = (s: 'done' | 'failed'): void => {
    setState(s);
    setTimeout(() => setState('idle'), 1500);
  };
  return (
    <button
      type="button"
      class={`${cls} ${state === 'idle' ? '' : state}`}
      aria-label={label}
      onClick={(e) => {
        e.preventDefault(); // <summary> 内でも開閉させない
        e.stopPropagation();
        copyText(text).then(
          () => done('done'),
          (err: unknown) => {
            console.error('copy failed', err);
            done('failed');
          },
        );
      }}
    >
      <Icon name={state === 'done' ? 'check' : 'copy'} size={16} />
    </button>
  );
};

/** コピーボタン付きの <pre> */
export const CopyPre = ({ text, class: cls }: { text: string; class: string }) => (
  <div class="copy-wrap">
    <pre class={cls}>{text}</pre>
    <CopyButton text={text} />
  </div>
);
