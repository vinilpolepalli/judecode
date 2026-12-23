// Extra frontier rows for a built model's report, beside the gate (they never change its decision):
//   few-shot: the frontier also sees 5 commit messages from the training split as style examples
//   other model: another frontier model on the same zero-shot prompt
// Usage: bun scripts/compare.ts <model-name> fewshot|zeroshot <frontier-model> [limit]
import fs from "node:fs"
import path from "node:path"
import { readJsonl, scoreFrontier, summary, pair, bootstrap, type Scored } from "../src/gate.ts"
import * as Registry from "../src/registry.ts"

const [name, mode, model, limit] = process.argv.slice(2)
const entry = Registry.read().models[name!]!
const scores = path.join(path.dirname(entry.adapter), "scores")
let cases = path.join(entry.dataset, "sealed", "holdout.jsonl")
if (mode === "fewshot") {
  const train = readJsonl<{ messages: { role: string; content: string }[] }>(path.join(entry.dataset, "data", "train.jsonl"))
  const examples = train.slice(0, 5).map((r) => `- ${r.messages.at(-1)!.content.split("\n")[0]}`).join("\n")
  const out = path.join(scores, "holdout-fewshot-cases.jsonl")
  const rows = readJsonl<{ id: string; messages: { role: string; content: string }[]; reference: string }>(cases).map((c) => ({
    ...c,
    messages: c.messages.map((m) => (m.role === "user" ? { ...m, content: `Recent commit messages in this repository, for style:\n${examples}\n\nDiff:\n${m.content}` } : m)),
  }))
  fs.writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
  cases = out
}
const file = path.join(scores, `frontier-holdout-${mode}-${model}.jsonl`)
const frontier = await scoreFrontier({ cases, out: file, model, limit: limit ? Number(limit) : 0, what: `compare:${name}:${mode}` })
const local = readJsonl<Scored>(path.join(scores, "local-holdout.jsonl"))
const ci = bootstrap(pair(local, frontier).map(([l, f]) => l.rouge_l - f.rouge_l))
console.log(JSON.stringify({ mode, model, frontier: summary(frontier), localOnSame: summary(pair(local, frontier).map(([l]) => l)), deltaRougeL: ci }))
