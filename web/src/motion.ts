import { useEffect, useRef, useState } from 'preact/hooks';

export const reducedMotion = (): boolean => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/** 閉じるアニメーションを待ってからアンマウントするための状態 */
export const useClosable = (onClose: () => void, ms = 220) => {
  const [closing, setClosing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const close = (): void => {
    if (closing) return;
    if (reducedMotion()) return onClose();
    setClosing(true);
    timer.current = setTimeout(onClose, ms);
  };
  return { closing, close };
};

/** 要素を一番下までスクロールする (smooth=false は初回表示用) */
export const scrollToBottom = (el: HTMLElement, smooth: boolean): void => {
  el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
};
