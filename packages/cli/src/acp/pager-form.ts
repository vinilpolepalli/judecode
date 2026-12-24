import type { FormAnswer, FormField, FormValue } from "@opencode/client"
import { formCustom, formRows, formValidateValue, isFormAnswerField } from "@opencode/tui/util/form"
import type { Answer, Card, PagerCard, Question, Style } from "./pager-card"

/**
 * Asks a form's fields in the UI's question window: the model's questions, a tool server's, and what a sign-in needs.
 *
 * Fields that take the same kind of answer share one card. A field that depends on another one, or that was answered
 * with something it does not take, is asked on its own.
 */

type Input = {
  readonly cards: PagerCard.Interface
  readonly sessionID: string
  readonly fields: ReadonlyArray<FormField>
  /** The model's own questions have a short label as the title and the question itself as the description. */
  readonly asks?: boolean
  readonly style?: Style
  readonly open?: (url: string) => void
  /** Hands over each card as it opens, so that a form settled elsewhere can close it. */
  readonly opened?: (card: Card) => void
}

export async function ask(input: Input): Promise<FormAnswer | undefined> {
  const answers: FormAnswer = {}
  const visible = input.fields.filter((field) => {
    if (!isFormAnswerField(field) || !field.hidden) return true
    const value = copied(field.default)
    if (value !== undefined) answers[field.key] = value
    return false
  })
  const together =
    visible.length > 1 &&
    visible.every((field) => isFormAnswerField(field) && !field.when?.length && typed(field) === typed(visible[0]!))
  for (const fields of together ? [visible] : visible.map((field) => [field])) {
    const asked = fields.filter((field) => active(field, answers))
    if (asked.length === 0) continue
    const replies = await show(input, asked)
    if (!replies) return undefined
    for (const [index, field] of asked.entries()) {
      const answer = await accepted(input, field, replies[index]!)
      if (answer === undefined) return undefined
      if (answer.value !== undefined) answers[field.key] = answer.value
    }
  }
  return answers
}

/** The value a field gets, asking again for as long as it does not take the answer. */
async function accepted(input: Input, field: FormField, first: Answer): Promise<{ value?: FormValue } | undefined> {
  if (!isFormAnswerField(field)) return first.labels[0] === "Done" ? { value: true } : undefined
  let answer = first
  while (true) {
    const value = valueOf(field, answer)
    const problem = value === undefined && !field.required ? undefined : formValidateValue(field, value)
    if (!problem) return { value }
    const again = await show(input, [field], problem)
    if (!again) return undefined
    answer = again[0]!
  }
}

async function show(input: Input, fields: ReadonlyArray<FormField>, problem?: string) {
  const external = fields.find((field) => field.type === "external")
  if (external?.type === "external") input.open?.(external.url)
  const card = input.cards.open(
    input.sessionID,
    fields.map((field) => question(field, input.asks === true, problem)),
    { ...input.style, optionsOnly: !typed(fields[0]!) },
  )
  input.opened?.(card)
  return card.answers
}

/** Whether a person can type an answer. */
function typed(field: FormField) {
  return isFormAnswerField(field) && (formCustom(field) || formRows(field).length === 0)
}

function active(field: FormField, answers: FormAnswer) {
  if (!isFormAnswerField(field)) return true
  return (field.when ?? []).every((when) => {
    const value = answers[when.key]
    if (value === undefined) return false
    const same = Array.isArray(value) ? value.includes(String(when.value)) : value === when.value
    return when.op === "eq" ? same : !same
  })
}

function question(field: FormField, asks: boolean, problem?: string): Question {
  if (field.type === "external")
    return {
      text: paragraphs(field.title ?? "Open this page and finish there", field.description, field.url),
      options: [{ label: "Done" }, { label: "Cancel" }],
    }
  const [title, more] =
    asks && field.description ? [field.description, undefined] : [field.title ?? field.key, field.description]
  const start = field.default === undefined ? undefined : `Leave it empty for ${String(field.default)}.`
  return {
    text: paragraphs(problem && `${problem}.`, title, more, formRows(field).length === 0 ? start : undefined),
    options: formRows(field).map((row) => ({ label: row.label, description: row.description })),
    multiple: field.type === "multiselect",
  }
}

function valueOf(field: FormField, answer: Answer): FormValue | undefined {
  if (!isFormAnswerField(field)) return undefined
  const text = answer.text?.trim()
  const rows = formRows(field)
  const picked = answer.labels.flatMap((label) => rows.find((row) => row.label === label)?.value ?? [])
  switch (field.type) {
    case "boolean":
      return picked.find((value) => typeof value === "boolean")
    case "multiselect": {
      const values = [...picked.map(String), ...(text ? [text] : [])]
      return values.length > 0 ? values : undefined
    }
    case "number":
    case "integer":
      return text ? Number(text) : copied(field.default)
    case "string":
      return text || (picked[0] === undefined ? undefined : String(picked[0])) || copied(field.default)
  }
}

/** A default as the client's type has it, which is a list that can be changed. */
function copied(value: unknown): FormValue | undefined {
  return Array.isArray(value) ? [...value] : (value as FormValue | undefined)
}

function paragraphs(...parts: ReadonlyArray<string | undefined>) {
  return parts.filter((part) => part !== undefined && part.trim() !== "").join("\n\n")
}

export * as PagerForm from "./pager-form"
