// スマホで最後に開いたシェルのペイン (tmux セッションごと)。Claude 画面の「シェル」で優先して開く
const key = (session: string): string => `cm.lastPane.${session}`;

export const readLastPane = (session: string): string | null => {
  try {
    const v = localStorage.getItem(key(session));
    return v !== null && /^%\d+$/.test(v) ? v : null;
  } catch {
    return null;
  }
};

export const saveLastPane = (session: string, pane: string): void => {
  try {
    localStorage.setItem(key(session), pane);
  } catch {
    // 保存できなくても、既定の選び方で開くだけ
  }
};
