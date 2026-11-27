import { Icon } from './Icon.tsx';

/**
 * 同じ tmux セッションの Claude とシェルを切り替える。
 * シェル表示中は開いているペインを表示し、もう一度押すとペインの選択を開く
 */
export const ModeSwitch = ({
  current,
  claudeRunning,
  busy,
  paneLabel,
  claudeMenu,
  onClaude,
  onShell,
}: {
  current: 'claude' | 'shell';
  claudeRunning: boolean;
  busy?: boolean;
  paneLabel?: string | null;
  // 同じ tmux セッションに Claude が複数あるとき、Claude 表示中にもう一度押すと選択を開く
  claudeMenu?: boolean;
  onClaude: () => void;
  onShell: () => void;
}) => (
  <div class="mode-switch" role="tablist" aria-label="表示の切り替え">
    <button
      type="button"
      role="tab"
      aria-selected={current === 'claude'}
      class={current === 'claude' ? 'on' : ''}
      onClick={current === 'claude' && claudeMenu !== true ? undefined : onClaude}
      aria-label={current === 'claude' && claudeMenu === true ? 'Claude を切り替える' : 'Claude に切り替える'}
    >
      <Icon name="model" size={16} />
      Claude
      {current === 'claude' && claudeMenu === true && <Icon name="chevronDown" size={14} />}
      {claudeRunning && current !== 'claude' && (
        <>
          <span class="mode-dot" />
          <span class="sr-only">（処理中）</span>
        </>
      )}
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={current === 'shell'}
      class={current === 'shell' ? 'on' : ''}
      disabled={busy === true}
      onClick={onShell}
      aria-label={current === 'shell' ? 'ペインを切り替える' : 'シェルに切り替える'}
    >
      <Icon name="terminal" size={16} />
      シェル
      {current === 'shell' && paneLabel != null && <span class="pane-chip">{paneLabel}</span>}
      {current === 'shell' && <Icon name="chevronDown" size={14} />}
    </button>
  </div>
);
