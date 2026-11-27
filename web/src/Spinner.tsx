import type { SpinnerInfo } from '../../server/protocol.ts';
import { Icon } from './Icon.tsx';

/**
 * 回答待ちの表示。CLI の進行表示 (言葉・経過時間・消費トークン) があればそれを出す。
 * 読み取れないときは推測で動かさず、止まった印だけを出す
 */
export const Spinner = ({ info }: { info?: SpinnerInfo | null }) =>
  info == null ? (
    <div class="thinking-indicator idle" aria-live="polite">
      <span class="star"><Icon name="model" size={16} /></span>
      <span class="muted small">…</span>
    </div>
  ) : (
    <div class="thinking-indicator" aria-live="polite">
      <span class="star"><Icon name="model" size={16} /></span>
      <span class="word">{info.word}…</span>
      <span class="muted small">
        {info.elapsed}
        {info.tokens != null && ` · ${info.tokens} tokens`}
        {info.detail != null && ` · ${info.detail}`}
      </span>
    </div>
  );
