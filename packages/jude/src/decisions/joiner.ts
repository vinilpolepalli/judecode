import fs from "node:fs"
import path from "node:path"
import { db } from "../db.ts"
import { refresh } from "../outcomes.ts"
import { addOutcome } from "../record.ts"
import * as Store from "./store.ts"
import type { DecisionRecord } from "./types.ts"

/**
 * The outcome joiner: fills in each decision record's label from real signals, never from the frontier's text.
 *
 *   session green   `task_resolved` (an explicit verdict: the user accepted, or a benchmark grader), else the last test
 *                   run after the last edit passed and the edits were kept (edit_kept from outcomes.refresh)
 *   is_done         the agent stopped: right ("yes") when the session ended green, "no" when it ended red
 *   next_tool       the chosen tool class when the step's tools all succeeded (its result was usable)
 *   retry_or_replan the choice taken when the next step succeeded and the session ended green
 *   files_to_*      the files the kept edits of a green session touched
 *   tests_to_run    the test files that failed during the session (pytest/jest/vitest/bun failure lines)
 *   model_tier      labelled live (the counterfactual probe or the shadow check), nothing to do here
 *   any other type  a label the emitter gave; the joiner only scores the choice against it
 */

interface SessionFacts {
  green: boolean | undefined
  source: string
  kept: string[]
  failedTests: string[]
}

const realDir = (p: string) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

export function sessionFacts(session: string, file?: string): SessionFacts {
  const handle = db(file)
  const verdict = handle.query("SELECT value FROM outcomes WHERE session = ? AND signal = 'task_resolved' ORDER BY ts DESC LIMIT 1").get(session) as { value: number } | null
  const events = handle
    .query("SELECT id, ts, intent, exit_code, status, file, cwd, output_excerpt FROM tool_events WHERE session = ? ORDER BY ts")
    .all(session) as { id: string; ts: number; intent: string; exit_code: number | null; status: string; file: string | null; cwd: string | null; output_excerpt: string | null }[]
  const kept = handle
    .query("SELECT t.file, t.cwd, o.value FROM outcomes o JOIN tool_events t ON t.id = o.tool_event_id WHERE o.session = ? AND o.signal = 'edit_kept'")
    .all(session) as { file: string; cwd: string | null; value: number }[]
  const lastEdit = Math.max(0, ...events.filter((e) => e.file).map((e) => e.ts))
  const testsAfter = events.filter((e) => e.intent === "run-tests" && e.ts >= lastEdit && e.exit_code !== null)
  const keptFiles = [...new Set(kept.filter((k) => k.value === 1).map((k) => relTo(k.cwd, k.file)))]
  const editsKept = kept.length === 0 || kept.filter((k) => k.value === 1).length / kept.length >= 0.5
  let green: boolean | undefined
  let source = "none"
  if (verdict) {
    green = verdict.value >= 0.5
    source = "task_resolved"
  } else if (testsAfter.length) {
    green = testsAfter.at(-1)!.exit_code === 0 && editsKept
    source = "heuristic: last test run after the last edit, edits kept"
  }
  const failedTests = [...new Set(events.filter((e) => e.intent === "run-tests").flatMap((e) => failures(e.output_excerpt ?? "")))]
  return { green, source, kept: keptFiles, failedTests }
}

function relTo(cwd: string | null, file: string) {
  if (!cwd || !path.isAbsolute(file)) return file
  const root = gitRoot(cwd) ?? cwd
  return path.relative(realDir(root), path.join(realDir(path.dirname(file)), path.basename(file)))
}

const roots = new Map<string, string | undefined>()
function gitRoot(cwd: string) {
  if (!roots.has(cwd)) {
    // The work tree may be gone by the time the joiner runs (a finished task's copy): then paths stay as logged.
    const r = fs.existsSync(cwd) ? Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "ignore" }) : undefined
    roots.set(cwd, r?.exitCode === 0 ? r.stdout.toString().trim() : undefined)
  }
  return roots.get(cwd)
}

/** Test files named in failure lines of a test runner's output. */
export function failures(output: string) {
  const found = new Set<string>()
  for (const m of output.matchAll(/(?:^|\n)\s*(?:FAILED|ERROR)\s+([\w./-]+\.\w+)(?:::|\s|$)/g)) found.add(m[1]!)
  for (const m of output.matchAll(/([\w./-]+\.py)::\S+\s+(?:FAILED|ERROR)/g)) found.add(m[1]!)
  for (const m of output.matchAll(/(?:^|\n)\s*(?:FAIL|✗|×)\s+([\w./-]+\.(?:ts|tsx|js|jsx|mjs))/g)) found.add(m[1]!)
  return [...found]
}

const overlap = (a: unknown, b: string[]) => (Array.isArray(a) ? a : a ? [a] : []).some((x) => b.includes(String(x)))

export interface TierOutcome {
  /** Share of this tier's runs of the task that resolved (one run: 0 or 1). */
  resolved: number
  /** Mean measured cost of a run, cache-aware: the logged cost of every call in the session except probes. */
  usd: number
  runs: number
}

/**
 * Per task (records' meta.taskKey), what each tier did when the whole session ran on it: from task_tier records of
 * sessions with a verdict that were never escalated. The measured dollars are the call log's own costs, which price
 * uncached input, output, cache reads and cache writes separately.
 */
export function taskOutcomes(file?: string) {
  const handle = Store.table(file)
  const rows = handle
    .query(
      `SELECT d.session, json_extract(d.meta, '$.taskKey') AS key, json_extract(d.meta, '$.ran') AS ran, json_extract(d.meta, '$.escalatedTo') AS esc,
        (SELECT value FROM outcomes o WHERE o.session = d.session AND o.signal = 'task_resolved' ORDER BY o.ts DESC LIMIT 1) AS resolved,
        (SELECT COALESCE(SUM(cost_usd), 0) FROM calls c WHERE c.session = d.session AND c.kind != 'probe') AS usd
       FROM decisions d WHERE d.type = 'task_tier' AND d.session IS NOT NULL`,
    )
    .all() as { session: string; key: string | null; ran: string | null; esc: string | null; resolved: number | null; usd: number }[]
  const out = new Map<string, Record<string, TierOutcome>>()
  for (const r of rows) {
    if (!r.key || !r.ran || r.esc || r.resolved === null) continue
    const tiers = out.get(r.key) ?? {}
    const t = tiers[r.ran] ?? { resolved: 0, usd: 0, runs: 0 }
    t.resolved = (t.resolved * t.runs + r.resolved) / (t.runs + 1)
    t.usd = (t.usd * t.runs + r.usd) / (t.runs + 1)
    t.runs++
    tiers[r.ran] = t
    out.set(r.key, tiers)
  }
  return out
}

/** The cheapest tier that solves the task, when every cheaper tier was run and failed. */
export function cheapestSolver(tiers: string[], outcomes: Record<string, TierOutcome>) {
  for (const t of tiers) {
    const o = outcomes[t]
    if (!o) return undefined
    if (o.resolved >= 0.5) return t
  }
  return null
}

function labelTier(r: DecisionRecord, outcomes: Map<string, Record<string, TierOutcome>>, facts: SessionFacts): Store.Patch | undefined {
  const key = r.meta.taskKey as string | undefined
  const o = key ? outcomes.get(key) : undefined
  if (r.type === "task_tier") {
    if (!o) return undefined
    const best = cheapestSolver(r.options, o)
    const meta = { outcomes: o }
    if (best === undefined) return { meta }
    if (best === null) return { label: null, labelValue: 0, labelSource: "no tier solved the task", meta }
    return { label: best, labelValue: r.choice === best ? 1 : 0, labelSource: "the cheapest tier that solved the task (graded runs)", meta }
  }
  // escalate: right ("yes") when this session failed and the next tier solved the same task; "no" when this session
  // solved it, or the next tier failed too.
  if (facts.green === undefined) return undefined
  if (r.chooser === "jude" && r.choice === "yes") return { label: facts.green ? "yes" : "no", labelValue: facts.green ? 1 : 0, labelSource: "escalated: the session's verdict after escalating" }
  if (facts.green) return { label: "no", labelValue: r.choice === "no" ? 1 : 0, labelSource: `the session solved it on its tier (${facts.source})` }
  const next = o?.[r.meta.next as string]
  if (!next) return undefined
  const label = next.resolved >= 0.5 ? "yes" : "no"
  return { label, labelValue: r.choice === label ? 1 : 0, labelSource: `the session failed; the next tier ${label === "yes" ? "solved" : "failed"} the same task`, meta: { nextTier: next } }
}

function labelOne(r: DecisionRecord, facts: SessionFacts): Store.Patch | undefined {
  const value = (label: string) => (r.choice === null ? null : r.choice === label ? 1 : 0)
  switch (r.type) {
    case "model_tier":
      return undefined
    case "is_done":
      if (facts.green === undefined) return undefined
      return { label: facts.green ? "yes" : "no", labelValue: value(facts.green ? "yes" : "no"), labelSource: facts.source }
    case "next_tool": {
      const events = (r.meta.events as { ok: boolean }[] | undefined) ?? undefined
      if (r.choice === null || events === undefined) return undefined
      if (r.choice === "answer") return facts.green === undefined ? undefined : facts.green ? { label: "answer", labelValue: 1, labelSource: facts.source } : { labelValue: 0, label: null, labelSource: facts.source }
      const used = events.length > 0 && events.every((e) => e.ok)
      return used ? { label: r.choice as string, labelValue: 1, labelSource: "the step's tools all succeeded" } : { label: null, labelValue: 0, labelSource: "a tool in the step failed" }
    }
    case "retry_or_replan": {
      const next = r.meta.next as { ok: boolean }[] | undefined
      if (r.choice === null || next === undefined || facts.green === undefined) return undefined
      const worked = next.every((e) => e.ok) && facts.green
      return worked ? { label: r.choice as string, labelValue: 1, labelSource: `next step succeeded; ${facts.source}` } : { label: null, labelValue: 0, labelSource: `next step or session failed; ${facts.source}` }
    }
    case "files_to_read":
    case "files_to_edit": {
      if (facts.green !== true || r.choice === null) return undefined
      const right = facts.kept.filter((f) => r.options.includes(f))
      if (!right.length) return { label: null, labelValue: 0, labelSource: "kept edits touched no candidate file", meta: { kept: facts.kept.slice(0, 10) } }
      return { label: right, labelValue: overlap(r.choice, right) ? 1 : 0, labelSource: `files the kept edits of a green session touched (${facts.source})` }
    }
    case "tests_to_run": {
      if (!facts.failedTests.length || r.choice === null) return undefined
      const right = facts.failedTests.filter((f) => r.options.includes(f))
      if (!right.length) return { label: null, labelValue: 0, labelSource: "failed tests outside the candidates", meta: { failed: facts.failedTests.slice(0, 10) } }
      return { label: right, labelValue: overlap(r.choice, right) ? 1 : 0, labelSource: "test files that failed during the session" }
    }
    default:
      if (r.label !== null && r.label_value === null && r.choice !== null)
        return { labelValue: overlap(r.choice, Array.isArray(r.label) ? r.label : [r.label]) ? 1 : 0 }
      return undefined
  }
}

/** Join outcomes into every record that has no label yet (or only a heuristic one, once a verdict exists). */
export function join(options: { settleMs?: number; file?: string; session?: string } = {}) {
  refresh({ settleMs: options.settleMs, file: options.file })
  // task_tier and escalate depend on other runs of the same task (which may come later): always recomputed.
  const crossRun = new Set(["task_tier", "escalate"])
  const records = Store.list({ session: options.session }, options.file).filter(
    (r) => r.label_value === null || (r.label_source?.startsWith("heuristic") ?? false) || crossRun.has(r.type),
  )
  const outcomes = taskOutcomes(options.file)
  const facts = new Map<string, SessionFacts>()
  let labelled = 0
  for (const r of records) {
    if (!r.session) continue
    if (!facts.has(r.session)) facts.set(r.session, sessionFacts(r.session, options.file))
    const f = facts.get(r.session)!
    if (crossRun.has(r.type)) {
      const patch = labelTier(r, outcomes, f)
      if (patch) {
        Store.update(r.id, patch, options.file)
        if (patch.label !== undefined) labelled++
      }
      continue
    }
    if (r.label_source?.startsWith("heuristic") && f.source !== "task_resolved") continue
    const patch = labelOne(r, f)
    if (!patch) continue
    Store.update(r.id, patch, options.file)
    labelled++
  }
  return { checked: records.length, labelled }
}

/** An explicit verdict for a session (the user accepted the work, or a grader ran the tests). */
export function resolve(session: string, resolved: boolean, detail?: string, file?: string) {
  addOutcome({ session, signal: "task_resolved", value: resolved ? 1 : 0, detail }, file)
}
