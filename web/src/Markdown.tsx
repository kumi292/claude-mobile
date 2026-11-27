import { useEffect, useMemo, useRef } from 'preact/hooks';
import { CHECK_SVG, COPY_SVG, copyText } from './copy.ts';
import { renderMarkdown } from './markdown.ts';

/** コピー後に一時的にチェックマークを出す */
const flash = (btn: HTMLElement, ok: boolean): void => {
  btn.innerHTML = ok ? CHECK_SVG : COPY_SVG;
  btn.classList.toggle('done', ok);
  btn.classList.toggle('failed', !ok);
  setTimeout(() => {
    btn.innerHTML = COPY_SVG;
    btn.classList.remove('done', 'failed');
  }, 1500);
};

export const Markdown = ({ text }: { text: string }) => {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const ref = useRef<HTMLDivElement>(null);
  // コードブロックにコピーボタンを付ける (横スクロールに追従しないよう枠で包む)
  useEffect(() => {
    ref.current?.querySelectorAll('pre').forEach((pre) => {
      if (pre.parentElement?.classList.contains('copy-wrap') === true) return;
      const wrap = document.createElement('div');
      wrap.className = 'copy-wrap';
      pre.replaceWith(wrap);
      wrap.appendChild(pre);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'copy-btn';
      btn.setAttribute('aria-label', 'コピー');
      btn.innerHTML = COPY_SVG;
      wrap.appendChild(btn);
    });
  }, [html]);
  return (
    <div
      class="md"
      ref={ref}
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const btn = e.target instanceof Element ? e.target.closest<HTMLElement>('.copy-btn') : null;
        const pre = btn?.parentElement?.querySelector('pre');
        if (btn == null || pre == null) return;
        copyText(pre.textContent ?? '').then(
          () => flash(btn, true),
          (err: unknown) => {
            console.error('copy failed', err);
            flash(btn, false);
          },
        );
      }}
    />
  );
};
