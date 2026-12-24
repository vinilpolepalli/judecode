import type { OpenCodeClient } from "@opencode/client/effect"
import { AbsolutePath } from "@opencode/schema/schema"
import { Effect } from "effect"
import { ACPClient } from "./client"

/**
 * The session to open when the UI starts: the one the user named, or else the last one of the folder. An ID that no
 * session has yet makes one, as in the other UI. Without a session the message says why a new one opens.
 */
export const first = Effect.fnUntraced(function* (client: OpenCodeClient, wanted: { cwd: string; sessionId?: string }) {
  if (wanted.sessionId === undefined) {
    const listed = yield* client.session.list({
      limit: 1,
      order: "desc",
      parentID: null,
      archived: false,
      directory: AbsolutePath.make(wanted.cwd),
    })
    const last = listed.data[0]
    if (last) return { sessionId: last.id, cwd: last.location.directory }
    return { message: "There is no earlier session in this folder, so this is a new one." }
  }
  const sessionID = yield* ACPClient.decodeSessionID(wanted.sessionId).pipe(Effect.orElseSucceed(() => undefined))
  if (!sessionID) return { message: `There is no session ${wanted.sessionId}, so this is a new one.` }
  const session = yield* client.session
    .get({ sessionID })
    .pipe(
      Effect.catchTag("SessionNotFoundError", () =>
        client.session.create({ id: sessionID, location: { directory: AbsolutePath.make(wanted.cwd) } }),
      ),
    )
  return { sessionId: session.id, cwd: session.location.directory }
})

/** Removes the sessions that were opened and never used, so that they are not in the list next time. */
export const tidy = (client: OpenCodeClient, opened: Iterable<string>) =>
  Effect.forEach(
    opened,
    Effect.fnUntraced(
      function* (id) {
        const sessionID = yield* ACPClient.decodeSessionID(id)
        const messages = yield* client.message.list({ sessionID, limit: 1 })
        if (messages.data.length === 0) yield* client.session.remove({ sessionID })
      },
      (effect) => Effect.ignore(effect),
    ),
    { concurrency: 4, discard: true },
  )

export * as PagerSession from "./pager-session"
