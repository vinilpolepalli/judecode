import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Not in the temporary folder: what is written there is not work.
const home = fs.mkdtempSync(path.join(import.meta.dir, ".outcomes-"))
process.env.JUDE_CODE_HOME = path.join(home, "jude")

const { capy } = await import("../src/chats/capy.ts")
const { label } = await import("../src/chats/label.ts")
const { command } = await import("../src/chats/learn.ts")
const { dollars } = await import("../src/chats/ledger.ts")
const { LeftOut, parseList } = await import("../src/chats/place.ts")
const Pulls = await import("../src/chats/pulls.ts")
const Learned = await import("../src/chats/set.ts")
const { settle } = await import("../src/chats/settle.ts")
const { likeness, testFilesIn, testRun } = await import("../src/chats/tests.ts")
const Store = await import("../src/decisions/store.ts")
const { close } = await import("../src/db.ts")
type Event = import("../src/chats/events.ts").Event
type Call = import("../src/chats/events.ts").ToolCall

afterAll(() => {
  close(Learned.file())
  fs.rmSync(home, { recursive: true, force: true })
})

/** A clone named owner__name, with its remote and the files given. */
function clone(folder: string, remote: string, files: string[] = []) {
  const dir = path.join(home, "work", folder)
  fs.mkdirSync(dir, { recursive: true })
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
    fs.writeFileSync(path.join(dir, f), "")
  }
  for (const args of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${remote}.git`], ["add", "."]]) Bun.spawnSync(["git", "-C", dir, ...args])
  return dir
}

const HOUR = 3600_000
const shell = (command: string): Call => ({ id: "", name: "Bash", input: { command } })
const edit = (file_path: string): Call => ({ id: "", name: "Edit", input: { file_path } })
type Line = string | [Call, string?, boolean?]
let calls = 0
/** A session: a string is what the person asked, the rest is one call each with what it printed. Every request ends with a last word. */
async function* session(cwd: string, start: number, lines: Line[]): AsyncIterable<Event> {
  let ts = start
  for (const [i, line] of lines.entries()) {
    ts += 10_000
    if (typeof line === "string") {
      if (i) yield { type: "step", ts: ts - 5_000, model: "m", text: "Done.", calls: [], cwd }
      yield { type: "prompt", ts, text: line, by: "user", cwd }
      continue
    }
    const [call, output = "", ok = true] = line
    const id = `c${++calls}`
    yield { type: "step", ts, model: "m", text: "", calls: [{ ...call, id }], cwd }
    yield { type: "result", ts: ts + 1_000, call: id, output, ok, exit: ok ? 0 : 1 }
  }
  yield { type: "step", ts: ts + 5_000, model: "m", text: "Done.", calls: [], cwd }
}

const T0 = Date.parse("2026-12-01T00:00:00Z")
async function save(id: string, cwd: string, lines: Line[], start = T0, leftOut?: InstanceType<typeof LeftOut>) {
  const labelled = await label(session(cwd, start, lines), { leftOut })
  Learned.save({ source: "capy", id, root: id, path: "", bytes: 0, stamp: "" }, labelled)
  return labelled
}
const settled = (type: string, id: string) => (settle(Learned.open(), Learned.file()), Store.list({ type }, Learned.file()).filter((r) => r.session === `capy:${id}`))
const stops = (id: string) => settled("stop_now", id).map((r) => [r.label, r.label_source])

const app = clone("me__app", "me/app", ["src/parser.py", "src/lexer.py", "tests/test_parser.py", "tests/test_lexer.py", "tests/test_other.py"])
const PASS = "3 passed in 0.1s"

describe("the Capy reader", () => {
  const item = (id: number, at: number, more: object) => ({ id: `i${id}`, createdAt: new Date(T0 + at).toISOString(), ...more })
  const thread = (id: string, about: object, items: object[]) => {
    const dir = path.join(home, "capy", id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "thread.json"), JSON.stringify({ id, ...about }))
    fs.writeFileSync(path.join(dir, "0001.json"), JSON.stringify({ items }))
    fs.writeFileSync(path.join(dir, "saved"), `${id} 2026-12-01T00:00:00Z idle 1\n`)
  }
  const all = async (id: string) => {
    const out: Event[] = []
    for await (const e of capy.read(capy.list(path.join(home, "capy")).find((t) => t.id === id)!)) out.push(e)
    return out
  }

  test("calls made at one time are one step, and a program's own calls stand for it", async () => {
    thread("jam_A", { listed: true, tasks: [{ title: "Look", label: "1", cost: { tokens: 7, turns: 1 } }] }, [
      item(1, 0, { source: "user", text: "Fix it", authorName: "V" }),
      item(2, 1_000, { source: "assistant", text: "On it." }),
      item(3, 1_200, { source: "tool", tool: "bash", text: "ls", input: { text: JSON.stringify({ command: "ls" }) }, result: { text: "a.py\n\nCommand exited with code 0 in 2.0s.", chars: 40 } }),
      item(4, 1_200, { source: "tool", tool: "read", input: { text: JSON.stringify({ path: "a.py" }) }, result: { text: "x = 1", chars: 5 } }),
      item(5, 9_000, { source: "tool", tool: "execute", input: { text: "{}" }, calls: [{ tool: "capy.bash", input: { text: JSON.stringify({ command: "pytest" }) }, durationMs: 500, result: { text: '{"exit_code":1,"output":"1 failed', chars: 9_000, is_error: false } }] }),
      item(6, 12_000, { source: "tool", tool: "message_user", input: { text: "{}" } }),
    ])
    const events = await all("jam_A")
    expect(events.map((e) => e.type)).toEqual(["prompt", "step", "result", "result", "step", "result", "step"])
    expect(events[1]).toMatchObject({ text: "On it.", calls: [{ name: "bash", input: { command: "ls" } }, { name: "read" }] })
    expect(events[2]).toMatchObject({ output: "a.py", exit: 0, ok: true })
    expect(events[4]).toMatchObject({ calls: [{ name: "bash", input: { command: "pytest" } }] })
    expect(events[5]).toMatchObject({ output: "1 failed", exit: 1, ok: false, cut: true })
    expect(events[6]).toMatchObject({ calls: [] })
  })

  test("a command that went to the background never says how it went", async () => {
    thread("jam_B", {}, [item(1, 0, { source: "user", text: "Go" }), item(2, 1, { source: "tool", tool: "bash", text: "pytest", input: { text: JSON.stringify({ command: "pytest" }) }, result: { text: "Still running after 60.0s as operation op:1. Output so far:\n5 passed", chars: 60 } })])
    expect((await all("jam_B"))[2]).toMatchObject({ output: "", exit: null, cut: true })
  })

  test("a subagent belongs to the thread that lists it", () => {
    thread("jam_C", { listed: false, title: "Look", cost: { tokens: 7 } }, [item(1, 0, { source: "user", text: "Look" })])
    expect(capy.list(path.join(home, "capy")).map((t) => [t.id, t.root])).toEqual([["jam_A", "jam_A"], ["jam_B", "jam_B"], ["jam_C", "jam_A"]])
  })
})

describe("projects left out", () => {
  const out = new LeftOut(parseList("psf/*\npsf/black\nwntrblm/nox # a tool too\nrq/rq\n~/held-fork\nheld-parser"))
  const held = clone("psf__black", "psf/black", ["src/black.py"])
  const fork = clone("black-2", "me/black", ["src/black.py"])

  test("running one of them as a tool in another project is not work on it", () => {
    for (const c of ["black src", "python -m black --check .", "nox -s tests", "pip install nox black rq"]) expect(out.call(shell(c), app, c)).toBe(false)
    expect(out.names("format it with black and run nox")).toBe(false)
    expect(out.call(shell("pip install held-parser"), app, "pip install held-parser")).toBe(false)
    expect(out.names("the tox-dev/tox pull request")).toBe(false)
  })

  test("its folder, its remote, a fork, its address and its pull request are", () => {
    expect(out.call(edit(path.join(held, "src/black.py")), app, "")).toBe(true)
    expect(out.call(edit(path.join(fork, "src/black.py")), app, "")).toBe(true)
    expect(out.call(shell(`cd ${held} && pytest`), app, "")).toBe(true)
    expect(out.call(shell("cat x"), path.join(os.homedir(), "held-fork/src"), "")).toBe(true)
    for (const t of ["gh pr view https://github.com/wntrblm/nox/pull/1", "see nox#1260", "clone psf/requests-html", "~/fixes/rq__rq-2", "Fix the bug in held-parser"]) expect(out.names(t)).toBe(true)
  })

  test("a long session keeps its other parts", async () => {
    const l = await label(session(app, T0, ["Fix the parser", [edit(path.join(app, "src/parser.py"))], [shell("pytest tests/test_parser.py"), PASS], [edit(path.join(held, "src/black.py"))], [shell(`cd ${held} && pytest tests/test_black.py`), PASS], "Now psf/black#12", [edit(path.join(app, "src/lexer.py"))], [shell("pytest tests/test_lexer.py"), PASS]]), { leftOut: out })
    expect(l.runs.map((r) => r.ran)).toEqual([["tests/test_parser.py"], ["tests/test_lexer.py"]])
    expect(l.found.filter((f) => f.type === "stop_now")).toHaveLength(1)
    expect(l.totals).toMatchObject({ leftOut: 2, dropped: { stop_now: 1 } })
    // The second request names it, so what it ran is counted for the history and asks no question.
    expect(l.runs[1]!.state).toEqual({})
  })
})

describe("stop_now after the session", () => {
  const work = (file: string): Line[] => ["Fix it", [edit(path.join(app, file))], [shell("pytest -q"), PASS]]

  test("nothing further keeps the yes, a later change to the same file does not", async () => {
    await save("a", app, work("src/a.py"))
    await save("b", app, work("src/b.py"))
    await save("b2", app, work("src/b.py"), T0 + 30 * HOUR)
    await save("c", app, work("src/c.py"))
    await save("c2", app, work("src/c.py"), T0 + 9 * 24 * HOUR)
    expect(stops("a")).toEqual([["yes", "nothing further changed"]])
    expect(stops("b")).toEqual([["no", "a later request changed the same files"]])
    expect(stops("c")).toEqual([["yes", "nothing further changed"]])
  })

  test("a correction is a no, another request is not", async () => {
    await save("d", app, [...work("src/d.py"), "that's not what I asked for"])
    await save("e", app, [...work("src/e.py"), "now write the changelog"])
    expect([stops("d"), stops("e")]).toEqual([[["no", "the next message was a correction"]], [["yes", "nothing further changed"]]])
  })

  test("the pull request that carried the work decides", async () => {
    const at = (hours: number) => new Date(T0 + hours * HOUR).toISOString()
    const pull = (number: number, file: string, more: object, states: [number, string][]) => ({ number, state: "OPEN", createdAt: at(1), mergedAt: null, closedAt: null, repository: { nameWithOwner: "me/app" }, author: { login: "me" }, files: { nodes: [{ path: file }] }, reviews: { nodes: [] }, commits: { nodes: states.map(([h, state]) => ({ commit: { committedDate: at(h), parents: { totalCount: 1 }, statusCheckRollup: { state } } })) }, ...more })
    const review = (state: string, login: string) => ({ reviews: { nodes: [{ state, submittedAt: at(5), author: { login } }] } })
    const pulls = [
      pull(1, "src/f.py", {}, [[1, "FAILURE"]]),
      pull(2, "src/g.py", review("CHANGES_REQUESTED", "them"), [[1, "SUCCESS"]]),
      pull(3, "src/h.py", {}, [[1, "SUCCESS"], [4, "SUCCESS"]]),
      pull(4, "src/i.py", { state: "MERGED", mergedAt: at(9) }, [[1, "SUCCESS"]]),
    ] as unknown as import("../src/chats/pulls.ts").Pull[]
    expect(["f", "g", "h", "i", "z"].map((f) => Pulls.verdict(pulls, [`${app}|src/${f}.py`], T0))).toEqual([{ no: "its pull request failed CI" }, { no: "a reviewer asked for a change" }, { no: "its pull request changed again" }, { yes: "its pull request was merged" }, undefined])
  })
})

describe("tests_to_run", () => {
  test("what a command ran and what failed", () => {
    expect(testRun("cd app && python -m pytest tests/test_a.py::test_x tests/b/test_b.py -k foo", "FAILED tests/b/test_b.py::test_y - boom", true)).toEqual({ files: ["tests/test_a.py", "tests/b/test_b.py"], wide: false, failed: ["tests/b/test_b.py"] })
    expect(testRun("pytest -q", PASS, false)).toEqual({ files: [], wide: true, failed: [] })
    expect(testRun("cat tests/test_a.py", "", false)).toBeUndefined()
    expect(testFilesIn("tests/test_a.py\nsrc/a.py\n../x/tests/test_b.py", "/w/app", "/w/app")).toEqual(["tests/test_a.py"])
  })

  test("a test is like the file it is named after", () => {
    expect(likeness("tests/test_parser.py", "src/parser.py")).toBeGreaterThan(likeness("tests/test_lexer.py", "src/parser.py"))
  })

  test("the options are the project's tests, the label is what ran, and a failure the change fixed later is one it broke", async () => {
    await save("t", app, ["Fix the parser", [edit(path.join(app, "src/parser.py"))], [shell("pytest tests/test_parser.py"), "FAILED tests/test_parser.py::test_x - no", false], [edit(path.join(app, "src/parser.py"))], [shell("pytest tests/test_parser.py"), PASS], [shell("pytest tests/test_lexer.py"), PASS]])
    const rows = settled("tests_to_run", "t")
    // The last run followed no change, so it was no choice about one.
    expect(rows).toHaveLength(2)
    expect([...rows[0]!.options].sort()).toEqual(["tests/test_lexer.py", "tests/test_other.py", "tests/test_parser.py"])
    expect(rows[0]).toMatchObject({ kind: "rank", label: ["tests/test_parser.py"], meta: { changed: ["src/parser.py"], broke: ["tests/test_parser.py"], onDisk: true } })
    expect(rows[1]!.options[0]).toBe("tests/test_parser.py")
  })
})

test("a call costs its list price, with what cache reads and hour-long writes cost for its model", () => {
  const used = { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 2_000_000, cacheWriteHour: 1_000_000, output: 1_000_000 }
  expect(dollars("claude-opus-5-5", used)).toBeCloseTo(4 + 0.2 + 5 + 8 + 20)
  expect(dollars("claude-fable-5-2", used)).toBeCloseTo(8 + 0.2 + 10 + 16 + 40)
  expect(dollars("claude-haiku-5-5", { ...used, cacheWriteHour: undefined })).toBeCloseTo(0.1 + 0.01 + 0.25 + 0.5)
  expect(dollars("another", used)).toBe(0)
})

test("judecode learn --capy-export prints a program that parses", async () => {
  const said: string[] = []
  const write = process.stdout.write
  process.stdout.write = ((text: string) => (said.push(text), true)) as typeof write
  try {
    expect(await command(["--capy-export"])).toBe(0)
  } finally {
    process.stdout.write = write
  }
  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => unknown
  expect(() => new AsyncFunction("tools", "now", said.join(""))).not.toThrow()
})
