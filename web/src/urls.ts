const URL_START = /https?:\/\/[^\s│┃]+/g;
// URL に使える文字だけの並び (折り返しの続きかどうかの判定用)
const URL_CHARS = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
// 画面の枠線やインデントを外す
const stripFrame = (line: string): string => line.replace(/^[\s│┃]+/, '').replace(/[\s│┃]+$/, '');
// 画面幅いっぱいまで埋まっている行か (枠線・余白のぶん数文字の余裕を見る)
const isFull = (raw: string, width: number): boolean => raw.trimEnd().length >= width - 4;

/**
 * 端末の画面テキストから URL を取り出す。
 * CLI は長い URL を画面幅で改行して表示するので、画面幅いっぱいの行の末尾で終わる URL は、
 * 次の行の続き (空白を含まない文字列) をつなぐ
 */
export const extractUrls = (text: string, width: number): string[] => {
  const lines = text.split('\n');
  const found: string[] = [];
  lines.forEach((raw, i) => {
    const line = stripFrame(raw);
    for (const m of line.matchAll(URL_START)) {
      let url = m[0];
      let endsLine = (m.index ?? 0) + m[0].length === line.length;
      let full = isFull(raw, width);
      for (let j = i + 1; endsLine && full && j < lines.length; j++) {
        const nextRaw = lines[j] ?? '';
        const next = stripFrame(nextRaw);
        // 続きの後ろに別の文があることもあるので、先頭の空白までを続きとみなす
        const head = next.match(/^\S+/)?.[0] ?? '';
        if (head === '' || !URL_CHARS.test(head) || /^https?:\/\//.test(head)) break;
        url += head;
        endsLine = head === next;
        full = isFull(nextRaw, width);
      }
      found.push(url.replace(/[.,)\]'"]+$/, ''));
    }
  });
  return [...new Set(found)];
};
