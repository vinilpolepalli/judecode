import type { OpenCodeClient } from "@opencode/client/effect"
import { Effect, Schedule } from "effect"

/** What `/rewind` in the Rust UI needs from the engine: the turns to go back to, and going back to one. */

type SessionID = Parameters<OpenCodeClient["message"]["list"]>[0]["sessionID"]
export type Listed = Effect.Success<ReturnType<OpenCodeClient["message"]["list"]>>["data"][number]
type Prompt = Extract<Listed, { type: "user" }>
export type Point = { readonly prompt: Prompt; readonly files: number }

/** Every prompt of a session, with the number of files that were changed from that turn on. */
export function points(messages: ReadonlyArray<Listed>): Point[] {
  const changed = new Set<string>()
  const found: Point[] = []
  for (const message of messages.toReversed()) {
    if (message.type === "assistant") for (const file of message.snapshot?.files ?? []) changed.add(file)
    if (message.type === "user") found.push({ prompt: message, files: changed.size })
  }
  return found.toReversed()
}

/** Everything in a session, oldest first. */
export const messages = Effect.fn("cli.acp.pager.messages")(function* (client: OpenCodeClient, sessionID: SessionID) {
  const messages: Listed[] = []
  let page = yield* client.message.list({ sessionID, limit: 200, order: "asc" })
  messages.push(...page.data)
  while (page.cursor.next !== undefined) {
    page = yield* client.message.list({ sessionID, limit: 200, cursor: page.cursor.next })
    messages.push(...page.data)
  }
  return messages
})

export const list = (client: OpenCodeClient, sessionID: SessionID) =>
  messages(client, sessionID).pipe(Effect.map(points))

/** Goes back to before a prompt. With `files`, what the turns since then changed on disk is put back as well. */
export const back = Effect.fn("cli.acp.pager.rewind.back")(function* (
  client: OpenCodeClient,
  sessionID: SessionID,
  prompt: Prompt,
  files: boolean,
) {
  const staged = yield* client.session.revert.stage({ sessionID, messageID: prompt.id, files })
  yield* client.session.revert.commit({ sessionID })
  return files ? (staged.files ?? []).map((file) => file.file) : []
})

/** The prompt a stopped turn began with, unless a tool already ran for it. */
export function unanswered(messages: ReadonlyArray<Listed>): Prompt | undefined {
  const index = messages.findLastIndex((message) => message.type === "user")
  const prompt = messages[index]
  if (prompt?.type !== "user") return undefined
  const ran = messages
    .slice(index + 1)
    .some((message) => message.type === "assistant" && message.content.some((part) => part.type === "tool"))
  return ran ? undefined : prompt
}

/** Removes the message of a turn that was stopped before the UI showed an answer, because the UI took it back as well. */
export const takeBack = Effect.fn("cli.acp.pager.rewind.takeBack")(function* (
  client: OpenCodeClient,
  sessionID: SessionID,
) {
  const waiting = (yield* client.session.inbox.list({ sessionID })).findLast((item) => item.type === "user")
  if (waiting) return yield* client.session.inbox.cancel({ sessionID, inboxID: waiting.id })
  const recent = yield* client.message.list({ sessionID, limit: 20, order: "desc" })
  const prompt = unanswered(recent.data.toReversed())
  if (!prompt) return
  // The engine is busy for a moment after a stop.
  yield* back(client, sessionID, prompt, false).pipe(
    Effect.retry({ times: 20, schedule: Schedule.spaced("100 millis") }),
  )
})

export * as PagerRewind from "./pager-rewind"
