import { useEffect, useState } from 'preact/hooks';
import type { SpinnerInfo } from '../../server/protocol.ts';
import { Icon } from './Icon.tsx';

const WORDS = [
  'Thinking', 'Pondering', 'Brewing', 'Mulling', 'Percolating', 'Tinkering', 'Noodling', 'Musing',
  'Simmering', 'Crafting', 'Untangling', 'Sketching', 'Weaving', 'Polishing', 'Assembling', 'Distilling',
  'Puzzling', 'Wrangling', 'Calibrating', 'Composing', 'Ruminating', 'Fermenting', 'Sifting', 'Forging',
];

const pick = (prev: string | null): string => {
  const pool = WORDS.filter((w) => w !== prev);
  return pool[Math.floor(Math.random() * pool.length)] ?? 'Thinking';
};

/**
 * 回答待ちの表示。CLI の進行表示 (言葉・経過時間・消費トークン) があればそれを出し、
 * なければランダムな言葉と自前の経過時間を出す
 */
export const Spinner = ({ info }: { info?: SpinnerInfo | null }) => {
  const [word, setWord] = useState(() => pick(null));
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const tick = setInterval(() => setSecs(Math.floor((Date.now() - started) / 1000)), 1000);
    const swap = setInterval(() => setWord((w) => pick(w)), 4000);
    return () => {
      clearInterval(tick);
      clearInterval(swap);
    };
  }, []);
  return (
    <div class="thinking-indicator" aria-live="polite">
      <span class="star"><Icon name="model" size={16} /></span>
      <span class="word">{info?.word || word}…</span>
      <span class="muted small">
        {info?.elapsed ?? `${secs}s`}
        {info?.tokens != null && ` · ${info.tokens} tokens`}
        {info?.detail != null && ` · ${info.detail}`}
      </span>
    </div>
  );
};
