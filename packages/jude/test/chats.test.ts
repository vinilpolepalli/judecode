import { Database } from "bun:sqlite"
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-chats-"))
process.env.JUDE_CODE_HOME = path.join(home, "jude")

const { claudeCode } = await import("../src/chats/claude-code.ts")
const { codex } = await import("../src/chats/codex.ts")
const { opencode } = await import("../src/chats/opencode.ts")
const { label, needed } = await import("../src/chats/label.ts")
const { changesOf, outputClass, overlaps, readsOf, runsCheck } = await import("../src/chats/actions.ts")
const { clean } = await import("../src/chats/clean.ts")
const { scan } = await import("../src/chats/strings.ts")
const { command } = await import("../src/chats/learn.ts")
const Set_ = await import("../src/chats/set.ts")
const Store = await import("../src/decisions/store.ts")
const { close } = await import("../src/db.ts")
const { trim } = await import("../src/decisions/trim.ts")
const { keepOutput, toolEvent } = await import("../src/decisions/points.ts")
type Event = import("../src/chats/events.ts").Event

afterAll(() => {
  close(Set_.file())
  fs.rmSync(home, { recursive: true, force: true })
})

const all = async (events: AsyncIterable<Event>) => {
  const out: Event[] = []
  for await (const e of events) out.push(e)
  return out
}
const write = (file: string, rows: unknown[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n")
}
const shell = (id: string, command: string) => ({ id, name: "Bash", input: { command } })

/** A long file with one name in the middle, which the trim leaves out. */
const LONG = [...Array.from({ length: 120 }, (_, i) => `  const plain = lookup(table, key) // row ${i}`), "  const hiddenHelperName = 41873", ...Array.from({ length: 120 }, (_, i) => `  return plain.value // row ${i}`)].join("\n")

/** A session of our own making: a prompt, then steps with their results. */
async function* session(steps: { calls?: { id: string; name: string; input: unknown }[]; text?: string; results?: [string, string, boolean?][]; prompt?: string }[], first = "Fix the parser") {
  let ts = 1_000
  yield { type: "prompt", ts, text: first, by: "user", cwd: "/w" } as Event
  for (const s of steps) {
    if (s.prompt) yield { type: "prompt", ts: ++ts, text: s.prompt, by: "user", cwd: "/w" } as Event
    if (!s.calls && s.text === undefined) continue
    yield { type: "step", ts: ++ts, model: "m", text: s.text ?? "", calls: s.calls ?? [], usage: { input: 10, cacheRead: 100, cacheWrite: 5, output: 7 }, cwd: "/w" } as Event
    for (const [call, output, ok = true] of s.results ?? []) yield { type: "result", ts: ++ts, call, output, ok, exit: ok ? 0 : 1 } as Event
  }
}

describe("readers", () => {
  const project = path.join(home, "claude", "-w")
  const line = (type: string, message: unknown, extra: object = {}) => ({ type, message, uuid: Math.random().toString(36), timestamp: "2026-12-01T10:00:00.000Z", cwd: "/w", ...extra })
  const used = { input_tokens: 3, cache_read_input_tokens: 900, cache_creation_input_tokens: 40, output_tokens: 12 }

  test("Claude Code: blocks of one model call become one step, with what followed after it", async () => {
    write(path.join(project, "s1.jsonl"), [
      line("user", { role: "user", content: "Fix it" }, { origin: { kind: "human" } }),
      line("assistant", { id: "m1", model: "claude-x", content: [{ type: "text", text: "Looking." }], usage: used }),
      line("assistant", { id: "m1", model: "claude-x", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], usage: used }),
      line("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.ts" }] }),
      line("user", { role: "user", content: "a reminder" }, { isMeta: true }),
      line("assistant", { id: "m1", model: "claude-x", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "false" } }], usage: used }),
      line("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "Exit code 2\nno" }], is_error: true }] }),
      line("assistant", { id: "gone", model: "<synthetic>", content: [{ type: "text", text: "API error" }] }),
      { type: "system", subtype: "compact_boundary", timestamp: "2026-12-01T10:00:01.000Z" },
      line("user", { role: "user", content: "Summary so far" }, { isCompactSummary: true }),
      '{"type":"assistant","mess',
    ])
    const events = await all(claudeCode.read(claudeCode.list(path.dirname(project))[0]!))
    expect(events.map((e) => e.type)).toEqual(["prompt", "step", "result", "context", "result", "compact", "context"])
    expect(events[1]).toMatchObject({ text: "Looking.", calls: [{ id: "t1" }, { id: "t2" }], usage: { input: 3, cacheRead: 900, cacheWrite: 40, output: 12 } })
    expect(events[4]).toMatchObject({ ok: false, exit: 2 })
  })

  test("Claude Code: a subagent's session belongs to the session that started it", () => {
    write(path.join(project, "s1", "subagents", "agent-1.jsonl"), [line("user", { role: "user", content: "Look" })])
    write(path.join(project, "s1", "subagents", "workflows", "wf_1", "journal.jsonl"), [{}])
    const list = claudeCode.list(path.dirname(project))
    expect(list.map((t) => [path.basename(t.path), t.root])).toEqual([["s1.jsonl", "s1"], ["agent-1.jsonl", "s1"]])
  })

  test("Codex: calls, results, token counts and compaction", async () => {
    const dir = path.join(home, "codex")
    const row = (type: string, payload: object) => ({ timestamp: "2026-12-01T10:00:00.000Z", type, payload })
    write(path.join(dir, "sessions", "2026", "12", "01", "rollout-2026-12-01T10-00-00-abc.jsonl"), [
      row("session_meta", { id: "abc", session_id: "abc", cwd: "/w", base_instructions: { text: "You are Codex" } }),
      row("turn_context", { cwd: "/w", model: "gpt-x" }),
      row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] }),
      row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Fix it" }] }),
      row("event_msg", { type: "user_message", message: "Fix it" }),
      row("response_item", { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: "pytest -q" }) }),
      row("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 30 } } }),
      row("response_item", { type: "function_call_output", call_id: "c1", output: "Chunk ID: 1\nProcess exited with code 1\nOutput:\n1 failed" }),
      row("response_item", { type: "local_shell_call", call_id: "c2", action: { type: "exec", command: ["bash", "-lc", "cat a.py"] } }),
      row("response_item", { type: "function_call_output", call_id: "c2", output: JSON.stringify({ output: "x = 1", metadata: { exit_code: 0 } }) }),
      row("response_item", { type: "custom_tool_call", call_id: "c3", name: "apply_patch", input: "*** Begin Patch\n*** Update File: a.py\n*** End Patch" }),
      row("response_item", { type: "custom_tool_call_output", call_id: "c3", output: "Done" }),
      row("compacted", { message: "Summary" }),
      row("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixed." }] }),
    ])
    const [t] = codex.list(dir)
    const events = await all(codex.read(t!))
    expect(t).toMatchObject({ root: "abc" })
    expect(events.map((e) => e.type)).toEqual(["context", "context", "prompt", "step", "result", "step", "result", "step", "result", "compact", "context", "step"])
    expect(events[3]).toMatchObject({ model: "gpt-x", calls: [{ name: "exec_command", input: { command: "pytest -q" } }], usage: { input: 200, cacheRead: 800, output: 30 } })
    expect(events[4]).toMatchObject({ output: "1 failed", ok: false, exit: 1 })
    expect(events[5]).toMatchObject({ calls: [{ name: "shell", input: { command: "cat a.py" } }] })
    expect(events[6]).toMatchObject({ output: "x = 1", exit: 0 })
    const patch = events[7] as Extract<Event, { type: "step" }>
    expect(changesOf(patch.calls[0]!)).toEqual(["a.py"])
  })

  test("OpenCode: both database versions, and a child session's root", async () => {
    const dir = path.join(home, "opencode")
    fs.mkdirSync(dir, { recursive: true })
    const db = new Database(path.join(dir, "opencode.db"), { create: true })
    db.exec(`
      CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);
      CREATE TABLE session_v2 (id TEXT, parent_id TEXT, fork_session_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
      INSERT INTO session VALUES ('old', NULL, '/w', 1, 1), ('kid', 'old', '/w', 2, 2);
      INSERT INTO session_v2 VALUES ('new', NULL, NULL, '/w', 3, 3);`)
    const v1 = db.query("INSERT INTO message VALUES (?, ?, ?, ?)")
    const part = db.query("INSERT INTO part VALUES (?, ?, ?, ?)")
    for (const s of ["old", "kid"]) {
      v1.run(`${s}-1`, s, 1, JSON.stringify({ role: "user" }))
      part.run(`${s}-p1`, `${s}-1`, s, JSON.stringify({ type: "text", text: "Fix it" }))
      v1.run(`${s}-2`, s, 2, JSON.stringify({ role: "assistant", modelID: "m", tokens: { input: 5, output: 2, reasoning: 1, cache: { read: 50, write: 4 } } }))
      part.run(`${s}-p2`, `${s}-2`, s, JSON.stringify({ type: "tool", callID: "c1", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "a.ts", metadata: { exit: 0 } } }))
    }
    const v2 = db.query("INSERT INTO session_message VALUES (?, 'new', ?, ?, ?, ?)")
    v2.run("n1", "user", 1, 1, JSON.stringify({ text: "Fix it" }))
    v2.run("n2", "assistant", 2, 2, JSON.stringify({ model: { id: "m" }, content: [] }))
    v2.run("n3", "compaction", 3, 3, JSON.stringify({ status: "completed", summary: "Summary" }))
    db.query("INSERT INTO session_part VALUES ('n2', 'new', 0, 'tool', ?)").run(
      JSON.stringify({ type: "tool", id: "c9", name: "shell", state: { status: "completed", input: { command: "false" }, content: [{ type: "text", text: "no" }], metadata: { exit: 1 } } }),
    )
    // How OpenCode leaves it: write-ahead logging on, and no log file once it is closed.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);")
    db.close()
    for (const end of ["-wal", "-shm"]) fs.rmSync(path.join(dir, `opencode.db${end}`), { force: true })
    const list = opencode.list(dir)
    expect(list.map((t) => [t.id, t.root])).toEqual([["new", "new"], ["old", "old"], ["kid", "old"]])
    const events = await all(opencode.read(list[0]!))
    expect(events.map((e) => e.type)).toEqual(["prompt", "step", "result", "compact", "context"])
    expect(events[2]).toMatchObject({ output: "no", ok: false, exit: 1 })
    const old = await all(opencode.read(list[2]!))
    expect(old[0]).toMatchObject({ by: "agent" })
    expect(old[1]).toMatchObject({ usage: { input: 5, cacheRead: 50, cacheWrite: 4, output: 3 }, calls: [{ name: "bash" }] })
    expect(old[2]).toMatchObject({ output: "a.ts", exit: 0 })
  })
})

describe("what a call did", () => {
  test("a check is a program that runs, not a word in a path", () => {
    for (const c of ["cd x && bun test 2>&1 | tail -5", "uv run --frozen --with pytest python -m pytest -q", "CI=1 npx tsc --noEmit", ".venv/bin/pytest", "npm run build", "uvx ruff@0.17 check src"]) expect([c, runsCheck(c)]).toEqual([c, true])
    for (const c of ["cat ~/demo-build/a.ts", "gh api repos/tox-dev/tox", "git log -- tests/build", "python3 make.py", "cat > a.sh <<'EOF'\npytest\nEOF"]) expect([c, runsCheck(c)]).toEqual([c, false])
  })

  test("the kind of output comes from what ran, not from where", () => {
    const kinds = ["cd ~/demo-build && cat src/a.ts", "sed -n '1,9p' notes.md", "grep -rn x ~/tox-dev/build", "bun test | tail", "npx tsc --noEmit", "git diff", "python3 make.py"].map((c) => outputClass({ id: "1", name: "shell", input: { command: c } }))
    expect(kinds).toEqual(["code", "text", "search", "test", "check", "git", "script"])
  })

  test("changes are edits to the work, not output saved to a file or temporary files", () => {
    expect(changesOf({ id: "1", name: "Edit", input: { file_path: "/w/a.ts" } })).toEqual(["/w/a.ts"])
    expect(changesOf(shell("1", "cat > src/a.ts <<'EOF'\nx > y\nEOF"))).toEqual(["src/a.ts"])
    expect(changesOf(shell("1", "sed -i '' 's/a/b/' src/a.ts"))).toEqual(["src/a.ts"])
    expect(changesOf(shell("1", "python3 - <<'EOF'\np='src/a.py'\ns=open(p).read().replace('a','b')\nopen(p,'w').write(s)\nEOF"))).toEqual(["src/a.py"])
    for (const c of ["pytest > out.txt", "cat > /tmp/a.py <<'EOF'\nx\nEOF", "cat a.ts", "git status", "git merge-base HEAD main", "echo hi 2>&1"]) expect([c, changesOf(shell("1", c))]).toEqual([c, []])
  })

  test("reading on in a file is not reading it again", () => {
    const [first] = readsOf(shell("1", "cd x && sed -n '1,100p' a.py"))
    expect(overlaps(first!, readsOf(shell("2", "sed -n '101,200p' a.py"))[0]!)).toBe(false)
    expect(overlaps(first!, readsOf(shell("2", "sed -n '20,60p' a.py"))[0]!)).toBe(true)
    expect(overlaps(first!, readsOf({ id: "3", name: "Read", input: { file_path: "a.py" } })[0]!)).toBe(true)
  })
})

describe("labels", () => {
  const read = { calls: [{ id: "r", name: "Read", input: { file_path: "/w/a.ts" } }], results: [["r", LONG]] as [string, string][] }
  const keep = async (...rest: Parameters<typeof session>[0]) => (await label(session([read, ...rest]))).found.find((f) => f.type === "keep_output")

  test("the fixture hides the name", () => {
    const cut = trim(LONG)
    expect(cut.removed).toContain("hiddenHelperName")
    expect(cut.view).not.toContain("hiddenHelperName")
  })

  test("keep_output is yes when a later step uses what only the full output showed", async () => {
    expect(await keep({ calls: [shell("g", "grep -rn hiddenHelperName src")], results: [["g", "none"]] })).toMatchObject({ label: "yes", meta: { strings: { name: 1 }, again: false, firstUse: 1, trim: 1 } })
  })

  test("keep_output is no when nothing hidden is used, or only a plain word is", async () => {
    expect(await keep({ text: "Done." })).toMatchObject({ label: "no", meta: { strings: {} } })
  })

  test("a string the agent had already seen, or sees again before it uses it, does not count", async () => {
    const uses = { calls: [shell("g", "grep -rn hiddenHelperName src")], results: [["g", "none"]] as [string, string][] }
    expect((await label(session([read, uses], "Rename hiddenHelperName"))).found.find((f) => f.type === "keep_output")).toMatchObject({ label: "no" })
    expect(await keep({ calls: [shell("l", "ls")], results: [["l", "hiddenHelperName.ts"]] }, uses)).toMatchObject({ label: "no" })
  })

  test("asking for the same output again is a yes, unless the file changed in between", async () => {
    const again = { calls: [{ id: "r2", name: "Read", input: { file_path: "/w/a.ts" } }], results: [["r2", "short"]] as [string, string][] }
    const edit = { calls: [{ id: "e", name: "Edit", input: { file_path: "/w/a.ts", old_string: "x", new_string: "y" } }], results: [["e", "ok"]] as [string, string][] }
    expect(await keep(again)).toMatchObject({ label: "yes", meta: { again: true } })
    expect(await keep(edit, again)).toMatchObject({ label: "no", meta: { again: false } })
  })

  test("the question is the one the live agent asks when the output arrives", async () => {
    const f = await keep({ text: "Done." })
    const read = toolEvent({ tool: "read", input: { file_path: "/w/a.ts" }, ok: true, exit: null, output: LONG })
    expect(f!.state).toEqual(keepOutput({ task: "Fix the parser", step: 1, events: [{ ...read, excerpt: "" }] }, { tool: "read", intent: "read", exit: null, output: LONG }, trim(LONG)))
  })

  test("a long result of a tool the live agent never trims asks nothing", async () => {
    const report = { calls: [{ id: "a", name: "Agent", input: { prompt: "Look" } }], results: [["a", LONG]] as [string, string][] }
    expect((await label(session([report, { text: "It calls hiddenHelperName." }]))).found).toEqual([])
  })

  const edit = (id: string) => ({ calls: [{ id, name: "Edit", input: { file_path: "/w/a.ts" } }], results: [[id, "ok"]] as [string, string][] })
  const check = (id: string, output = "9 passed") => ({ calls: [shell(id, "pytest | tail -1")], results: [[id, output]] as [string, string][] })
  const stops = async (steps: Parameters<typeof session>[0]) => (await label(session(steps))).found.filter((f) => f.type === "stop_now").map((f) => [f.call, f.label, f.choice])

  test("stop_now is no before the last change and yes after it", async () => {
    expect(await stops([edit("e1"), check("c1"), edit("e2"), check("c2"), { calls: [shell("s", "git status")], results: [["s", ""]] }, { text: "Done." }])).toEqual([["c1", "no", "no"], ["c2", "yes", "no"]])
  })

  test("stop_now asks nothing without a change or a pass, and has no yes when the session broke off", async () => {
    expect(await stops([check("c1"), edit("e1"), check("c2", "2 failed, 3 passed"), { text: "Done." }])).toEqual([])
    expect(await stops([edit("e1"), check("c1"), { calls: [shell("s", "sleep 9")] }])).toEqual([])
  })

  test("is_done looks at whether the next request had to change the same files", async () => {
    const done = async (file: string) =>
      (await label(session([edit("e1"), { text: "Done." }, { prompt: "Still broken" }, { calls: [{ id: "e2", name: "Edit", input: { file_path: file } }], results: [["e2", "ok"]] }, { text: "Done." }]))).found.filter((f) => f.type === "is_done").map((f) => f.label)
    expect(await done("/w/a.ts")).toEqual(["no"])
    expect(await done("/w/b.ts")).toEqual(["yes"])
  })

  test("a plain word on its own never decides", () => {
    expect(needed({ word: 9 }, false)).toBe(false)
    expect(needed({ line: 1 }, false)).toBe(true)
    const kinds: string[] = []
    scan("table fooBar src/a.ts 512 1500 48213 0.437", (_, kind) => kinds.push(kind))
    expect(kinds).toEqual(["word", "name", "path", "path", "number", "number", "line"])
  })
})

describe("judecode learn", () => {
  const dir = path.join(home, "history")
  const row = (n: number, type: string, message: unknown, extra: object = {}) => ({ type, message, uuid: `${n}`, timestamp: new Date(1_790_000_000_000 + n * 60_000).toISOString(), cwd: "/w", ...extra })
  // Made-up secrets, in the prompt, in a command, in a failure message and in a key no pattern knows.
  const SECRETS = ["sk-ant-api03-Zq8vT2mK9xLpR4wN7bYc", "ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4", "hunter2hunter2", "Xk29dLq7ZtR4vBn81MsWp6YhJc3Fg5Qa", "AKIAIOSFODNN7EXAMPLE"]
  const history = (id: string, start: number) =>
    write(path.join(dir, "-w", `${id}.jsonl`), [
      row(start, "user", { role: "user", content: `Fix it with ${SECRETS[0]} and AWS ${SECRETS[4]}` }),
      row(start + 1, "assistant", { id: `${id}a`, model: "m", content: [{ type: "tool_use", id: `${id}1`, name: "Bash", input: { command: `TOKEN=${SECRETS[1]} curl -u me:${SECRETS[2]} https://me:${SECRETS[2]}@x.y/z` } }] }),
      row(start + 2, "user", { role: "user", content: [{ type: "tool_result", tool_use_id: `${id}1`, is_error: true, content: `Exit code 1\nbad key ${SECRETS[3]} password=${SECRETS[2]}` }] }),
      row(start + 3, "assistant", { id: `${id}b`, model: "m", content: [{ type: "tool_use", id: `${id}2`, name: "Read", input: { file_path: "/w/a.ts" } }] }),
      row(start + 4, "user", { role: "user", content: [{ type: "tool_result", tool_use_id: `${id}2`, content: LONG }] }),
      row(start + 5, "assistant", { id: `${id}c`, model: "m", content: [{ type: "text", text: "It calls hiddenHelperName." }] }),
    ])
  const learn = (...args: string[]) => command(["--from", "claude-code", "--dir", dir, ...args])
  const records = () => Store.list({}, Set_.file())

  beforeEach(async () => {
    await command(["--forget"])
    fs.rmSync(dir, { recursive: true, force: true })
    for (let i = 0; i < 10; i++) history(`s${i}`, i * 100)
  })

  test("writes labelled records in the decision store's own shape", async () => {
    expect(await learn()).toBe(0)
    expect(records()).toHaveLength(10)
    expect(records()[0]).toMatchObject({ type: "keep_output", kind: "yesno", options: ["yes", "no"], label: "yes", chooser: "agent", choice: "yes", session: "claude-code:s0" })
  })

  test("no secret reaches the disk", async () => {
    await learn()
    close(Set_.file())
    const stored = fs.readdirSync(Set_.dir()).map((f) => fs.readFileSync(path.join(Set_.dir(), f), "latin1")).join("")
    expect(stored).toContain("[redacted")
    for (const secret of SECRETS) expect(stored).not.toContain(secret)
    expect(fs.statSync(Set_.dir()).mode & 0o077).toBe(0)
  })

  test("the newest sessions are held out whole, and nothing in training is newer", async () => {
    write(path.join(dir, "-w", "s0", "subagents", "agent-1.jsonl"), fs.readFileSync(path.join(dir, "-w", "s0.jsonl"), "utf8").replaceAll('"s0', '"k0').replaceAll("2026-", "2027-").trim().split("\n"))
    await learn()
    const parts = new Map<string, Set<string>>()
    for (const r of records()) parts.set(r.session!, (parts.get(r.session!) ?? new Set()).add(String(r.meta.split)))
    expect([...parts.get("claude-code:s9")!]).toEqual(["holdout"])
    expect([...parts.get("claude-code:s0")!].sort()).toEqual(["late", "train"])
    const newest = Math.max(...records().filter((r) => r.meta.split === "train" || r.meta.split === "valid").map((r) => r.ts))
    expect(newest).toBeLessThan(Math.min(...records().filter((r) => r.meta.split === "holdout").map((r) => r.ts)))
  })

  test("a second run reads only what changed, and gives the same records", async () => {
    await learn()
    const before = records().map((r) => r.id)
    history("s3", 5_000)
    fs.appendFileSync(path.join(dir, "-w", "s3.jsonl"), JSON.stringify(row(5_010, "user", { role: "user", content: "More" })) + "\n")
    expect(Set_.pending(claudeCode.list(dir)).map((t) => t.root)).toEqual(["s3"])
    await learn()
    expect(records().map((r) => r.id).sort()).toEqual(before.sort())
  })

  test("--skip-with leaves whole sessions files out", async () => {
    history("bench", 9_000)
    fs.appendFileSync(path.join(dir, "-w", "bench.jsonl"), JSON.stringify(row(9_010, "user", { role: "user", content: "django__django-123" })) + "\n")
    await learn("--skip-with", "__\\w+-\\d+")
    expect(records().some((r) => r.session === "claude-code:bench")).toBe(false)
    expect(Set_.summary().sources[0]).toMatchObject({ transcripts: 11, skipped: 1 })
  })

  test("an unknown agent is an error, and no history is not", async () => {
    expect(await command(["--from", "cursor"])).toBe(2)
    expect(await command(["--from", "codex", "--dir", path.join(home, "nowhere")])).toBe(0)
  })

  test("clean keeps paths and names, and drops keys", () => {
    expect(clean("src/components/settings/api-keys/frame_header_view.tsx")).toBe("src/components/settings/api-keys/frame_header_view.tsx")
    expect(clean(SECRETS[3]!)).toBe("[redacted]")
    expect(clean("ask jo.doe+x@mail.example.org about run_6f1c2a34-9b1d-4c55-8e21-0a1b2c3d4e5f")).toBe("ask [email] about run_[redacted]")
  })
})
