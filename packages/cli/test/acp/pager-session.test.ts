import { describe, expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client/effect"
import { SessionNotFoundError } from "@opencode/protocol/errors"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { PagerSession } from "../../src/acp/pager-session"

const known = Session.ID.create()
const work = AbsolutePath.make("/work")
const elsewhere = AbsolutePath.make("/elsewhere")
const at = (id: string, directory: string) => ({ id, location: { directory } })
const setup = (sessions: ReturnType<typeof at>[]) => {
  const made: unknown[] = []
  const client = {
    session: {
      list: () => Effect.succeed({ data: sessions, cursor: {} }),
      get: ({ sessionID }: { sessionID: Session.ID }) => {
        const found = sessions.find((session) => session.id === sessionID)
        return found ? Effect.succeed(found) : Effect.fail(new SessionNotFoundError({ sessionID, message: "gone" }))
      },
      create: (input: { id: string; location: { directory: string } }) => {
        made.push(input)
        return Effect.succeed(input)
      },
    },
  } as unknown as OpenCodeClient
  const first = (sessionId?: string) => Effect.runPromise(PagerSession.first(client, { cwd: "/work", sessionId }))
  return { first, made }
}

describe("acp pager first session", () => {
  test("is the last one of the folder", async () => {
    expect(await setup([at(known, "/work")]).first()).toEqual({ sessionId: known, cwd: work })
    expect(await setup([]).first()).toEqual({
      message: "There is no earlier session in this folder, so this is a new one.",
    })
  })

  test("is the named one, in the folder it belongs to", async () => {
    expect(await setup([at(known, "/elsewhere")]).first(known)).toEqual({ sessionId: known, cwd: elsewhere })
  })

  test("is made under an id that no session has yet", async () => {
    const { first, made } = setup([])
    expect(await first(known)).toEqual({ sessionId: known, cwd: work })
    expect(made).toEqual([{ id: known, location: { directory: "/work" } }])
  })

  test("is a new one when the name is no id", async () => {
    const { first, made } = setup([])
    expect(await first("nothere")).toEqual({ message: "There is no session nothere, so this is a new one." })
    expect(made).toEqual([])
  })
})

test("sessions that were never used are removed", async () => {
  const used = Session.ID.create()
  const removed: string[] = []
  const client = {
    session: { remove: ({ sessionID }: { sessionID: string }) => Effect.sync(() => void removed.push(sessionID)) },
    message: {
      list: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ data: sessionID === used ? [{}] : [], cursor: {} }),
    },
  } as unknown as OpenCodeClient
  await Effect.runPromise(PagerSession.tidy(client, [known, used]))
  expect(removed).toEqual([known])
})
