import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { db } from "../db.ts"
import { price } from "../prices.ts"
import { leaves } from "../chats/strings.ts"
import { Trace } from "../chats/trace.ts"
import { recordCall } from "../record.ts"
import { filesOf, innerCalls, toolIntent, type ToolCallShape } from "../signature.ts"
import * as Points from "./points.ts"
import { summary, toolClass, type ToolEvent } from "./points.ts"
import * as Policy from "./policy.ts"
import { decide, shadowResult, warm } from "./router.ts"
import * as Store from "./store.ts"
import { MIN_CHARS, trim, TRIM_VERSION } from "./trim.ts"
import { RETRY_OPTIONS, TOOL_CLASSES, type DecisionState } from "./types.ts"

export { toolClass, type ToolEvent } from "./points.ts"

/**
 * The decision points in the agent loop. OpenCode's session runner calls these through the jude.decisions plugin
 * (packages/core/src/plugin/jude-decisions.ts) and the call-log tap (packages/core/src/jude/tap.ts):
 *
 *   onPrompt   a user turn starts                     (session `prompt` hook)
 *   onStep     a step's model is about to be resolved  (session `experimental.model.resolve` hook):
 *              escalate (routed: the next tier takes over from here), model_tier (routed: the step can run on the cheap
 *              tier), next_tool, retry_or_replan, and at a turn's first step files_to_read, files_to_edit, tests_to_run
 *   onTool     a tool finished                         (tool `execute.after` hook): fills in the choices
 *   onResult   a long tool result is about to be sent  (tool `execute.after` hook): keep_output (routed: trimmed)
 *   onRequest  a step's request is about to be sent    (tap): stop_now (routed: the turn ends without it)
 *   onIdle     the agent stopped                       (session `experimental.idle` hook): after the attempt, escalate
 *              (routed: the next tier takes over), else is_done (routed: verify once more), else the work is accepted
 *   onPrimary  a step's response arrived              (tap): links the step's call; the model_tier counterfactual
 *              (the cheap tier proposes the same step) and shadow checks (the frontier proposes a cheap step)
 *
 * Nothing here throws into the agent: every entry point catches and logs.
 */

/** A long result whose trim is recorded: a later step that uses something only the full output had needed it. */
interface Kept {
  readonly id: string
  readonly path: string
  readonly shadow: boolean
  settled: boolean
}

export interface Changed {
  readonly file: string
  readonly status: "added" | "deleted" | "modified"
}

interface Live {
  task: string
  cwd: string
  turn: number
  step: number
  events: ToolEvent[]
  /** What the agent wrote in its latest step. */
  said: string
  /** What the agent can see and what a trim hides from it, for the keep_output label. */
  trace: Trace<Kept>
  kept: Kept[]
  /** stop_now: the records of this turn, and the last answer with the number of events it was given for. */
  stops: { id: string; events: number; shadow: boolean; acted: boolean }[]
  stop?: { events: number; text?: string }
  /** Events before the tool call in progress. */
  mark: number
  /** Tools at work, each with the number of events when it started. */
  running: Map<string, number>
  /** A program, a command or a subagent this session started is still at work in the background. */
  waiting: boolean
  /** The files that really differ from when the turn began; undefined when that is not known. */
  changed?: () => Promise<Changed[] | undefined>
  /** Where the current step's events start, and the step's before it. */
  stepStart: number
  lastStart: number
  turnStart: number
  /** When this turn's prompt arrived. */
  started: number
  nextTool?: string
  retry?: { id: string; failed: ToolEvent }
  rank: Record<string, string>
  /** The candidate files are still being worked out. */
  ranking?: Promise<unknown>
  nudged: number
  /** task_tier: the session's own model, the provider's tier list, and the tier this session runs on now. */
  defaultModel?: string
  tiers?: string[]
  tier?: string
  tierRecord?: string
  taskKey: string
  escalations: number
  /** The step at which the present tier took over: it gets a few steps before it is judged. */
  tierSince: number
}

const sessions = new Map<string, Live>()

function live(session: string, cwd?: string) {
  let s = sessions.get(session)
  if (!s) {
    s = { task: "", cwd: cwd ?? process.cwd(), turn: 0, step: 0, events: [], said: "", trace: new Trace(), kept: [], stops: [], mark: 0, running: new Map(), waiting: false, stepStart: 0, lastStart: 0, turnStart: 0, started: Date.now(), rank: {}, nudged: 0, taskKey: "", escalations: 0, tierSince: 0 }
    sessions.set(session, s)
  }
  if (cwd) s.cwd = cwd
  return s
}

const safe = async <T>(name: string, run: () => Promise<T> | T): Promise<T | undefined> => {
  try {
    return await run()
  } catch (error) {
    if (process.env.JUDE_DEBUG) console.error(`jude decisions: ${name} failed`, error)
    return undefined
  }
}

/** What a proposed step does: its leading tool class and the files it edits or reads. */
export function action(toolCalls: ReadonlyArray<ToolCallShape>, text: string) {
  if (!toolCalls.length) return { cls: text.trim() ? "answer" : "empty", files: [] as string[] }
  const inner = toolCalls.flatMap(innerCalls)
  const classes: string[] = inner.map((c) => toolClass(toolIntent(c)))
  const order: string[] = ["edit", "run-tests", "read", "locate", "shell", "plan", "other"]
  const cls = order.find((c) => classes.includes(c)) ?? classes[0]!
  const files = inner.filter((c) => toolClass(toolIntent(c)) === cls).flatMap(filesOf).map((f) => path.basename(f))
  return { cls, files: [...new Set(files)] }
}

/** Two proposals for the same step do the same thing: same leading class, and for edits and reads, a shared file. */
export function sameAction(a: ReturnType<typeof action>, b: ReturnType<typeof action>) {
  if (a.cls !== b.cls) return false
  if ((a.cls === "edit" || a.cls === "read") && a.files.length && b.files.length) return a.files.some((f) => b.files.includes(f))
  return true
}

const trail = (s: Live, diff?: string): Points.Trail => ({ task: s.task, step: s.step, events: s.events.slice(s.turnStart), said: s.said, diff })

function state(s: Live): DecisionState {
  const turnEvents = s.events.slice(s.turnStart)
  const edits = turnEvents.filter((e) => e.cls === "edit").length
  const tests = turnEvents.filter((e) => e.cls === "run-tests")
  const lastTests = tests.at(-1)
  return {
    task: s.task,
    step: s.step,
    recent: turnEvents.slice(-5).map(summary),
    facts: { edits, test_runs: tests.length, last_tests: lastTests ? (lastTests.ok ? "pass" : "fail") : "none", tools: turnEvents.length },
  }
}

export function onPrompt(session: string, text: string, cwd?: string, changed?: () => Promise<Changed[] | undefined>) {
  if (!Policy.recordingOn()) return
  void warm()
  const s = live(session, cwd)
  s.changed = changed
  if (!s.task || s.turn === 0) {
    s.task = text
    s.taskKey = taskKey(text)
  } else s.task = `${s.task.slice(0, 400)}\nfollow-up: ${text}`
  if (Policy.trimMode() !== "off") s.trace.show(text)
  s.turn++
  s.started = Date.now()
  s.step = 0
  s.said = ""
  s.stops = []
  s.stop = undefined
  s.mark = s.events.length
  s.turnStart = s.events.length
  s.stepStart = s.events.length
  s.lastStart = s.events.length
  s.rank = {}
  s.nudged = 0
}

function finishStep(s: Live) {
  const events = s.events.slice(s.stepStart)
  const first = events[0]
  const cls = first ? first.cls : "answer"
  if (s.nextTool)
    Store.update(s.nextTool, { choice: TOOL_CLASSES.includes(cls as never) ? cls : "other", meta: { events: events.map((e) => ({ intent: e.intent, ok: e.ok })) } })
  if (s.retry) {
    const failed = s.retry.failed
    const choice = !first ? "ask" : first.intent === failed.intent && (failed.files.length === 0 || first.files.some((f) => failed.files.includes(f))) ? "retry" : "replan"
    Store.update(s.retry.id, { choice, meta: { next: events.map((e) => ({ intent: e.intent, ok: e.ok })) } })
  }
  s.nextTool = undefined
  s.retry = undefined
}

/** Start of a step. Returns the model to run it on when Jude routes it to the cheap tier. */
export async function onStep(input: { session: string; providerID: string; modelID: string; cwd?: string; waiting?: boolean }) {
  if (!Policy.recordingOn()) return undefined
  return safe("onStep", async () => {
    const s = live(input.session, input.cwd)
    s.waiting = input.waiting ?? false
    finishStep(s)
    s.step++
    // A retried request resolves its model again: the step before it is still the last one that ran tools.
    if (s.events.length > s.stepStart) s.lastStart = s.stepStart
    s.stepStart = s.events.length
    if (!s.task) s.task = taskFromLog(input.session)
    const st = state(s)
    const base = { session: input.session, step: s.step }

    if (s.step === 1 && s.turn <= 1) {
      const ranking = safe("rank", () => emitRank(s, base))
      s.ranking = ranking
      void ranking.then(() => {
        if (s.ranking === ranking) s.ranking = undefined
      })
    }

    const lastEvent = s.events.at(-1)
    if (s.step > 1 && lastEvent && !lastEvent.ok)
      s.retry = { id: Store.emit({ ...base, type: "retry_or_replan", kind: "choice", state: st, options: [...RETRY_OPTIONS], chooser: "agent", meta: { failed: lastEvent.intent } })!, failed: lastEvent }
    s.nextTool = Store.emit({ ...base, type: "next_tool", kind: "choice", state: st, options: [...TOOL_CLASSES], chooser: "agent" })

    if (!s.taskKey) s.taskKey = taskKey(s.task)
    if (s.defaultModel === undefined) await chooseTier(s, input)
    // A cheap attempt that will not make it costs least when it is handed over early, so this is asked at every step.
    if (s.step - s.tierSince > 2) await escalateCheck(s, input.session, "running", Points.attempt({ ...trail(s), step: s.step - 1 }))
    // A session on a chosen tier keeps that model for every step, so its prompt cache is never broken. Per-step
    // model_tier routing only applies to a session that stays on its own model.
    if (s.tier && s.tier !== input.modelID) return s.tier
    if (s.tier || s.escalations) return undefined

    const cheap = Policy.config().cheap[input.providerID]
    if (!cheap || cheap === input.modelID) return undefined
    const tier = await decide({ ...base, type: "model_tier", kind: "yesno", state: st, options: ["yes", "no"], meta: { frontier: input.modelID, cheap, provider: input.providerID } })
    const runCheap = tier.choice === "yes"
    if (tier.recordID) {
      if (!runCheap) Store.update(tier.recordID, { choice: "no", chooser: tier.chooser === "jude" ? "jude" : "rule" })
      Store.update(tier.recordID, { meta: { ran: runCheap ? cheap : input.modelID } })
    }
    return runCheap ? cheap : undefined
  })
}

/** A tool is about to run. */
export function onToolStart(input: { session: string; id: string }) {
  if (!Policy.recordingOn()) return
  const s = live(input.session)
  s.running.set(input.id, s.events.length)
}

/** What a program wrote by itself (Bun.write), which no tool of its own reports. */
function ownEdit(s: Live, code: unknown, changed: string[]) {
  const reported = new Set(s.events.slice(s.mark).filter((e) => e.edit).flatMap((e) => e.files.map((f) => path.basename(f))))
  const files = changed.map((f) => rel(s.cwd, f)).filter((f) => !reported.has(path.basename(f)))
  if (!files.length) return
  // A write after the last tool call leaves work that the program's checks have not seen.
  const text = String(code)
  const after = text.lastIndexOf("Bun.write(") > text.lastIndexOf("tools.")
  s.events.splice(after ? s.events.length : s.mark, 0, Points.scriptEdit(files))
}

export function onTool(input: {
  session: string
  id?: string
  tool: string
  input: unknown
  status: "completed" | "error"
  exitCode?: number | null
  output?: string
  cwd?: string
  /** Files a code mode script changed. */
  changed?: string[]
  /** Run by a code mode script: the script's own result is what the model sees. */
  inner?: boolean
}) {
  if (!Policy.recordingOn()) return
  try {
    const s = live(input.session, input.cwd)
    const began = (input.id === undefined ? undefined : s.running.get(input.id)) ?? s.events.length
    if (input.id !== undefined) s.running.delete(input.id)
    if (input.tool !== "execute") {
      const event = Points.toolEvent({ tool: input.tool, input: input.input, ok: input.status === "completed", exit: input.exitCode, output: input.output ?? "" }, (f) => rel(s.cwd, f))
      // A check that passed while something else changed the work says nothing about the work as it is now.
      s.events.push(event.check === "pass" && s.events.slice(began).some((e) => e.edit) ? { ...event, check: undefined } : event)
    }
    // Code mode: the tools a script ran report themselves; what it wrote by itself is reported here.
    else if (input.changed?.length) ownEdit(s, (input.input as { code?: unknown } | null)?.code, input.changed)
    if (!input.inner) s.mark = s.events.length
  } catch (error) {
    if (process.env.JUDE_DEBUG) console.error("jude decisions: onTool failed", error)
  }
}

/** Tools whose long results may be trimmed. Skills, subagent reports and Jude's own tools always arrive whole. */
const TRIMMABLE = new Set(["execute", "shell", "bash", "read", "grep", "glob", "list", "webfetch", "websearch"])

/**
 * A finished tool result, before it is first sent to the model, so the prompt cache is never rewritten. Returns the
 * trimmed view when every long result is trimmed (JUDE_TRIM=all) or when Jude, confident, says the agent needs no more
 * (JUDE_TRIM=ask). The caller keeps the full output at `path`. Off, the default, does nothing at all.
 */
export async function onResult(input: { session: string; tool: string; input: unknown; exitCode?: number | null; output: string; path: string }) {
  const mode = Policy.trimMode()
  if (mode === "off" || !Policy.recordingOn()) return undefined
  const s = live(input.session)
  const asked = leaves(input.input)
  s.trace.show(asked)
  const made = await safe("onResult", async () => {
    if (input.output.length <= MIN_CHARS || !TRIMMABLE.has(input.tool)) return undefined
    // The agent is reading a full output back, or running a skill or a subagent from a script: never trimmed.
    if (asked.includes(path.dirname(input.path)) || /tools\.(skill|subagent|jude_)/.test(asked)) return undefined
    const ran = s.events.slice(s.stepStart).at(-1)
    const intent = ran?.intent ?? toolIntent({ name: input.tool, input: input.input })
    const exit = input.exitCode ?? ran?.exit
    const trimmed = trim(input.output, { tool: input.tool, command: ran?.command, exitCode: exit, path: input.path })
    if (!trimmed.removed) return undefined
    const ask = {
      session: input.session,
      step: s.step,
      type: "keep_output",
      kind: "yesno" as const,
      state: Points.keepOutput(trail(s), { tool: input.tool, intent, exit, output: input.output }, trimmed),
      options: ["yes", "no"],
      meta: { trim: TRIM_VERSION, characters: input.output.length, view: trimmed.view.length, path: input.path },
    }
    if (mode === "all") return { trimmed, act: true, shadow: false, id: Store.emit({ ...ask, choice: "no", chooser: "rule", tag: "rule: every long result is trimmed" }) }
    const d = await decide(ask)
    if (d.recordID && d.choice !== "no") Store.update(d.recordID, { choice: "yes", chooser: "rule" })
    // A shadow check sends the whole output, to see whether the agent uses what the trim would have cut.
    return { trimmed, act: d.choice === "no" && !d.shadow, shadow: d.shadow, id: d.recordID }
  })
  if (!made?.id) {
    s.trace.show(made?.act ? made.trimmed.view : input.output)
    return made?.act ? made.trimmed.view : undefined
  }
  const kept: Kept = { id: made.id, path: input.path, shadow: made.shadow, settled: false }
  s.kept.push(kept)
  s.trace.show(made.trimmed.view)
  s.trace.hide(made.trimmed.removed, kept)
  return made.act ? made.trimmed.view : undefined
}

/** What a step says and does, against the long results before it: using a cut string, or reading the full output back. */
function useKept(s: Live, text: string) {
  const needed = (k: Kept, used: string, labelSource: string) => {
    if (k.settled) return
    k.settled = true
    Store.update(k.id, { label: "yes", labelSource, meta: { used } })
    settleValue(k.id)
    if (k.shadow) shadowResult(k.id, "yes")
  }
  for (const k of s.kept) if (text.includes(k.path)) needed(k, "read back", "the agent read the full output back")
  // Plain words turn up by chance, so they decide nothing.
  s.trace.use(text, (k, kind) => kind !== "word" && needed(k, kind, "a later step used something only the full output had"))
}

/** The turn ended and nothing the trim cut was used (a later turn can still overturn this). */
function finishKept(s: Live) {
  for (const k of s.kept) {
    if (k.settled) continue
    Store.update(k.id, { label: "no", labelSource: "no later step used what the trim cut" })
    settleValue(k.id)
    if (k.shadow) shadowResult(k.id, "no")
  }
}

const settleValue = (id: string) => {
  const r = Store.get(id)
  if (r?.label && r.choice) Store.update(id, { labelValue: r.choice === r.label ? 1 : 0 })
}

/**
 * What the turn changed, when it may end here at all, whoever says so: tests passed on the work as it is now, nothing
 * is still running in the background, and the work tree really differs from when the turn began. A new file counts
 * only when an edit names it, because running tests leaves files behind too.
 */
async function finished(s: Live, events: ReadonlyArray<ToolEvent>) {
  if (!Points.tested(events) || s.waiting) return undefined
  const named = new Set(events.filter((e) => e.edit).flatMap((e) => e.files.map((f) => path.basename(f))))
  const files = (await s.changed?.())?.filter((c) => c.status !== "added" || named.has(path.basename(c.file)))
  return files?.length ? files.map((c) => c.file) : undefined
}

/**
 * The next step's request is about to be sent, after a step whose change passed its check. Returns the closing
 * message when Jude, confident, says the work is finished: the turn ends with it and the request is never sent.
 */
export async function onRequest(input: { session: string }) {
  if (!Policy.recordingOn()) return undefined
  return safe("onRequest", async () => {
    const s = sessions.get(input.session)
    if (!s || s.step < 2) return undefined
    const at = s.events.length
    // A retried request gets the same answer.
    if (s.stop?.events === at) return s.stop.text
    s.stop = { events: at }
    const events = s.events.slice(s.turnStart)
    if (!Points.mayStop(events) || !s.events.slice(s.lastStart).some((e) => e.edit || e.check)) return undefined
    const ask = { session: input.session, step: s.step, type: "stop_now", kind: "yesno" as const, state: Points.stopNow({ ...trail(s), step: s.step - 1 }), options: ["yes", "no"], meta: { taskKey: s.taskKey } }
    const ruled = Policy.stopMode() === "always" ? await finished(s, events) : undefined
    if (ruled) {
      Store.emit({ ...ask, choice: "yes", chooser: "rule", tag: "rule: the change passed its tests" })
      return (s.stop.text = closing(events, ruled))
    }
    const d = await decide(ask)
    const files = d.choice === "yes" && !d.shadow ? await finished(s, events) : undefined
    const act = files !== undefined
    if (d.recordID) {
      if (!act && !d.shadow) Store.update(d.recordID, { choice: "no", chooser: "agent" })
      s.stops.push({ id: d.recordID, events: at, shadow: d.shadow, acted: act })
    }
    if (files) s.stop.text = closing(events, files)
    return s.stop.text
  })
}

/** The message that ends a turn Jude stopped: what changed and which check passed, from the tools' own results. */
function closing(events: ReadonlyArray<ToolEvent>, files: ReadonlyArray<string>) {
  const check = events.findLast((e) => e.check === "pass")!
  const result = check.excerpt.replace(/\x1b\[[0-9;]*m/g, "").split("\n").findLast((l) => /\b(passed|passing|pass|ok)\b/i.test(l))?.replace(/^[\s=]+|[\s=]+$/g, "")
  return [
    `Done. Changed ${files.slice(0, 6).map((f) => `\`${f}\``).join(", ")}${files.length > 6 ? ` and ${files.length - 6} more` : ""}.`,
    `The last check passed${result ? `: ${result.slice(0, 160)}` : ""}.`,
    "(Jude ended the turn here because the change is made and its check passes. Say so if you want more.)",
  ].join(" ")
}

/** stop_now labels: right to stop when nothing after it in the turn changed the work. Unknown when Jude did stop. */
function finishStops(s: Live) {
  for (const stop of s.stops.splice(0)) {
    if (stop.acted) continue
    const label = s.events.slice(stop.events).some((e) => e.edit) ? "no" : "yes"
    Store.update(stop.id, { label, labelSource: label === "yes" ? "no later step changed the diff" : "a later step changed the diff" })
    settleValue(stop.id)
    if (stop.shadow) shadowResult(stop.id, label)
  }
}

/** The path with links followed, also for a file that is not there yet or not any more. */
const real = (p: string): string => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.dirname(p) === p ? p : path.join(real(path.dirname(p)), path.basename(p))
  }
}
const rel = (cwd: string, file: string) => (path.isAbsolute(file) ? path.relative(real(cwd), real(file)) : file).replace(/^\.\//, "")

export const VERIFY =
  "Before you finish: make sure the task is really done. Run the relevant tests (or the check the task names) after your last edit, and fix anything that fails. If it is done, say so briefly."

/**
 * The agent stopped: accept the attempt, have it verified once more, or hand it to the next tier. `diff` is what the
 * turn changed. Returns the message that keeps the session going, or undefined to accept.
 */
export async function onIdle(input: { session: string; diff?: string }) {
  if (!Policy.recordingOn()) return undefined
  return safe("onIdle", async () => {
    const s = sessions.get(input.session)
    if (!s) return undefined
    finishStep(s)
    finishRank(s)
    finishKept(s)
    finishStops(s)
    await settleProbes(input.session)
    const st = Points.attempt(trail(s, input.diff))
    const next = await escalateCheck(s, input.session, "stopped", st)
    if (next) return escalation(s, next)
    const decided = await decide({ session: input.session, step: s.step, type: "is_done", kind: "yesno", state: st, options: ["yes", "no"], agentChoice: "yes", meta: { nudged: s.nudged } })
    if (decided.recordID && decided.choice !== "no") Store.update(decided.recordID, { choice: "yes", chooser: decided.chooser === "jude" ? "jude" : "agent" })
    if (decided.choice === "no" && s.nudged < 1) {
      s.nudged++
      return VERIFY
    }
    return undefined
  })
}

// ---- task_tier: one model for the whole session; escalate: move up a tier at a checkpoint ----

/** A stable key for a task's text, so runs of the same task on different tiers can be compared. */
export function taskKey(text: string) {
  // A harness that knows the task's id (a benchmark instance) passes it, so runs on different tiers join exactly.
  if (process.env.JUDE_TASK_KEY) return process.env.JUDE_TASK_KEY
  return createHash("sha256").update(text.slice(0, 2000).replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16)
}

/** JUDE_TASK_TIER forces a tier (a model id from the list, or cheap / default / strong): how labels are collected. */
function forcedTier(tiers: string[], model: string) {
  const f = process.env.JUDE_TASK_TIER
  if (!f) return undefined
  if (f === "cheap") return tiers[0]
  if (f === "strong") return tiers.at(-1)
  if (f === "default") return model
  return tiers.includes(f) ? f : undefined
}

async function chooseTier(s: Live, input: { session: string; providerID: string; modelID: string }) {
  s.defaultModel = input.modelID
  const tiers = Policy.config().tiers[input.providerID]
  if (!tiers?.includes(input.modelID)) return
  s.tiers = tiers
  const st: DecisionState = { task: s.task, step: 0, facts: { default: input.modelID } }
  const meta = { taskKey: s.taskKey, default: input.modelID, provider: input.providerID }
  const forced = forcedTier(tiers, input.modelID)
  if (forced) {
    s.tier = forced === input.modelID ? undefined : forced
    s.tierRecord = Store.emit({ session: input.session, step: 1, type: "task_tier", kind: "choice", state: st, options: tiers, choice: forced, chooser: "rule", meta: { ...meta, ran: forced, forced: true }, tag: "rule: JUDE_TASK_TIER" })
    return
  }
  const d = await decide({ session: input.session, step: 1, type: "task_tier", kind: "choice", state: st, options: tiers, meta })
  const chosen = d.choice ?? input.modelID
  s.tier = chosen === input.modelID ? undefined : chosen
  s.tierRecord = d.recordID
  if (d.recordID) Store.update(d.recordID, { choice: chosen, chooser: d.chooser === "jude" ? "jude" : "user", meta: { ran: chosen } })
}

/** What the session has cost so far, for judging what a handover at this point saves. */
function spent(session: string) {
  const row = db().query("SELECT SUM(cost_usd) AS usd FROM calls WHERE session = ? AND kind != 'probe'").get(session) as { usd: number | null } | null
  return row?.usd ?? 0
}

/** Ask whether to move this session up one tier. Returns the next tier's model when Jude escalates. */
async function escalateCheck(s: Live, session: string, checkpoint: "running" | "stopped", st: DecisionState) {
  if (!s.tiers) return undefined
  const current = s.tier ?? s.defaultModel!
  const i = s.tiers.indexOf(current)
  const next = i >= 0 ? s.tiers[i + 1] : undefined
  if (!next) return undefined
  const d = await decide({
    session,
    step: s.step,
    type: "escalate",
    kind: "yesno",
    state: { ...st, facts: { ...st.facts, tier: i === 0 ? "cheap" : "default", checkpoint, escalations: s.escalations } },
    options: ["yes", "no"],
    agentChoice: "no",
    meta: { taskKey: s.taskKey, tier: current, next, checkpoint, spentUsd: spent(session), elapsedMs: Date.now() - s.started },
  })
  if (d.choice !== "yes") {
    if (d.recordID) Store.update(d.recordID, { choice: "no", chooser: d.chooser === "jude" ? "jude" : "rule" })
    return undefined
  }
  s.tier = next
  s.tierSince = s.step
  s.escalations++
  if (s.tierRecord) Store.update(s.tierRecord, { meta: { escalatedTo: next, escalatedAt: s.step } })
  return next
}

/** The message that hands a stopped session to the next tier: one summary, then the new tier's cache is paid once. */
function escalation(s: Live, next: string) {
  const events = s.events.slice(s.turnStart)
  const edited = [...new Set(events.filter((e) => e.cls === "edit").flatMap((e) => e.files))].slice(0, 6)
  const lastTests = events.filter((e) => e.cls === "run-tests").at(-1)
  return [
    `A stronger model (${next}) is taking over this task.`,
    `So far: ${edited.length ? `edited ${edited.join(", ")}` : "no edits"}; ${lastTests ? `the last test run ${lastTests.ok ? "passed" : `failed: ${lastTests.excerpt.replace(/\s+/g, " ").slice(-300)}`}` : "no test run yet"}.`,
    "Check the work so far, finish the task, and run the tests before you stop.",
  ].join("\n")
}

export interface Proposed {
  readonly toolCalls: ReadonlyArray<ToolCallShape>
  readonly text: string
}

/**
 * A step's response arrived (from the tap). Links the model_tier record to the call, and when sampled, asks the other
 * tier to propose the same step (`probe` sends the same request to another model, without running its tools):
 * a frontier step gets the cheap tier's proposal (the counterfactual label), a cheap step under a shadow check gets
 * the frontier's (the shadow check).
 */
export async function onPrimary(info: { session: string; callID?: string; started: number; modelID: string } & Proposed, probe: (modelID: string) => Promise<Proposed>) {
  if (!Policy.recordingOn()) return undefined
  const s = sessions.get(info.session)
  if (s) {
    s.said = info.text
    if (s.kept.length) await safe("useKept", () => useKept(s, `${info.text}\n${leaves(info.toolCalls.map((c) => c.input))}`))
  }
  const job = labelStep(info, probe)
  const set = pending.get(info.session) ?? new Set()
  pending.set(info.session, set.add(job))
  return job.finally(() => set.delete(job))
}

/** Probes still in flight per session: the idle hook waits for them, so a headless run's last step is labelled too. */
const pending = new Map<string, Set<Promise<unknown>>>()

async function settleProbes(session: string, timeoutMs = 30_000) {
  const set = pending.get(session)
  if (!set?.size) return
  await Promise.race([Promise.allSettled([...set]), Bun.sleep(timeoutMs)])
}

function labelStep(info: { session: string; callID?: string; started: number; modelID: string } & Proposed, probe: (modelID: string) => Promise<Proposed>) {
  return safe("onPrimary", async () => {
    const record = Store.latest(info.session, "model_tier", info.started)
    if (!record || record.call_id) return undefined
    const meta = record.meta as { frontier?: string; cheap?: string; ran?: string }
    if (!meta.cheap || !meta.frontier) return undefined
    Store.update(record.id, { callID: info.callID })
    const ranCheap = meta.ran === meta.cheap
    if (ranCheap && info.callID) db().query("UPDATE calls SET route = 'jude:model_tier' WHERE id = ?").run(info.callID)
    const mine = action(info.toolCalls, info.text)
    if (ranCheap && !record.shadow) return undefined
    if (!ranCheap && Math.random() >= Policy.config().probeRate) return undefined
    const other = await probe(ranCheap ? meta.frontier : meta.cheap)
    // The probe's own measured cost (the latest probe call in this session), for the cache-aware model_tier gate.
    const probeRow = db().query("SELECT cost_usd FROM calls WHERE session = ? AND kind = 'probe' AND ts >= ? ORDER BY ts DESC LIMIT 1").get(info.session, info.started) as { cost_usd: number | null } | null
    const theirs = action(other.toolCalls, other.text)
    const same = sameAction(mine, theirs)
    const verdict = same ? "yes" : "no"
    const choice = ranCheap ? "yes" : "no"
    Store.update(record.id, {
      label: verdict,
      labelValue: verdict === choice ? 1 : 0,
      labelSource: ranCheap ? "shadow: frontier proposed the same step" : "counterfactual: cheap tier proposed the same step",
      meta: { probe: { ran: ranCheap ? "cheap" : "frontier", mine, theirs, same }, probeUsd: probeRow?.cost_usd ?? null },
    })
    if (ranCheap) shadowResult(record.id, verdict)
    return verdict
  })
}

/** Record a probe call in the call log so its cost is counted. */
export function recordProbe(input: { session: string; provider: string; model: string; latencyMs: number; tokensIn?: number; tokensOut?: number; cacheRead?: number; cacheWrite?: number; costUsd?: number; text: string; toolCalls: ReadonlyArray<ToolCallShape> }) {
  // The model's list price when the provider reports no cost.
  const read = input.cacheRead ?? 0
  const write = input.cacheWrite ?? 0
  const fresh = Math.max(0, (input.tokensIn ?? 0) - read - write)
  const costUsd = input.costUsd ?? price(input.model, fresh, input.tokensOut ?? 0, read, write)
  return recordCall({
    session: input.session,
    kind: "probe",
    provider: input.provider,
    model: input.model,
    instruction: "model_tier probe",
    prompt: "",
    response: JSON.stringify({ text: input.text, toolCalls: input.toolCalls }),
    toolCalls: [],
    latencyMs: input.latencyMs,
    tokensIn: input.tokensIn,
    tokensOut: input.tokensOut,
    cacheRead: input.cacheRead,
    cacheWrite: input.cacheWrite,
    costUsd,
    intent: "probe",
  })
}

function taskFromLog(session: string) {
  try {
    const row = db().query("SELECT instruction FROM calls WHERE session = ? AND kind = 'primary' AND instruction IS NOT NULL ORDER BY ts LIMIT 1").get(session) as { instruction: string } | null
    return row?.instruction ?? ""
  } catch {
    return ""
  }
}

// ---- rank types: candidate repository files ----

const SOURCE = /\.(py|ts|tsx|js|jsx|mjs|go|rs|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|scala|ex|exs)$/
const isTest = (f: string) => /(^|\/)(tests?|__tests__|spec)(\/|$)|(^|\/)test_[^/]+$|_test\.\w+$|\.(test|spec)\.\w+$/.test(f)

async function git(cwd: string, args: string[]) {
  if (!fs.existsSync(cwd)) return ""
  const child = Bun.spawn(["git", ...args], { cwd, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 })
  const text = await new Response(child.stdout).text()
  return (await child.exited) === 0 ? text : ""
}

/** Identifiers the task names: code spans, calls and dotted names. */
export function identifiers(task: string) {
  const found = new Set<string>()
  for (const m of task.matchAll(/`([^`\n]{1,80})`/g)) for (const id of m[1]!.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []) found.add(id)
  for (const m of task.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g)) found.add(m[1]!)
  const stop = new Set(["assert", "print", "return", "import", "from", "result", "expected", "self", "None", "True", "False", "def", "class", "lambda", "list", "dict", "set", "str", "int", "len", "range", "type", "isinstance"])
  return [...found].filter((id) => !stop.has(id)).slice(0, 12)
}

/** Ranked candidate files for a task: files that define the identifiers it names, then files whose paths match its words. */
export async function candidates(cwd: string, task: string, limit = 16) {
  const files = (await git(cwd, ["ls-files"])).split("\n").filter((f) => SOURCE.test(f)).slice(0, 20000)
  const ids = identifiers(task)
  const words = new Set((task.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []).filter((w) => w.length > 3))
  const score = new Map<string, number>()
  const add = (f: string, n: number) => score.set(f, (score.get(f) ?? 0) + n)
  if (ids.length) {
    const defs = await git(cwd, ["grep", "-l", "-E", `(def|class|function|func|fn|const|let|var)\\s+(${ids.join("|")})\\b`])
    for (const f of defs.split("\n").filter(Boolean)) add(f, 3)
    const uses = await git(cwd, ["grep", "-l", "-w", "-E", ids.join("|")])
    for (const f of uses.split("\n").filter(Boolean)) add(f, 1)
  }
  for (const f of files) for (const part of f.toLowerCase().split(/[\/._-]+/)) if (words.has(part)) add(f, 0.5)
  // Scored files first; the rest of the list is filled with shallow files, so a small repo still offers a choice.
  const ranked = files.sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0) || a.split("/").length - b.split("/").length || a.localeCompare(b))
  return {
    source: ranked.filter((f) => !isTest(f)).slice(0, limit),
    tests: ranked.filter(isTest).slice(0, limit),
  }
}

/** Runs beside the request, never before it: searching a large repository takes seconds. */
async function emitRank(s: Live, base: { session: string; step: number }) {
  const { rank, task } = s
  const c = await candidates(s.cwd, task)
  if (sessions.get(base.session) !== s) return
  const st: DecisionState = { task, step: 0 }
  if (c.source.length >= 2) {
    rank.files_to_read = Store.emit({ ...base, type: "files_to_read", kind: "rank", state: st, options: c.source, chooser: "agent" })!
    rank.files_to_edit = Store.emit({ ...base, type: "files_to_edit", kind: "rank", state: st, options: c.source, chooser: "agent" })!
  }
  if (c.tests.length >= 2) rank.tests_to_run = Store.emit({ ...base, type: "tests_to_run", kind: "rank", state: st, options: c.tests, chooser: "agent" })!
}

/** Test files a test command names (pytest paths and node ids, jest/vitest/bun paths). */
export function testTargets(command: string) {
  return [...new Set((command.match(/[\w./-]+\.(py|ts|tsx|js|jsx)\b/g) ?? []).filter(isTest))]
}

function finishRank(s: Live) {
  const events = s.events.slice(s.turnStart)
  const read = [...new Set(events.filter((e) => e.cls === "read").flatMap((e) => e.files))]
  const edited = [...new Set(events.filter((e) => e.cls === "edit").flatMap((e) => e.files))]
  const tests = [...new Set(events.filter((e) => e.cls === "run-tests").flatMap((e) => testTargets(e.command ?? "")))]
  const pick = (id: string | undefined, files: string[]) => {
    if (!id) return
    const record = Store.get(id)
    if (record) Store.update(id, { choice: files.filter((f) => record.options.includes(f)), meta: { all: files.slice(0, 20) } })
  }
  const { rank } = s
  const finish = () => {
    pick(rank.files_to_read, read)
    pick(rank.files_to_edit, edited)
    pick(rank.tests_to_run, tests)
  }
  if (s.ranking) void s.ranking.then(finish)
  else finish()
}

/** For tests. */
export function reset() {
  sessions.clear()
}
