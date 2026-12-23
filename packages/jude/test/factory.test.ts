import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// The gate's bookkeeping on synthetic scores: no model runs and no API calls.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-factory-"))
process.env.JUDE_CODE_HOME = home

const { preregister, evaluate } = await import("../src/factory.ts")
const Registry = await import("../src/registry.ts")
const { RULE } = await import("../src/gate.ts")

afterAll(() => fs.rmSync(home, { recursive: true, force: true }))

const jsonl = (file: string, rows: unknown[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
}

function fixture(name: string) {
  const dir = path.join(home, "models", name)
  const dataset = path.join(dir, "dataset")
  const adapter = path.join(dir, "adapter")
  const ids = Array.from({ length: 60 }, (_, i) => `r:${String(i).padStart(3, "0")}`)
  const holdout = path.join(dataset, "sealed", "holdout.jsonl")
  jsonl(holdout, ids.map((id) => ({ id, messages: [{ role: "system", content: "s" }, { role: "user", content: ` src/a.ts | 2 +-\n\ndiff ${id}` }], reference: `fix: case ${id}` })))
  fs.writeFileSync(path.join(dataset, "sealed", "MANIFEST.json"), JSON.stringify({ sha256: "abc", n: ids.length }))
  const stats = { label_source: "kept", train: 10, valid: 5, holdout: ids.length, holdout_sha256: "abc" }
  fs.writeFileSync(path.join(dataset, "stats.json"), JSON.stringify(stats))
  fs.mkdirSync(adapter, { recursive: true })
  fs.writeFileSync(path.join(adapter, "train-summary.json"), "{}")
  fs.writeFileSync(path.join(adapter, "adapters.safetensors"), "x")
  return { dir, dataset, adapter, ids, stats }
}

const scored = (ids: string[], text: (id: string) => string, rouge: number, confidence = 0.5) =>
  ids.map((id) => ({ id, prediction: text(id), reference: `fix: case ${id}`, rouge_l: rouge, format_ok: true, confidence, latency_ms: 100 }))

describe("pre-registration and the v2 gate", () => {
  test("the rule is written before scoring, never rewritten, and the report gets results and side-by-side examples", () => {
    const f = fixture("commit-message-v7")
    const first = preregister("commit-message-v7", f.dir, f.dataset, f.stats, "claude-haiku-5-5")
    expect(first.rule).toEqual(RULE)
    expect(fs.readFileSync(path.join(f.dir, "REPORT.md"), "utf8")).toContain("## Pre-registered gate")
    // A second call keeps the original record.
    expect(preregister("commit-message-v7", f.dir, f.dataset, f.stats, "claude-haiku-5-5").written).toBe(first.written)

    const scores = path.join(f.dir, "scores")
    jsonl(path.join(scores, "local-holdout.jsonl"), scored(f.ids, (id) => `fix: case ${id}`, 0.5))
    jsonl(path.join(scores, "base-holdout.jsonl"), scored(f.ids, () => "update", 0.1))
    jsonl(path.join(scores, "local-valid.jsonl"), scored(f.ids.slice(0, 20), () => "fix: thing", 0.5))
    jsonl(path.join(scores, "frontier-valid-claude-haiku-5-5.jsonl"), scored(f.ids.slice(0, 20), () => "Fix the thing", 0.4))
    jsonl(path.join(scores, "frontier-holdout-claude-haiku-5-5.jsonl"), scored(f.ids, () => "Fix the thing", 0.3))
    // ROUGE-L wins clearly, but the frontier wins every meaning vote: the v2 rule rejects.
    jsonl(path.join(scores, "meaning-holdout-claude-haiku-5-5.jsonl"), f.ids.slice(0, 50).map((id) => ({ id, score: 0, votes: ["2", "1"] })))
    jsonl(path.join(scores, "meaning-valid-claude-haiku-5-5.jsonl"), f.ids.slice(0, 20).map((id) => ({ id, score: 0.5, votes: ["tie", "tie"] })))

    const gate = evaluate("commit-message-v7", { ask: "commit-message", version: 7, dir: f.dir, dataset: f.dataset, adapter: f.adapter, stats: f.stats, frontierModel: "claude-haiku-5-5", base: "b" })
    expect(gate.decision!.delta.mean).toBeCloseTo(0.2)
    expect(gate.decision!.promote).toBe(false)
    expect(gate.decision!.reasons.join(" ")).toContain("meaning")
    expect(Registry.read().models["commit-message-v7"]!.status).toBe("rejected")
    const report = fs.readFileSync(path.join(f.dir, "REPORT.md"), "utf8")
    expect(report.indexOf("## Pre-registered gate")).toBeLessThan(report.indexOf("## Results"))
    expect(report).toContain("REJECT")
    expect(report.match(/^### \d+\./gm)).toHaveLength(10)
  })

  test("a model scored before pre-registration existed keeps its old rule", () => {
    const f = fixture("commit-message-v6")
    jsonl(path.join(f.dir, "scores", "local-holdout.jsonl"), scored(f.ids, () => "x", 0.5))
    expect(preregister("commit-message-v6", f.dir, f.dataset, f.stats, "claude-haiku-5-5")).toBeUndefined()
    expect(fs.existsSync(path.join(f.dir, "preregistration.json"))).toBe(false)
  })
})
