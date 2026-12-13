# bash shell integration: reports command start/finish via OSC 133 for ko's status.

# PS0 and PROMPT_COMMAND are read nowhere but an interactive shell.
[[ $- == *i* ]] || return 0
if [[ -n ${KO_RESUME-} ]]; then
  ko_resume_file=$KO_RESUME
  unset KO_RESUME
fi
export -n ko_resume_file
_ko_complete() {
  local IFS=$'\013'
  local _CLAP_COMPLETE_INDEX=0
  local _CLAP_COMPLETE_COMP_TYPE=${COMP_TYPE}
  if compopt +o nospace 2>/dev/null; then
    local _CLAP_COMPLETE_SPACE=false
  else
    local _CLAP_COMPLETE_SPACE=true
  fi
  local original=("${COMP_WORDS[@]}") words=()
  if [[ ${BASH_VERSINFO[0]} -ge 4 ]]; then
    original[COMP_CWORD]="$2"
  fi
  local i word gap line=${COMP_LINE-} last=0
  for ((i=0; i<${#original[@]}; i++)); do
    word=${original[i]}
    gap=
    if [[ -n ${COMP_LINE-} ]]; then
      gap=${line%%"$word"*}
      line=${line#*"$word"}
    fi
    if ((i > 0)) && [[ $gap != *[[:space:]]* ]] && [[ $word == = || $word == : || ${original[i-1]} == = || ${original[i-1]} == : ]]; then
      words[last]+=$word
    else
      words+=("$word")
      last=$((${#words[@]} - 1))
    fi
    ((i == COMP_CWORD)) && _CLAP_COMPLETE_INDEX=$last
  done
  COMPREPLY=( $(
    _CLAP_IFS="$IFS" \
    _CLAP_COMPLETE_INDEX="$_CLAP_COMPLETE_INDEX" \
    _CLAP_COMPLETE_COMP_TYPE="$_CLAP_COMPLETE_COMP_TYPE" \
    _CLAP_COMPLETE_SPACE="$_CLAP_COMPLETE_SPACE" \
    COMPLETE=bash \
    ko -- "${words[@]}" </dev/null 2>/dev/null
  ) )
  if [[ $? != 0 ]]; then
    unset COMPREPLY
  elif [[ $_CLAP_COMPLETE_SPACE == false ]] && [[ ${COMPREPLY-} =~ [=/:]$ ]]; then
    compopt -o nospace
  fi
}
if type compopt >/dev/null 2>&1; then
  complete -o nospace -o bashdefault -F _ko_complete ko
else
  complete -o bashdefault -F _ko_complete ko
fi
# PS0 arrived in bash 4.4, and macOS still ships 3.2 as /bin/bash.
((BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4))) || return 0
ko_resume_once() {
  [[ -n ${ko_resume_file-} ]] || return 0
  local resume_file=$ko_resume_file ret
  unset ko_resume_file
  printf '\033]133;C;cmdline_url=resume\007'
  command ko shell --resume "$resume_file"
  ret=$?
  printf '\033]133;D;%s\007' "$ret"
  if declare -F ko_osc133_precmd >/dev/null; then
    ko_osc133_precmd
  fi
}
if [[ -n ${ko_resume_file-} && ${PROMPT_COMMAND[*]} != *ko_resume_once* ]]; then
  if [[ -z ${PROMPT_COMMAND[*]} ]]; then
    PROMPT_COMMAND=(ko_resume_once)
  elif [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then
    PROMPT_COMMAND+=(ko_resume_once)
  else
    PROMPT_COMMAND+=';ko_resume_once'
  fi
fi
# With promptvars unset bash does not expand a prompt string at all, so
# PS0 would print its own source text before every command.
shopt -q promptvars || return 0

ko_osc133_precmd() {
  local ret=$?
  if [[ -v ko_osc133_ran ]]; then
    unset ko_osc133_ran
    printf '\033]133;D;%s\007' "$ret"
  fi
  local uri=$PWD
  if [[ $PWD == *[!a-zA-Z0-9/._~-]* ]]; then
    uri=
    local LC_ALL=C byte hex i
    for (( i=0; i<${#PWD}; i++ )); do
      byte=${PWD:i:1}
      case $byte in
        [a-zA-Z0-9/._~-]) uri+=$byte ;;
        *) printf -v hex '%%%02X' "'$byte"; uri+=$hex ;;
      esac
    done
  fi
  printf '\033]7;file://%s%s\007' "$HOSTNAME" "$uri"
  printf '\033]133;A\007'
}

ko_osc133_preexec() {
  # The whole line as typed, which only the history holds; BASH_COMMAND is
  # one simple command out of it.
  local cmdline
  cmdline=$(HISTTIMEFORMAT= builtin history 1)
  cmdline=${cmdline#*[[:digit:]][[:space:]]}     # the history number
  cmdline=${cmdline#"${cmdline%%[![:space:]]*}"} # and the run of spaces after it
  # By character under a UTF-8 locale; under LC_ALL=C bash counts bytes instead,
  # so a cut can split a multibyte rune.
  ((${#cmdline} > 1024)) && cmdline=${cmdline:0:1024}
  # Control characters only: a BEL or an ESC would end the sequence early.
  cmdline=${cmdline//[[:cntrl:]]/ }
  # A ';' ends the parameter and a '%' starts a two-digit hex escape, so
  # encode those two. Everything else goes through verbatim.
  cmdline=${cmdline//%/\%25}
  cmdline=${cmdline//;/%3B}
  printf '\033]133;C;cmdline_url=%s\007' "$cmdline"
}

# Sourced twice, each hook is installed once: a second PS0 fragment would
# report every command line twice over.
[[ $PS0 == *ko_osc133_preexec* ]] ||
  # The assignment must happen in this shell; the command substitution
  # beside it runs in a subshell and could not set the flag.
  PS0+='${ko_osc133_ran=}$(ko_osc133_preexec)'

# Prepended, not appended: the exit status precmd reports is $?, and
# anything of the user's that ran first would have replaced it with its
# own.
if [[ -z ${PROMPT_COMMAND[*]} ]]; then
  PROMPT_COMMAND=(ko_osc133_precmd)
elif [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then
  # An array since bash 5.1, and one entry of it is one command.
  [[ ${PROMPT_COMMAND[*]} == *ko_osc133_precmd* ]] ||
    PROMPT_COMMAND=(ko_osc133_precmd "${PROMPT_COMMAND[@]}")
else
  [[ $PROMPT_COMMAND == *ko_osc133_precmd* ]] ||
    PROMPT_COMMAND="ko_osc133_precmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
fi
