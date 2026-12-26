# Sourced once by an explicitly requested capture in the user's Bash.
# The foreground command runs in this shell. Keep both readers live and
# record its exit status separately from the completion of their logs.
if [[ ${BASH_VERSINFO[0]:-0} -lt 5 ]] || ! command -v tee >/dev/null || ! command -v mv >/dev/null; then
  builtin printf 'VTB needs Bash 5, tee and mv.\r\nVTB%s\r\n' "$2"
  return 1
fi
if declare -F __vtb_capture >/dev/null || declare -F __vtb_publish >/dev/null; then
  builtin printf 'Existing capture function in this shell.\r\nVTB%s\r\n' "$2"
  return 1
fi

__vtb_publish() (
  umask 077
  builtin printf '{"exitCode":%s,"pipeline":[%s],"complete":%s}\n' \
    "$_vtbr" "${_vtbs// /,}" "$1" >|"$_vtbd/status.tmp" &&
    command mv -f -- "$_vtbd/status.tmp" "$_vtbd/status.json"
)

__vtb_capture() {
  local _vtbd=${BASH_SOURCE[0]%/*} _vtbline=$1
  local _vtbo _vtbe _vtbp _vtbq _vtbr _vtbs _vtbj _vtbjob _vtbok=true
  shift 2
  [[ -O $_vtbd ]] || return 1
  exec {_vtbo}> >(umask 077; command tee "$_vtbd/stdout") || return 1
  _vtbp=$!
  exec {_vtbe}> >(umask 077; command tee "$_vtbd/stderr" >&2) || { exec {_vtbo}>&-; return 1; }
  _vtbq=$!
  _vtbj="$(builtin jobs -p)"
  # Preserve the user's pipefail policy and capture both values at once.
  builtin eval -- "$_vtbline"$'\n''_vtbr=$? _vtbs="${PIPESTATUS[*]}"' >&$_vtbo 2>&$_vtbe
  for _vtbjob in $(builtin jobs -p); do
    if [[ $'\n'"$_vtbj"$'\n' != *$'\n'"$_vtbjob"$'\n'* ]]; then
      _vtbr=null
      _vtbs=''
    fi
  done
  __vtb_publish false || :
  exec {_vtbo}>&- {_vtbe}>&-
  wait "$_vtbp" || _vtbok=false
  wait "$_vtbq" || _vtbok=false
  __vtb_publish "$_vtbok"
}

__vtb_capture "$@"
unset -f __vtb_capture __vtb_publish
builtin printf '\r\nVTB%s\r\n' "$2"
