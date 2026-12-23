import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Entry } from "../src/registry.ts"

// Everything under a throwaway JUDE_CODE_HOME; set before the modules read it.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-core-"))
process.env.JUDE_CODE_HOME = home
process.env.JUDE_SPEND_LOG = path.join(home, "spend.jsonl")

const { db, setSetting, logText } = await import("../src/db.ts")
const { recordCall, toolBefore, toolAfter, callText, reindex } = await import("../src/record.ts")
const { refresh } = await import("../src/outcomes.ts")
const Registry = await import("../src/registry.ts")
const { bootstrap, calibrate, decide, sampleIDs, vote } = await import("../src/gate.ts")
const { route } = await import("../src/router.ts")
const { rougeL, commitFormatOK, degenerate } = await import("../src/metrics.ts")
const { spent, logSpend } = await import("../src/frontier.ts")

const repo = path.join(home, "repo")
const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim()

beforeAll(() => {
  fs.mkdirSync(repo)
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "Test")
  fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1\n")
  git("add", "-A")
  git("commit", "-qm", "init")
})
afterAll(() => fs.rmSync(home, { recursive: true, force: true }))

describe("call log", () => {
  test("records a call with sizes, hashes, tokens, cost, and full text when logging is on", () => {
    const id = recordCall({ session: "s1", kind: "primary", provider: "anthropic", model: "m", instruction: "run the tests", prompt: "PROMPT", response: "RESP", toolCalls: [{ id: "tc1", name: "shell", input: { command: "bun test" } }], latencyMs: 1200, tokensIn: 10, tokensOut: 2, costUsd: 0.001 })!
    const row = db().query("SELECT * FROM calls WHERE id = ?").get(id) as Record<string, unknown>
    expect(row.intent).toBe("run-tests")
    expect(row.prompt_bytes).toBe(6)
    expect(String(row.prompt_sha)).toHaveLength(64)
    expect(row.cost_usd).toBe(0.001)
    expect(callText(id)).toEqual({ prompt: "PROMPT", response: "RESP" })
  })

  test("`judecode config fast` is off by default, and forgets the effort the terminal UI saved for Sonnet 5.5", async () => {
    const { fastMode } = await import("../src/db.ts")
    const { main } = await import("../src/cli.ts")
    expect(fastMode()).toBe(false)
    const saved = path.join(home, "state", "model.json")
    fs.mkdirSync(path.dirname(saved), { recursive: true })
    const recent = [{ providerID: "anthropic", modelID: "claude-sonnet-5-5" }]
    fs.writeFileSync(saved, JSON.stringify({ recent, variant: { "anthropic/claude-sonnet-5-5": "default", "anthropic/claude-opus-5-5": "high" } }))
    expect(await main(["config", "fast", "on"])).toBe(0)
    expect(fastMode()).toBe(true)
    expect(JSON.parse(fs.readFileSync(saved, "utf8"))).toEqual({ recent, variant: { "anthropic/claude-opus-5-5": "high" } })
    expect(await main(["config", "fast", "off"])).toBe(0)
    expect(fastMode()).toBe(false)
    expect(fastMode(path.join(home, "none.db"))).toBe(false)
    expect(fs.existsSync(path.join(home, "none.db"))).toBe(false)
  })

  test("`judecode config log off` keeps sizes and hashes but no text", () => {
    setSetting("log.text", "off")
    expect(logText()).toBe(false)
    const id = recordCall({ instruction: "secret ask", prompt: "SECRET", response: "SECRET", toolCalls: [] })!
    const row = db().query("SELECT instruction, prompt_bytes FROM calls WHERE id = ?").get(id) as Record<string, unknown>
    expect(row.instruction).toBeNull()
    expect(row.prompt_bytes).toBe(6)
    expect(callText(id)).toBeUndefined()
    setSetting("log.text", "on")
  })
})

describe("code mode", () => {
  test("an execute script's inner tool calls give the intent, and reindex repairs stale signatures", () => {
    const script = { name: "execute", input: { code: 'await tools.shell({ command: "bun test" })' } }
    const id = recordCall({ session: "cm", kind: "primary", instruction: "run the tests", prompt: "p", response: JSON.stringify({ text: "", toolCalls: [script] }), toolCalls: [script] })!
    expect((db().query("SELECT intent FROM calls WHERE id = ?").get(id) as { intent: string }).intent).toBe("run-tests")
    db().query("UPDATE calls SET intent = 'tool:execute' WHERE id = ?").run(id)
    expect(reindex()).toBeGreaterThanOrEqual(1)
    expect((db().query("SELECT intent FROM calls WHERE id = ?").get(id) as { intent: string }).intent).toBe("run-tests")
  })
})

describe("outcome signals", () => {
  test("a test run settles the calls before it: tests_after", () => {
    const edit = recordCall({ session: "s2", kind: "primary", instruction: "fix it", prompt: "p", response: "", toolCalls: [{ id: "e1", name: "edit", input: { filePath: "a.ts" } }] })!
    recordCall({ session: "s2", kind: "primary", instruction: "fix it", prompt: "p", response: "", toolCalls: [{ id: "t1", name: "shell", input: { command: "bun test" } }] })
    toolAfter({ id: "t1", session: "s2", tool: "shell", input: { command: "bun test" }, status: "completed", exitCode: 0, cwd: repo })
    const o = db().query("SELECT value FROM outcomes WHERE call_id = ? AND signal = 'tests_after'").get(edit) as { value: number }
    expect(o.value).toBe(1)
  })

  test("an edit that is later reverted is edit_kept = 0; one that stays is 1", () => {
    const file = path.join(repo, "a.ts")
    const keep = recordCall({ session: "s3", kind: "primary", instruction: "x", prompt: "p", response: "", toolCalls: [{ id: "k1", name: "edit", input: { filePath: file } }] })!
    toolBefore({ id: "k1", session: "s3", tool: "edit", input: { filePath: file }, cwd: repo })
    fs.writeFileSync(file, "export const a = 1\nexport const kept = true\n")
    toolAfter({ id: "k1", session: "s3", tool: "edit", input: { filePath: file }, status: "completed", cwd: repo })

    const other = path.join(repo, "b.ts")
    fs.writeFileSync(other, "export const b = 1\n")
    const revert = recordCall({ session: "s3", kind: "primary", instruction: "y", prompt: "p", response: "", toolCalls: [{ id: "r1", name: "edit", input: { filePath: other } }] })!
    toolBefore({ id: "r1", session: "s3", tool: "edit", input: { filePath: other }, cwd: repo })
    fs.writeFileSync(other, "export const b = 2 // risky change\n")
    toolAfter({ id: "r1", session: "s3", tool: "edit", input: { filePath: other }, status: "completed", cwd: repo })
    fs.writeFileSync(other, "export const b = 1\n") // the user reverts it

    refresh({ settleMs: 0 })
    const value = (id: string) => (db().query("SELECT value, detail FROM outcomes WHERE call_id = ? AND signal = 'edit_kept'").get(id) as { value: number; detail: string })
    expect(value(keep).value).toBe(1)
    expect(value(revert)).toEqual({ value: 0, detail: "reverted" })
  })

  test("a commit that is amended is commit_kept = 0 with the message the user kept", () => {
    git("add", "-A")
    const call = recordCall({ session: "s4", kind: "primary", instruction: "commit", prompt: "p", response: "", toolCalls: [{ id: "c1", name: "shell", input: { command: 'git commit -m "wip"' } }] })!
    git("commit", "-qm", "wip")
    toolAfter({ id: "c1", session: "s4", tool: "shell", input: { command: 'git commit -m "wip"', workdir: repo }, status: "completed", exitCode: 0, cwd: repo })
    git("commit", "-q", "--amend", "-m", "feat: add kept flag")
    refresh({ settleMs: 0 })
    const o = db().query("SELECT value, detail FROM outcomes WHERE call_id = ? AND signal = 'commit_kept'").get(call) as { value: number; detail: string }
    expect(o.value).toBe(0)
    expect(JSON.parse(o.detail).amendedTo).toBe("feat: add kept flag")
  })
})

describe("registry", () => {
  const entry = (version: number): Entry => ({ name: `commit-message-v${version}`, ask: "commit-message", version, base: "b", adapter: "/a", dataset: "/d", created: "now", status: "candidate", deployments: {}, labelSource: "git" })
  test("promote, then roll back to the previous model, then to the frontier", () => {
    Registry.add(entry(1))
    Registry.promote("commit-message-v1")
    Registry.add(entry(2))
    Registry.promote("commit-message-v2")
    expect(Registry.activeFor("commit-message")?.name).toBe("commit-message-v2")
    expect(Registry.rollback("commit-message-v2")).toEqual({ retired: "commit-message-v2", active: "commit-message-v1" })
    expect(Registry.rollback("commit-message")).toEqual({ retired: "commit-message-v1", active: "frontier" })
    expect(Registry.activeFor("commit-message")).toBeUndefined()
  })
})

describe("gate", () => {
  const rows = (scores: number[], conf?: number[]) => scores.map((s, i) => ({ id: String(i), prediction: "", reference: "", rouge_l: s, format_ok: true, confidence: conf?.[i], latency_ms: 1 }))
  test("bootstrap interval brackets the mean", () => {
    const ci = bootstrap([0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.2])
    expect(ci.low).toBeLessThanOrEqual(ci.mean)
    expect(ci.high).toBeGreaterThanOrEqual(ci.mean)
  })
  test("promotes a tie, rejects a clear loss", () => {
    const base = Array.from({ length: 60 }, (_, i) => 0.3 + (i % 5) * 0.05)
    expect(decide(rows(base), rows(base)).promote).toBe(true)
    expect(decide(rows(base.map((x) => x - 0.1)), rows(base)).promote).toBe(false)
  })
  test("calibration picks the threshold where the confident cases match the frontier", () => {
    const local = rows([0.9, 0.8, 0.7, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1], [0.95, 0.9, 0.85, 0.5, 0.4, 0.4, 0.3, 0.3, 0.2, 0.2])
    const frontier = rows(Array(10).fill(0.6))
    const t = calibrate(local, frontier)
    expect(t.threshold).toBe(0.5)
    expect(t.coverage).toBeCloseTo(0.4)
  })

  // The v2 rule: meaning (blind pairwise votes) and the degenerate rate, on top of ROUGE-L and format.
  const named = (scores: number[], text = "fix(core): handle empty input") => rows(scores).map((r) => ({ ...r, prediction: text }))
  const judged = (scores: number[]) => scores.map((score, i) => ({ id: String(i), score, votes: [] }))
  const base = Array.from({ length: 60 }, (_, i) => 0.3 + (i % 5) * 0.05)

  test("a ROUGE-L tie is rejected when the frontier wins on meaning, and promoted when meaning is even", () => {
    const lose = decide(named(base), named(base), judged(Array(50).fill(0).map((_, i) => (i % 5 === 0 ? 0.5 : 0))))
    expect(lose.promote).toBe(false)
    expect(lose.reasons.join(" ")).toContain("meaning")
    expect(lose.meaning!.preference).toBeLessThan(0.2)
    const even = decide(named(base), named(base), judged(Array(50).fill(0).map((_, i) => [0, 0.5, 1][i % 3]!)))
    expect(even.promote).toBe(true)
  })

  test("more degenerate answers than the frontier reject, but only under the v2 rule", () => {
    const local = named(base).map((r, i) => (i % 4 === 0 ? { ...r, prediction: "fix fix fix the the" } : r))
    const v2 = decide(local, named(base), judged(Array(50).fill(0.5)))
    expect(v2.localDegenerate).toBeCloseTo(0.25)
    expect(v2.reasons.join(" ")).toContain("degenerate")
    expect(decide(local, named(base)).promote).toBe(true)
  })

  test("the meaning sample is fixed by the ids alone, and votes parse strictly", () => {
    const ids = Array.from({ length: 100 }, (_, i) => `repo:${i}`)
    expect(sampleIDs(ids)).toEqual(sampleIDs([...ids].reverse()))
    expect(new Set(sampleIDs(ids)).size).toBe(50)
    expect([vote("1"), vote(" 2."), vote("Tie"), vote("Message 1"), vote("")]).toEqual(["1", "2", "tie", "invalid", "invalid"])
  })

  test("calibration with meaning only covers cases where the local model is not worse in meaning", () => {
    const local = rows([0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6], [0.95, 0.9, 0.85, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2])
    const frontier = rows(Array(10).fill(0.6))
    expect(calibrate(local, frontier).coverage).toBe(1)
    // Mean preference over the k most confident cases: 1, 1, .83, .75, .6, .5, .43, .375, .33, .3; the floor is 0.35.
    const t = calibrate(local, frontier, judged([1, 1, 0.5, 0.5, 0, 0, 0, 0, 0, 0]))
    expect(t.coverage).toBeCloseTo(0.8)
    expect(t.meaning).toBeCloseTo(0.375)
  })
})

describe("metrics", () => {
  test("ROUGE-L and the commit format check", () => {
    expect(rougeL("fix the login bug", "fix login bug")).toBeCloseTo(0.857, 2)
    expect(commitFormatOK("fix(core): handle empty diff")).toBe(true)
    expect(commitFormatOK("Here is the commit message: fix")).toBe(false)
    expect(commitFormatOK("a".repeat(80))).toBe(false)
    expect(degenerate("feat(app): show the background of the background background")).toBe(true)
    expect(degenerate("The user wants me to write the commit message")).toBe(true)
    expect(degenerate("fix(core): exclude symbolic refs from git search")).toBe(false)
  })
  test("spend log sums only jude-code-cli lines", () => {
    fs.writeFileSync(process.env.JUDE_SPEND_LOG!, JSON.stringify({ what: "other", usd: 5 }) + "\n")
    logSpend("test", "claude-haiku-5-5", 1000, 10, 0.000105)
    expect(spent()).toBeCloseTo(0.000105, 7)
  })
})

describe("router", () => {
  let server: ReturnType<typeof Bun.serve>
  let logprob = -0.05
  let reply = "fix(core): local answer"
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "default_model" }] })
        return Response.json({ choices: [{ message: { content: reply }, logprobs: { content: [{ logprob }, { logprob }] } }], usage: { prompt_tokens: 50, completion_tokens: 2 } })
      },
    })
    Registry.add({ name: "commit-message-v9", ask: "commit-message", version: 9, base: "b", adapter: "/a", dataset: "/d", created: "now", status: "candidate", threshold: 0.9, deployments: { local: { target: "local", url: `http://127.0.0.1:${server.port}` } }, labelSource: "git" })
    Registry.promote("commit-message-v9")
  })
  afterAll(() => server.stop(true))
  const frontier = async () => ({ text: "fix(core): frontier answer", model: "frontier-x", latencyMs: 5, tokensIn: 100, tokensOut: 5, costUsd: 0.0001 })

  test("confident local model answers, and the call is tagged local", async () => {
    logprob = -0.05
    const r = await route("commit-message", { user: "diff" }, frontier)
    expect(r.route).toBe("local")
    expect(r.text).toBe("fix(core): local answer")
    const row = db().query("SELECT route, intent, route_model, confidence FROM calls WHERE id = ?").get(r.callID!) as Record<string, unknown>
    expect(row).toMatchObject({ route: "local", intent: "commit-message", route_model: "commit-message-v9" })
  })

  test("unsure local model falls back to the frontier", async () => {
    logprob = -1.5
    const r = await route("commit-message", { user: "diff" }, frontier)
    expect(r.route).toBe("local-fallback")
    expect(r.text).toBe("fix(core): frontier answer")
  })

  test("a confident but malformed local answer goes to the frontier", async () => {
    logprob = -0.01
    reply = "Here is the commit message: fix it."
    const r = await route("commit-message", { user: "diff" }, frontier)
    expect(r.route).toBe("local-fallback")
    expect(r.reason).toContain("format")
    reply = "fix(core): local answer"
  })

  test("asks without a promoted model go to the frontier", async () => {
    const r = await route("pick-tests", { user: "diff" }, frontier)
    expect(r.route).toBe("frontier")
  })
})
