import { useRef, useState } from 'preact/hooks';
import { Icon } from './Icon.tsx';
import { useClosable } from './motion.ts';

export const fileUrl = (path: string): string => `/api/file?path=${encodeURIComponent(path)}`;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
export const isImagePath = (p: string): boolean => IMAGE_EXT.test(p);

/** テキスト中の @パス (引用符付きも) のうち画像ファイルを抜き出す */
export const imageMentions = (text: string): string[] =>
  [...text.matchAll(/@"([^"]+)"|@(\/[^\s"']+|~\/[^\s"']+)/g)].map((m) => m[1] ?? m[2] ?? '').filter(isImagePath);

type View = { scale: number; x: number; y: number };
const MIN_SCALE = 1;
const MAX_SCALE = 6;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * 全画面表示。ページ全体の拡大は使わず、画像だけを指2本で拡大・1本で移動する
 * (ページを拡大すると入力欄などのレイアウトが崩れるため)。ダブルタップで 1x ⇔ 2.5x
 */
const Lightbox = ({ src, onClose }: { src: string; onClose: () => void }) => {
  const { closing, close } = useClosable(onClose);
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ dist: number; scale: number; mid: { x: number; y: number }; view: View } | null>(null);
  const pan = useRef<{ x: number; y: number; view: View } | null>(null);
  const lastTap = useRef(0);
  const moved = useRef(false);

  const pinchInfo = () => {
    const [a, b] = [...pointers.current.values()];
    if (a === undefined || b === undefined) return null;
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };

  const onDown = (e: PointerEvent): void => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved.current = false;
    const p = pinchInfo();
    if (p !== null) {
      gesture.current = { dist: p.dist, scale: view.scale, mid: p.mid, view };
      pan.current = null;
    } else {
      pan.current = { x: e.clientX, y: e.clientY, view };
    }
  };

  const onMove = (e: PointerEvent): void => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    const p = pinchInfo();
    if (g !== null && p !== null) {
      moved.current = true;
      const scale = clamp((g.scale * p.dist) / Math.max(g.dist, 1), MIN_SCALE, MAX_SCALE);
      setView({ scale, x: g.view.x + (p.mid.x - g.mid.x), y: g.view.y + (p.mid.y - g.mid.y) });
    } else if (pan.current !== null && view.scale > 1) {
      const dx = e.clientX - pan.current.x;
      const dy = e.clientY - pan.current.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) moved.current = true;
      setView({ ...pan.current.view, x: pan.current.view.x + dx, y: pan.current.view.y + dy });
    }
  };

  const onUp = (e: PointerEvent): void => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) gesture.current = null;
    if (pointers.current.size === 1) {
      const [rest] = [...pointers.current.values()];
      if (rest !== undefined) pan.current = { x: rest.x, y: rest.y, view };
    }
    if (pointers.current.size > 0) return;
    pan.current = null;
    if (view.scale <= 1.02) setView({ scale: 1, x: 0, y: 0 }); // 等倍に戻ったら位置もリセット
    if (moved.current) return;
    // タップ: ダブルタップなら拡大切替、等倍での単発タップは閉じる
    const now = Date.now();
    if (now - lastTap.current < 300) {
      lastTap.current = 0;
      setView(view.scale > 1 ? { scale: 1, x: 0, y: 0 } : { scale: 2.5, x: 0, y: 0 });
    } else {
      lastTap.current = now;
      const scaleAtTap = view.scale;
      setTimeout(() => {
        if (lastTap.current === now && scaleAtTap <= 1) close();
      }, 320);
    }
  };

  return (
    <div
      class={`lightbox ${closing ? 'closing' : ''}`}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <button
        type="button"
        class="icon-btn lightbox-close"
        aria-label="閉じる"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={close}
      >
        <Icon name="close" />
      </button>
      <img
        src={src}
        alt=""
        draggable={false}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      />
    </div>
  );
};

export const ImageThumb = ({ src, label }: { src: string; label?: string }) => {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  if (failed !== null) return <div class="thumb-failed muted small">画像を表示できません{label !== undefined ? `: ${label}` : ''}</div>;
  return (
    <>
      <button type="button" class="thumb" onClick={() => setOpen(true)} aria-label="画像を拡大">
        <img
          src={src}
          alt={label ?? ''}
          loading="lazy"
          onError={() => setFailed('error')}
        />
      </button>
      {open && <Lightbox src={src} onClose={() => setOpen(false)} />}
    </>
  );
};

export const ThumbRow = ({ srcs }: { srcs: { src: string; label?: string }[] }) =>
  srcs.length === 0 ? null : (
    <div class="thumbs">
      {srcs.map((s) => (
        <ImageThumb key={s.src} src={s.src} {...(s.label !== undefined ? { label: s.label } : {})} />
      ))}
    </div>
  );
