import type { ToolEvent } from "../decisions/points.ts"
import { programs } from "../signature.ts"
import type { ToolCall, Usage } from "./events.ts"

/** What each step of a request took and what it was for, to tell what stopping earlier would have saved. */

/** From what matters most to a request to what matters least. */
const KINDS = ["change", "effect", "other", "check", "look", "talk"] as const
export type StepKind = (typeof KINDS)[number]

export interface After {
  readonly steps: number
  readonly seconds: number
  readonly usd: number
  /** The same, for the steps that only looked at things or ran checks again. */
  readonly spare: { readonly steps: number; readonly seconds: number; readonly usd: number }
  /** Steps that committed, pushed, posted or otherwise did something others can see. */
  readonly effects: number
}

interface Entry {
  readonly ts: number
  end: number
  kind: StepKind
  readonly usd: number
}

/** A step that starts long after the last one ended waited for a person or a timer, not for the model. */
const LONGEST_THINK = 180_000
const AFTER_REST = 30_000

/**
 * List prices: dollars per million input and output tokens, and what a cache read costs as a share of input. Writing to
 * the cache costs a quarter more than input for five minutes, and twice as much for an hour.
 */
const LIST: [RegExp, input: number, output: number, read: number][] = [
  [/haiku-5-5/, 0.1, 0.5, 0.1],
  [/haiku/, 1, 5, 0.1],
  [/sonnet-5-[56]/, 2, 10, 0.05],
  [/sonnet-5/, 2, 10, 0.1],
  [/sonnet/, 3, 15, 0.1],
  [/opus-5-[56]/, 4, 20, 0.05],
  [/opus/, 5, 25, 0.1],
  [/(fable|mythos)-5-2/, 8, 40, 0.025],
  [/(fable|mythos)-5-1/, 10, 50, 0.025],
  [/fable|mythos/, 10, 50, 0.1],
]

export function dollars(model: string | undefined, u: Usage | undefined) {
  const price = LIST.find(([name]) => name.test(model ?? ""))
  if (!price || !u) return 0
  const [, input, output, read] = price
  const hour = u.cacheWriteHour ?? 0
  return ((u.input + read * u.cacheRead + 1.25 * (u.cacheWrite - hour) + 2 * hour) * input + u.output * output) / 1_000_000
}

export class Ledger {
  #steps: Entry[] = []

  step(e: { ts: number; model?: string; usage?: Usage; usd?: number }) {
    this.#steps.push({ ts: e.ts, end: e.ts, kind: "talk", usd: e.usd ?? dollars(e.model, e.usage) })
  }

  result(ts: number, kind: StepKind) {
    const s = this.#steps.at(-1)
    if (!s) return
    s.end = Math.max(s.end, ts)
    if (KINDS.indexOf(kind) < KINDS.indexOf(s.kind)) s.kind = kind
  }

  /** Where the request is now. */
  mark = () => this.#steps.length

  after(mark: number): After {
    const sum = { steps: 0, seconds: 0, usd: 0, spare: { steps: 0, seconds: 0, usd: 0 }, effects: 0 }
    this.#steps.slice(mark).forEach((s, i) => {
      const before = this.#steps[mark + i - 1]
      const think = before ? Math.min(Math.max(0, s.ts - before.end), before.kind === "talk" ? AFTER_REST : LONGEST_THINK) : 0
      const seconds = (think + s.end - s.ts) / 1000
      sum.steps++
      sum.seconds += seconds
      sum.usd += s.usd
      if (s.kind === "effect") sum.effects++
      if (s.kind !== "check" && s.kind !== "look") return
      sum.spare.steps++
      sum.spare.seconds += seconds
      sum.spare.usd += s.usd
    })
    return sum
  }

  total = () => this.after(0)
}

const EFFECT = /^(git\s+(?:-[Cc]\s+\S+\s+)*(commit|push|tag|merge|rebase)\b|gh\s+(pr|issue|release|repo|workflow|run)\s+(create|edit|comment|review|close|merge|ready|reopen|fork|delete|rerun|sync)\b|gh\s+api\b.*(-X\s*(POST|PATCH|PUT|DELETE)|\s-[fF]\s|--input|--method)|curl\b.*(-X\s*(POST|PUT|PATCH|DELETE)|\s-d\s|--data)|(npm|bun|pnpm|yarn|uv|twine|cargo)\s+(publish|upload)\b)/
/** Tools whose calls others see, or that start work elsewhere. */
const ACTS = /^(pr|issue|thread|subagent|captain|automation|goal|slack|transfer|expose|environment|request|computer|browser|image|mobile|drive)_|^(subagent|mcp__.*|skill)$/

export function stepKind(run: ToolEvent, call: ToolCall, changed: boolean): StepKind {
  if (changed) return "change"
  if (run.command === undefined) return ACTS.test(call.name) ? "effect" : run.cls === "read" || run.cls === "locate" ? "look" : run.cls === "edit" ? "other" : "other"
  if (programs(run.command).some((p) => EFFECT.test(p))) return "effect"
  if (run.check || run.cls === "run-tests" || run.intent === "lint") return "check"
  return run.cls === "read" || run.cls === "locate" ? "look" : "other"
}

const ASIDE = /\/\.capy\/(work|drive|artifacts|files|tool-outputs)\/|\/scratchpad\/|^(\/private)?\/(tmp|var)\/|\/\.(claude|cache|venv)\/|\/site-packages\//
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|scala|ex|exs|sh|sql|css|scss|html|vue|svelte|toml|cfg|ya?ml|json|pyx|pyi)$/

/** A change to the work, not a note, a report or a helper script beside it. */
export const inWork = (file: string, inProject: boolean) => (inProject ? !/\/\.capy\/drive\/|\/site-packages\/|\/\.venv\//.test(file) : CODE.test(file) && !ASIDE.test(file))
