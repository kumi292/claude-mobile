# 使い方: zsh -f capture.zsh <capture-init.zsh のパス> <入力中の行>
# 入力中の行に対する zsh の補完候補を1行ずつ出力する (コマンドは実行しない)。
# 手法は zsh-capture-completion (Valodim, MIT License) を参考にした

zmodload zsh/zpty || { echo 'error: zsh/zpty モジュールがありません' >&2; exit 1 }

# 補完専用の対話シェルを擬似端末で起動する
zpty z zsh -f -i

local line
zpty -w z "source ${(q)1}"
repeat 4; do
  zpty -r z line
  [[ $line == ok* ]] && break
done
[[ $line == ok* ]] || { echo 'error: 補完の初期化に失敗しました' >&2; exit 2 }

# 行を入力して Tab を押す
zpty -w z "$2"$'\t'

# NUL だけの行に挟まれた部分が候補
integer tog=0
while zpty -r z; do :; done | while IFS= read -r line; do
  if [[ $line == *$'\0\r' ]]; then
    (( tog++ )) && exit 0 || continue
  fi
  (( tog )) && echo -E - $line
done
exit 2
