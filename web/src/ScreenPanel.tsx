import { useEffect, useRef } from 'preact/hooks';
import type { CliTarget } from '../../server/protocol.ts';
import { CopyButton } from './CopyButton.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { useClosable } from './motion.ts';
import type { Screen } from './store.ts';
import { extractUrls } from './urls.ts';

const KEYS: { key: string; label: string; icon?: IconName }[] = [
  { key: 'Escape', label: 'Esc' },
  { key: 'Up', label: '上', icon: 'arrowUp' },
  { key: 'Down', label: '下', icon: 'arrowDown' },
  { key: 'Enter', label: 'Enter', icon: 'enter' },
  { key: 'Tab', label: 'Tab' },
  { key: 'BTab', label: '⇧Tab' },
  { key: 'Space', label: 'Space' },
  { key: '1', label: '1' },
  { key: '2', label: '2' },
  { key: '3', label: '3' },
  { key: '4', label: '4' },
];

const sameTarget = (a: CliTarget, b: CliTarget): boolean =>
  'sessionId' in a ? 'sessionId' in b && a.sessionId === b.sessionId : 'paneId' in b && a.paneId === b.paneId;

type Props = {
  target: CliTarget;
  screen: Screen | null;
  request: () => void;
  sendKeys: (keys: string[]) => void;
  onClose?: () => void;
};

/** tmux 画面のスナップショット (開いている間は1秒ごとに更新) とキー操作 */
export const ScreenPanel = ({ target, screen, request, sendKeys, onClose }: Props) => {
  const { closing, close } = useClosable(onClose ?? (() => undefined));
  const preRef = useRef<HTMLPreElement>(null);
  const requestRef = useRef(request);
  requestRef.current = request;
  useEffect(() => {
    requestRef.current();
    const t = setInterval(() => requestRef.current(), 1000);
    return () => clearInterval(t);
  }, ['sessionId' in target ? target.sessionId : target.paneId]);
  const mine = screen !== null && sameTarget(screen.target, target) ? screen : null;
  // 末尾 (カーソル付近) が見えるように下端へ
  useEffect(() => {
    const el = preRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [mine?.text]);
  const text = mine?.text.replace(/\s+$/, '') ?? '読み込み中…';
  // 画面は1秒ごとに書き換わり、長い URL は折り返されるので、選択ではなくボタンでコピーする
  const urls = mine === null ? [] : extractUrls(mine.text, mine.width);
  return (
    <div class={`screen-panel ${closing ? 'closing' : ''}`}>
      <div class="screen-head">
        <span class="muted small">tmux 画面{mine !== null ? ` (幅 ${mine.width})` : ''}</span>
        {onClose !== undefined && (
          <button type="button" class="icon-btn" onClick={close} aria-label="閉じる"><Icon name="close" size={18} /></button>
        )}
      </div>
      {urls.length > 0 && (
        <ul class="screen-urls">
          {urls.map((u) => (
            <li key={u}>
              <a href={u} target="_blank" rel="noopener noreferrer">{u}</a>
              <CopyButton class="url-copy" text={u} label="URLをコピー" />
            </li>
          ))}
        </ul>
      )}
      <pre class="screen" ref={preRef}>{text}</pre>
      <div class="keys">
        {KEYS.map((k) => (
          <button type="button" key={k.key} class="key" onClick={() => sendKeys([k.key])} aria-label={k.label}>
            {k.icon !== undefined ? <Icon name={k.icon} size={18} /> : k.label}
          </button>
        ))}
      </div>
    </div>
  );
};
