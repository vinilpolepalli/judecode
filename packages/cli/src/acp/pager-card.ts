/**
 * Questions in the Rust UI's own question window.
 *
 * The model's questions and a sign-in both use it. The UI answers a card with the labels that were picked and any text
 * that was typed; leaving the card answers it with nothing.
 */

type Json = Record<string, any>

export type Question = {
  readonly text: string
  readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
  readonly multiple?: boolean
}

export type Style = {
  /** What is typed is a key or a password, so the UI draws dots. */
  readonly secret?: boolean
  /** Only the options are answers; there is no row to type another one. */
  readonly optionsOnly?: boolean
  /** Nothing waits for this answer, so Esc closes the card. */
  readonly closesOnEsc?: boolean
  /** What the row for a typed answer says while it is empty. */
  readonly typeHere?: string
}

export type Answer = { readonly labels: ReadonlyArray<string>; readonly text?: string }

export interface Card {
  /** One answer for each question, or nothing when the card was left. */
  readonly answers: Promise<ReadonlyArray<Answer> | undefined>
  readonly close: () => void
}

export interface Interface {
  readonly open: (sessionID: string, questions: ReadonlyArray<Question>, style?: Style) => Card
  /** Takes the UI's reply to a card, and says whether it was one. */
  readonly settle: (reply: Json) => boolean
}

export function make(send: (message: Json) => unknown): Interface {
  const waiting = new Map<string, (reply: Json) => void>()
  let count = 0
  return {
    open(sessionID, questions, style = {}) {
      const id = `judecode-card-${++count}`
      const texts = distinct(questions.map((question) => question.text))
      const answers = new Promise<ReadonlyArray<Answer> | undefined>((resolve) =>
        waiting.set(id, (reply) => resolve(read(reply, texts))),
      )
      send({
        jsonrpc: "2.0",
        id,
        method: "_x.ai/ask_user_question",
        params: {
          sessionId: sessionID,
          toolCallId: id,
          mode: "default",
          judecode: style,
          questions: questions.map((question, index) => ({
            question: texts[index],
            options: (question.options ?? []).map((option) => ({
              label: option.label,
              description: option.description ?? "",
            })),
            multiSelect: question.multiple === true,
          })),
        },
      })
      return {
        answers,
        close() {
          const settle = waiting.get(id)
          if (!settle) return
          waiting.delete(id)
          send({
            jsonrpc: "2.0",
            method: "_x.ai/session/update",
            params: { sessionId: sessionID, update: { sessionUpdate: "interaction_resolved", tool_call_id: id } },
          })
          settle({})
        },
      }
    },
    settle(reply) {
      if (typeof reply.id !== "string" || !reply.id.startsWith("judecode-card-")) return false
      waiting.get(reply.id)?.(reply)
      waiting.delete(reply.id)
      return true
    },
  }
}

function read(reply: Json, texts: ReadonlyArray<string>) {
  const result: Json | undefined = reply.result?.result ?? reply.result
  if (result?.outcome !== "accepted") return undefined
  return texts.map((text): Answer => {
    const typed: string | undefined = result.annotations?.[text]?.notes
    const labels: string[] = result.answers?.[text] ?? []
    // With text alone the UI answers with the label "Other".
    return typed === undefined
      ? { labels }
      : { labels: labels.length === 1 && labels[0] === "Other" ? [] : labels, text: typed }
  })
}

/** The UI keys its answers by the question's text. */
function distinct(texts: ReadonlyArray<string>) {
  const seen = new Map<string, number>()
  return texts.map((text) => {
    const times = (seen.get(text) ?? 0) + 1
    seen.set(text, times)
    return times === 1 ? text : `${text} (${times})`
  })
}

export * as PagerCard from "./pager-card"
