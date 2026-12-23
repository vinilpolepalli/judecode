/**
 * Decision types. Every place the agent makes a choice emits a decision record of a type (an open set: any string).
 * A type has a question kind and, optionally, a spec here. A type without a spec still records, labels (when the
 * emitter passes a label), trains and gates with the defaults below: adding a type needs no factory change.
 */

export type QuestionKind = "yesno" | "choice" | "rank" | "score"
export type Chooser = "frontier" | "agent" | "jude" | "rule" | "user"

export interface TypeSpec {
  readonly kind: QuestionKind
  /** The typed question the decision model answers. */
  readonly question: string
  /** Yes/no types: the answer that makes Jude change what the agent does. Choice/rank types act on any answer. */
  readonly act?: string
  /** What Jude does in the loop when the type is ON and the model is confident. Undefined: recorded, no lever yet. */
  readonly lever?: string
  /** Pre-registered gate floor: the Wilson 95% lower bound of accuracy on the covered holdout records. */
  readonly floor: number
  /** Shadow checks: disagreement with the agent's own choice above this switches the type off. */
  readonly maxDisagree: number
  /** Labelled records needed before the type gets a dataset (overridable in config). */
  readonly minRecords: number
  /** The short notice shown once in the TUI when the type switches on. */
  readonly notice?: string
  /** Leave the task text out of the question: the choice depends on the loop's state, and the text invites memorising. */
  readonly omitTask?: boolean
  /** Trained as a small regression that runs in the agent's own process (heads.ts), not as part of the LoRA. */
  readonly head?: boolean
  /** Asked again and again, but acting ends the matter: per session only the first act counts. */
  readonly once?: boolean
}

export const TOOL_CLASSES = ["read", "locate", "edit", "run-tests", "shell", "plan", "answer", "other"] as const
export const RETRY_OPTIONS = ["retry", "replan", "ask"] as const

export const SEED: Record<string, TypeSpec> = {
  model_tier: {
    kind: "yesno",
    question: "Can the cheap model take the agent's next step and do what the frontier model would do?",
    act: "yes",
    lever: "the step runs on the cheap tier",
    floor: 0.75,
    maxDisagree: 0.35,
    minRecords: 60,
    omitTask: true,
    notice: "Jude now picks the model for routine steps: cheaper steps, same actions.",
  },
  task_tier: {
    kind: "choice",
    question: "Which is the cheapest model that will solve this task? The whole session runs on it.",
    lever: "the whole session runs on the chosen model (its prompt cache stays intact)",
    floor: 0.6,
    maxDisagree: 0.5,
    minRecords: 40,
    notice: "Jude now picks the model for each task: the cheapest one that solves tasks like it.",
  },
  escalate: {
    kind: "yesno",
    question: "The session is stuck or has stopped. Should a stronger model take over the task now?",
    act: "yes",
    lever: "the session moves up one tier with a short summary",
    floor: 0.5,
    maxDisagree: 0.5,
    minRecords: 40,
    head: true,
    once: true,
    notice: "Jude now hands a task to a stronger model when the cheaper one gets stuck.",
  },
  keep_output: {
    kind: "yesno",
    question: "Does the agent need more of this output than the trimmed view?",
    act: "no",
    lever: "the agent gets the trimmed view, with the path of the full output",
    floor: 0.7,
    maxDisagree: 0.4,
    minRecords: 60,
    head: true,
    notice: "Jude now trims long tool output the agent will not need. The full output stays on disk.",
  },
  stop_now: {
    kind: "yesno",
    question: "Is the work finished, so that the agent should stop now?",
    act: "yes",
    lever: "the turn ends without another model call",
    floor: 0.8,
    maxDisagree: 0.3,
    minRecords: 60,
    head: true,
    once: true,
    notice: "Jude now ends a turn as soon as the change is made and its check passes.",
  },
  next_tool: {
    kind: "choice",
    question: "Which kind of tool should the agent use next?",
    floor: 0.7,
    maxDisagree: 0.4,
    minRecords: 60,
  },
  files_to_read: {
    kind: "rank",
    question: "Which of these repository files does the agent need to read for this task?",
    floor: 0.6,
    maxDisagree: 0.5,
    minRecords: 30,
  },
  files_to_edit: {
    kind: "rank",
    question: "Which of these repository files will the accepted fix change?",
    floor: 0.6,
    maxDisagree: 0.5,
    minRecords: 30,
  },
  tests_to_run: {
    kind: "rank",
    question: "Which of these test files exercise this task's change?",
    floor: 0.6,
    maxDisagree: 0.5,
    minRecords: 30,
  },
  is_done: {
    kind: "yesno",
    question: "The agent says it has finished. Is the task really done (accepted, tests green)?",
    act: "no",
    lever: "the agent is asked to verify once more before it stops",
    floor: 0.5,
    maxDisagree: 0.5,
    minRecords: 30,
    head: true,
    notice: "Jude now checks whether a task is really done before the agent stops.",
  },
  retry_or_replan: {
    kind: "choice",
    question: "The last step failed. Should the agent retry the same approach, replan, or ask the user?",
    floor: 0.7,
    maxDisagree: 0.4,
    minRecords: 30,
  },
}

export function spec(type: string, fallback?: { kind?: QuestionKind; question?: string }): TypeSpec {
  return (
    SEED[type] ?? {
      kind: fallback?.kind ?? "choice",
      question: fallback?.question ?? `Pick the right option for ${type.replace(/_/g, " ")}.`,
      floor: 0.75,
      maxDisagree: 0.3,
      minRecords: 30,
    }
  )
}

export interface DecisionState {
  readonly task?: string
  readonly step?: number
  readonly recent?: ReadonlyArray<string>
  readonly facts?: Readonly<Record<string, string | number | boolean>>
  /** What the agent wrote in its latest step. */
  readonly said?: string
  /** The changed lines so far (points.shortDiff). */
  readonly diff?: string
  /** A type without a seed spec can carry its own question. */
  readonly question?: string
}

export interface DecisionRecord {
  readonly id: string
  readonly type: string
  readonly session: string | null
  readonly ts: number
  readonly step: number | null
  readonly call_id: string | null
  readonly kind: QuestionKind
  readonly state: DecisionState
  readonly options: string[]
  /** What was done: one option, or a list for rank types. */
  readonly choice: string | string[] | null
  readonly chooser: Chooser
  /** The decision model's answer, when it was asked. */
  readonly proposal: Proposal | null
  readonly shadow: boolean
  /** In a shadow check: what the agent (frontier) would have chosen. */
  readonly agent_choice: string | string[] | null
  readonly meta: Record<string, unknown>
  /** The right answer, from outcomes (one option, or the right options for rank types). */
  readonly label: string | string[] | null
  /** 1 when the choice taken matched the label, 0 when not. */
  readonly label_value: number | null
  readonly label_source: string | null
  readonly tag: string | null
}

export interface Proposal {
  readonly choice: string
  readonly p: number
  readonly probs: Record<string, number>
  readonly threshold: number
  readonly model: string
  readonly latencyMs: number
  readonly acted: boolean
}
