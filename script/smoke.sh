#!/bin/sh
# Installs a release the way a developer would, uses it, and removes it. Run it as a new user (an empty HOME), from any
# folder, with nothing of this repository but this file:
#
#   script/smoke.sh http://127.0.0.1:8560        a file server on this computer with script/release.sh's dist/release
#
# With model access in the environment or an AWS profile it also runs two tasks, which cost a few cents. Without it those
# steps are skipped and it says so. The history it learns from is made up below.
# shellcheck disable=SC2015,SC2016
set -eu
base="$1"
export JUDECODE_DOWNLOAD_BASE="$base" JUDE_ONBOARDING=off
ok() { printf 'ok    %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; exit 1; }
has() { case "$2" in *"$3"*) ok "$1" ;; *) printf '%s\n' "$2"; fail "$1 (expected: $3)" ;; esac; }

data="$HOME/.jude-code"
before=$(ls -A "$HOME")
[ ! -e "$data" ] || fail "$data is there already; use an empty HOME"
echo "== $(uname -sm), HOME=$HOME (holds: ${before:-nothing})"
for tool in bun node python3 git uv; do
  if command -v "$tool" >/dev/null 2>&1; then printf '%s: %s  ' "$tool" "$(command -v "$tool")"; else printf '%s: none  ' "$tool"; fi
done
echo

echo "== install"
start=$(date +%s)
curl -fsSL "$base/install" | sh
echo "installed in $(($(date +%s) - start)) s"
found=$("${SHELL:-/bin/sh}" -ic 'command -v judecode' 2>/dev/null </dev/null | tail -1)
[ "$found" = "$data/bin/judecode" ] && ok "a new $(basename "${SHELL:-sh}") finds judecode" || fail "a new shell finds judecode (got: $found)"
PATH="$data/bin:$PATH"
start=$(date +%s)
has "it starts" "$(judecode --version)" "judecode v"
[ $(($(date +%s) - start)) -le 2 ] && ok "at once" || fail "at once (the first start took $(($(date +%s) - start)) s)"
has "help lists its commands" "$(judecode --help)" "setup, update, uninstall"
[ "$("$data/factory/judecode-tui" --version)" = "$(judecode --version | sed 's/ v/ /')" ] && ok "the terminal UI starts and is of the same version" || fail "the terminal UI starts and is of the same version"

echo "== first run"
project="$HOME/smoke-project"
mkdir -p "$project"
cd "$project"
if judecode setup --yes; then access=yes; else access=no; fi

if [ "$access" = yes ]; then
  echo "== a task"
  printf '#!/bin/sh\n# prints the sum of two numbers\necho $(($1 - $2))\n' >add.sh
  printf '#!/bin/sh\n[ "$(sh add.sh 2 3)" = 5 ] && [ "$(sh add.sh 10 -4)" = 6 ] && echo "2 passed" || { echo "1 failed"; exit 1; }\n' >test.sh
  start=$(date +%s)
  judecode run --standalone "sh test.sh fails. Fix the bug in add.sh, not the test, and run the test." </dev/null
  has "the task is solved ($(($(date +%s) - start)) s)" "$(sh test.sh)" "2 passed"
  first=$(judecode calls --limit 200 | awk '$2 == "primary" { for (i = 1; i < NF; i++) if ($i == "in") { print $(i + 1); exit } }')
  [ "$first" -gt 500 ] && [ "$first" -lt 5000 ] && ok "the short prompt is on (first request: $first tokens)" || fail "the short prompt is on (first request: $first tokens)"
else
  echo "skip  no model access: no task was run"
fi

echo "== learn from a made-up history"
history="$HOME/.claude/projects/-demo"
mkdir -p "$history"
awk -v dir="$history" '
  function at(m) { return sprintf("2026-11-%02dT%02d:%02d:00.000Z", 1 + int(i / 5), 4 * (i % 5) + 1, 2 * m) }
  function line(type, body, m) { printf "{\"type\":\"%s\",\"uuid\":\"%d-%s\",\"timestamp\":\"%s\",\"cwd\":\"/demo\",\"message\":%s}\n", type, i, m, at(m), body >file }
  function call(m, name, input) { line("assistant", sprintf("{\"id\":\"m%d-%s\",\"model\":\"made-up\",\"content\":[{\"type\":\"tool_use\",\"id\":\"t%d-%s\",\"name\":\"%s\",\"input\":%s}]}", i, m, i, m, name, input), m) }
  function result(m, text) { line("user", sprintf("{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t%d-%s\",\"content\":\"%s\"}]}", i, m, text), m) }
  function edit(m, from, to) { call(m, "Edit", sprintf("{\"file_path\":\"/demo/src/part%d.py\",\"old_string\":\"%s\",\"new_string\":\"%s\"}", i, from, to)); result(m, "The file has been updated") }
  function check(m) { call(m, "Bash", "{\"command\":\"pytest -q\"}"); result(m, "3 passed in 0.10s") }
  BEGIN {
    for (i = 0; i < 110; i++) {
      file = sprintf("%s/demo-%03d.jsonl", dir, i)
      line("user", sprintf("{\"role\":\"user\",\"content\":\"Fix the rounding in part %d\"}", i), 0)
      log_text = ""
      size = 50 + (i * 37) % 90
      for (n = 0; n < size; n++) log_text = log_text sprintf("[%d/%d] compiled object %d in %d ms, cache slot %d\\n", n + 1, size, 7000 + 140 * i + n, 10 + n % 7, n)
      call(1, "Bash", sprintf("{\"command\":\"%s\"}", i % 2 ? "make all" : "sh build.sh")); result(1, log_text "done")
      # Now and then the log was needed after all, so that the answer is not certain.
      if (i % 12 == 0) { call(1.5, "Bash", sprintf("{\"command\":\"objdump -d out/%d.o\"}", 7000 + 140 * i + int(size / 2))); result(1.5, "ok") }
      code = ""
      for (n = 0; n < 70; n++) code = code (n == 35 ? sprintf("    rounding_step_%d = 0.0%d\\n", 4100 + i, 11 + i) : sprintf("    total = total + rows[%d].value * scale\\n", n))
      call(2, "Read", sprintf("{\"file_path\":\"/demo/src/part%d.py\"}", i)); result(2, code)
      edit(3, sprintf("rounding_step_%d = 0.0%d", 4100 + i, 11 + i), sprintf("rounding_step_%d = 0.5", 4100 + i))
      check(4)
      if (i % 3 == 0) { edit(5, "rows", "lines"); check(6) }
      line("assistant", sprintf("{\"id\":\"end%d\",\"model\":\"made-up\",\"content\":[{\"type\":\"text\",\"text\":\"The rounding is fixed.\"}]}", i), 9)
      close(file)
    }
  }'
judecode learn --from claude-code
has "it read every session" "$(judecode learn --status)" "110 session files"
start=$(date +%s)
judecode decisions train
echo "trained in $(($(date +%s) - start)) s"
has "a decision passed its test and is on" "$(judecode status | grep '^keep_output')" " ON"
[ ! -e "$data/venv" ] && ok "no Python environment was made" || fail "no Python environment was made"

if [ "$access" = yes ]; then
  echo "== the trained decision in a real session"
  judecode config trim ask
  cat >build.sh <<'EOF'
#!/bin/sh
n=0
while [ $n -lt 60 ]; do n=$((n + 1)); echo "[$n/60] compiled object $((9000 + n)) in $((10 + n % 7)) ms, cache slot $n"; done
echo done
EOF
  judecode run --standalone "Run the command: sh build.sh
Then tell me in one word whether it finished." </dev/null
  has "the model on this computer answered" "$(judecode decisions --type keep_output --limit 1)" " p=0."
  judecode config trim off
  judecode calls --limit 200 | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^\$[0-9.]+$/) sum += substr($i, 2) } END { printf "these model calls cost $%.3f\n", sum }'
fi

echo "== Claude Code add-on"
judecode claude-code install >"$HOME/addon.txt"
grep -q '"mcp__judecode"' .claude/settings.json && [ -f .mcp.json ] && [ -f .claude/skills/judecode/SKILL.md ] && ok "hooks, server and skill are in the project" || fail "add-on files"
hook=$(awk -F'"' '/claude-code hook/ { sub(/^[^:]*: "/, ""); sub(/",?$/, ""); print; exit }' .claude/settings.json)
printf '{"hook_event_name":"UserPromptSubmit","session_id":"smoke","cwd":"%s","prompt":"hello"}' "$project" | sh -c "$hook" || fail "the hook runs"
printf '{"hook_event_name":"PostToolUse","session_id":"smoke","cwd":"%s","tool_name":"Bash","tool_use_id":"t1","tool_input":{"command":"ls"},"tool_response":{"stdout":"a","stderr":""}}' "$project" | sh -c "$hook" || fail "the hook runs"
has "the hook logs a step" "$(judecode claude-code status)" "steps logged: 1 in 1 sessions"
has "the MCP server answers" "$(printf '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' | judecode claude-code mcp)" "jude_models"
has "the skill prints" "$(judecode skill)" "name: judecode"
rm -f "$HOME/addon.txt"

echo "== background improver"
judecode daemon start
sleep 3
has "it runs from the installed program" "$(judecode daemon status)" '"running": true'

echo "== update"
has "the same release is not installed twice" "$(judecode update)" "up to date"

echo "== uninstall"
judecode uninstall
[ ! -e "$data/bin" ] && [ ! -e "$data/factory" ] && [ ! -e "$data/install.sh" ] && [ ! -e "$data/venv" ] && ok "the program is gone" || fail "the program is gone"
[ ! -e .claude ] && [ ! -e .mcp.json ] && ok "the add-on is gone from the project" || fail "the add-on is gone from the project"
[ -f "$data/calls.db" ] && ok "your data stays without --purge" || fail "your data stays without --purge"
! grep -rqs "added by the judecode installer" "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" && ok "the PATH line is gone" || fail "the PATH line is gone"
sleep 1
# shellcheck disable=SC2009
left=$(ps ax -o pid= -o command= 2>/dev/null | grep -F "$data/bin/judecode" | grep -v grep || true)
[ -z "$left" ] && ok "nothing is still running" || fail "still running: $left"
curl -fsSL "$base/install" | sh >/dev/null
judecode uninstall --purge
cd "$HOME"
rm -rf "$project" "$HOME/.claude/projects"
rmdir "$HOME/.claude" 2>/dev/null || true
after=$(ls -A "$HOME")
[ "$before" = "$after" ] && ok "HOME holds exactly what it held before" || fail "left behind in HOME: $after"
echo "ALL PASSED"
