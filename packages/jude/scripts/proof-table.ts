/**
 * The enabled-vs-disabled table for a held-out batch: per arm, tasks solved, frontier calls, tokens, dollars and wall
 * time per task; and paired differences (on - off) over the tasks both arms ran, with 95% bootstrap intervals.
 *
 *   bun scripts/proof-table.ts --off off.jsonl --on on.jsonl
 */
import fs from "node:fs"
import { parseArgs } from "node:util"
import { bootstrap } from "../src/gate.ts"

const { values } = parseArgs({ options: { off: { type: "string" }, on: { type: "string" } } })
type Row = { task: string; resolved: boolean; frontierCalls: number; cheapCalls: number; probeCalls: number; steps: number; tokensIn: number; tokensOut: number; costUsd: number; agentCostUsd: number; wallS: number; tierJude: number; isDoneNudges: number }
const read = (f: string) => new Map(fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row).map((r) => [r.task, r]))
const off = read(values.off!)
const on = read(values.on!)
const tasks = [...off.keys()].filter((t) => on.has(t)).sort()
const metrics: [string, (r: Row) => number, number][] = [
  ["solved", (r) => (r.resolved ? 1 : 0), 3],
  ["frontier calls", (r) => r.frontierCalls, 2],
  ["cheap-tier calls", (r) => r.cheapCalls, 2],
  ["probe calls (shadow)", (r) => r.probeCalls, 2],
  ["tokens in", (r) => r.tokensIn, 0],
  ["tokens out", (r) => r.tokensOut, 0],
  ["$ per task (all calls)", (r) => r.costUsd, 5],
  ["wall s per task", (r) => r.wallS, 1],
]
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)
console.log(`${tasks.length} held-out tasks run in both arms\n`)
console.log(`| metric (mean per task) | decisions off | decisions on | on - off [95% CI] |`)
console.log(`| --- | --- | --- | --- |`)
for (const [name, f, d] of metrics) {
  const a = tasks.map((t) => f(off.get(t)!))
  const b = tasks.map((t) => f(on.get(t)!))
  const ci = bootstrap(tasks.map((_, i) => b[i]! - a[i]!))
  console.log(`| ${name} | ${mean(a).toFixed(d)} | ${mean(b).toFixed(d)} | ${ci.mean.toFixed(d)} [${ci.low.toFixed(d)}, ${ci.high.toFixed(d)}] |`)
}
const total = (m: Map<string, Row>, f: (r: Row) => number) => tasks.reduce((s, t) => s + f(m.get(t)!), 0)
console.log(`\nsolved: off ${total(off, (r) => (r.resolved ? 1 : 0))}/${tasks.length}, on ${total(on, (r) => (r.resolved ? 1 : 0))}/${tasks.length}`)
console.log(`total $: off ${total(off, (r) => r.costUsd).toFixed(4)}, on ${total(on, (r) => r.costUsd).toFixed(4)}`)
console.log(`steps Jude ran on the cheap tier: ${total(on, (r) => r.tierJude)}; is_done verify nudges: ${total(on, (r) => r.isDoneNudges)}`)
