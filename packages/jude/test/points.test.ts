import { describe, expect, test } from "bun:test"
import { checkResult, isCheck, writes } from "../src/decisions/check.ts"
import { Trace } from "../src/chats/trace.ts"
import * as Points from "../src/decisions/points.ts"
import { renderState } from "../src/decisions/question.ts"
import { trim } from "../src/decisions/trim.ts"

describe("checks", () => {
  test("a command counts as a check when it runs one, not when it mentions one", () => {
    for (const c of ["pytest -q", "cd app && npm run test", "python tests/runtests.py admin 2>&1 | tail -5", "PYTHONPATH=. python -m unittest", "bun typecheck && tsc --noEmit", "go vet ./...", "cd x && timeout -k 5 300 .venv/bin/python -W ignore -m pytest -q", "uv run --frozen --with pytest python -m pytest", "bin/test sympy/core", "bash -lc 'cd x && npx jest a'", "npm run --silent test:unit", "for f in a b; do pytest $f; done"]) expect([c, isCheck(c)]).toEqual([c, true])
    for (const c of ["grep -rn pytest .", "cat jest.config.js", "pip install pytest", "git commit -m 'run tests'", "cat > notes.md <<'E'\npytest is slow\nE", "ls", "cat ~/pytest/a.py", "python /w/tox-dev__tox/reproduce.py", "gh api repos/tox-dev/tox", "python -m pytest --version", "python -c 'import pytest; print(pytest)'"]) expect([c, isCheck(c)]).toEqual([c, false])
  })

  test("the runner's own summary decides, because pipes hide the exit code", () => {
    const run = (output: string, exit: number | null = 0, command = "pytest -q 2>&1 | tail -3") => checkResult(command, output, exit)
    expect(run("5 passed in 0.1s")).toBe("pass")
    expect(run("1 failed, 5 passed in 0.1s")).toBe("fail")
    expect(run("\x1b[32m266 passed\x1b[0m, 1 skipped")).toBe("pass")
    expect(run("Ran 53 tests in 1.6s\n\nOK (skipped=6)\nDestroying test database")).toBe("pass")
    expect(run("Ran 3 tests\n\nFAILED (failures=1)")).toBe("fail")
    expect(run("0 fail\n 12 pass")).toBe("pass")
    expect(run("", 0)).toBeUndefined()
    expect(run("", 0, "tsc --noEmit")).toBe("pass")
    expect(run("5 passed", 1)).toBe("fail")
    expect(run("hello", 0, "echo hello")).toBeUndefined()
  })

  test("of several checks in one command, the last one counts", () => {
    expect(checkResult("python -m pytest || python runtests.py", "python: No module named pytest\nRan 4 tests\nOK", 0)).toBe("pass")
    expect(checkResult("git stash; pytest; git stash pop; pytest", "2 passed\n1 failed", 0)).toBe("fail")
    // Only the old code was checked: that says nothing about the change.
    expect(checkResult("git stash -q && pytest | tail -1; git stash pop -q", "1 failed", 0)).toBeUndefined()
  })

  test("writes to the work tree, not to a scratch place", () => {
    for (const c of ["sed -i 's/a/b/' x.py", "cat > pkg/a.py <<'E'\nx\nE", "echo x >> README.md", "git checkout -- a.py", "git checkout pkg/a.py", "git stash", "rm -f repro.py", "tee pkg/a.py <<'E'\nx\nE", "python - <<'E'\nopen('a.py','w').write(s)\nE", "python gen.py > pkg/table.py"]) expect([c, writes(c)]).toEqual([c, true])
    for (const c of ["pytest 2>&1 | tail -3", "ls > /dev/null", "python x.py > /tmp/out", "grep -n 'a => b' x.ts", "test $a -gt 3", "pytest -q > run.log 2>&1", "pytest > result.txt; tail result.txt", "python x.py | tee out.txt", "python -c \"print('<a>x</a>')\"", "git checkout main", "git checkout v0.3.1", "git stash list", "git stash && pytest; git stash pop", "python - <<'E'\nopen('/tmp/a.py','w').write(s.replace('a','b'))\nE"]) expect([c, writes(c)]).toEqual([c, false])
  })
})

const edit = Points.toolEvent({ tool: "edit", input: { path: "/r/pkg/core.py", oldString: "a", newString: "b" }, ok: true, output: "Edited" }, (f) => f.replace("/r/", ""))
const pass = Points.toolEvent({ tool: "shell", input: { command: "pytest -q" }, ok: true, exit: 0, output: "3 passed" })
const fail = Points.toolEvent({ tool: "shell", input: { command: "pytest -q | tail -2" }, ok: true, exit: 0, output: "1 failed" })
const look = Points.toolEvent({ tool: "read", input: { path: "/r/pkg/core.py" }, ok: true, output: "x" })

describe("decision points", () => {
  test("stop_now is asked once the work changed and its last check passed", () => {
    expect(Points.mayStop([edit, pass])).toBe(true)
    expect(Points.mayStop([edit, pass, look])).toBe(true)
    expect(Points.mayStop([pass])).toBe(false)
    expect(Points.mayStop([edit, fail])).toBe(false)
    expect(Points.mayStop([pass, edit])).toBe(false)
    expect(fail.ok).toBe(false)
  })

  test("a linter that passes is a check, but not a test of the work", () => {
    const lint = Points.toolEvent({ tool: "shell", input: { command: "ruff check pkg" }, ok: true, exit: 0, output: "All checks passed!" })
    expect(Points.mayStop([edit, lint])).toBe(true)
    expect(Points.tested([edit, lint])).toBe(false)
    expect(Points.tested([edit, pass, lint])).toBe(true)
    expect(Points.tested([pass, edit, lint])).toBe(false)
  })

  test("what a trim loses: something only the removed part has, that nothing earlier had", () => {
    const output = Array.from({ length: 200 }, (_, i) => `row ${i % 90} ${"-".repeat(20)}`).join("\n").replace("row 89 ", "row 89 pkg/hidden_file.py seen_before ")
    const t = trim(output)
    expect(t.removed).toContain("hidden_file")
    const used = (step: string) => {
      const trace = new Trace<string>()
      const found: string[] = []
      trace.show("seen_before")
      trace.show(t.view)
      trace.hide(t.removed, "result 1")
      trace.use(step, (_, kind) => found.push(kind))
      return found
    }
    expect(used("open pkg/hidden_file.py")).toContain("path")
    expect(used("open pkg/other_file.py, seen_before, 200 lines")).toEqual([])
    const state = Points.keepOutput({ task: "fix hidden_name in pkg/hidden_file.py", step: 2, events: [look] }, { tool: "shell", intent: "locate", exit: 0, output }, t)
    expect(state.facts).toMatchObject({ tool: "shell", command: "locate", exit: 0, characters: output.length, lines: 200 })
  })

  test("the finished attempt shows the changed lines and what the agent said, and never half a character", () => {
    const diff = "+++ pkg/core.py\n@@ -1,2 +1,2 @@\n def join(a, b):\n-    return a - b\n+    return a + b\n"
    const state = Points.attempt({ task: "t", step: 3, events: [edit, pass], said: `${"x".repeat(498)}😀 done`, diff })
    expect(state.facts).toMatchObject({ edits: 1, last_check: "pass", checked_after_last_edit: true, files_changed: 1, lines_added: 1, lines_removed: 1 })
    expect(state.diff).toBe("file pkg/core.py\n-    return a - b\n+    return a + b")
    expect(renderState(state).isWellFormed()).toBe(true)
    expect(renderState(state)).toContain("run-tests pytest -q check pass: 3 passed")
  })
})
