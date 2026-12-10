import { render } from 'preact';
import { App } from './app.tsx';
import './style.css';

// iOS Safari はキーボード表示時にレイアウトビューポートが縮まないため、visualViewport の高さで画面を合わせる
// ピンチで拡大している間 (scale > 1) は表示範囲が狭くなるだけなので、高さは変えない
const syncViewport = (): void => {
  const vv = window.visualViewport;
  if (vv !== null && vv !== undefined && vv.scale > 1.01) return;
  document.documentElement.style.setProperty('--app-h', `${vv?.height ?? window.innerHeight}px`);
  window.scrollTo(0, 0);
};
window.visualViewport?.addEventListener('resize', syncViewport);
window.addEventListener('resize', syncViewport);
syncViewport();

// iOS のホーム画面アプリは、入力欄にフォーカスを残したまま別アプリへ移って戻ると、
// 日本語キーボードの変換候補が出なくなることがある。裏に回るときにフォーカスを外しておく
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  const el = document.activeElement;
  if (el instanceof HTMLElement) el.blur();
});

// プッシュ通知用の Service Worker (HTTPS かつ対応ブラウザのみ)
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch((e: unknown) => console.error('service worker の登録に失敗', e));
}

const root = document.getElementById('app');
if (root === null) throw new Error('#app が見つかりません');
render(<App />, root);
