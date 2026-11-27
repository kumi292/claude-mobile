# 補完候補を取り出すための zsh の初期化 (capture.zsh が zpty 内の zsh で source する)。
# 手法は zsh-capture-completion (Valodim, MIT License) を参考にした

# プロンプトを出さない
PROMPT=
RPROMPT=

# 補完システムを読み込む (ダンプはアプリ専用の場所に置く)
autoload -Uz compinit
compinit -u -d "${CM_ZCOMPDUMP:-$HOME/.cache/claude-mobile/zcompdump}"

# コマンドは決して実行しない (Enter を無効化)。Tab で補完だけ行う
bindkey '^M' undefined
bindkey '^J' undefined
bindkey '^I' complete-word

# 候補の出力の前後に NUL だけの行を出す (読み取り側の区切り)
cm-null-line () {
  echo -E - $'\0'
}
compprefuncs=( cm-null-line )
comppostfuncs=( cm-null-line exit )

zstyle ':completion:*' list-grouped false
zstyle ':completion:*' insert-tab false
zstyle ':completion:*' list-separator ''

zmodload zsh/zutil

# compadd を横取りして、追加されようとした候補を出力する
compadd () {
  # -O / -A / -D は補完関数どうしの内部的な問い合わせなので、そのまま渡す
  if [[ ${@[1,(i)(-|--)]} == *-(O|A|D)\ * ]]; then
    builtin compadd "$@"
    return $?
  fi

  typeset -a __hits __dscr __tmp
  # 説明は -d で配列名 (または (…) の配列リテラル) として渡される
  if (( $@[(I)-d] )); then
    __tmp=${@[$[${@[(i)-d]}+1]]}
    if [[ $__tmp == \(* ]]; then
      eval "__dscr=$__tmp"
    else
      __dscr=( "${(@P)__tmp}" )
    fi
  fi

  # -A で一致した候補だけを受け取る (絞り込みは zsh に任せる)
  builtin compadd -A __hits -D __dscr "$@"

  setopt localoptions norcexpandparam extendedglob

  typeset -A apre hpre hsuf asuf
  zparseopts -E P:=apre p:=hpre S:=asuf s:=hsuf

  # ファイル名の補完 (-f) ならディレクトリに / を付ける
  integer dirsuf=0
  if [[ -z $hsuf && "${${@//-default-/}% -# *}" == *-[[:alnum:]]#f* ]]; then
    dirsuf=1
  fi

  [[ -n $__hits ]] || return

  local dsuf dscr
  for i in {1..$#__hits}; do
    (( dirsuf )) && [[ -d $__hits[$i] ]] && dsuf=/ || dsuf=
    (( $#__dscr >= $i )) && dscr=" -- ${${__dscr[$i]}##$__hits[$i] #}" || dscr=
    echo -E - $IPREFIX$apre$hpre$__hits[$i]$dsuf$hsuf$asuf$dscr
  done
}

echo ok
