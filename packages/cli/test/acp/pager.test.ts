import { describe, expect, test } from "bun:test"
import type { AnyMessage } from "@agentclientprotocol/sdk"
import type { OpenCodeClient } from "@opencode/client/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { ACPPager } from "../../src/acp/pager"
import type { PagerModels } from "../../src/acp/pager-models"

type Json = Record<string, any>

const picture = (number: number, uri?: string) => ({
  type: "image",
  data: "AAAA",
  mimeType: "image/png",
  ...(uri ? { uri } : {}),
  _meta: { "xai.dev/imageDisplayNumber": number },
})

describe("acp pager pictures", () => {
  test("relabels attached pictures and points at the file one was pasted from", () => {
    expect(
      ACPPager.pictures([
        { type: "text", text: "Compare [Image #1] with [Image #2], not [Image #3]" },
        picture(1, "file:///tmp/my shot.png"),
        picture(2),
      ]),
    ).toEqual([
      { type: "text", text: "Compare [Image 1] with [Image 2], not [Image #3]" },
      { type: "resource_link", uri: "file:///tmp/my%20shot.png", name: "my shot.png", mimeType: "image/png" },
      picture(2),
    ])
  })

  test("leaves a prompt without pictures alone", () => {
    const prompt = [{ type: "text", text: "What does [Image #1] mean?" }]
    expect(ACPPager.pictures(prompt)).toEqual(prompt)
  })
})

describe("acp pager compaction", () => {
  test("answers a failed compaction with its error", async () => {
    const ui = connect()
    await ui.write({ jsonrpc: "2.0", id: 7, method: "_x.ai/compact_conversation", params: { sessionId: "ses_1" } })
    const prompt = await ui.received()
    expect(prompt).toMatchObject({ method: "session/prompt", params: { prompt: [{ type: "text", text: "/compact" }] } })
    await ui.answer(update({ status: "in_progress" }))
    await ui.answer(update({ status: "failed", error: "No room left" }))
    await ui.answer({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } })
    expect(ui.sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32000, message: "No room left", data: { kind: "failed", message: "No room left" } },
    })
  })

  test("answers a finished compaction with the turn's result", async () => {
    const ui = connect()
    await ui.write({ jsonrpc: "2.0", id: 8, method: "_x.ai/compact_conversation", params: { sessionId: "ses_1" } })
    const prompt = await ui.received()
    await ui.answer(update({ status: "completed" }))
    await ui.answer({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } })
    expect(ui.sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 8, result: { stopReason: "end_turn" } })
  })
})

describe("acp pager prompts", () => {
  const session = Session.ID.create()
  const prompt = (id: number, text: string) => ({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { sessionId: session, prompt: [{ type: "text", text }], _meta: { promptId: `p${id}` } },
  })
  const ended = (id: number, stopReason: string) => ({ jsonrpc: "2.0", id, result: { stopReason } })

  test("holds a prompt until the one before it has ended", async () => {
    const ui = connect()
    ui.write(prompt(1, "one"))
    expect(await ui.received()).toMatchObject({ id: 1 })
    ui.write(prompt(2, "two"))
    ui.write(prompt(3, "three"))
    const second = ui.received()
    expect(await Promise.race([second, Bun.sleep(20)])).toBeUndefined()
    await ui.answer(ended(1, "end_turn"))
    expect(await second).toMatchObject({ id: 2 })
    await ui.answer(ended(2, "end_turn"))
    expect(await ui.received()).toMatchObject({ id: 3 })
  })

  test("puts a message into the running turn", async () => {
    const ui = connect()
    ui.write(prompt(1, "one"))
    await ui.received()
    ui.write({ jsonrpc: "2.0", id: 2, method: "_x.ai/interject", params: { sessionId: session, text: "two" } })
    const steer = await ui.received()
    expect(steer).toMatchObject({
      method: "_session/steering",
      params: { sessionId: session, prompt: [{ type: "text", text: "two" }] },
    })
    await ui.answer({ jsonrpc: "2.0", id: steer.id, result: { outcome: "injected" } })
    while (ui.sent.length === 0) await Bun.sleep(1)
    expect(ui.sent).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }])
  })

  test("removes the message of a stopped turn before the next one goes out", async () => {
    const calls: Json[] = []
    let busy = true
    const ui = connect({
      message: {
        list: () => Effect.succeed({ data: [{ id: "msg_1", type: "user", text: "one" }], cursor: {} }),
      },
      session: {
        inbox: { list: () => Effect.succeed([]) },
        revert: {
          stage: (input: Json) =>
            Effect.suspend((): Effect.Effect<Json, Error> => {
              if (busy) {
                busy = false
                return Effect.fail(new Error("busy"))
              }
              calls.push(input)
              return Effect.succeed({ files: [] })
            }),
          commit: () => Effect.sync(() => void calls.push({ commit: true })),
        },
      },
    } as unknown as OpenCodeClient)
    ui.write(prompt(1, "one"))
    await ui.received()
    ui.write({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: session, _meta: { rewindIfNoOutput: true } },
    })
    expect(await ui.received()).toMatchObject({ method: "session/cancel" })
    ui.write(prompt(2, "two"))
    await ui.answer(ended(1, "cancelled"))
    expect(await ui.received()).toMatchObject({ id: 2 })
    expect(calls).toEqual([{ sessionID: session, messageID: "msg_1", files: false }, { commit: true }])
  })
})

describe("acp pager private methods", () => {
  test("says plainly that a method has no answer yet", async () => {
    const ui = connect()
    ui.write({ jsonrpc: "2.0", id: 9, method: "_x.ai/no/such/method", params: {} })
    void ui.received()
    while (ui.sent.length === 0) await Bun.sleep(1)
    expect(ui.sent).toEqual([
      { jsonrpc: "2.0", id: 9, error: { code: -32601, message: "Not available in Jude Code yet" } },
    ])
  })
})

describe("acp pager sign-in errors", () => {
  test("says what the provider said and how to sign in", () => {
    const error = { code: -32000, message: "provider authentication required", data: { details: "invalid x-api-key" } }
    const text = "invalid x-api-key. Type /login to sign in again or add an API key, or /model to use another model."
    expect(ACPPager.refused({ id: 1, error }).error).toEqual({ code: -32602, message: text, data: text })
  })

  test("leaves other errors alone", () => {
    const reply = { id: 1, error: { code: -32603, message: "slow down" } }
    expect(ACPPager.refused(reply)).toBe(reply)
  })
})

describe("acp pager errors", () => {
  const words = `The provider said ${"no ".repeat(200)}{"and": "why"}`
  const failed = { id: 1, error: { code: -32603, message: `Internal error: ${words}`, data: { service: "session" } } }

  test("shows a failed turn in the provider's own words, however long", () => {
    expect(ACPPager.worded(failed, true)).toEqual({ id: 1, error: { code: -32602, message: words, data: words } })
  })

  test("keeps the code of every other error, and drops the technical data behind it", () => {
    expect(ACPPager.worded(failed)).toEqual({ id: 1, error: { code: -32603, message: words } })
    const other = { id: 1, error: { code: -32601, message: "Not available in Jude Code yet" } }
    expect(ACPPager.worded(other)).toBe(other)
  })
})

describe("acp pager rows", () => {
  test("keeps two messages of a turn apart, and starts a turn's text without empty lines", () => {
    const rows = ACPPager.makeRows()
    const say = (messageId: string, text: string) =>
      rows
        .update(
          {
            sessionId: "ses_1",
            update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } },
          },
          "/work",
        )
        .map((message) => message.params.update.content.text)
    expect([say("msg_1", "One"), say("msg_1", " more"), say("msg_2", "Two")]).toEqual([["One"], [" more"], ["\n\nTwo"]])
    rows.turn("ses_1")
    expect(say("msg_3", "Three")).toEqual(["Three"])
  })

  test("gives each file of a patch a row, and each change of a file to the call that made it", () => {
    const rows = ACPPager.makeRows()
    const send = (value: Json) => rows.update({ sessionId: "ses_1", update: value }, "/work")
    const call = { toolCallId: "call_1", name: "execute" }
    send({ ...call, sessionUpdate: "tool_call", status: "pending" })
    const patchText = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-one",
      "+two",
      "*** Add File: b.txt",
      "+new",
      "*** End Patch",
    ].join("\n")
    const change = (file: string, from: string, to: string) => ({
      file,
      patch: `--- ${file}\n+++ ${file}\n@@ -1 +1 @@\n-${from}\n+${to}\n`,
    })
    const done = send({
      ...call,
      sessionUpdate: "tool_call_update",
      status: "completed",
      content: [],
      rawOutput: {
        metadata: {
          toolCalls: [
            { tool: "patch", status: "completed", input: { patchText } },
            { tool: "edit", status: "completed", input: { path: "a.txt" } },
          ],
          files: [
            change("a.txt", "one", "two"),
            { file: "b.txt", patch: "--- b.txt\n+++ b.txt\n@@ -0,0 +1 @@\n+new\n" },
            change("a.txt", "two", "three"),
          ],
        },
      },
    }).map((message) => message.params.update)
    const finished = done.filter((row) => row.sessionUpdate === "tool_call_update")
    expect(finished.map((row) => [row.toolCallId, row.title, row.content.map((part: Json) => part.newText)])).toEqual([
      ["call_1:0", "/work/a.txt", ["two"]],
      ["call_1:0.1", "/work/b.txt", ["new"]],
      ["call_1:1", "/work/a.txt", ["three"]],
    ])
  })

  test("draws a row for each call a script makes", () => {
    const rows = ACPPager.makeRows()
    const send = (value: Json) => rows.update({ sessionId: "ses_1", update: value }, "/work")
    const call = { toolCallId: "call_1", name: "execute" }
    expect(send({ ...call, sessionUpdate: "tool_call", status: "pending" })).toEqual([])
    const done = send({
      ...call,
      sessionUpdate: "tool_call_update",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "ok" } }],
      rawOutput: {
        metadata: {
          toolCalls: [
            { tool: "edit", status: "completed", input: { path: "a.txt" } },
            { tool: "shell", status: "completed", input: { command: "make test" } },
          ],
          files: [{ file: "a.txt", patch: "--- a.txt\n+++ a.txt\n@@ -1 +1 @@\n-one\n+two\n" }],
        },
      },
    }).map((message) => message.params.update)
    expect(done.map((row) => [row.sessionUpdate, row.title])).toEqual([
      ["tool_call", "/work/a.txt"],
      ["tool_call_update", "/work/a.txt"],
      ["tool_call", "make test"],
      ["tool_call_update", "make test"],
    ])
    expect(done[1].content).toMatchObject([{ type: "diff", path: "/work/a.txt", oldText: "one", newText: "two" }])
    expect(done[3].rawOutput).toMatchObject({ exit_code: 0, output: [111, 107] })
  })
})

function update(value: Json) {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "ses_1", update: { sessionUpdate: "compaction_update", compactionId: "msg_1", ...value } },
  }
}

function connect(client = {} as OpenCodeClient) {
  const fromUI = new TransformStream<AnyMessage, AnyMessage>()
  const sent: Json[] = []
  const wrapped = ACPPager.wrap({
    stream: {
      readable: fromUI.readable,
      writable: new WritableStream<AnyMessage>({ write: (message) => void sent.push(message as Json) }),
    },
    client,
    run: (effect) => Effect.runPromise(effect),
    models: { replaced: () => undefined } as unknown as PagerModels.Interface,
    openUrl: () => {},
    clientIn: () => Effect.succeed({} as OpenCodeClient),
  })
  const ui = fromUI.writable.getWriter()
  const agent = wrapped.readable.getReader()
  const answers = wrapped.writable.getWriter()
  return {
    sent,
    write: (message: Json) => void ui.write(message as AnyMessage),
    received: async () => (await agent.read()).value as Json,
    answer: (message: Json) => answers.write(message as AnyMessage),
  }
}
