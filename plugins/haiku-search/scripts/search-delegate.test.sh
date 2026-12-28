#!/usr/bin/env bash
# Self-check for search-delegate.js. Run: bash scripts/search-delegate.test.sh
H="$(dirname "$0")/search-delegate.js"; fail=0
unset SEARCH_DELEGATE_MODE  # default-mode assertions; the mode cases below set it per call
C=~/.claude/cache/search-delegate; mkdir -p "$C"
# Unique, unused session ids: never touch another run's (or any pre-existing) cache file.
S0="selftest-$$-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
for f in "$C/$S0.json" "$C/$S0-noid.json"; do [ -e "$f" ] || [ -L "$f" ] && { echo "FAIL cache file exists: $f"; exit 1; }; done
S="$S0"; P="p1"
# The hook reads overseer run records: every case reads a made-up folder, never the real one.
ODIR=$(mktemp -d) || { echo "FAIL mktemp"; exit 1; }
export OVERSEE_STATE_DIR="$ODIR/state"; mkdir "$OVERSEE_STATE_DIR"
trap 'rm -f "$C/$S0.json" "$C/$S0-noid.json" "$ODIR/state/"*.json; rmdir "$ODIR/state" "$ODIR" 2>/dev/null' EXIT

ev() { # tool, input-json, [extra fields]; a non-zero hook exit prints "EXIT n", so silence checks catch crashes
  local out rc
  out=$(echo "{\"session_id\":\"$S\",\"prompt_id\":\"$P\",\"tool_name\":\"$1\",\"tool_input\":$2${3:+,$3}}" | node "$H"); rc=$?
  [ "$rc" -ne 0 ] && echo "EXIT $rc"
  printf '%s' "$out"
}
grep_() { ev Grep '{"pattern":"x"}' "$@"; }
is() { # got, regex-or-empty, label
  if [ -z "$2" ]; then [ -z "$1" ] && echo "ok   $3" || { echo "FAIL $3: $1"; fail=1; }
  else echo "$1" | grep -q -- "$2" && echo "ok   $3" || { echo "FAIL $3: $1"; fail=1; }; fi
}

is "$(grep_)" "" "1st search passes"
is "$(grep_)" "" "2nd search passes"
is "$(grep_)" "additionalContext.*Explore" "3rd search nudges"
grep_ >/dev/null; grep_ >/dev/null
is "$(grep_)" '"permissionDecision":"deny".*Read still allowed' "6th search denied"
is "$(ev Agent '{"subagent_type":"Explore","prompt":"find x"}')" "" "Agent call passes silently"
is "$(grep_)" "" "after Agent: count reset"

P="p2"
out=""; for i in 1 2 3 4 5 6 7; do out="$out$(grep_ '"agent_id":"a1"')"; done  # keep every call's output
is "$out" "" "subagent (agent_id) never counted or denied"
is "$(grep_)" "" "new prompt_id = fresh count"
grep_ >/dev/null
is "$(ev Bash '{"command":"cd /tmp && grep -rn foo ."}')" "additionalContext" "Bash grep counted (3rd)"
is "$(ev Bash '{"command":"git status"}')" "" "Bash git status not counted"
is "$(ev Bash '{"command":"ps aux | grep node"}')" "" "Bash pipe filter (| grep) not counted"
is "$(ev Bash '{"command":"echo grep; ls"}')" "" "Bash grep as an argument not counted"

# Chained forms count (fresh prompt so each lands at count 3 = nudge).
for cmd in 'X=/tmp; grep -rn foo $X' 'cat f; grep foo f' 'D=/a E=/b; rg foo' 'LC_ALL=C grep foo f' 'ls\nfind . -name x' 'git log || find . -name x'; do
  P="chain-$RANDOM"; grep_ >/dev/null; grep_ >/dev/null
  is "$(ev Bash "{\"command\":\"$cmd\"}")" "additionalContext" "Bash chained counted: $cmd"
done
# grep -n on a known file = targeted read (CLAUDE.md grep-then-Read), not a search; dirs/-r/missing still count.
for cmd in "grep -n isSearch $H" "rg -n foo $H | head -3" "grep -n x $H $H"; do
  P="known-$RANDOM"; grep_ >/dev/null; grep_ >/dev/null
  is "$(ev Bash "{\"command\":\"$cmd\"}")" "" "Bash known-file grep not counted: $cmd"
done
for cmd in "grep -rn foo $(dirname "$H")" "grep -n foo $(dirname "$H")" "grep -n foo $H /no/such/file" "grep -n foo"; do
  P="known-$RANDOM"; grep_ >/dev/null; grep_ >/dev/null
  is "$(ev Bash "{\"command\":\"$cmd\"}")" "additionalContext" "Bash search still counted: $cmd"
done
# Counting jobs over data (search piped into jq/python/uniq -c) are not code searches.
for cmd in "find ~/.claude/projects -name '*.jsonl' | xargs jq -c .type | sort | uniq -c" "grep -h tool_name logs/*.jsonl | python3 -c 'import sys; print(len(sys.stdin.readlines()))'" "rg -o 'ev\\\":\\\"[a-z_]+' logs | sort | uniq -c" "find logs -name '*.json' -exec jq .n {} +"; do
  P="count-$RANDOM"; grep_ >/dev/null; grep_ >/dev/null
  is "$(ev Bash "{\"command\":\"$cmd\"}")" "" "Bash counting job not counted: $cmd"
done
for cmd in "grep -rn foo src | wc -l" "find . -name '*.ts' | head" "grep -rn foo src | sort"; do
  P="count-$RANDOM"; grep_ >/dev/null; grep_ >/dev/null
  is "$(ev Bash "{\"command\":\"$cmd\"}")" "additionalContext" "Bash code search still counted: $cmd"
done
P="p2b"; for i in 1 2 3; do grep_ >/dev/null; done
ev Bash '{"command":"rg foo"}' >/dev/null; ev Glob '{"pattern":"*"}' >/dev/null
is "$(SEARCH_DELEGATE_MODE=nudge grep_)" "additionalContext" "mode nudge at 6 -> nudge not deny"
is "$(SEARCH_DELEGATE_MODE=off grep_)" "" "mode off -> silent"
is "$(ev Read '{"file_path":"/x"}')" "" "Read never touched"
is "$(echo 'not json' | node "$H"; echo "rc=$?")" "^rc=0$" "malformed input -> pass, exit 0"

# -e/-f values are not paths; quoted patterns with spaces or pipes stay one word (2026-12-07 card search-guard-built-not-live).
D=$(mktemp -d /tmp/sd-test.XXXXXX) || { echo "FAIL mktemp"; exit 1; }; NEW="$D/page.html"
for cmd in "grep -c -E -e 'a|b' -- $H" "grep -n -e foo -e bar $H" "grep -n 'def media' -A8 $H" "grep -c -f $H $H" "curl -s -o $NEW https://example.invalid; grep -c 'a' $NEW" "rg --regexp=needle $H" "grep -ne foo $H" "grep -nefoo $H" "grep -n -A 8 foo $H" "grep -eerror $H" "rg -p search $H" "grep -E -e foo $H" "rg --regexp=\\\"Haiku model\\\" $H" "rg -F \\\"\\\\\\\"deny\\\" $H | head" "cd \\\"\$PWD\\\" && rg needle $H" "cd /no/such/dir || rg needle $H" "rg TODO $H 2>/dev/null" "rg -n x -- $H 2>/dev/null" "rg -n needle -- $H > $D/result.txt"; do
  P="known-$RANDOM"; grep_ >/dev/null; grep_ >/dev/null
  is "$(ev Bash "{\"command\":\"$cmd\"}")" "" "Bash targeted grep not counted: $cmd"
done
for cmd in "grep -c -e foo /no/such/file" "grep -f /no/such/patterns $H" "grep -n -e foo" "grep -c 'a' $NEW" "rg --regexp=needle . $H" "grep --file=/no/such $H" "rg -g'*.test.sh' $H" "grep -rne foo $H" "rg -e search -N $(dirname "$H") $H" "rg -- -e . $H" "# don't\\nrg -n needle ." "echo 'see > $(dirname "$H")'; rg needle $(dirname "$H")" "rg 'ruby|python' $(dirname "$H")" "rg --files -g '*.js' $(dirname "$H") $H" "curl -s -o $(dirname "$H") https://example.invalid; grep x $(dirname "$H")"; do
  P="known-$RANDOM"; grep_ >/dev/null; grep_ >/dev/null
  is "$(ev Bash "{\"command\":\"$cmd\"}")" "additionalContext" "Bash still counted: $cmd"
done
rmdir "$D"
# Concurrency: 7 parallel searches in one fresh prompt -> the count reaches 7, so one call is denied.
PD=$(mktemp -d) || { echo "FAIL mktemp"; exit 1; }  # private dir for the captures
P="par-$RANDOM"; for i in 1 2 3 4 5 6 7; do grep_ > "$PD/$i" & done; wait
pf=(); for i in 1 2 3 4 5 6 7; do pf+=("$PD/$i"); done
is "$(cat "${pf[@]}" | grep -o '"permissionDecision":"deny"' | wc -l | tr -d ' ')" "^2$" "parallel searches: exactly 2 of 7 denied (count 6 and 7)"
rm -f "${pf[@]}"; rmdir "$PD"

# Overseen workers: at the limit a worker of a running oversee run is nudged, not denied.
# A made-up state folder, never the real ~/.claude/state/oversee.
OD="$OVERSEE_STATE_DIR"
mark() { printf '{"status":"%s","workers":[{"pane":"a"},{"pane":"b","session":"%s"}]}' "$1" "$2" > "$OD/run.json"; }
sixth() { P="ov-$RANDOM-$RANDOM"; for i in 1 2 3 4 5; do grep_ >/dev/null; done; grep_ "$@"; }
NUDGED='^{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"3+ searches'
DENIED='"permissionDecision":"deny"'
mark running "$S"
P="ov-seven"; for i in 1 2 3 4 5; do grep_ >/dev/null; done  # same prompt id, so the 7th really is the 7th
is "$(grep_)" "$NUDGED" "overseen: listed worker is nudged at 6, not denied"
is "$(grep_)" "$NUDGED" "overseen: listed worker is still nudged at 7"
is "$(sixth '"agent_id":"a1"')" "" "overseen: a worker's helper agent is never counted"
mark running "someone-else"
is "$(sixth)" "$DENIED" "overseen: unlisted session id is denied"
for st in closed paused dead usage_wait; do
  mark "$st" "$S"; is "$(sixth)" "$DENIED" "overseen: $st run is denied"
done
echo '{"status":"running","workers":[{' > "$OD/run.json"
is "$(sixth)" "$DENIED" "overseen: broken marker file is denied"
echo '{"status":"running","workers":"'"$S"'"}' > "$OD/run.json"
is "$(sixth)" "$DENIED" "overseen: wrong-shaped workers is denied"
echo '{' > "$OD/a-broken.json"; echo 'null' > "$OD/b-null.json"; mark running "$S"
is "$(sixth)" "$NUDGED" "overseen: a broken neighbour file does not hide a good run"
is "$(OVERSEE_STATE_DIR="$ODIR/none" sixth)" "$DENIED" "overseen: missing state folder is denied"
rm -f "$OD/a-broken.json" "$OD/b-null.json" "$OD/run.json"

# Latency: 20 runs, p95 < 50 ms.
P="lat"; ts=()
# Payloads without prompt_id: only the UserPromptSubmit hook marks a new prompt.
S="$S0-noid"
np() { local o rc; o=$(echo "{\"session_id\":\"$S\",\"tool_name\":\"Grep\",\"tool_input\":{\"pattern\":\"x\"}}" | node "$H"); rc=$?; [ "$rc" -ne 0 ] && echo "EXIT $rc"; printf '%s' "$o"; }
for i in 1 2 3 4 5; do np >/dev/null; done
is "$(np)" '"permissionDecision":"deny"' "no prompt_id: 6th search still denied"
is "$(o=$(echo "{\"session_id\":\"$S\",\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"next\"}" | node "$H") || echo "EXIT $?"; printf '%s' "$o")" "" "UserPromptSubmit prints nothing"
is "$(np)" "" "no prompt_id: new user prompt = fresh count"

for i in $(seq 20); do a=$(date +%s%N); o=$(grep_); case "$o" in *EXIT*) echo "FAIL latency run exited non-zero"; fail=1;; esac; ts+=($(( ($(date +%s%N)-a)/1000000 ))); done
p95=$(printf '%s\n' "${ts[@]}" | sort -n | sed -n 19p)
[ "$p95" -lt 50 ] && echo "ok   latency p95 ${p95}ms" || { echo "FAIL latency p95 ${p95}ms"; fail=1; }
exit $fail
