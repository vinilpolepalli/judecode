import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { PagerRewind } from "../../src/acp/pager-rewind"

type Listed = PagerRewind.Listed

const user = (id: string, text: string) => ({ id, type: "user", text }) as unknown as Listed
const assistant = (...files: string[]) => ({ type: "assistant", snapshot: { files } }) as unknown as Listed
const other = (type: string) => ({ type }) as unknown as Listed

test("counts the files changed from a prompt on, each once", () => {
  const points = PagerRewind.points([
    user("msg_1", "make a and b"),
    assistant("a.txt", "b.txt"),
    user("msg_2", "change a"),
    assistant("a.txt"),
    other("shell"),
    user("msg_3", "thanks"),
    assistant(),
  ])
  expect(points.map((point) => [point.prompt.id as string, point.files])).toEqual([
    ["msg_1", 2],
    ["msg_2", 1],
    ["msg_3", 0],
  ])
})

test("finds the message of a stopped turn, unless a tool already ran for it", () => {
  const said = { type: "assistant", content: [{ type: "text", text: "Once" }] } as unknown as Listed
  const ran = { type: "assistant", content: [{ type: "tool" }] } as unknown as Listed
  const text = (messages: Listed[]) => PagerRewind.unanswered(messages)?.text
  expect(text([user("msg_1", "one"), said, user("msg_2", "two")])).toBe("two")
  expect(text([user("msg_1", "one"), ran, user("msg_2", "two"), said])).toBe("two")
  expect(text([user("msg_1", "one"), user("msg_2", "two"), said, ran])).toBeUndefined()
  expect(text([])).toBeUndefined()
})

const sessionID = Session.ID.create()

test("reads every page of a long session", async () => {
  const asked: unknown[] = []
  const pages: Record<string, { data: Listed[]; cursor: { next?: string } }> = {
    first: { data: [user("msg_1", "one")], cursor: { next: "second" } },
    second: { data: [user("msg_2", "two")], cursor: { next: "third" } },
    third: { data: [user("msg_3", "three")], cursor: {} },
  }
  const client = {
    message: {
      list: (input: { cursor?: string }) =>
        Effect.sync(() => {
          asked.push(input.cursor)
          return pages[input.cursor ?? "first"]
        }),
    },
  } as unknown as OpenCodeClient
  const points = await Effect.runPromise(PagerRewind.list(client, sessionID))
  expect(points.map((point) => point.prompt.text)).toEqual(["one", "two", "three"])
  expect(asked).toEqual([undefined, "second", "third"])
})

test("puts files back only when asked to", async () => {
  const calls: unknown[] = []
  const client = {
    session: {
      revert: {
        stage: (input: unknown) =>
          Effect.sync(() => {
            calls.push(input)
            return { files: [{ file: "a.txt" }, { file: "b.txt" }] }
          }),
        commit: () => Effect.sync(() => void calls.push("commit")),
      },
    },
  } as unknown as OpenCodeClient
  const prompt = PagerRewind.points([user("msg_1", "make a and b")])[0].prompt
  expect(await Effect.runPromise(PagerRewind.back(client, sessionID, prompt, true))).toEqual(["a.txt", "b.txt"])
  expect(await Effect.runPromise(PagerRewind.back(client, sessionID, prompt, false))).toEqual([])
  expect(calls).toEqual([
    { sessionID, messageID: prompt.id, files: true },
    "commit",
    { sessionID, messageID: prompt.id, files: false },
    "commit",
  ])
})
