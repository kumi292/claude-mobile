// tmux の capture-pane -e の出力 (SGR の色指定つき) を、色つきの区間に分ける

export type Span = { text: string; style: string };

const BASE16 = [
  '#484f58', '#ff7b72', '#3fb950', '#d29922', '#58a6ff', '#bc8cff', '#39c5cf', '#b1bac4',
  '#6e7681', '#ffa198', '#56d364', '#e3b341', '#79c0ff', '#d2a8ff', '#56d4dd', '#ffffff',
];

/** 256色パレットの n 番 */
const color256 = (n: number): string => {
  if (n < 16) return BASE16[n] ?? '';
  if (n < 232) {
    const i = n - 16;
    const v = (x: number): number => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${v(Math.floor(i / 36))},${v(Math.floor(i / 6) % 6)},${v(i % 6)})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
};

type State = { fg: string | null; bg: string | null; bold: boolean; dim: boolean; italic: boolean; underline: boolean; inverse: boolean };
const RESET: State = { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false };

/** 拡張色 (38;5;n / 38;2;r;g;b) を読み、読んだ個数と色を返す */
const extColor = (codes: number[], i: number): [string | null, number] => {
  if (codes[i + 1] === 5) return [color256(codes[i + 2] ?? 0), 2];
  if (codes[i + 1] === 2) return [`rgb(${codes[i + 2] ?? 0},${codes[i + 3] ?? 0},${codes[i + 4] ?? 0})`, 4];
  return [null, 0];
};

const apply = (st: State, codes: number[]): State => {
  let s = { ...st };
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i] ?? 0;
    if (c === 0) s = { ...RESET };
    else if (c === 1) s.bold = true;
    else if (c === 2) s.dim = true;
    else if (c === 3) s.italic = true;
    else if (c === 4) s.underline = true;
    else if (c === 7) s.inverse = true;
    else if (c === 22) s = { ...s, bold: false, dim: false };
    else if (c === 23) s.italic = false;
    else if (c === 24) s.underline = false;
    else if (c === 27) s.inverse = false;
    else if (c >= 30 && c <= 37) s.fg = BASE16[c - 30] ?? null;
    else if (c >= 90 && c <= 97) s.fg = BASE16[c - 82] ?? null;
    else if (c === 39) s.fg = null;
    else if (c >= 40 && c <= 47) s.bg = BASE16[c - 40] ?? null;
    else if (c >= 100 && c <= 107) s.bg = BASE16[c - 92] ?? null;
    else if (c === 49) s.bg = null;
    else if (c === 38 || c === 48) {
      const [col, used] = extColor(codes, i);
      if (c === 38) s.fg = col;
      else s.bg = col;
      i += used;
    }
  }
  return s;
};

const styleOf = (s: State): string => {
  const fg = s.inverse ? (s.bg ?? '#0d1117') : s.fg;
  const bg = s.inverse ? (s.fg ?? '#e6edf3') : s.bg;
  return [
    fg !== null ? `color:${fg}` : '',
    bg !== null ? `background:${bg}` : '',
    s.bold ? 'font-weight:600' : '',
    s.dim ? 'opacity:0.6' : '',
    s.italic ? 'font-style:italic' : '',
    s.underline ? 'text-decoration:underline' : '',
  ]
    .filter((x) => x !== '')
    .join(';');
};

/** SGR 以外のエスケープシーケンスは捨てる */
export const parseAnsi = (input: string): Span[] => {
  const spans: Span[] = [];
  let st = { ...RESET };
  const re = /\u001b\[([0-9;]*)m|\u001b\[[0-9;?]*[A-Za-z]|\u001b[()][A-Za-z0-9]/g;
  let last = 0;
  const push = (text: string): void => {
    if (text === '') return;
    const style = styleOf(st);
    const prev = spans[spans.length - 1];
    if (prev !== undefined && prev.style === style) prev.text += text;
    else spans.push({ text, style });
  };
  for (let m = re.exec(input); m !== null; m = re.exec(input)) {
    push(input.slice(last, m.index));
    last = re.lastIndex;
    if (m[1] !== undefined) st = apply(st, m[1] === '' ? [0] : m[1].split(';').map((x) => Number(x) || 0));
  }
  push(input.slice(last));
  return spans;
};
