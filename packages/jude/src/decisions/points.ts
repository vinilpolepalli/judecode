import path from "node:path"
import { commandOf, filesOf, runsTests, toolIntent, type ToolCallShape } from "../signature.ts"
import { checkResult, isCheck, writes } from "./check.ts"
import type { Trimmed } from "./trim.ts"
import type { DecisionState } from "./types.ts"

/**
 * What the decision model is shown at each decision point, built from the session so far. Pure: the live loop and the
 * importer of old chats both build their questions here, so a model trained on one reads the other the same way.
 */

/** One finished tool call. Code mode's `execute` is not one: the tools its script ran are. */
export interface ToolEvent {
  readonly tool: string
  readonly intent: string
  readonly cls: string
  readonly files: string[]
  readonly ok: boolean
  readonly exit?: number | null
  /** Set when it ran tests, a type check or a linter that says how it went. */
  readonly check?: "pass" | "fail"
  /** Changed the work tree. */
  readonly edit: boolean
  readonly excerpt: string
  readonly command?: string
}

/** Tool class of one tool call, for next_tool and for comparing two proposed steps. */
export function toolClass(intent: string) {
  if (intent === "read") return "read"
  if (intent === "locate" || intent === "git-inspect") return "locate"
  if (intent === "edit" || intent === "multi-edit") return "edit"
  if (intent === "run-tests") return "run-tests"
  if (intent === "plan") return "plan"
  if (intent.startsWith("shell") || ["lint", "build", "install"].includes(intent)) return "shell"
  return "other"
}

export interface ToolRun {
  readonly tool: string
  readonly input: unknown
  readonly ok: boolean
  readonly exit?: number | null
  readonly output: string
}

export function toolEvent(run: ToolRun, name: (file: string) => string = (file) => file): ToolEvent {
  const call: ToolCallShape = { name: run.tool, input: run.input }
  const input = run.input as { command?: unknown } | null | undefined
  const command = typeof input === "object" && input && "command" in input ? String(input.command) : undefined
  const intent = command !== undefined && isCheck(command) ? "run-tests" : toolIntent(call)
  const check = command === undefined ? undefined : checkResult(command, run.output, run.exit)
  const cls = toolClass(intent)
  return {
    tool: run.tool,
    intent,
    cls,
    files: filesOf(call).map(name),
    ok: run.ok && (run.exit === undefined || run.exit === null || run.exit === 0) && check !== "fail",
    exit: run.exit,
    check,
    edit: run.ok && (cls === "edit" || (command !== undefined && writes(command))),
    excerpt: run.output.slice(-600),
    command,
  }
}

/** Files a code mode script wrote itself (Bun.write), which no inner tool call reports. */
export function scriptEdit(files: string[]): ToolEvent {
  return { tool: "execute", intent: "edit", cls: "edit", files, ok: true, edit: true, excerpt: "" }
}

/** One line per action for the question's "recent" list. */
export function summary(e: ToolEvent) {
  const files = e.files.map((f) => path.basename(f)).slice(0, 3).join(",")
  const status = e.check ? `check ${e.check}` : e.ok ? "ok" : `FAILED${e.exit !== undefined && e.exit !== null ? ` exit=${e.exit}` : ""}`
  const what = !files && e.command ? ` ${commandOf({ command: e.command }).replace(/\s+/g, " ").slice(0, 70)}` : files ? ` ${files}` : ""
  const tail = e.excerpt.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim().slice(-110)
  return `${e.intent}${what} ${status}${tail && (!e.ok || e.check) ? `: ${tail}` : ""}`
}

/** The session so far, as every decision point sees it. */
export interface Trail {
  readonly task: string
  /** Model steps taken in this turn: the last one is the step that just ran its tools, or that just stopped. */
  readonly step: number
  /** This turn's tool calls, oldest first. */
  readonly events: ReadonlyArray<ToolEvent>
  /** What the agent wrote in its latest step. */
  readonly said?: string
  /** What the turn changed, as a unified diff. */
  readonly diff?: string
}

/** How many of the latest items in a row hold. */
const streak = <T>(items: ReadonlyArray<T>, holds: (item: T) => boolean) => {
  const broken = items.findLastIndex((x) => !holds(x))
  return items.length - 1 - broken
}

const same = (a: ToolEvent, b: ToolEvent) => a.intent === b.intent && a.command === b.command && a.files.join() === b.files.join()

export function progress(events: ReadonlyArray<ToolEvent>) {
  const checks = events.filter((e) => e.check)
  const lastEdit = events.findLastIndex((e) => e.edit)
  const lastCheck = events.findLastIndex((e) => e.check)
  const last = events.at(-1)
  return {
    edits: events.filter((e) => e.edit).length,
    checks: checks.length,
    failed_checks: checks.filter((e) => e.check === "fail").length,
    last_check: checks.at(-1)?.check ?? "none",
    checked_after_last_edit: lastEdit >= 0 && lastCheck >= lastEdit,
    failing_in_a_row: streak(checks, (e) => e.check === "fail"),
    files_edited: new Set(events.filter((e) => e.edit).flatMap((e) => e.files)).size,
    failed_tools: events.filter((e) => !e.ok && !e.check).length,
    repeats: last ? streak(events, (e) => same(e, last)) - 1 : 0,
    tools: events.length,
  }
}

const recent = (events: ReadonlyArray<ToolEvent>) => events.slice(-5).map(summary)

/** Changed lines only, with each file's name: context lines tell the model little and cost it time. */
export function shortDiff(diff: string, max = 1_800) {
  const lines: string[] = []
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) lines.push(`file ${line.slice(4).replace(/^b\//, "")}`)
    else if (/^[+-]/.test(line) && !line.startsWith("--- ") && line.slice(1).trim()) lines.push(line)
  }
  const text = lines.join("\n")
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters]` : text
}

function diffFacts(diff: string) {
  const files = [...diff.matchAll(/^\+\+\+ (?:b\/)?(\S+)/gm)].map((m) => m[1]!)
  const isTest = (f: string) => /(^|\/)(tests?|__tests__|spec|testing)(\/|$)|(^|\/)test_[^/]+$|_test\.\w+$|\.(test|spec)\.\w+$/.test(f)
  return {
    files_changed: files.length,
    test_files_changed: files.filter(isTest).length,
    lines_added: (diff.match(/^\+(?!\+\+ )/gm) ?? []).length,
    lines_removed: (diff.match(/^-(?!-- )/gm) ?? []).length,
  }
}

const words = (text: string) => new Set(text.match(/[A-Za-z_][\w.]{3,}/g) ?? [])

/** The names the task uses for code: identifiers and dotted names. */
const codeNames = (task: string) => [...words(task)].filter((w) => /[_.]|[a-z][A-Z]/.test(w))

/**
 * keep_output: does the agent need more of a long tool result than its trimmed view? The trail's events include the
 * call that made the result.
 */
export function keepOutput(trail: Trail, result: { tool: string; intent: string; exit?: number | null; output: string }, trimmed: Trimmed): DecisionState {
  const cut = words(trimmed.removed)
  const kept = words(trimmed.view)
  const asked = codeNames(trail.task)
  return {
    task: trail.task,
    step: trail.step,
    recent: recent(trail.events),
    facts: {
      tool: result.tool,
      command: result.intent,
      exit: result.exit ?? "none",
      characters: result.output.length,
      lines: result.output.split("\n").length,
      kept_share: Number((trimmed.view.length / result.output.length).toFixed(2)),
      // Names from the task that only the part left out mentions.
      task_names_cut: asked.filter((w) => cut.has(w) && !kept.has(w)).length,
      edits: progress(trail.events).edits,
    },
  }
}

/** stop_now is asked after a step that changed something and ended with a passing check. */
export function mayStop(events: ReadonlyArray<ToolEvent>) {
  const p = progress(events)
  return p.edits > 0 && p.last_check === "pass" && p.checked_after_last_edit
}

/** Tests passed on the work as it is now: a linter or a type check alone is not enough for the fixed stop rule. */
export function tested(events: ReadonlyArray<ToolEvent>) {
  return events.slice(Math.max(0, events.findLastIndex((e) => e.edit))).some((e) => e.check === "pass" && runsTests(e.command ?? ""))
}

export function stopNow(trail: Trail): DecisionState {
  return state(trail)
}

/** is_done and escalate: the agent stopped, or is stuck. */
export function attempt(trail: Trail): DecisionState {
  return state(trail)
}

function state(trail: Trail): DecisionState {
  return {
    task: trail.task,
    step: trail.step,
    recent: recent(trail.events),
    facts: { ...progress(trail.events), ...(trail.diff === undefined ? {} : diffFacts(trail.diff)) },
    ...(trail.said ? { said: trail.said } : {}),
    ...(trail.diff ? { diff: shortDiff(trail.diff) } : {}),
  }
}
