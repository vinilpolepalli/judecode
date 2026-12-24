import { describe, expect, test } from "bun:test"
import type { FormField } from "@opencode/client"
import { PagerCard } from "../../src/acp/pager-card"
import { PagerForm } from "../../src/acp/pager-form"

type Json = Record<string, any>
type Reply = { labels?: string[]; text?: string }

/** Answers each card with the next replies, one for each of its questions; `undefined` leaves the card. */
function person(...cards: Array<Reply[] | undefined>) {
  const shown: Json[] = []
  const window = PagerCard.make((message) => {
    shown.push(message)
    const replies = cards.shift()
    const texts: string[] = message.params.questions.map((question: Json) => question.question)
    const result = replies
      ? {
          outcome: "accepted",
          answers: Object.fromEntries(
            texts.flatMap((text, index) => {
              const reply = replies[index]!
              if (!reply.labels && !reply.text) return []
              return [[text, reply.labels ?? ["Other"]]]
            }),
          ),
          annotations: Object.fromEntries(
            texts.flatMap((text, index) => (replies[index]!.text ? [[text, { notes: replies[index]!.text }]] : [])),
          ),
        }
      : { outcome: "cancelled" }
    queueMicrotask(() => window.settle({ id: message.id, result }))
  })
  const ask = (fields: FormField[], asks = false) => PagerForm.ask({ cards: window, sessionID: "ses_1", fields, asks })
  return { shown, ask }
}

const option = (label: string) => ({ value: label, label, description: `About ${label}` })
const storage: FormField = {
  key: "q0",
  title: "Storage",
  description: "Which database should it use?",
  type: "string",
  options: [option("SQLite"), option("Postgres")],
  custom: true,
}
const parts: FormField = {
  key: "q1",
  title: "Parts",
  description: "Which parts first?",
  type: "multiselect",
  options: [option("API"), option("UI")],
  custom: true,
}

describe("acp pager forms", () => {
  test("asks the model's questions together and gives back what was picked and typed", async () => {
    const { shown, ask } = person([{ labels: ["Postgres"] }, { labels: ["API"], text: "the importer" }])
    expect(await ask([storage, parts], true)).toEqual({ q0: "Postgres", q1: ["API", "the importer"] })
    expect(shown).toHaveLength(1)
    expect(shown[0]!.params.judecode).toEqual({ optionsOnly: false })
    expect(shown[0]!.params.questions).toEqual([
      {
        question: "Which database should it use?",
        options: [
          { label: "SQLite", description: "About SQLite" },
          { label: "Postgres", description: "About Postgres" },
        ],
        multiSelect: false,
      },
      {
        question: "Which parts first?",
        options: [
          { label: "API", description: "About API" },
          { label: "UI", description: "About UI" },
        ],
        multiSelect: true,
      },
    ])
  })

  test("takes a typed answer instead of an option", async () => {
    const { ask } = person([{ text: "a flat file" }])
    expect(await ask([storage], true)).toEqual({ q0: "a flat file" })
  })

  test("leaves out a question nobody answered", async () => {
    const { ask } = person([{ labels: ["SQLite"] }, {}])
    expect(await ask([storage, parts], true)).toEqual({ q0: "SQLite" })
  })

  test("answers nothing when the card is left", async () => {
    const { ask } = person(undefined)
    expect(await ask([storage], true)).toBeUndefined()
  })

  test("asks again for as long as a field does not take the answer", async () => {
    const port: FormField = { key: "port", title: "Port", type: "integer", minimum: 1, required: true }
    const { shown, ask } = person([{ text: "many" }], [{ text: "0" }], [{ text: "8080" }])
    expect(await ask([port])).toEqual({ port: 8080 })
    expect(shown.map((message) => message.params.questions[0].question)).toEqual([
      "Port",
      "Expected a number.\n\nPort",
      "Must be at least 1.\n\nPort",
    ])
  })

  test("asks a dependent field only when it applies", async () => {
    const fields = (value: string): FormField[] => [
      { key: "kind", title: "Kind", type: "string", options: [option("profile"), option("keys")] },
      { key: "profile", title: "Profile", type: "string", when: [{ key: "kind", op: "eq", value }] },
    ]
    const taken = person([{ labels: ["profile"] }], [{ text: "work" }])
    expect(await taken.ask(fields("profile"))).toEqual({ kind: "profile", profile: "work" })
    expect(taken.shown.map((message) => message.params.judecode.optionsOnly)).toEqual([true, false])
    const skipped = person([{ labels: ["profile"] }])
    expect(await skipped.ask(fields("keys"))).toEqual({ kind: "profile" })
  })

  test("uses a default for hidden and empty fields", async () => {
    const { ask } = person([{}])
    expect(
      await ask([
        { key: "from", type: "string", hidden: true, default: "judecode" },
        { key: "region", title: "Region", type: "string", default: "us-east-1" },
      ]),
    ).toEqual({ from: "judecode", region: "us-east-1" })
  })
})

describe("acp pager cards", () => {
  test("closes a card that was settled elsewhere", async () => {
    const sent: Json[] = []
    const cards = PagerCard.make((message) => sent.push(message))
    const card = cards.open("ses_1", [{ text: "Go on?" }], { secret: true })
    card.close()
    expect(await card.answers).toBeUndefined()
    expect(sent[1]).toEqual({
      jsonrpc: "2.0",
      method: "_x.ai/session/update",
      params: {
        sessionId: "ses_1",
        update: { sessionUpdate: "interaction_resolved", tool_call_id: sent[0]!.id },
      },
    })
    expect(cards.settle({ id: sent[0]!.id, error: { code: -32000, message: "gone" } })).toBe(true)
    expect(cards.settle({ id: 4, result: {} })).toBe(false)
  })

  test("tells two questions with the same text apart", () => {
    const sent: Json[] = []
    PagerCard.make((message) => sent.push(message)).open("ses_1", [{ text: "Name?" }, { text: "Name?" }])
    expect(sent[0]!.params.questions.map((question: Json) => question.question)).toEqual(["Name?", "Name? (2)"])
  })
})
