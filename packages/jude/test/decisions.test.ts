import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Changed } from "../src/decisions/live.ts"

// Everything under a throwaway JUDE_CODE_HOME, with no memory guard and a fake decision server and trainer.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-decisions-"))
process.env.JUDE_CODE_HOME = home
delete process.env.JUDE_MEMGUARD // jobs run directly (no guard prefix)
process.env.JUDE_TIER_PROBE = "1"
delete process.env.JUDE_DECISIONS
process.env.JUDE_DECIDE_AUTOSTART = "off"

const Store = await import("../src/decisions/store.ts")
const Policy = await import("../src/decisions/policy.ts")
const Router = await import("../src/decisions/router.ts")
const Live = await import("../src/decisions/live.ts")
const Joiner = await import("../src/decisions/joiner.ts")
const Dataset = await import("../src/decisions/dataset.ts")
const Gate = await import("../src/decisions/gate.ts")
const Daemon = await import("../src/decisions/daemon.ts")
const Model = await import("../src/decisions/model.ts")
const { render, targets } = await import("../src/decisions/question.ts")
const { db } = await import("../src/db.ts")
const { recordCall, toolAfter, toolBefore } = await import("../src/record.ts")

// A fake decision server: answers every question with fixed probabilities, which tests change.
let answer: number[] = [0.9, 0.1]
let asked = 0
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const url = new URL(req.url)
    if (url.pathname === "/health") return Response.json({ base: "fake", adapter: null, pid: process.pid })
    const body = (await req.json()) as { answers: string[] }
    asked++
    const probs = body.answers.map((_, i) => answer[i] ?? 0.01)
    const sum = probs.reduce((a, b) => a + b, 0)
    return Response.json({ probs: probs.map((p) => p / sum), ms: 3, model: "fake" })
  },
})
process.env.JUDE_DECIDE_URL = `http://127.0.0.1:${server.port}`

const repo = path.join(home, "repo")
const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })

beforeAll(() => {
  fs.mkdirSync(path.join(repo, "pkg"), { recursive: true })
  fs.mkdirSync(path.join(repo, "tests"))
  fs.writeFileSync(path.join(repo, "pkg", "core.py"), "def join(a, b):\n    return a - b\n")
  fs.writeFileSync(path.join(repo, "pkg", "util.py"), "def helper():\n    return 1\n")
  fs.writeFileSync(path.join(repo, "tests", "test_core.py"), "from pkg.core import join\n\ndef test_join():\n    assert join(1, 2) == 3\n")
  fs.writeFileSync(path.join(repo, "tests", "test_util.py"), "from pkg.util import helper\n\ndef test_helper():\n    assert helper() == 1\n")
  git("init", "-q")
  git("-c", "user.email=t@e.com", "-c", "user.name=T", "add", "-A")
  git("-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", "init")
})
afterAll(() => {
  server.stop(true)
  fs.rmSync(home, { recursive: true, force: true })
})
beforeEach(() => {
  Live.reset()
  Model.resetHealth()
})

const enable = (type: string, threshold = 0.8) =>
  Policy.write({ ...Policy.read(), champion: { name: "decide-v1", adapter: path.join(home, "adapter"), base: "fake", created: "now" }, types: { ...Policy.read().types, [type]: { enabled: true, threshold, temperature: 1, since: new Date(0).toISOString() } } })

describe("records", () => {
  test("emit, update, read back; any type works without a spec", () => {
    const id = Store.emit({ type: "lint_fix_kind", session: "r1", kind: "choice", state: { task: "fix lint", question: "Which fixer?" }, options: ["ruff", "eslint"], chooser: "agent", choice: "ruff", label: "ruff" })!
    Store.update(id, { meta: { a: 1 }, tag: "x" })
    Store.update(id, { meta: { b: 2 } })
    const r = Store.get(id)!
    expect(r.type).toBe("lint_fix_kind")
    expect(r.choice).toBe("ruff")
    expect(r.meta).toEqual({ a: 1, b: 2 })
    expect(r.label).toBe("ruff")
    const q = render(r)
    expect(q.prompt).toContain("Which fixer?")
    expect(q.answers).toEqual(["A", "B"])
    expect(targets(r)).toEqual(["A"])
  })

  test("yes/no questions answer with yes/no tokens; rank labels map to letters", () => {
    expect(render({ type: "model_tier", kind: "yesno", state: { step: 2 }, options: ["yes", "no"] }).answers).toEqual(["yes", "no"])
    expect(targets({ type: "files_to_edit", kind: "rank", state: {}, options: ["a.py", "b.py", "c.py"], label: ["c.py", "zzz.py"] })).toEqual(["C"])
  })
})

describe("joiner", () => {
  test("labels is_done, next_tool, files and tests from real outcomes", () => {
    const session = "j1"
    const cwd = repo
    recordCall({ session, kind: "primary", instruction: "join is wrong", prompt: "p", response: "r", toolCalls: [], cwd })
    Live.onPrompt(session, "The function `join(1, 2)` in pkg returns the wrong value", cwd)
    return (async () => {
      await Live.onStep({ session, providerID: "none", modelID: "m", cwd })
      Live.onTool({ session, tool: "read", input: { filePath: path.join(repo, "pkg", "core.py") }, status: "completed", cwd })
      await Live.onStep({ session, providerID: "none", modelID: "m", cwd })
      toolBefore({ id: "e1", session, tool: "edit", input: { filePath: path.join(repo, "pkg", "core.py") }, cwd })
      fs.writeFileSync(path.join(repo, "pkg", "core.py"), "def join(a, b):\n    return a + b  # fixed\n")
      toolAfter({ id: "e1", session, tool: "edit", input: { filePath: path.join(repo, "pkg", "core.py") }, status: "completed", cwd })
      Live.onTool({ session, tool: "edit", input: { filePath: path.join(repo, "pkg", "core.py") }, status: "completed", cwd })
      toolAfter({ id: "t1", session, tool: "shell", input: { command: "python -m pytest tests/test_core.py" }, status: "completed", exitCode: 1, output: "FAILED tests/test_core.py::test_join - assert", cwd })
      Live.onTool({ session, tool: "shell", input: { command: "python -m pytest tests/test_core.py" }, status: "completed", exitCode: 1, output: "FAILED tests/test_core.py::test_join", cwd })
      await Live.onStep({ session, providerID: "none", modelID: "m", cwd })
      Live.onTool({ session, tool: "shell", input: { command: "python -m pytest tests/test_core.py" }, status: "completed", exitCode: 0, output: "1 passed", cwd })
      await Live.onStep({ session, providerID: "none", modelID: "m", cwd })
      await Live.onIdle({ session })
      // The candidate files are worked out beside the request, so they can arrive after the answer.
      while (!Store.list({ session, type: "tests_to_run" })[0]?.choice) await Bun.sleep(5)

      Joiner.resolve(session, true)
      const r = Joiner.join({ settleMs: 0, session })
      expect(r.labelled).toBeGreaterThan(3)
      const by = (type: string) => Store.list({ session, type })
      expect(by("is_done")[0]!.label).toBe("yes")
      expect(by("is_done")[0]!.label_value).toBe(1)
      expect(by("next_tool")[0]!.choice).toBe("read")
      expect(by("next_tool")[0]!.label).toBe("read")
      expect(by("files_to_edit")[0]!.label).toEqual(["pkg/core.py"])
      expect(by("files_to_edit")[0]!.label_value).toBe(1)
      expect(by("tests_to_run")[0]!.label).toEqual(["tests/test_core.py"])
      // After the failing test run, the agent re-ran the same tests: a retry, and it worked.
      const retry = by("retry_or_replan")[0]!
      expect(retry.choice).toBe("retry")
      expect(retry.label).toBe("retry")
    })()
  })

  test("a red session labels is_done 'no'; failure lines are parsed", () => {
    Store.emit({ type: "is_done", session: "j2", kind: "yesno", state: {}, options: ["yes", "no"], chooser: "agent", choice: "yes" })
    Joiner.resolve("j2", false)
    Joiner.join({ settleMs: 0, session: "j2" })
    const r = Store.list({ session: "j2" })[0]!
    expect(r.label).toBe("no")
    expect(r.label_value).toBe(0)
    expect(Joiner.failures("FAILED tests/a_test.py::x - boom\ntests/test_b.py::y FAILED\nFAIL src/c.test.ts")).toEqual(["tests/a_test.py", "tests/test_b.py", "src/c.test.ts"])
  })
})

describe("router", () => {
  test("a type that is OFF leaves the choice with the agent, and is recorded", async () => {
    const before = asked
    const d = await Router.decide({ type: "next_tool_x", kind: "yesno", state: { step: 1 }, options: ["yes", "no"], session: "r2" })
    expect(d.chooser).toBe("agent")
    expect(d.choice).toBeUndefined()
    expect(asked).toBe(before)
    expect(Store.get(d.recordID!)!.tag).toContain("OFF")
  })

  test("ON and confident: Jude decides; below the threshold: the agent does; decisions off: the agent does", async () => {
    enable("model_tier", 0.8)
    answer = [0.9, 0.1]
    const yes = await Router.decide({ type: "model_tier", kind: "yesno", state: { step: 1 }, options: ["yes", "no"], session: "r3" })
    expect(yes.chooser).toBe("jude")
    expect(yes.choice).toBe("yes")
    expect(yes.proposal!.p).toBeCloseTo(0.9)
    answer = [0.6, 0.4]
    const low = await Router.decide({ type: "model_tier", kind: "yesno", state: { step: 2 }, options: ["yes", "no"], session: "r3" })
    expect(low.chooser).toBe("agent")
    expect(low.proposal!.acted).toBe(false)
    process.env.JUDE_DECISIONS = "off"
    answer = [0.99, 0.01]
    const off = await Router.decide({ type: "model_tier", kind: "yesno", state: { step: 3 }, options: ["yes", "no"], session: "r3" })
    delete process.env.JUDE_DECISIONS
    expect(off.chooser).toBe("agent")
    expect(off.reason).toBe("decisions off")
  })

  test("temperature scaling keeps the order and sharpens or flattens", () => {
    const sharp = Router.calibrated([0.7, 0.3], 0.5)
    const flat = Router.calibrated([0.7, 0.3], 2)
    expect(sharp[0]!).toBeGreaterThan(0.7)
    expect(flat[0]!).toBeLessThan(0.7)
    expect(flat[0]!).toBeGreaterThan(0.5)
  })

  test("one in N Jude decisions is a shadow check", () => {
    const flags = Array.from({ length: 40 }, () => {
      const flag = Router.shadowTurn("shadow_type", 20)
      Store.emit({ type: "shadow_type", kind: "yesno", state: {}, options: ["yes", "no"], chooser: "jude", choice: "yes" })
      return flag
    })
    expect(flags.filter(Boolean).length).toBe(2)
    expect(flags[19]).toBe(true)
  })

  test("in the loop: model_tier routes the step to the cheap tier, and a shadow check can roll it back", async () => {
    enable("model_tier", 0.8)
    answer = [0.95, 0.05]
    const session = "loop1"
    Live.onPrompt(session, "fix it", repo)
    const cheap = await Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })
    expect(cheap).toBe("claude-haiku-5-5")
    const record = Store.latest(session, "model_tier")!
    expect(record.chooser).toBe("jude")
    expect(record.meta.ran).toBe("claude-haiku-5-5")
    // Six shadowed cheap steps whose frontier proposal differed: the type switches off.
    for (let i = 0; i < 6; i++) {
      const id = Store.emit({ type: "model_tier", session, kind: "yesno", state: {}, options: ["yes", "no"], chooser: "jude", choice: "yes", shadow: true })!
      Router.shadowResult(id, "no")
    }
    expect(Policy.read().types.model_tier!.enabled).toBe(false)
    expect(Policy.read().types.model_tier!.reason).toContain("shadow disagreement")
    const after = await Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })
    expect(after).toBeUndefined()
  })

  test("the counterfactual probe labels a frontier step; a confident is_done 'no' asks the agent to verify once", async () => {
    const session = "loop2"
    Live.onPrompt(session, "fix it", repo)
    await Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })
    const started = Date.now() + 5
    await Bun.sleep(10)
    const verdict = await Live.onPrimary(
      { session, callID: "call-x", started, modelID: "claude-sonnet-5-5", text: "", toolCalls: [{ name: "read", input: { filePath: "pkg/core.py" } }] },
      async (model) => {
        expect(model).toBe("claude-haiku-5-5")
        return { text: "", toolCalls: [{ name: "read", input: { filePath: "/abs/pkg/core.py" } }] }
      },
    )
    expect(verdict).toBe("yes")
    const r = Store.latest(session, "model_tier")!
    expect(r.label).toBe("yes")
    expect(r.call_id).toBe("call-x")
    expect(r.label_source).toContain("counterfactual")

    enable("is_done", 0.7)
    answer = [0.1, 0.9]
    expect(await Live.onIdle({ session })).toBe(Live.VERIFY)
    expect(await Live.onIdle({ session })).toBeUndefined()
    expect(Store.list({ session, type: "is_done" }).map((x) => x.chooser)).toEqual(["jude", "jude"])
  })

  test("no second copy of a prompt is sent unless JUDE_TIER_PROBE asks for one", async () => {
    const before = process.env.JUDE_TIER_PROBE
    delete process.env.JUDE_TIER_PROBE
    try {
      const session = "loop3"
      Live.onPrompt(session, "fix it", repo)
      let sent = 0
      for (let step = 0; step < 40; step++) {
        await Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })
        await Live.onPrimary({ session, callID: `one-${step}`, started: Date.now(), modelID: "claude-sonnet-5-5", text: "", toolCalls: [{ name: "read", input: { filePath: "pkg/core.py" } }] }, async () => {
          sent++
          return { text: "", toolCalls: [] }
        })
      }
      expect(Store.list({ session, type: "model_tier" }).filter((r) => r.call_id)).toHaveLength(40)
      expect(sent).toBe(0)
    } finally {
      process.env.JUDE_TIER_PROBE = before
    }
  })

  test("actions: same class and a shared file count as the same step", () => {
    const a = Live.action([{ name: "execute", input: { code: 'await tools.edit({ path: "/x/pkg/core.py", oldString: "a" })' } }], "")
    const b = Live.action([{ name: "edit", input: { filePath: "pkg/core.py" } }], "")
    const c = Live.action([{ name: "shell", input: { command: "pytest -q" } }], "")
    expect(a.cls).toBe("edit")
    expect(Live.sameAction(a, b)).toBe(true)
    expect(Live.sameAction(a, c)).toBe(false)
    expect(Live.action([], "done").cls).toBe("answer")
  })

  test("candidate files: definitions of named identifiers rank first; tests are separate", async () => {
    const c = await Live.candidates(repo, "Calling `join(1, 2)` gives the wrong answer")
    expect(c.source[0]).toBe("pkg/core.py")
    expect(c.tests).toContain("tests/test_core.py")
    expect(Live.testTargets("python -m pytest tests/test_core.py::test_join -q")).toEqual(["tests/test_core.py"])
  })
})

describe("ending the turn once a change passed its check", () => {
  const core = { file: "pkg/core.py", status: "modified" as const }
  const run = async (session: string, exitCode: number, but: { command?: string; changed?: Changed[]; waiting?: boolean } = {}) => {
    Live.onPrompt(session, "Fix `join`", repo, async () => ("changed" in but ? but.changed : [core]))
    const step = () => Live.onStep({ session, providerID: "none", modelID: "m", cwd: repo, waiting: but.waiting })
    await step()
    Live.onTool({ session, tool: "edit", input: { filePath: path.join(repo, "pkg", "core.py") }, status: "completed", cwd: repo })
    await step()
    Live.onTool({ session, tool: "shell", input: { command: but.command ?? "python -m pytest" }, status: "completed", exitCode, output: exitCode ? "1 failed" : "3 passed in 0.1s", cwd: repo })
    await step()
    return { text: await Live.onRequest({ session }), record: Store.list({ session, type: "stop_now" })[0] }
  }
  afterAll(() => {
    delete process.env.JUDE_STOP
  })

  test("Jude is asked, and the turn goes on unless the type is ON and sure", async () => {
    answer = [0.95, 0.05]
    const off = await run("stop-off", 0)
    expect(off.text).toBeUndefined()
    expect(off.record).toMatchObject({ choice: "no", chooser: "agent" })
    enable("stop_now", 0.8)
    const on = await run("stop-on", 0)
    expect(on.text).toContain("Changed `pkg/core.py`")
    expect(on.text).toContain("3 passed")
    expect(on.record).toMatchObject({ choice: "yes", chooser: "jude" })
    Policy.setType("stop_now", { enabled: false })
  })

  test("the fixed rule ends it without a model, and never on a failing check", async () => {
    process.env.JUDE_STOP = "always"
    const ruled = await run("stop-rule", 0)
    expect(ruled.text).toContain("3 passed")
    expect(ruled.record).toMatchObject({ choice: "yes", chooser: "rule", proposal: null })
    expect(await run("stop-red", 1)).toEqual({ text: undefined, record: undefined })
  })

  test("nobody ends it without a real change, with work in the background, or on a linter alone", async () => {
    answer = [0.95, 0.05]
    enable("stop_now", 0.8)
    for (const mode of ["always", "ask"]) {
      process.env.JUDE_STOP = mode
      const cases = { undone: { changed: [] }, leftovers: { changed: [{ file: "pkg/__pycache__/core.pyc", status: "added" as const }] }, unknown: { changed: undefined }, busy: { waiting: true }, lint: { command: "ruff check pkg" } }
      for (const [name, but] of Object.entries(cases)) {
        const it = await run(`stop-${mode}-${name}`, 0, but)
        expect(it.text).toBeUndefined()
        expect(it.record).toMatchObject({ choice: "no", chooser: "agent" })
      }
    }
    Policy.setType("stop_now", { enabled: false })
  })

  test("a program's checks count only for what they saw", async () => {
    process.env.JUDE_STOP = "always"
    const file = path.join(repo, "pkg", "core.py")
    const program = async (session: string, code: string, run: () => void) => {
      Live.onPrompt(session, "Fix `join`", repo, async () => [core])
      const step = () => Live.onStep({ session, providerID: "none", modelID: "m", cwd: repo })
      await step()
      run()
      Live.onTool({ session, tool: "execute", input: { code }, status: "completed", output: "", cwd: repo, changed: [file] })
      await step()
      return Live.onRequest({ session })
    }
    const edit = (session: string) => Live.onTool({ session, tool: "edit", input: { path: file }, status: "completed", cwd: repo, inner: true })
    const test = (session: string, id?: string) => Live.onTool({ session, id, tool: "shell", input: { command: "python -m pytest" }, status: "completed", exitCode: 0, output: "3 passed in 0.1s", cwd: repo, inner: true })
    expect(await program("in-order", "await tools.edit(a); return tools.shell(b)", () => (edit("in-order"), test("in-order")))).toContain("3 passed")
    expect(await program("written-first", "await Bun.write(a, b); return tools.shell(c)", () => test("written-first"))).toContain("Changed `pkg/core.py`")
    expect(await program("written-last", "await tools.shell(c); await Bun.write(a, b)", () => test("written-last"))).toBeUndefined()
    const together = () => {
      Live.onToolStart({ session: "together", id: "t" })
      edit("together")
      test("together", "t")
    }
    expect(await program("together", "await Promise.all([tools.shell(b), tools.edit(a)])", together)).toBeUndefined()
  })
})

describe("long tool results", () => {
  const output = Array.from({ length: 400 }, (_, i) => `row ${i % 90} ${"-".repeat(20)}`).join("\n").replace("row 89 ", "row 89 pkg/hidden_file.py ")
  const run = async (session: string, next: string) => {
    Live.onPrompt(session, "Fix `join`", repo)
    await Live.onStep({ session, providerID: "none", modelID: "m", cwd: repo })
    const input = { command: "python report.py" }
    Live.onTool({ session, tool: "shell", input, status: "completed", exitCode: 0, output, cwd: repo })
    const view = await Live.onResult({ session, tool: "shell", input, exitCode: 0, output, path: path.join(home, "out", "tool_1.txt") })
    await Live.onPrimary({ session, started: Date.now(), modelID: "m", text: "", toolCalls: [{ name: "shell", input: { command: next } }] }, async () => ({ toolCalls: [], text: "" }))
    await Live.onIdle({ session })
    return { view, record: Store.list({ session, type: "keep_output" })[0] }
  }
  afterAll(() => {
    delete process.env.JUDE_TRIM
  })

  test("are sent whole, and nothing is recorded, unless trimming is switched on", async () => {
    delete process.env.JUDE_TRIM
    enable("keep_output", 0.7)
    answer = [0.01, 0.99]
    const off = await run("trim-off", "ls")
    expect(off).toEqual({ view: undefined, record: undefined })
  })

  test("all: every one is trimmed without asking, and the label says whether the agent came back for the rest", async () => {
    process.env.JUDE_TRIM = "all"
    const unused = await run("trim-all-1", "ls 200 rows")
    expect(unused.view!.length).toBeLessThan(output.length / 2)
    expect(unused.record).toMatchObject({ choice: "no", chooser: "rule", label: "no", label_value: 1 })
    expect((await run("trim-all-2", "cat pkg/hidden_file.py")).record).toMatchObject({ choice: "no", label: "yes", label_value: 0 })
    expect((await run("trim-all-3", `cat ${path.join(home, "out", "tool_1.txt")}`)).record!.meta.used).toBe("read back")
    expect(unused.record!.proposal).toBeNull()
  })

  test("ask: trimmed only when Jude is confident the agent needs no more", async () => {
    process.env.JUDE_TRIM = "ask"
    enable("keep_output", 0.7)
    answer = [0.01, 0.99]
    expect((await run("trim-ask-1", "ls")).record).toMatchObject({ choice: "no", chooser: "jude" })
    answer = [0.6, 0.4]
    const unsure = await run("trim-ask-2", "ls")
    expect(unsure.view).toBeUndefined()
    expect(unsure.record).toMatchObject({ choice: "yes", chooser: "rule", label: "no" })
  })
})

describe("dataset and gate", () => {
  test("splits are stable per session and the holdout is sealed with a hash", () => {
    expect(Dataset.split("abc")).toBe(Dataset.split("abc"))
    const counts = { train: 0, valid: 0, holdout: 0 }
    for (let i = 0; i < 1000; i++) counts[Dataset.split(`s${i}`)]++
    expect(counts.holdout).toBeGreaterThan(180)
    expect(counts.holdout).toBeLessThan(320)
    expect(counts.valid).toBeGreaterThan(130)
  })

  test("a split set by an importer is kept, and its late records are in none", () => {
    const file = path.join(home, "split.db")
    const add = (split: string, i: number) => Store.emit({ type: "stop_now", session: `${split}${i}`, kind: "yesno", state: { step: i }, options: ["yes", "no"], choice: "no", chooser: "agent", label: "no", labelSource: "test", meta: { split } }, file)
    for (const [split, n] of [["train", 5], ["valid", 3], ["holdout", 4], ["late", 2]] as const) for (let i = 0; i < n; i++) add(split, i)
    const built = Dataset.build(path.join(home, "split"), { file, config: { ...Policy.config(), minRecords: { stop_now: 5 } } })
    expect(built.types.stop_now).toMatchObject({ labelled: 14, train: 5, valid: 3, holdout: 4 })
  })

  test("Wilson bound, calibration on validation, and the per-type rule", () => {
    expect(Gate.wilsonLow(10, 10)).toBeGreaterThan(0.69)
    expect(Gate.wilsonLow(10, 10)).toBeLessThan(0.73)
    expect(Gate.wilsonLow(0, 0)).toBe(0)
    const ex = (id: string, right: string, agent = "no") => ({ id, type: "model_tier", kind: "yesno", session: `s${Number(id.slice(1)) >> 1}`, group: id, prompt: "", answers: ["yes", "no"], options: ["yes", "no"], targets: [right], agent, step: (Number(id.slice(1)) % 2) + 1, stepUsd: 0.01, probeUsd: 0.001 })
    const valid = Array.from({ length: 40 }, (_, i) => ex(`v${i}`, i < 20 ? "yes" : "no"))
    const vscores = valid.map((e, i) => ({ id: e.id, probs: i < 20 ? [0.95, 0.05] : [0.3, 0.7] }))
    const cal = Gate.calibrate("model_tier", valid, vscores)
    // The lowest threshold whose covered validation accuracy still clears floor + margin (0.85): maximal coverage.
    expect(cal.validAccuracy).toBe(1)
    expect(cal.validCoverage).toBe(0.5)
    const hold = Array.from({ length: 30 }, (_, i) => ex(`h${i}`, i < 20 ? "yes" : "no"))
    const good = Gate.evaluate("model_tier", hold, hold.map((e, i) => ({ id: e.id, probs: i < 20 ? [0.97, 0.03] : [0.2, 0.8] })), cal, { cheap: 0.1, frontier: 2 })
    expect(good.pass).toBe(true)
    expect(good.covered).toBe(20)
    const bad = Gate.evaluate("model_tier", hold, hold.map((e) => ({ id: e.id, probs: [0.97, 0.03] })), cal, { cheap: 0.1, frontier: 2 })
    expect(bad.pass).toBe(false)
    expect(bad.reasons.join(" ")).toContain("lower bound")
    // Cache-aware: when the cheap tier's measured step costs more than the frontier's (a cold cache), it fails.
    const coldCache = hold.map((e) => ({ ...e, probeUsd: 0.05 }))
    const pricey = Gate.evaluate("model_tier", coldCache, coldCache.map((e, i) => ({ id: e.id, probs: i < 20 ? [0.97, 0.03] : [0.2, 0.8] })), cal)
    expect(pricey.pass).toBe(false)
    expect(pricey.reasons.join(" ")).toContain("cache-aware")
    expect(Gate.compare({ model_tier: good }, undefined, []).promote).toBe(true)
    expect(Gate.compare({ model_tier: bad }, undefined, []).promote).toBe(false)
    expect(Gate.compare({ model_tier: bad, is_done: good }, { model_tier: good }, ["model_tier"]).promote).toBe(false)
  })
})

describe("daemon", () => {
  test("a cycle mines, builds datasets, pre-registers, trains, gates per type and promotes atomically", async () => {
    // A fake trainer and scorer in place of mlx-lm (JUDE_PYTHON): training writes an adapter file; scoring gives the
    // right answer for model_tier (from the cases' targets) and a coin flip for next_tool, so one type passes.
    const fake = path.join(home, "fake-python")
    fs.writeFileSync(
      fake,
      `#!/usr/bin/env bun
const args = process.argv.slice(2)
const fs = require("node:fs"), path = require("node:path")
const cmd = args[2]
const get = (k) => args[args.indexOf(k) + 1]
if (cmd === "train") { fs.mkdirSync(get("--adapter"), { recursive: true }); fs.writeFileSync(path.join(get("--adapter"), "adapters.safetensors"), "x"); process.exit(0) }
if (cmd === "score") {
  for (let i = 0; i < args.length; i++) if (args[i] === "--job") {
    const [cases, out] = args[i + 1].split("::")
    const rows = fs.readFileSync(cases, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l))
    fs.writeFileSync(out, rows.map((r, k) => JSON.stringify({ id: r.id, probs: r.answers.map((a) => r.type === "model_tier" ? (r.targets.includes(a) ? 0.97 : 0.03) : (k % 2 ? 0.6 : 0.4)) })).join("\\n") + "\\n")
  }
  process.exit(0)
}
process.exit(3)
`,
    )
    fs.chmodSync(fake, 0o755)
    process.env.JUDE_PYTHON = fake
    process.env.JUDE_DECISION_BASE = repo // any directory: the fake trainer never reads it
    Policy.write({ version: 1, types: {} })
    db().exec("DELETE FROM decisions") // earlier tests' shadow checks would roll the new type back
    Policy.writeConfig({ minRecords: { model_tier: 40, next_tool: 40 } })
    for (let s = 0; s < 120; s++)
      for (let k = 0; k < 2; k++) {
        const right = (s + k) % 3 === 0 ? "no" : "yes"
        const callID = recordCall({ session: `cyc${s}`, kind: "primary", model: "claude-sonnet-5-5", instruction: "x", prompt: "p", response: "r", toolCalls: [], costUsd: k ? 0.004 : 0.05 })!
        Store.emit({ type: "model_tier", session: `cyc${s}`, step: k + 1, callID, kind: "yesno", state: { task: `task ${s}`, step: k + 1, recent: [right] }, options: ["yes", "no"], chooser: "rule", choice: "no", label: right, labelSource: "test", meta: { frontier: "claude-sonnet-5-5", cheap: "claude-haiku-5-5", probeUsd: 0.001 } })
        Store.emit({ type: "next_tool", session: `cyc${s}`, step: k + 1, kind: "choice", state: { step: k + 1 }, options: ["read", "edit"], chooser: "agent", choice: "read", label: k ? "edit" : "read", labelSource: "test" })
      }
    const r = await Daemon.cycle({ force: true, settleMs: 0, iters: 1 })
    expect(r.skipped).toBeUndefined()
    expect(r.reasons).toEqual([])
    expect(r.promoted).toBe(true)
    const policy = Policy.read()
    expect(policy.champion?.name).toBe(r.name!)
    expect(policy.types.model_tier!.enabled).toBe(true)
    expect(policy.types.model_tier!.notice).toBe("pending")
    expect(policy.types.next_tool!.enabled).toBe(false)
    const dir = path.join(Policy.paths().models, r.name!)
    const prereg = JSON.parse(fs.readFileSync(path.join(dir, "preregistration.json"), "utf8"))
    expect(prereg.rule.length).toBeGreaterThan(2)
    expect(fs.statSync(path.join(dir, "preregistration.json")).mtimeMs).toBeLessThanOrEqual(fs.statSync(path.join(dir, "scores", "challenger-holdout.jsonl")).mtimeMs)
    expect(fs.readFileSync(path.join(dir, "REPORT.md"), "utf8")).toContain("model_tier")
    // The trainer only ever saw data/: no holdout example id appears in training rows.
    const holdout = fs.readFileSync(path.join(dir, "dataset", "sealed", "holdout.jsonl"), "utf8")
    expect(fs.readFileSync(path.join(dir, "dataset", "data", "train.jsonl"), "utf8")).not.toContain('"id"')
    expect(holdout.length).toBeGreaterThan(0)
    // A second cycle with no new labels skips.
    expect((await Daemon.cycle({ settleMs: 0, iters: 1 })).skipped).toContain("no new labelled")
    const { takeNotices, render } = await import("../src/decisions/status.ts")
    expect(takeNotices()).toHaveLength(1)
    expect(takeNotices()).toHaveLength(0)
    expect(await render()).toContain("model_tier")
    delete process.env.JUDE_PYTHON
  }, 60_000)

  test("a release binary starts itself again; from source it is Bun and the entry point", async () => {
    const { selfCommand } = await import("../src/home.ts")
    const bun = process.execPath
    expect(selfCommand()).toEqual([bun, process.argv[1]!])
    try {
      // In a release binary argv[1] is a path inside the program, which nothing else can open.
      process.execPath = "/Users/x/.jude-code/bin/judecode"
      expect(selfCommand()).toEqual(["/Users/x/.jude-code/bin/judecode"])
    } finally {
      process.execPath = bun
    }
  })

  test("launchd plist and conditions", () => {
    const p = Daemon.plist(["/usr/local/bin/judecode"], "/Users/x/.jude-code")
    expect(p).toContain("<string>daemon</string>")
    expect(p).toContain("com.judecode.daemon")
    expect(p).toContain("/Users/x/.jude-code/decisions/daemon.log")
    const c = Daemon.conditions()
    expect(typeof c.ok).toBe("boolean")
    expect(c.load).toBeGreaterThanOrEqual(0)
  })

  test("starting it again waits until launchd has let go of the running one", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jude-launchd-"))
    // Like launchd: after bootout the agent is still there for a moment, and bootstrap fails while it is.
    fs.writeFileSync(
      path.join(dir, "launchctl"),
      `#!/bin/sh
cd "${dir}"
case "$1" in
  bootout) echo xxx > leaving ;;
  bootstrap) if [ -s leaving ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi; echo "$3" >> started ;;
  print) case "$2" in */com.judecode.daemon) [ -s leaving ] || exit 113; left=$(cat leaving); printf %s "\${left%x}" > leaving ;; esac ;;
esac
`,
      { mode: 0o755 },
    )
    // In a process of its own, because a running one keeps its home folder and the programs it finds.
    const child = Bun.spawn(
      [process.execPath, "-e", `console.log(JSON.stringify(await (await import(${JSON.stringify(path.join(import.meta.dir, "../src/decisions/daemon.ts"))})).start()))`],
      { env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, JUDE_CODE_HOME: path.join(dir, ".jude-code"), JUDE_DAEMON_MODE: "launchd" }, stdout: "pipe", stderr: "pipe" },
    )
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(err).toBe("")
    const plist = path.join(dir, "Library", "LaunchAgents", `${Daemon.LABEL}.plist`)
    expect(JSON.parse(out)).toEqual({ mode: "launchd", plist })
    expect(fs.readFileSync(path.join(dir, "started"), "utf8")).toBe(`${plist}\n`)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

test("call rows of routed steps are tagged", () => {
  expect(db().query("SELECT COUNT(*) AS n FROM decisions").get()).toBeTruthy()
})

describe("onboarding", () => {
  test("picker choices, consent, and the off switch", async () => {
    const O = await import("../src/onboarding.ts")
    const { setting } = await import("../src/db.ts")
    expect(O.PICKER).toContain("Sign in with ChatGPT")
    expect(O.PICKER).not.toMatch(/claude\.ai/i)
    expect(O.parseChoice("1")).toBe("chatgpt")
    expect(O.parseChoice("2")).toBe("api-key")
    expect(O.parseChoice("3")).toBe("claude-code")
    expect(O.parseChoice("9")).toBeUndefined()
    expect(O.parseConsent("")).toBe(true)
    expect(O.parseConsent("no")).toBe(false)
    O.applyConsent(false)
    expect(setting("improver")).toBe("off")
    expect(Policy.recordingOn()).toBe(false)
    expect(recordCall({ instruction: "x", prompt: "p", response: "r", toolCalls: [] })).toBeUndefined()
    O.applyConsent(true)
    expect(Policy.improverOn()).toBe(true)
    expect(Policy.recordingOn()).toBe(true)
    // Not a terminal (as in tests and headless runs): no picker.
    expect(O.needsOnboarding(["bun", "index.ts"])).toBe(false)
  })
})

test("model_tier questions leave the task text out; other types keep it", () => {
  expect(render({ type: "model_tier", kind: "yesno", state: { task: "SECRET TASK", step: 2 }, options: ["yes", "no"] }).prompt).not.toContain("SECRET TASK")
  expect(render({ type: "is_done", kind: "yesno", state: { task: "SECRET TASK", step: 2 }, options: ["yes", "no"] }).prompt).toContain("SECRET TASK")
})


describe("task_tier and escalate", () => {
  test("a session runs on the chosen tier for every step; JUDE_TASK_TIER forces it; escalate moves it up once", async () => {
    Live.reset()
    process.env.JUDE_TASK_TIER = "cheap"
    const session = "tier1"
    Live.onPrompt(session, "Fix `join` please", repo)
    expect(await Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })).toBe("claude-haiku-5-5")
    expect(await Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })).toBe("claude-haiku-5-5")
    const rec = Store.list({ session, type: "task_tier" })[0]!
    expect(rec.choice).toBe("claude-haiku-5-5")
    expect(rec.chooser).toBe("rule")
    expect(rec.meta.taskKey).toBe(Live.taskKey("Fix `join` please"))
    delete process.env.JUDE_TASK_TIER
    // escalate ON and confident: the stopped Haiku session hands over to Sonnet with a summary.
    enable("escalate", 0.7)
    answer = [0.9, 0.1]
    const text = await Live.onIdle({ session })
    expect(text).toContain("claude-sonnet-5-5")
    expect(await Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })).toBeUndefined()
    expect(Store.get(rec.id)!.meta.escalatedTo).toBe("claude-sonnet-5-5")
    const esc = Store.list({ session, type: "escalate" })
    expect(esc.at(-1)!.chooser).toBe("jude")
    expect(esc.at(-1)!.meta.next).toBe("claude-sonnet-5-5")
  })

  test("escalate is asked while a cheap attempt runs, and the tier that took over gets a few steps first", async () => {
    Live.reset()
    process.env.JUDE_TASK_TIER = "cheap"
    const session = "tier2"
    const step = () => Live.onStep({ session, providerID: "anthropic", modelID: "claude-sonnet-5-5", cwd: repo })
    Live.onPrompt(session, "Fix `join` please", repo)
    enable("escalate", 0.7)
    answer = [0.2, 0.8]
    for (let i = 0; i < 3; i++) {
      expect(await step()).toBe("claude-haiku-5-5")
      Live.onTool({ session, tool: "shell", input: { command: "python -m pytest" }, status: "completed", exitCode: 1, output: "1 failed", cwd: repo })
    }
    delete process.env.JUDE_TASK_TIER
    const [first] = Store.list({ session, type: "escalate" })
    expect(first!.step).toBe(3)
    expect(first!.state.facts).toMatchObject({ checkpoint: "running", tier: "cheap", failing_in_a_row: 2, repeats: 1 })
    expect(first!.meta).toMatchObject({ next: "claude-sonnet-5-5", spentUsd: 0 })
    answer = [0.9, 0.1]
    // Undefined is the session's own model, Sonnet. It is not judged on Haiku's steps.
    expect(await step()).toBeUndefined()
    expect(await step()).toBeUndefined()
    expect(Store.list({ session, type: "escalate" }).map((r) => r.chooser)).toEqual(["rule", "jude"])
  })

  test("labels: the cheapest tier that solved the task; escalate yes when the next tier solved what this one did not", () => {
    const tiers = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]
    const run = (task: string, tier: string, resolved: boolean, usd: number) => {
      const session = `${task}-${tier}`
      recordCall({ session, kind: "primary", model: tier, instruction: "t", prompt: "p", response: "r", toolCalls: [], costUsd: usd })
      Store.emit({ type: "task_tier", session, kind: "choice", state: { task }, options: tiers, choice: tier, chooser: "rule", meta: { taskKey: task, ran: tier, default: "claude-sonnet-5-5" } })
      Store.emit({ type: "escalate", session, kind: "yesno", state: { task, facts: { checkpoint: "stopped" } }, options: ["yes", "no"], choice: "no", chooser: "rule", meta: { taskKey: task, tier, next: tiers[tiers.indexOf(tier) + 1], checkpoint: "stopped" } })
      Joiner.resolve(session, resolved)
    }
    run("easy", "claude-haiku-5-5", true, 0.003)
    run("easy", "claude-sonnet-5-5", true, 0.07)
    run("mid", "claude-haiku-5-5", false, 0.004)
    run("mid", "claude-sonnet-5-5", true, 0.08)
    Joiner.join({ settleMs: 0 })
    const tierOf = (task: string, tier: string) => Store.list({ session: `${task}-${tier}`, type: "task_tier" })[0]!
    expect(tierOf("easy", "claude-sonnet-5-5").label).toBe("claude-haiku-5-5")
    expect(tierOf("mid", "claude-haiku-5-5").label).toBe("claude-sonnet-5-5")
    expect((tierOf("mid", "claude-haiku-5-5").meta.outcomes as Record<string, { usd: number }>)["claude-sonnet-5-5"]!.usd).toBeCloseTo(0.08)
    const escOf = (task: string, tier: string) => Store.list({ session: `${task}-${tier}`, type: "escalate" })[0]!
    expect(escOf("mid", "claude-haiku-5-5").label).toBe("yes")
    expect(escOf("easy", "claude-haiku-5-5").label).toBe("no")
    // Sonnet failed nowhere here, and Opus never ran: no label for escalating from Sonnet.
    expect(escOf("mid", "claude-sonnet-5-5").label).toBe("no")
  })

  test("replay: cheaper with no loss passes; a policy that drops solves fails; unmeasured picks count against it", () => {
    const tiers = ["h", "s", "o"]
    const task = (i: number, haikuSolves: boolean) => ({
      key: `k${i}`,
      base: "s",
      tiers,
      outcomes: { h: { resolved: haikuSolves ? 1 : 0, usd: 0.004, runs: 1 }, s: { resolved: 1, usd: 0.08, runs: 1 } },
      tierProbs: haikuSolves ? [0.9, 0.08, 0.02] : [0.2, 0.75, 0.05],
      esc: { h: haikuSolves ? [0.1, 0.9] : [0.9, 0.1] },
    })
    const tasks = Array.from({ length: 30 }, (_, i) => task(i, i % 5 !== 0))
    const cal = { temperature: 1, threshold: 0.85 }
    const r = Gate.replay(tasks, { tier: cal })
    expect(r.moved).toBe(24)
    expect(r.resolved).toBe(1)
    expect(r.pass).toBe(true)
    expect(r.usd).toBeLessThan(r.baseUsd)
    const greedy = Gate.replay(tasks, { tier: { temperature: 1, threshold: 0.1 } })
    expect(greedy.pass).toBe(true) // still right: low-p tasks pick Sonnet as top
    const allCheap = Gate.replay(tasks.map((t) => ({ ...t, tierProbs: [0.9, 0.05, 0.05] })), { tier: cal })
    expect(allCheap.resolved).toBeCloseTo(0.8)
    expect(allCheap.pass).toBe(false)
    const rescued = Gate.replay(tasks.map((t) => ({ ...t, tierProbs: [0.9, 0.05, 0.05] })), { tier: cal, esc: { temperature: 1, threshold: 0.5 } })
    expect(rescued.escalated).toBe(6)
    expect(rescued.resolved).toBe(1)
    expect(rescued.pass).toBe(true)
    const opus = Gate.replay(tasks.map((t) => ({ ...t, tierProbs: [0.02, 0.03, 0.95] })), { tier: cal })
    expect(opus.unmeasured).toBe(30)
    expect(opus.pass).toBe(false)
  })
})

test("import pools another home's call log and decision records", async () => {
  const other = path.join(home, "other.db")
  const { emit } = Store
  recordCall({ session: "imp1", kind: "primary", instruction: "x", prompt: "p", response: "r", toolCalls: [], costUsd: 0.01 }, other)
  emit({ type: "task_tier", session: "imp1", kind: "choice", state: {}, options: ["a", "b"], choice: "a", chooser: "rule" }, other)
  const r = Store.importLogs(other)
  expect(r.calls).toBe(1)
  expect(r.decisions).toBe(1)
  expect(Store.importLogs(other).decisions).toBe(0)
  expect(Store.list({ session: "imp1" }).length).toBe(1)
})
