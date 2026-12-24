import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { ensure } from "../home.ts"
import * as Policy from "./policy.ts"
import { render, targets } from "./question.ts"
import * as Store from "./store.ts"
import * as Learned from "../chats/set.ts"
import { spec, type DecisionRecord, type DecisionState } from "./types.ts"

/**
 * Datasets for the one multi-task decision model. Labelled records are split by session with a stable hash, so a
 * session's records never straddle splits and a session sealed into the holdout stays there in every later cycle.
 * Per type, a dataset is built once it has `minRecords` labelled records (config.json `minRecords`, else the type's
 * spec). Training files hold every eligible type together (mlx-lm completions format), except the types trained as
 * heads, which get a file each under `heads/`; validation and the sealed holdout are kept per type for calibration and
 * the gate. Only `data/` and `heads/` are ever passed to a trainer.
 */

export type Split = "train" | "valid" | "holdout"

export function split(session: string, config = Policy.config()): Split {
  const x = parseInt(createHash("sha256").update(`jude-split:${session}`).digest("hex").slice(0, 8), 16) / 0x1_0000_0000
  if (x < config.holdoutShare) return "holdout"
  if (x < config.holdoutShare + config.validShare) return "valid"
  return "train"
}

export interface Example {
  readonly id: string
  readonly type: string
  readonly kind: string
  readonly session: string
  readonly prompt: string
  readonly answers: string[]
  readonly options: string[]
  /** Answer tokens that are right. */
  readonly targets: string[]
  /** What the agent itself chose (its answer token), for the "agent decides" comparison. */
  readonly agent?: string
  /** The split key: the task (meta.taskKey) when known, so runs of one task never straddle splits; else the session. */
  readonly group: string
  /** task_tier: what each tier measurably did on this task; escalate: the session's tier and the tier above it. */
  readonly outcomes?: Record<string, { resolved: number; usd: number; runs: number }>
  readonly tier?: string
  readonly next?: string
  readonly taskKey?: string
  /** model_tier: the step's measured frontier cost and the cheap tier's measured cost for the same step (its probe). */
  readonly stepUsd?: number
  readonly probeUsd?: number
  readonly step?: number
  /** Types trained as heads read the state itself, not its rendering. */
  readonly state?: DecisionState
  /** escalate: what the session had cost when this was asked. */
  readonly spentUsd?: number
  /** Set by an importer that splits by session and time (judecode learn); "late" records belong to no split. */
  readonly split?: Split | "late"
}

export function example(r: DecisionRecord, callCost?: (id: string) => number | undefined): Example | undefined {
  if (!r.session) return undefined
  // task_tier with no tier that solved the task: no right answer to learn, but the gate still replays it.
  const t = r.type === "task_tier" && r.label === null && r.meta.outcomes ? ["-"] : targets(r)
  if (!t.length) return undefined
  const q = render(r)
  const agentChoice = r.chooser === "jude" ? r.agent_choice : r.choice
  const first = Array.isArray(agentChoice) ? agentChoice[0] : agentChoice
  const i = first === null || first === undefined ? -1 : q.options.indexOf(String(first))
  const meta = r.meta as { taskKey?: string; outcomes?: Example["outcomes"]; tier?: string; next?: string; default?: string; split?: Example["split"] }
  return {
    id: r.id,
    type: r.type,
    kind: r.kind,
    session: r.session,
    prompt: q.prompt,
    answers: q.answers,
    options: q.options,
    targets: t,
    agent: i >= 0 ? q.answers[i] : undefined,
    group: meta.taskKey ?? r.session,
    ...(meta.outcomes ? { outcomes: meta.outcomes } : {}),
    ...(meta.tier ? { tier: meta.tier } : meta.default ? { tier: meta.default } : {}),
    ...(meta.next ? { next: meta.next } : {}),
    ...(meta.taskKey ? { taskKey: meta.taskKey } : {}),
    ...(meta.split ? { split: meta.split } : {}),
    ...(r.type === "model_tier" && r.call_id && callCost?.(r.call_id) !== undefined ? { stepUsd: callCost(r.call_id) } : {}),
    ...(typeof (r.meta as { probeUsd?: unknown }).probeUsd === "number" ? { probeUsd: (r.meta as { probeUsd: number }).probeUsd } : {}),
    ...(r.step !== null ? { step: r.step } : {}),
    ...(spec(r.type).head ? { state: r.state } : {}),
    ...(typeof (r.meta as { spentUsd?: unknown }).spentUsd === "number" ? { spentUsd: (r.meta as { spentUsd: number }).spentUsd } : {}),
  }
}

export interface Built {
  readonly dir: string
  readonly types: Record<string, { labelled: number; min: number; eligible: boolean; train: number; valid: number; holdout: number }>
  readonly holdoutSha: string
  readonly trainExamples: number
}

/** In parts, because the text of a long history in one piece takes several times its size in memory. */
function jsonl(file: string, rows: unknown[]) {
  fs.writeFileSync(file, "")
  for (let i = 0; i < rows.length; i += 500) fs.appendFileSync(file, rows.slice(i, i + 500).map((r) => JSON.stringify(r) + "\n").join(""))
}

/**
 * What there is to learn from: the agent's own log, and what `judecode learn` made of past sessions. That stays in a file
 * of its own and is read there, so learning writes nothing into the log that the agent is writing to. (Earlier versions
 * copied it into the log. Those copies are left out.)
 */
const learned = (file?: string) => (file === undefined && fs.existsSync(Learned.file()) ? Learned.file() : undefined)

function labelled(type: string, options: { file?: string; newest?: number }) {
  const chats = learned(options.file)
  const own = Store.list({ type, labelled: true, own: Boolean(chats), newest: options.newest }, options.file)
  if (!chats) return own
  const all = [...own, ...Store.list({ type, labelled: true, newest: options.newest }, chats)].sort((a, b) => a.ts - b.ts)
  return options.newest ? all.slice(-options.newest) : all
}

/** Per type: records, labelled records, Jude-decided records, shadow checks. */
export function counts(file?: string) {
  const chats = learned(file)
  const own = Store.counts(file, { own: Boolean(chats) })
  if (!chats) return own
  const by = new Map(own.map((c) => [c.type, c]))
  for (const c of Store.counts(chats)) {
    const o = by.get(c.type)
    by.set(c.type, o ? { type: c.type, records: o.records + c.records, labelled: o.labelled + c.labelled, jude: o.jude + c.jude, shadows: o.shadows + c.shadows } : c)
  }
  return [...by.values()].sort((a, b) => a.type.localeCompare(b.type))
}

/** Repeat the rarer answer of a yes/no type so the split is at most 3:1 (training only). */
function balance(rows: Example[]) {
  const by = Map.groupBy(rows, (r) => r.targets[0]!)
  if (by.size !== 2) return rows
  const [a, b] = [...by.values()].sort((x, y) => y.length - x.length) as [Example[], Example[]]
  const out = [...a, ...b]
  for (let i = 0; b.length && out.length - a.length < Math.ceil(a.length / 3) && i < a.length; i++) out.push(b[i % b.length]!)
  return out
}

/** `newest`: only the types trained as heads, and of each only this many of its latest records. */
export function build(dir: string, options: { file?: string; config?: Policy.Config; newest?: number } = {}): Built {
  const config = options.config ?? Policy.config()
  const costs = new Map((Store.table(options.file).query("SELECT id, cost_usd FROM calls WHERE kind = 'primary' AND cost_usd IS NOT NULL").all() as { id: string; cost_usd: number }[]).map((c) => [c.id, c.cost_usd]))
  const load = (type: string) => {
    const records = labelled(type, options)
    if (type === "task_tier") records.push(...Store.list({ type }, options.file).filter((r) => r.label === null && r.meta.outcomes))
    const examples = records.flatMap((r) => example(r, (id) => costs.get(id)) ?? [])
    // One task_tier example per task (its runs on several tiers share one question and one label).
    const seen = new Set<string>()
    return type === "task_tier" ? examples.filter((e) => !seen.has(e.group) && seen.add(e.group)) : examples
  }
  ensure(path.join(dir, "data"))
  ensure(path.join(dir, "heads"))
  ensure(path.join(dir, "valid"))
  ensure(path.join(dir, "sealed"))
  const types: Built["types"] = {}
  const train: { prompt: string; completion: string }[] = []
  const valid: { prompt: string; completion: string }[] = []
  const holdout: Example[] = []
  const kinds = counts(options.file).map((c) => c.type).filter((type) => !options.newest || spec(type).head)
  for (const type of kinds.sort((a, b) => a.localeCompare(b))) {
    const rows = load(type)
    if (!rows.length) continue
    const min = config.minRecords[type] ?? spec(type).minRecords
    const parts = { train: [] as Example[], valid: [] as Example[], holdout: [] as Example[] }
    for (const e of rows) {
      const to = e.split ?? split(e.group, config)
      if (to !== "late") parts[to].push(e)
    }
    const eligible = rows.length >= min && parts.train.length > 0 && parts.valid.length > 0
    types[type] = { labelled: rows.length, min, eligible, train: parts.train.length, valid: parts.valid.length, holdout: parts.holdout.length }
    if (!eligible) continue
    if (spec(type).head) jsonl(path.join(dir, "heads", `${type}.jsonl`), parts.train)
    else {
      const trainRows = rows[0]!.kind === "yesno" ? balance(parts.train) : parts.train
      for (const e of trainRows) for (const t of e.targets.slice(0, 3)) if (t !== "-") train.push({ prompt: e.prompt, completion: t })
      for (const e of parts.valid) if (e.targets[0] !== "-") valid.push({ prompt: e.prompt, completion: e.targets[0]! })
    }
    jsonl(path.join(dir, "valid", `${type}.jsonl`), parts.valid)
    holdout.push(...parts.holdout)
  }
  // Shuffle training rows with a fixed seed so types interleave.
  let seed = 7
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32)
  for (let i = train.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[train[i], train[j]] = [train[j]!, train[i]!]
  }
  jsonl(path.join(dir, "data", "train.jsonl"), train)
  jsonl(path.join(dir, "data", "valid.jsonl"), valid.length ? valid : train.slice(0, 1))
  const sealed = path.join(dir, "sealed", "holdout.jsonl")
  jsonl(sealed, holdout)
  const holdoutSha = createHash("sha256").update(fs.readFileSync(sealed)).digest("hex")
  fs.writeFileSync(
    path.join(dir, "sealed", "MANIFEST.json"),
    JSON.stringify({ sha256: holdoutSha, n: holdout.length, types: Object.fromEntries(Object.entries(types).filter(([, t]) => t.eligible).map(([k, t]) => [k, t.holdout])), written: new Date().toISOString() }, null, 2) + "\n",
  )
  const result = { dir, types, holdoutSha, trainExamples: train.length }
  fs.writeFileSync(path.join(dir, "stats.json"), JSON.stringify(result, null, 2) + "\n")
  return result
}
