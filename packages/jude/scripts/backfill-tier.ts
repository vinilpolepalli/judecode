/**
 * Backfill task_tier and escalate records for proof sessions that ran before those types existed (v0.2 iteration 1).
 * Each such session ran its whole task on one model, so its task_tier record is that model, forced (chooser "rule");
 * its escalate record is the same stopping point its is_done record captured, asked as "should a stronger model take
 * over", with the agent's own choice "no". The task key is the task id from the harness's results file.
 *
 *   JUDE_CODE_HOME=... bun scripts/backfill-tier.ts results.jsonl [more.jsonl ...]
 */
import fs from "node:fs"
import * as Policy from "../src/decisions/policy.ts"
import * as Store from "../src/decisions/store.ts"

const tiers = Policy.config().tiers.anthropic!
let n = 0
for (const file of process.argv.slice(2)) {
  for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line) as { task: string; session?: string }
    if (!r.session || Store.list({ session: r.session, type: "task_tier" }).length) continue
    const model = (Store.table().query("SELECT model FROM calls WHERE session = ? AND kind = 'primary' LIMIT 1").get(r.session) as { model: string } | null)?.model
    if (!model || !tiers.includes(model)) continue
    const first = Store.list({ session: r.session }).at(0)
    const task = first?.state.task ?? ""
    Store.emit({ type: "task_tier", session: r.session, ts: first?.ts, step: 1, kind: "choice", state: { task, step: 0, facts: { default: model } }, options: tiers, choice: model, chooser: "rule", meta: { taskKey: r.task, default: model, ran: model, forced: true, backfilled: true }, tag: "rule: backfilled (ran on one model)" })
    const done = Store.list({ session: r.session, type: "is_done" }).at(-1)
    const i = tiers.indexOf(model)
    if (done && tiers[i + 1])
      Store.emit({ type: "escalate", session: r.session, ts: done.ts, step: done.step ?? undefined, kind: "yesno", state: { ...done.state, facts: { ...done.state.facts, tier: i === 0 ? "cheap" : "default", checkpoint: "stopped", escalations: 0 } }, options: ["yes", "no"], choice: "no", chooser: "rule", meta: { taskKey: r.task, tier: model, next: tiers[i + 1], checkpoint: "stopped", backfilled: true }, tag: "rule: backfilled from is_done" })
    n++
  }
}
console.log(`backfilled ${n} sessions`)
