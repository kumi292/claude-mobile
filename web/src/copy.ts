// クリップボードへのコピー。HTTP (非セキュアコンテキスト) では Clipboard API が使えないため execCommand で代替する
export const copyText = async (text: string): Promise<void> => {
  if (navigator.clipboard !== undefined && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, text.length); // iOS は select() だけでは選択されない
    if (!document.execCommand('copy')) throw new Error('コピーできませんでした');
  } finally {
    ta.remove();
  }
};

const svg = (body: string): string =>
  `<svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
export const COPY_SVG = svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"/>');
export const CHECK_SVG = svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>');
