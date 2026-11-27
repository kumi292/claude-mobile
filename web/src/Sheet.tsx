import type { ComponentChildren } from 'preact';
import { useClosable } from './motion.ts';

/** 下からせり上がるシート。children には閉じる関数を渡す */
export const Sheet = ({ onClose, children }: { onClose: () => void; children: (close: () => void) => ComponentChildren }) => {
  const { closing, close } = useClosable(onClose);
  return (
    <div class={`sheet-backdrop ${closing ? 'closing' : ''}`} onClick={close}>
      <div class={`sheet ${closing ? 'closing' : ''}`} onClick={(e) => e.stopPropagation()}>
        {children(close)}
      </div>
    </div>
  );
};
