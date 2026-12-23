import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Everything under a throwaway JUDE_CODE_HOME, with no Python and no decision server.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-heads-"))
process.env.JUDE_CODE_HOME = home
process.env.JUDE_DECIDE_AUTOSTART = "off"
delete process.env.JUDE_DECISIONS

const Heads = await import("../src/decisions/heads.ts")
const Gate = await import("../src/decisions/gate.ts")
const Policy = await import("../src/decisions/policy.ts")
const Router = await import("../src/decisions/router.ts")
const Store = await import("../src/decisions/store.ts")
const Daemon = await import("../src/decisions/daemon.ts")
const { main } = await import("../src/decisions/cli.ts")

afterAll(() => fs.rmSync(home, { recursive: true, force: true }))

let seed = 3
const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32)
const rows = (n: number, make: (i: number) => { yes: boolean; facts?: Record<string, number | string | boolean>; said?: string }) =>
  Array.from({ length: n }, (_, i) => {
    const r = make(i)
    return { id: `r${i}`, group: `g${i}`, yes: r.yes, state: { task: "t", step: 3, facts: r.facts ?? {}, said: r.said } }
  })

describe("heads", () => {
  test("the regression reaches the minimum of its own loss", () => {
    const x = Array.from({ length: 200 }, () => [random() * 2 - 1, random() * 2 - 1])
    const yes = x.map(([a, b]) => a! - 0.5 * b! + random() - 0.5 > 0)
    const w = Heads.regression(x.map((v) => ({ at: Uint32Array.from([0, 1]), value: Float64Array.from(v) })), yes, 2, 0.5)
    const loss = (p: number[]) => x.reduce((sum, [a, b], i) => sum + Math.log1p(Math.exp((yes[i] ? -1 : 1) * (p[0]! * a! + p[1]! * b! + p[2]!))), (p[0]! ** 2 + p[1]! ** 2) / 2 / 0.5)
    const at = loss([...w])
    for (const j of [0, 1, 2]) for (const by of [-0.01, 0.01]) expect(loss([...w].map((v, k) => (k === j ? v + by : v)))).toBeGreaterThan(at)
  })

  test("what a head reads is the least that works: facts, words, or nothing but the base rate", () => {
    const failed = Heads.train("is_done", rows(120, (i) => ({ yes: i % 2 === 0, facts: { failed_checks: i % 2 ? 3 + (i % 5) : 0, tools: i % 7 }, said: "finished the change" })))
    expect(failed.inputs).toBe("facts")
    expect(Heads.answer("is_done", failed, { step: 3, facts: { failed_checks: 0, tools: 3 } })).toBeGreaterThan(0.8)
    expect(Heads.answer("is_done", failed, { step: 3, facts: { failed_checks: 4, tools: 3 } })).toBeLessThan(0.2)
    const said = Heads.train("is_done", rows(120, (i) => ({ yes: i % 2 === 0, facts: { tools: i % 7 }, said: i % 2 ? "could not reproduce it" : "all fixed now" })))
    expect(said.inputs).toBe("words")
    const noise = Heads.train("is_done", rows(120, (i) => ({ yes: i % 4 !== 0, facts: { tools: Math.floor(random() * 9) }, said: random() > 0.5 ? "done" : "ok" })))
    expect(noise.inputs).toBe("rule")
    expect(Heads.answer("is_done", noise, { step: 9, facts: { tools: 1 } })).toBeCloseTo(0.75, 1)
  })

  test("a session's records stay in one fold: what only repeats inside sessions is not learned", () => {
    const head = Heads.train("stop_now", Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, group: `s${i % 10}`, yes: i % 10 < 5, state: { step: 2, said: `session ${"abcdefghij"[i % 10]!.repeat(4)}` } })))
    expect(head.inputs).toBe("rule")
  })
})

describe("the gate for types that act once per session", () => {
  test("only the first record over the threshold counts", () => {
    const ex = (session: number, step: number, right: "yes" | "no") => ({ id: `${session}.${step}`, type: "stop_now", kind: "yesno", session: `s${session}`, group: `s${session}`, prompt: "", answers: ["yes", "no"], options: ["yes", "no"], targets: [right], agent: "no", step })
    // Every session: the first ask is too early, the second is right. Record by record that is half right.
    const cases = Array.from({ length: 40 }, (_, s) => [ex(s, 2, "no"), ex(s, 5, "yes")]).flat()
    const eager = cases.map((e) => ({ id: e.id, probs: [0.9, 0.1] }))
    const keen = Gate.evaluate("stop_now", cases, eager, { temperature: 1, threshold: 0.8, validN: 0, validCoverage: 0, validAccuracy: 0, ece: 0 })
    expect(keen).toMatchObject({ n: 40, covered: 40, accuracy: 0, pass: false })
    const patient = cases.map((e) => ({ id: e.id, probs: e.step === 5 ? [0.9, 0.1] : [0.4, 0.6] }))
    const cal = Gate.calibrate("stop_now", cases, patient)
    expect(cal.validCoverage).toBe(1)
    expect(Gate.evaluate("stop_now", cases, patient, cal)).toMatchObject({ n: 40, covered: 40, accuracy: 1, pass: true })
  })

  test("replay: a handover during the run costs what was spent by then", () => {
    const task = { key: "a", base: "s", tiers: ["h", "s"], outcomes: { h: { resolved: 0, usd: 0.01, runs: 1 }, s: { resolved: 1, usd: 0.08, runs: 1 } }, tierProbs: [0.9, 0.1] }
    const asks = { h: [{ probs: [0.2, 0.8], usd: 0.002 }, { probs: [0.9, 0.1], usd: 0.004 }] }
    const opts = { tier: { temperature: 1, threshold: 0.5 }, esc: { temperature: 1, threshold: 0.7 } }
    expect(Gate.replay([{ ...task, asks }], opts)).toMatchObject({ escalated: 1, resolved: 1 })
    expect(Gate.replay([{ ...task, asks }], opts).usd).toBeCloseTo(0.084)
    expect(Gate.replay([{ ...task, esc: { h: [0.9, 0.1] } }], opts).usd).toBeCloseTo(0.09)
  })
})

describe("judecode decisions train", () => {
  const record = (session: number, right: boolean) =>
    Store.emit({ type: "stop_now", session: `c${session}`, step: 4, kind: "yesno", state: { task: `task ${session}`, step: 4, facts: { failed_checks: right ? 0 : 2, tools: 4 + (session % 3) } }, options: ["yes", "no"], choice: "no", chooser: "agent", label: right ? "yes" : "no", labelSource: "test" })

  test("trains here, gates on held-out sessions, switches on what passes, and then answers with no server", async () => {
    process.env.JUDE_PYTHON = "/nonexistent"
    process.env.JUDE_DECIDE_URL = "http://127.0.0.1:9"
    for (let i = 0; i < 400; i++) record(i, i % 5 !== 0)
    expect(await main("decisions", ["train"])).toBe(0)
    const policy = Policy.read()
    expect(policy.types.stop_now).toMatchObject({ enabled: true, gate: { accuracy: 1 } })
    expect(Heads.read(policy.champion!.heads)!.types.stop_now!.inputs).toBe("facts")
    expect(fs.statSync(policy.champion!.heads!).mode & 0o077).toBe(0)
    expect(Router.needsServer()).toBe(false)
    const ask = (failed: number) => Router.decide({ type: "stop_now", kind: "yesno", state: { task: "new", step: 4, facts: { failed_checks: failed, tools: 5 } }, options: ["yes", "no"], session: `live${failed}` })
    const yes = await ask(0)
    expect(yes).toMatchObject({ choice: "yes", chooser: "jude" })
    expect(yes.proposal!.model).toBe(`${policy.champion!.name} (facts)`)
    expect(yes.proposal!.latencyMs).toBeLessThan(20)
    expect((await ask(2)).choice).toBeUndefined()
  })

  test("a type with nothing to learn is left off, with the reason", async () => {
    for (let i = 0; i < 200; i++)
      Store.emit({ type: "is_done", session: `d${i}`, step: 4, kind: "yesno", state: { step: 4, facts: { tools: 5 } }, options: ["yes", "no"], choice: "yes", chooser: "agent", label: i % 3 ? "yes" : "no", labelSource: "test" })
    await main("decisions", ["train"])
    expect(Policy.read().types.stop_now!.enabled).toBe(true)
    expect(Policy.read().types.is_done).toMatchObject({ enabled: false })
    expect(Policy.read().types.is_done!.reason).toContain("gate:")
  })
})
