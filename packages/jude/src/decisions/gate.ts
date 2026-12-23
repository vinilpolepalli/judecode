import fs from "node:fs"
import path from "node:path"
import { bootstrap, readJsonl } from "../gate.ts"
import type { Example } from "./dataset.ts"
import { calibrated } from "./router.ts"
import { spec } from "./types.ts"

/**
 * The per-type gate for the decision model. Everything here reads scores already on disk, so it is cheap and can be
 * recomputed. The rule is written into the cycle's preregistration.json before the sealed holdout is scored, and the
 * constants below are fixed in code; calibration (temperature, threshold) uses validation records only.
 */

export const MIN_COVERED = 10
export const VALID_MIN_COVERED = 5
export const VALID_MARGIN = 0.1
export const AGENT_SLACK = 0.05
export const CHAMPION_SLACK = 0.02
const EVEN = 0.5
const TEMPERATURES = [0.3, 0.5, 0.75, 1, 1.5, 2, 3]

export const RULE = [
  `Calibration (validation only): per type, the temperature in {${TEMPERATURES.join(", ")}} with the lowest negative log-likelihood of the right answer, then the lowest threshold t on the acting answer's probability (cut only between distinct probabilities) whose covered validation records (p >= t, at least ${VALID_MIN_COVERED}) have accuracy >= the type's floor + ${VALID_MARGIN}. For yes/no types t is never below ${EVEN}: Jude does not act on an answer it thinks is wrong, however good the average. No such t: the type never acts.`,
  `Acting answer: for yes/no types the answer that changes what the agent does (model_tier "yes" = run on the cheap tier; is_done "no" = verify before stopping); for choice and rank types the top answer. A covered record is right when the acting answer is among its outcome labels.`,
  `ON, per type, on the sealed holdout: (1) at least ${MIN_COVERED} covered records; (2) the Wilson 95% lower bound of covered accuracy >= the type's floor (model_tier 0.75, is_done 0.5, next_tool and retry_or_replan 0.7, rank types 0.6, others 0.75); (3) against "agent decides": on the same covered records, accuracy >= the agent's own accuracy - ${AGENT_SLACK}; (4) cost does not rise, cache-aware: for model_tier, the routed cost of the holdout sessions (measured step and probe costs, with the frontier's cache write moved to its first uncovered step) is below their frontier-only cost.`,
  `Types that act once per session (stop_now ends the turn, escalate hands the session over): only the first record per session that clears the threshold counts as covered, in calibration and on the holdout, and coverage is over sessions.`,
  `Against the champion: the challenger replaces it only if, for every type ON under the champion, the challenger passes (1)-(4) and its expected right acts per holdout record (coverage x accuracy) are >= the champion's - ${CHAMPION_SLACK}; and at least one type passes (1)-(4). After promotion a type is ON iff it passes under the new champion.`,
]

export interface ScoredRow {
  readonly id: string
  readonly probs: number[]
}

export const wilsonLow = (k: number, n: number, z = 1.96) => {
  if (n === 0) return 0
  const p = k / n
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)
}

function actIndex(type: string, e: Example, probs: number[]) {
  const s = spec(type)
  if (s.act) return e.options.indexOf(s.act)
  return probs.indexOf(Math.max(...probs))
}

interface Act {
  readonly session: string
  readonly step: number
  readonly p: number
}

/** What a threshold makes Jude act on: every record at or above it, or for a `once` type the first of each session. */
function acting<T extends Act>(type: string, rows: ReadonlyArray<T>, threshold: number) {
  const over = rows.filter((r) => r.p >= threshold)
  if (!spec(type).once) return over
  const first = new Map<string, T>()
  for (const r of over) {
    const earlier = first.get(r.session)
    if (!earlier || r.step < earlier.step) first.set(r.session, r)
  }
  return [...first.values()]
}

/** What coverage is a share of. */
const askedOf = (type: string, rows: ReadonlyArray<Act>) => (spec(type).once ? new Set(rows.map((r) => r.session)).size : rows.length)

function nll(rows: { e: Example; probs: number[] }[], t: number) {
  return rows.reduce((sum, { e, probs }) => {
    const p = calibrated(probs, t)
    return sum - Math.log(Math.max(1e-9, p[e.answers.indexOf(e.targets[0]!)] ?? 1e-9))
  }, 0)
}

/** Expected calibration error of the top answer, 10 bins. */
export function ece(rows: { e: Example; probs: number[] }[]) {
  const bins = Array.from({ length: 10 }, () => ({ n: 0, conf: 0, right: 0 }))
  for (const { e, probs } of rows) {
    const top = Math.max(...probs)
    const b = bins[Math.min(9, Math.floor(top * 10))]!
    b.n++
    b.conf += top
    b.right += e.targets.includes(e.answers[probs.indexOf(top)]!) ? 1 : 0
  }
  return bins.reduce((s, b) => s + (b.n ? Math.abs(b.conf / b.n - b.right / b.n) * b.n : 0), 0) / Math.max(1, rows.length)
}

export interface Calibration {
  readonly temperature: number
  readonly threshold: number
  readonly validN: number
  readonly validCoverage: number
  readonly validAccuracy: number
  readonly ece: number
}

export function calibrate(type: string, examples: Example[], scores: ScoredRow[]): Calibration {
  const byID = new Map(scores.map((s) => [s.id, s.probs]))
  const rows = examples.flatMap((e) => (byID.has(e.id) ? [{ e, probs: byID.get(e.id)! }] : []))
  const temperature = TEMPERATURES.reduce((best, t) => (nll(rows, t) < nll(rows, best) ? t : best), 1)
  const floor = spec(type).floor
  const acts = rows
    .map(({ e, probs }) => {
      const p = calibrated(probs, temperature)
      const i = actIndex(type, e, p)
      return { session: e.session, step: e.step ?? 0, p: p[i] ?? 0, right: e.targets.includes(e.answers[i]!) }
    })
  const asked = askedOf(type, acts)
  let threshold = 1.01
  let coverage = 0
  let accuracy = 0
  // Only cut between distinct probabilities: a threshold covers every record that ties with it.
  for (const p of [...new Set(acts.map((a) => a.p))].sort((a, b) => b - a)) {
    if (spec(type).act && p < EVEN) break
    const covered = acting(type, acts, p)
    if (covered.length < VALID_MIN_COVERED) continue
    const acc = covered.filter((a) => a.right).length / covered.length
    if (acc >= floor + VALID_MARGIN) {
      threshold = p
      coverage = covered.length / asked
      accuracy = acc
    }
  }
  return { temperature, threshold, validN: rows.length, validCoverage: coverage, validAccuracy: accuracy, ece: ece(rows.map(({ e, probs }) => ({ e, probs: calibrated(probs, temperature) }))) }
}

export interface TypeResult {
  readonly n: number
  readonly covered: number
  readonly coverage: number
  readonly accuracy: number
  readonly wilsonLow: number
  readonly agentAccuracy: number | null
  readonly expectedRight: number
  readonly pass: boolean
  readonly reasons: string[]
}

export function evaluate(type: string, examples: Example[], scores: ScoredRow[], cal: Calibration, prices?: { cheap?: number; frontier?: number }): TypeResult {
  const byID = new Map(scores.map((s) => [s.id, s.probs]))
  const s = spec(type)
  const rows = examples.flatMap((e) => (byID.has(e.id) ? [{ e, probs: calibrated(byID.get(e.id)!, cal.temperature) }] : []))
  const acts = rows.map(({ e, probs }) => {
    const i = actIndex(type, e, probs)
    return { e, session: e.session, step: e.step ?? 0, p: probs[i] ?? 0, right: e.targets.includes(e.answers[i]!) }
  })
  const asked = askedOf(type, acts)
  const covered = acting(type, acts, cal.threshold)
  const k = covered.filter((c) => c.right).length
  const accuracy = covered.length ? k / covered.length : 0
  const withAgent = covered.filter((c) => c.e.agent !== undefined)
  const agentAccuracy = withAgent.length ? withAgent.filter((c) => c.e.targets.includes(c.e.agent!)).length / withAgent.length : null
  const lo = wilsonLow(k, covered.length)
  const reasons: string[] = []
  if (covered.length < MIN_COVERED) reasons.push(`only ${covered.length} covered holdout records (need ${MIN_COVERED})`)
  if (lo < s.floor) reasons.push(`accuracy lower bound ${lo.toFixed(3)} < floor ${s.floor}`)
  if (agentAccuracy !== null && accuracy < agentAccuracy - AGENT_SLACK) reasons.push(`accuracy ${accuracy.toFixed(3)} < agent's ${agentAccuracy.toFixed(3)} - ${AGENT_SLACK}`)
  if (type === "model_tier") {
    const c = tierStepCost(rows.map(({ e, probs }) => ({ e, covered: (probs[actIndex(type, e, probs)] ?? 0) >= cal.threshold })))
    if (!c.measured) reasons.push("no measured cache-aware step costs (probe and step costs) on the holdout")
    else if (!(c.policyUsd < c.frontierUsd)) reasons.push("not cheaper, cache-aware: routed $" + c.policyUsd.toFixed(4) + " >= frontier-only $" + c.frontierUsd.toFixed(4) + " on " + c.sessions + " sessions")
  }
  return {
    n: asked,
    covered: covered.length,
    coverage: asked ? covered.length / asked : 0,
    accuracy,
    wilsonLow: lo,
    agentAccuracy,
    expectedRight: asked ? k / asked : 0,
    pass: reasons.length === 0,
    reasons,
  }
}

/**
 * model_tier's cost check, cache-aware and from measured parts only: per holdout session, the frontier-only cost is
 * the sum of its steps' logged costs; the routed cost replaces each covered step by its probe's logged cost (the cheap
 * tier running that same request), and when covered steps come first, the frontier's first (cache-writing) call cost
 * moves to its first uncovered step, because that step now pays the frontier's cache write.
 */
export function tierStepCost(rows: { e: Example; covered: boolean }[]) {
  const bySession = new Map<string, { e: Example; covered: boolean }[]>()
  for (const r of rows) {
    if (r.e.stepUsd === undefined || r.e.probeUsd === undefined || r.e.step === undefined) continue
    bySession.set(r.e.session, [...(bySession.get(r.e.session) ?? []), r])
  }
  let frontierUsd = 0
  let policyUsd = 0
  for (const steps of bySession.values()) {
    steps.sort((a, b) => a.e.step! - b.e.step!)
    frontierUsd += steps.reduce((sum, r) => sum + r.e.stepUsd!, 0)
    const firstCost = steps[0]!.e.stepUsd!
    let paidWrite = false
    for (const [i, r] of steps.entries()) {
      if (r.covered) {
        policyUsd += r.e.probeUsd!
        continue
      }
      policyUsd += !paidWrite && i > 0 ? Math.max(firstCost, r.e.stepUsd!) : r.e.stepUsd!
      paidWrite = true
    }
  }
  return { measured: bySession.size > 0, sessions: bySession.size, frontierUsd, policyUsd }
}

export interface Comparison {
  readonly promote: boolean
  readonly reasons: string[]
}

/** The champion rule: no ON type regresses, and at least one type passes. */
export function compare(challenger: Record<string, TypeResult>, champion: Record<string, TypeResult> | undefined, on: string[]): Comparison {
  const reasons: string[] = []
  for (const type of on) {
    const c = challenger[type]
    const old = champion?.[type]
    if (!c?.pass) reasons.push(`${type} is ON and the challenger fails it: ${c?.reasons.join("; ") ?? "no holdout"}`)
    else if (old && c.expectedRight < old.expectedRight - CHAMPION_SLACK) reasons.push(`${type}: challenger right acts ${c.expectedRight.toFixed(3)} < champion ${old.expectedRight.toFixed(3)} - ${CHAMPION_SLACK}`)
  }
  if (!Object.values(challenger).some((r) => r.pass)) reasons.push("no type passes the gate")
  return { promote: reasons.length === 0, reasons }
}

export function readScores(file: string): ScoredRow[] {
  return fs.existsSync(file) ? readJsonl<ScoredRow>(file) : []
}

export function readExamples(file: string): Example[] {
  return fs.existsSync(file) ? readJsonl<Example>(file) : []
}

export function preregister(dir: string, manifest: { sha256: string; n: number; types: Record<string, number> }) {
  const file = path.join(dir, "preregistration.json")
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"))
  const record = { written: new Date().toISOString(), holdout_sha256: manifest.sha256, holdout_n: manifest.n, types: manifest.types, floors: Object.fromEntries(Object.keys(manifest.types).map((t) => [t, spec(t).floor])), rule: RULE, tierRule: TIER_RULE }
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
  return record
}

// ---- task_tier and escalate: replay the routed policy on what each tier measurably did ----

export const TIER_MARGIN = 0.1
export const TIER_VALID_SLACK = 0.02

export const TIER_RULE = [
  `task_tier and escalate are judged by replaying the routed policy on the sealed holdout's tasks, using what each tier measurably did when it ran the whole task: its graded verdict and its measured, cache-aware dollars (the call log's own cost of every call, which prices uncached input, output, cache reads and cache writes separately; never a list price per token). The baseline is the session's own model ("agent decides").`,
  `Policy: task_tier picks its top tier when the calibrated probability clears its threshold, else the session's model; escalate, at the first step where its calibrated probability of "yes" clears its threshold, or else at the checkpoint where that tier's session stopped, moves up one tier, and the task then counts the next tier's verdict, at the cost of what was spent until then plus the next tier's run (the next tier's whole run stands in for the continuation; the held-out A/B measures the real one). A pick of a tier that never ran the task counts as unresolved at the baseline's cost, and the count is reported.`,
  `Calibration (validation only): escalate uses the yes/no calibration above; then task_tier's threshold is the one with the lowest mean dollars whose validation resolved rate (replayed with escalate at its calibrated threshold, when escalate has a dataset) is at least the baseline's - ${TIER_VALID_SLACK}.`,
  `ON: on at least ${MIN_COVERED} holdout tasks, the 95% paired-bootstrap lower bound of (policy - baseline) resolved rate is above -${TIER_MARGIN}, and either the upper bound of (policy - baseline) dollars per task is below 0 (cheaper) or the lower bound of the resolved difference is above 0 (better). task_tier is ON if its policy passes alone, or with escalate when escalate is ON. escalate is ON if task_tier with escalate passes and resolves at least as many tasks as task_tier alone, with at least one escalation; or if escalate alone (no tier routing) passes.`,
]

export interface TierTask {
  readonly key: string
  readonly base: string
  readonly tiers: string[]
  readonly outcomes: Record<string, { resolved: number; usd: number; runs: number }>
  /** task_tier's raw probabilities over `tiers`, when scored. */
  readonly tierProbs?: number[]
  /** escalate's raw probabilities [yes, no] at the "stopped" checkpoint of the session on each tier. */
  readonly esc?: Record<string, number[]>
  /** escalate's raw probabilities while the session on each tier still ran, in order, with what it had cost by then. */
  readonly asks?: Record<string, { probs: number[]; usd: number }[]>
}

export interface Replay {
  readonly n: number
  readonly resolved: number
  readonly baseResolved: number
  readonly usd: number
  readonly baseUsd: number
  readonly dResolved: { mean: number; low: number; high: number }
  readonly dUsd: { mean: number; low: number; high: number }
  readonly moved: number
  readonly escalated: number
  readonly unmeasured: number
  readonly pass: boolean
  readonly reasons: string[]
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

export function replay(tasks: TierTask[], opts: { tier?: { temperature: number; threshold: number }; esc?: { temperature: number; threshold: number } }): Replay {
  const rows = tasks.filter((t) => t.outcomes[t.base])
  let moved = 0
  let escalated = 0
  let unmeasured = 0
  const pol: { r: number; usd: number }[] = []
  const base: { r: number; usd: number }[] = []
  for (const t of rows) {
    const b = t.outcomes[t.base]!
    base.push({ r: b.resolved, usd: b.usd })
    let chosen = t.base
    if (opts.tier && t.tierProbs) {
      const p = calibrated(t.tierProbs, opts.tier.temperature)
      const top = p.indexOf(Math.max(...p))
      if (p[top]! >= opts.tier.threshold - 1e-6) chosen = t.tiers[top]!
    }
    if (chosen !== t.base) moved++
    const o = t.outcomes[chosen]
    if (!o) {
      unmeasured++
      pol.push({ r: 0, usd: b.usd })
      continue
    }
    let r = o.resolved
    let usd = o.usd
    const esc = opts.esc
    const next = t.tiers[t.tiers.indexOf(chosen) + 1]
    const gives = (probs: number[] | undefined) => Boolean(esc && probs && calibrated(probs, esc.temperature)[0]! >= esc.threshold - 1e-6)
    const early = t.asks?.[chosen]?.find((a) => gives(a.probs))
    if (next && (early || gives(t.esc?.[chosen]))) {
      const on = t.outcomes[next]
      if (on) {
        escalated++
        r = on.resolved
        usd = (early ? early.usd : usd) + on.usd
      } else unmeasured++
    }
    pol.push({ r, usd })
  }
  const dResolved = bootstrap(pol.map((p, i) => p.r - base[i]!.r))
  const dUsd = bootstrap(pol.map((p, i) => p.usd - base[i]!.usd))
  const reasons: string[] = []
  if (rows.length < MIN_COVERED) reasons.push(`only ${rows.length} holdout tasks with a measured baseline (need ${MIN_COVERED})`)
  if (!(dResolved.low > -TIER_MARGIN)) reasons.push(`resolved difference lower bound ${dResolved.low.toFixed(3)} <= -${TIER_MARGIN}`)
  if (!(dUsd.high < 0 || dResolved.low > 0)) reasons.push(`not cheaper (dollar difference upper bound ${dUsd.high.toFixed(4)} >= 0) and not better`)
  return {
    n: rows.length,
    resolved: avg(pol.map((p) => p.r)),
    baseResolved: avg(base.map((p) => p.r)),
    usd: avg(pol.map((p) => p.usd)),
    baseUsd: avg(base.map((p) => p.usd)),
    dResolved,
    dUsd,
    moved,
    escalated,
    unmeasured,
    pass: reasons.length === 0,
    reasons,
  }
}

/** task_tier's threshold on validation: lowest mean dollars with resolved >= the baseline's - TIER_VALID_SLACK. */
export function calibrateTier(examples: Example[], scores: ScoredRow[], tasks: TierTask[], esc?: { temperature: number; threshold: number }): Calibration {
  const byID = new Map(scores.map((s) => [s.id, s.probs]))
  const rows = examples.filter((e) => e.targets[0] !== "-").flatMap((e) => (byID.has(e.id) ? [{ e, probs: byID.get(e.id)! }] : []))
  const temperature = TEMPERATURES.reduce((best, t) => (nll(rows, t) < nll(rows, best) ? t : best), 1)
  const candidates = [...new Set(tasks.flatMap((t) => (t.tierProbs ? [Math.max(...calibrated(t.tierProbs, temperature))] : [])))].sort((a, b) => a - b)
  let best = { threshold: 1.01, usd: Number.POSITIVE_INFINITY, resolved: 0, moved: 0 }
  for (const threshold of [...candidates, 1.01]) {
    const r = replay(tasks, { tier: { temperature, threshold }, esc })
    if (r.resolved >= r.baseResolved - TIER_VALID_SLACK && r.usd < best.usd) best = { threshold, usd: r.usd, resolved: r.resolved, moved: r.moved }
  }
  return { temperature, threshold: best.threshold, validN: tasks.length, validCoverage: tasks.length ? best.moved / tasks.length : 0, validAccuracy: best.resolved, ece: ece(rows.map(({ e, probs }) => ({ e, probs: calibrated(probs, temperature) }))) }
}

/** Build replay tasks from task_tier examples and their scores, and escalate examples with theirs. */
export function tierTasks(tierEx: Example[], tierScores: ScoredRow[], escEx: Example[], escScores: ScoredRow[]): TierTask[] {
  const ts = new Map(tierScores.map((s) => [s.id, s.probs]))
  const es = new Map(escScores.map((s) => [s.id, s.probs]))
  const escBy = new Map<string, Record<string, number[]>>()
  const asksBy = new Map<string, { session: string; step: number; probs: number[]; usd: number; tier: string }[]>()
  for (const e of escEx) {
    if (!e.taskKey || !e.tier || !es.has(e.id)) continue
    if (/checkpoint=stopped/.test(e.prompt)) {
      const m = escBy.get(e.taskKey) ?? {}
      m[e.tier] ??= es.get(e.id)!
      escBy.set(e.taskKey, m)
    } else if (e.spentUsd !== undefined)
      asksBy.set(e.taskKey, [...(asksBy.get(e.taskKey) ?? []), { session: e.session, step: e.step ?? 0, probs: es.get(e.id)!, usd: e.spentUsd, tier: e.tier }])
  }
  // One session per task and tier stands for that tier, as it does for the stopped checkpoint.
  const asksOf = (key: string) => {
    const out: Record<string, { probs: number[]; usd: number }[]> = {}
    const all = asksBy.get(key) ?? []
    for (const tier of new Set(all.map((a) => a.tier))) {
      const session = all.find((a) => a.tier === tier)!.session
      out[tier] = all.filter((a) => a.session === session).sort((a, b) => a.step - b.step)
    }
    return out
  }
  return tierEx.flatMap((e) =>
    e.outcomes && e.tier ? [{ key: e.group, base: e.tier, tiers: e.options, outcomes: e.outcomes, tierProbs: ts.get(e.id), esc: escBy.get(e.group), asks: asksOf(e.group) }] : [],
  )
}
