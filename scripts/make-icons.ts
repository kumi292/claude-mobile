// アプリアイコン (SVG と iOS/manifest 用 PNG) を web/public に生成する。画像ツールに依存しないよう自前でラスタライズする
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const BG = [0xc1, 0x5f, 0x3c] as const; // --accent
const FG = [0xff, 0xff, 0xff] as const;
const STROKE = 0.11; // 線の太さ (一辺に対する比)
// ターミナルのプロンプト ">_" (単位正方形の座標)
const SEGMENTS: readonly (readonly [number, number, number, number])[] = [
  [0.27, 0.3, 0.47, 0.5],
  [0.47, 0.5, 0.27, 0.7],
  [0.57, 0.7, 0.75, 0.7],
];

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" rx="22" fill="#c15f3c"/>
<path d="M27 30 47 50 27 70M57 70H75" fill="none" stroke="#fff" stroke-width="${STROKE * 100}" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

const distToSegment = (px: number, py: number, [x1, y1, x2, y2]: readonly [number, number, number, number]): number => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
};

const SS = 4; // 1ピクセルあたりの標本数 (一辺)
const coverage = (x: number, y: number, size: number): number => {
  let hit = 0;
  for (let i = 0; i < SS; i++) {
    for (let j = 0; j < SS; j++) {
      const px = (x + (i + 0.5) / SS) / size;
      const py = (y + (j + 0.5) / SS) / size;
      if (SEGMENTS.some((s) => distToSegment(px, py, s) <= STROKE / 2)) hit++;
    }
  }
  return hit / (SS * SS);
};

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf: Buffer): number => {
  let c = 0xffffffff;
  for (const b of buf) c = (crcTable[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

/** 角丸なしの正方形 PNG (iOS が角を丸めるため) */
const png = (size: number): Buffer => {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0; // フィルタなし
    for (let x = 0; x < size; x++) {
      const a = coverage(x, y, size);
      for (let c = 0; c < 3; c++) raw[row + 1 + x * 3 + c] = Math.round((BG[c] ?? 0) * (1 - a) + (FG[c] ?? 0) * a);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // ビット深度
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const out = new URL('../web/public/', import.meta.url).pathname;
writeFileSync(`${out}icon.svg`, svg);
writeFileSync(`${out}apple-touch-icon.png`, png(180));
writeFileSync(`${out}icon-192.png`, png(192));
writeFileSync(`${out}icon-512.png`, png(512));
console.log(`icons written to ${out}`);
