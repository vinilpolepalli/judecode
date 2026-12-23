import path from "node:path"
import { writes } from "../decisions/check.ts"
import { attempt, keepOutput, mayStop, progress, stopNow, summary, tested, toolEvent, type ToolEvent, type Trail } from "../decisions/points.ts"
import { MIN_CHARS, TRIM_VERSION, trim } from "../decisions/trim.ts"
import type { DecisionState } from "../decisions/types.ts"
import { changesOf, outputClass, overlaps, readsOf, relative, toolName, type FileRead, type OutputClass } from "./actions.ts"
import { clean, tail } from "./clean.ts"
import type { Event, ToolCall, Usage } from "./events.ts"
import { inWork, Ledger, stepKind } from "./ledger.ts"
import { expand, Places, placesOf, type LeftOut } from "./place.ts"
import { hash, leaves, type Kind } from "./strings.ts"
import { counted, plain, testFilesIn, testRun } from "./tests.ts"
import { Trace } from "./trace.ts"

/**
 * Turns one context's events into labelled decisions in a single forward pass. The questions are the ones the live agent
 * asks, built by the same code (decisions/points.ts) at the same moments. Every label comes from what the agent did
 * next, never from what anyone said about it:
 *
 *   keep_output  a result over 2,000 characters arrived. "yes" when the agent later uses a string that only the part
 *                left out by `trim` had shown it, or asks for the same output again. Otherwise "no".
 *   stop_now     a step left changed files and a passing check. "no" when a later step of the same request changes the
 *                work again, "yes" when none does. A request that broke off has no "yes". What came after the request
 *                can still turn a "yes" into a "no" (settle.ts).
 *   is_done      the agent finished a request that changed files, and another request followed. "no" when that one had
 *                to change the same files again, otherwise "yes".
 *
 * It also notes every change to the work and every test run, from which settle.ts makes tests_to_run once all sessions
 * are read.
 */

/** Bumped whenever a rule here changes, so `judecode learn` labels everything again. */
export const LABEL_VERSION = 6

export type Type = "keep_output" | "stop_now" | "is_done"

export interface Found {
  readonly type: Type
  readonly ts: number
  readonly step: number
  /** Names the decision inside its session, the same on every run. */
  readonly key: string
  readonly call?: string
  readonly state: DecisionState
  /** What the agent did. */
  readonly choice: "yes" | "no"
  readonly label: "yes" | "no"
  readonly source: string
  readonly meta: Record<string, unknown>
}

export interface Totals {
  steps: number
  results: number
  /** Results over the trim's limit, and why some of them ask no question. */
  long: number
  alreadyCut: number
  leftWhole: number
  /** Calls in projects the user leaves out, and decisions about them. */
  leftOut: number
  dropped: Partial<Record<Type | "tests_to_run", number>>
  /** Tokens per model. */
  usage: Record<string, Usage & { readonly steps: number }>
}

/** One change to the work. */
export interface Change {
  readonly ts: number
  readonly request: number
  /** The project's folder, or "" when the file is in none. */
  readonly project: string
  readonly file: string
}

/** One test run, with what had changed in its project since the one before. */
export interface Run {
  readonly ts: number
  readonly step: number
  readonly call: string
  readonly project: string
  readonly state: DecisionState
  readonly changed: string[]
  readonly ran: string[]
  readonly wide: boolean
  readonly check: "pass" | "fail" | null
  readonly failed: string[]
  readonly seconds: number
  /** Test files that turned up in this session's output since the run before. */
  readonly seen: string[]
}

export interface Labelled {
  readonly found: Found[]
  readonly changes: Change[]
  readonly runs: Run[]
  readonly totals: Totals
  readonly first: number
  readonly last: number
}

interface Long {
  readonly ts: number
  readonly step: number
  readonly at: number
  readonly call: string
  readonly state: DecisionState
  readonly model?: string
  readonly meta: { readonly class: OutputClass; readonly asked: string; readonly characters: number; readonly view: number }
  readonly strings: Partial<Record<Kind, number>>
  again: boolean
  firstUse?: number
  /** Model calls that sent this result again, before the conversation was summarised. */
  later?: number
}

interface Check {
  readonly ts: number
  readonly step: number
  readonly at: number
  readonly call: string
  readonly state: DecisionState
  readonly spent: Usage
  /** Tests passed on the work as it is: what the fixed rule stops on. */
  readonly rule: boolean
  readonly files: ReadonlyArray<string>
  readonly mark: number
  changedAfter: boolean
}

interface Done {
  readonly ts: number
  readonly step: number
  readonly key: string
  readonly state: DecisionState
  readonly files: ReadonlySet<string>
}

/** How an agent hands back its result when that takes a tool call instead of a last message. */
const HANDBACK = /structuredoutput|handback|wrap_up/i
/** The tools whose long results the live agent may trim. */
const TRIMMABLE = new Set(["execute", "shell", "read", "grep", "glob", "list", "webfetch", "websearch"])
/** How a person's next message starts when what they got is not what they asked for. */
const CORRECTION = /^\W*(no|nope|wrong|undo|revert|redo|try again|not (what|working|fixed|done|right)|(that|this|it)('?s| is| does| did)?( ?n[o']t| still| wrong)|still (not|broken|fail|wrong|the same)|(does|did|is|was)n'?t|you (forgot|missed|broke|did ?n[o']t)|why (did|didn'?t|is|isn'?t|does|doesn'?t) (you|it|this|that))\b/i
const NOTHING: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
const DECISIVE: ReadonlyArray<Kind> = ["path", "name", "number", "line"]

const add = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, output: a.output + b.output })
const minus = (a: Usage, b: Usage): Usage => ({ input: a.input - b.input, cacheRead: a.cacheRead - b.cacheRead, cacheWrite: a.cacheWrite - b.cacheWrite, output: a.output - b.output })

export async function label(events: AsyncIterable<Event>, options: { leftOut?: LeftOut } = {}): Promise<Labelled> {
  const found: Found[] = []
  const changes: Change[] = []
  const runs: Run[] = []
  const totals: Totals = { steps: 0, results: 0, long: 0, alreadyCut: 0, leftWhole: 0, leftOut: 0, dropped: {}, usage: {} }
  const { leftOut } = options
  /** Calls made in a project that is left out. */
  const away = new Set<string>()
  let first = 0
  let last = 0

  // The context: what is open, and what has been read or run since it was last summarised.
  const trace = new Trace<Long>()
  const calls = new Map<string, ToolCall>()
  const calledAt = new Map<string, number>()
  const longs: Long[] = []
  let window: Long[] = []
  let reads: (FileRead & { readonly owner: Long })[] = []
  let ran = new Map<number, { readonly owner: Long; readonly output: number }>()
  let cwd: string | undefined
  let model: string | undefined
  let spent = NOTHING

  // The request being worked on.
  let task = ""
  let requests = 0
  let step = 0
  let said = ""
  let actions: ToolEvent[] = []
  let files = new Set<string>()
  let checks: Check[] = []
  let ledger = new Ledger()
  /** The request itself is about a project that is left out. */
  let outside = false
  /** Work changed in this request, and per project since its last test run. */
  let work = new Set<string>()
  const places = new Places()
  const untested = new Map<string, Set<string>>()
  const noticed = new Map<string, Set<string>>()
  let ended: { ts: number; call: string } | undefined
  let lastStep: { ts: number; closing: boolean } | undefined
  let done: Done | undefined

  const trail = (): Trail => ({ task, step, events: actions, said })

  /** The next step is about to start, after one that changed something or ran a check. */
  const askToStop = () => {
    if (ended && work.size && mayStop(actions)) checks.push({ ts: ended.ts, step, at: totals.steps, call: ended.call, spent, rule: tested(actions), files: [...work], mark: ledger.mark(), changedAfter: false, state: stopNow(trail()) })
    ended = undefined
  }

  /** Keeps a decision unless what it shows is about a project that is left out. */
  const keep = (f: Found) => {
    if (outside || leftOut?.names(shown(f.state))) totals.dropped[f.type] = (totals.dropped[f.type] ?? 0) + 1
    else found.push(f)
  }

  const closeRequest = (next = "") => {
    const finished = lastStep?.closing ?? false
    for (const c of checks) {
      if (!c.changedAfter && !finished) continue
      const answer = c.changedAfter ? "no" : "yes"
      keep({
        type: "stop_now",
        ts: c.ts,
        step: c.step,
        key: c.call,
        call: c.call,
        state: c.state,
        choice: totals.steps - c.at <= 1 ? "yes" : "no",
        label: answer,
        source: answer === "no" ? "a later step changed the work" : "no later step changed the work",
        meta: { stepsAfter: totals.steps - c.at, spentAfter: minus(spent, c.spent), model, request: requests, turn: answer, rule: c.rule, files: c.files, after: ledger.after(c.mark), ...(CORRECTION.test(next) ? { corrected: true } : {}) },
      })
    }
    if (done) {
      const again = [...files].some((f) => done!.files.has(f))
      keep({
        type: "is_done",
        ts: done.ts,
        step: done.step,
        key: done.key,
        state: done.state,
        choice: "yes",
        label: again ? "no" : "yes",
        source: again ? "the next request changed the same files again" : "the next request left those files alone",
        meta: { model },
      })
    }
    done = finished && files.size && lastStep ? { ts: lastStep.ts, step, key: `request:${requests}`, state: attempt(trail()), files } : undefined
    checks = []
  }

  const closeWindow = () => {
    for (const o of window) o.later = totals.steps - o.at
    window = []
    reads = []
    ran = new Map()
  }

  for await (const event of events) {
    if ("ts" in event && event.ts) {
      first ||= event.ts
      last = Math.max(last, event.ts)
    }
    switch (event.type) {
      case "context":
        trace.show(event.text)
        break

      case "compact":
        closeWindow()
        trace.forget()
        break

      case "prompt": {
        trace.show(event.text)
        cwd = event.cwd ?? cwd
        // A notice from the harness goes on with the same request.
        if (event.by === "system" && requests) break
        if (requests) closeRequest(event.by === "user" ? event.text : "")
        const text = clean(event.text.slice(0, 4000)).trim()
        outside = leftOut?.names(event.text) ?? false
        task = requests ? `${task.slice(0, 400)}\nfollow-up: ${text.slice(0, 1000)}` : text.slice(0, 1400)
        outside ||= leftOut?.names(task) ?? false
        requests++
        ledger = new Ledger()
        work = new Set()
        step = 0
        said = ""
        actions = []
        files = new Set()
        ended = undefined
        lastStep = undefined
        break
      }

      case "step": {
        askToStop()
        totals.steps++
        step++
        said = leftOut?.names(event.text) ? "" : clean(event.text.slice(0, 4_000)).slice(0, 600)
        cwd = event.cwd ?? cwd
        model = event.model ?? model
        const used = event.usage ?? NOTHING
        spent = add(spent, used)
        const key = model ?? "unknown"
        const sum = totals.usage[key] ?? { ...NOTHING, steps: 0 }
        totals.usage[key] = { ...add(sum, used), steps: sum.steps + 1 }

        const now = totals.steps
        const use = (owner: Long, kind: Kind) => {
          owner.strings[kind] = (owner.strings[kind] ?? 0) + 1
          if (kind !== "word") owner.firstUse ??= now - owner.at
        }
        trace.use(event.text, use)
        ledger.step(event)
        for (const call of event.calls) {
          calls.set(call.id, call)
          calledAt.set(call.id, event.ts)
          if (leftOut?.call({ ...call, name: toolName(call.name) }, cwd, leaves(call.input))) {
            away.add(call.id)
            continue
          }
          trace.use(leaves(call.input), use)
          const later = readsOf(call).map((r) => ({ ...r, file: absolute(cwd, call, r.file) }))
          for (const r of reads) if (later.some((l) => l.file === r.file && overlaps(r, l))) r.owner.again = true
        }
        lastStep = { ts: event.ts, closing: event.calls.every((c) => HANDBACK.test(c.name)) }
        break
      }

      case "result": {
        totals.results++
        if (away.delete(event.call)) {
          calls.delete(event.call)
          totals.leftOut++
          ledger.result(event.ts, "other")
          break
        }
        const made = calls.get(event.call) ?? { id: event.call, name: "unknown", input: {} }
        const call = plainly({ ...made, name: toolName(made.name) })
        calls.delete(event.call)
        const command = shellCommand(call)
        // Only a command has an exit code; a reader may give one to every tool.
        const seen = toolEvent({ tool: call.name, input: call.input, ok: event.ok, exit: command === undefined ? null : event.exit, output: command === undefined ? event.output : counted(event.output) })
        // The start of a test run's output can show a failure, but not that there was none.
        const run = event.cut && seen.check === "pass" && event.exit === null ? { ...seen, check: undefined } : seen
        actions.push({ ...run, files: run.files.map(clean), command: command && clean(command), excerpt: !run.ok || run.check ? tail(event.output, 600) : "" })
        // A look at the code without the change ("git stash", tests, "git stash pop") puts everything back.
        const changed = event.ok ? changesOf(call).filter((f) => f !== "work tree" || writes(command ?? "")) : []
        const same = command === undefined ? undefined : ran.get(hash(command))
        if (same && same.output === hash(event.output)) same.owner.again = true

        ask: if (event.output.length > MIN_CHARS) {
          totals.long++
          if (event.saved || event.cut) {
            totals.alreadyCut++
            trace.show(event.output)
            break ask
          }
          const cut = trim(event.output, { tool: call.name, command, exitCode: run.exit })
          if (!cut.removed || !TRIMMABLE.has(call.name)) {
            totals.leftWhole++
            trace.show(event.output)
            break ask
          }
          const long: Long = {
            ts: event.ts,
            step,
            at: totals.steps,
            call: event.call,
            model,
            strings: {},
            again: false,
            meta: { class: outputClass(call), asked: clean(leaves(call.input).slice(0, 4000)).slice(0, 300), characters: event.output.length, view: cut.view.length },
            state: keepOutput(trail(), { tool: call.name, intent: run.intent, exit: run.exit, output: event.output }, cut),
          }
          longs.push(long)
          window.push(long)
          trace.show(cut.view)
          trace.hide(cut.removed, long)
          for (const r of readsOf(call)) reads.push({ ...r, file: absolute(cwd, call, r.file), owner: long })
          if (command !== undefined) ran.set(hash(command), { owner: long, output: hash(event.output) })
        } else trace.show(event.output)

        if (run.edit || run.check) ended = { ts: event.ts, call: event.call }
        const place = absolute(cwd, call, ".")
        if (command !== undefined) places.enter(place)
        const inside = changed.map((f) => (f === "work tree" ? place : absolute(cwd, call, f))).filter((f, i) => (changed[i] === "work tree" ? Boolean(places.of(f)) : inWork(f, places.of(f) !== undefined)))
        ledger.result(event.ts, stepKind(run, call, inside.length > 0))
        const home = places.of(place)
        if (home) {
          const found = testFilesIn(event.output, home, place)
          if (found.length) noticed.set(home, new Set([...(noticed.get(home) ?? []), ...found].slice(0, 400)))
        }
        const ranTests = command === undefined ? undefined : testRun(command, event.output, run.check === "fail")
        if (ranTests) {
          const project = places.of(place) ?? ""
          const before = actions.slice(0, -1)
          const state = { task, step, recent: before.slice(-5).map(summary), facts: { ...progress(before) } }
          const about = outside || leftOut?.names(shown(state))
          if (about) totals.dropped.tests_to_run = (totals.dropped.tests_to_run ?? 0) + 1
          runs.push({
            ts: event.ts,
            step,
            call: event.call,
            project,
            state: about ? {} : state,
            changed: [...(untested.get(project) ?? [])],
            ran: ranTests.files,
            wide: ranTests.wide,
            check: run.check ?? null,
            failed: ranTests.failed,
            seen: [...(noticed.get(project) ?? [])],
            seconds: Math.max(0, event.ts - (calledAt.get(event.call) ?? event.ts)) / 1000,
          })
          untested.delete(project)
          noticed.delete(project)
        }
        if (inside.length) {
          for (const f of inside) {
            const project = places.of(f) ?? ""
            const file = changed.includes("work tree") && inside.length === 1 ? "" : project ? path.relative(project, f) : f
            work.add(`${project}|${file}`)
            changes.push({ ts: event.ts, request: requests, project, file })
            if (file) untested.set(project, (untested.get(project) ?? new Set()).add(file))
          }
          for (const c of checks) c.changedAfter = true
        }
        if (changed.length) {
          for (const f of changed) files.add(relative(cwd, f))
          const gone = new Set(changed.map((f) => absolute(cwd, call, f)))
          reads = changed.includes("work tree") ? [] : reads.filter((r) => !gone.has(r.file))
          ran = new Map()
        }
        break
      }
    }
  }
  closeRequest()
  closeWindow()

  for (const o of longs) {
    const answer = needed(o.strings, o.again)
    outside = false
    keep({
      type: "keep_output",
      ts: o.ts,
      step: o.step,
      key: o.call,
      call: o.call,
      state: o.state,
      choice: "yes",
      label: answer ? "yes" : "no",
      source: o.again ? "the agent asked for the same output again" : answer ? "the agent used a string only the full output showed" : "nothing only the full output showed was used",
      meta: { ...o.meta, trim: TRIM_VERSION, strings: o.strings, again: o.again, later: o.later, firstUse: o.firstUse, model: o.model },
    })
  }
  return { found, changes, runs, totals, first, last }
}

/** The keep_output rule, on its own so a different one can be tried on the stored counts. */
export function needed(strings: Partial<Record<Kind, number>>, again: boolean) {
  return again || DECISIVE.some((kind) => (strings[kind] ?? 0) > 0)
}

function shellCommand(call: ToolCall) {
  const command = (call.input as { command?: unknown } | undefined)?.command
  return typeof command === "string" ? command : undefined
}

/** A path as the call meant it, including the folder its command goes to. */
function absolute(cwd: string | undefined, call: ToolCall, file: string) {
  if (/^[~/]/.test(file) && file !== ".") return path.resolve(expand(file))
  return path.resolve(placesOf(call, cwd)[0] ?? cwd ?? "/", file)
}

/** The call with its program in sight: "$PY -m pytest" is python. */
function plainly(call: ToolCall): ToolCall {
  const command = shellCommand(call)
  return command === undefined ? call : { ...call, input: { ...(call.input as object), command: plain(command) } }
}

const shown = (state: DecisionState) => [state.task, state.said, ...(state.recent ?? [])].join("\n")
