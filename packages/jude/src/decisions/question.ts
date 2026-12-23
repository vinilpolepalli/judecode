import { spec, type DecisionRecord, type DecisionState, type QuestionKind } from "./types.ts"

/**
 * A decision record as a typed question for the decision model. The same renderer builds training examples and live
 * questions, so they match exactly. Answers are single tokens ("yes"/"no", or option letters), so the model scores
 * every option in one forward pass and returns a probability per option; nothing is generated as free text.
 */

export const LETTERS = "ABCDEFGHIJKLMNOPQRST".split("")
export const MAX_OPTIONS = LETTERS.length

export interface Question {
  readonly prompt: string
  /** The answer token for each option, in option order. */
  readonly answers: string[]
  readonly options: string[]
}

const cut = (text: string, n: number) => (text.length > n ? text.slice(0, n - 1) + "…" : text)

export function renderState(state: DecisionState, omitTask = false) {
  const lines: string[] = []
  if (state.task && !omitTask) lines.push(`task: ${cut(state.task.replace(/\s+/g, " ").trim(), 700)}`)
  if (state.step !== undefined) lines.push(`step: ${state.step}`)
  if (state.recent?.length) lines.push("recent:", ...state.recent.slice(-5).map((r) => `- ${cut(r, 220)}`))
  if (state.facts && Object.keys(state.facts).length)
    lines.push(`facts: ${Object.entries(state.facts).map(([k, v]) => `${k}=${v}`).join(", ")}`)
  if (state.said) lines.push(`agent: ${cut(state.said.replace(/\s+/g, " ").trim(), 500)}`)
  if (state.diff) lines.push("diff:", cut(state.diff, 1_900))
  // A cut can land inside an emoji, and tokenizers refuse half a character.
  return lines.join("\n").toWellFormed()
}

export function render(input: { type: string; kind: QuestionKind; state: DecisionState; options: ReadonlyArray<string> }): Question {
  const s = spec(input.type, { kind: input.kind, question: input.state.question })
  const question = input.state.question ?? s.question
  const head = [`Jude decision: ${input.type}`, `Question: ${question}`, "State:", renderState(input.state, s.omitTask)]
  if (input.kind === "yesno" || input.kind === "score") {
    return { prompt: [...head, "Answer yes or no."].join("\n"), answers: ["yes", "no"], options: ["yes", "no"] }
  }
  const options = input.options.slice(0, MAX_OPTIONS)
  const answers = options.map((_, i) => LETTERS[i]!)
  return {
    prompt: [...head, "Options:", ...options.map((o, i) => `${LETTERS[i]}. ${cut(o, 160)}`), `Answer with one letter: ${answers.join(", ")}.`].join("\n"),
    answers,
    options,
  }
}

/** The training target(s) for a labelled record: the answer token of each right option that is among the options. */
export function targets(record: Pick<DecisionRecord, "type" | "kind" | "state" | "options" | "label">) {
  if (record.label === null || record.label === undefined) return []
  const q = render(record)
  const right = Array.isArray(record.label) ? record.label : [record.label]
  return right.flatMap((r) => {
    const i = q.options.indexOf(r)
    return i >= 0 ? [q.answers[i]!] : []
  })
}
