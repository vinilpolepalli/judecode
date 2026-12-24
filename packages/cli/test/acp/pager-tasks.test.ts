import { describe, expect, test } from "bun:test"
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import type { ACPChild } from "../../src/acp/child"
import { PagerTasks } from "../../src/acp/pager-tasks"

type Json = Record<string, any>

const parent = Session.ID.create()
const child = Session.ID.create()

function start(options: { prompting?: boolean } = {}) {
  const sent: Json[] = []
  const calls: unknown[] = []
  const client = {
    shell: {
      get: () => Effect.succeed({ data: { cwd: "/work", file: "/tmp/out.txt", exit: 0 } }),
      output: (input: { limit: number }) =>
        Effect.succeed({ data: input.limit === 0 ? { size: 5 } : { size: 5, output: "built" } }),
    },
    session: {
      get: () => Effect.succeed({ agent: "explore", title: "Find the tests", model: { id: "sonnet" } }),
      interrupt: (input: { sessionID: string }) =>
        Effect.sync(() => void calls.push(["interrupt", input.sessionID as string])),
    },
    experimental: {
      job: { cancel: (input: { id: string }) => Effect.sync(() => void calls.push(["cancel", input.id])) },
    },
  } as unknown as OpenCodeClient
  const tasks = PagerTasks.make({
    client,
    send: async (message) => void sent.push(message),
    draw: async (sessionID, update) => void sent.push({ drawn: sessionID, update }),
    run: (effect) => Effect.runPromise(effect),
    directory: () => "/work",
    opened: (sessionID) => sessionID === parent,
    prompting: () => options.prompting === true,
  })
  const until = async (found: (message: Json) => boolean) => {
    for (let tries = 0; tries < 400; tries++) {
      const message = sent.find(found)
      if (message) return message
      await Bun.sleep(5)
    }
    throw new Error(`not sent: ${JSON.stringify(sent)}`)
  }
  return { sent, calls, tasks, until }
}

const event = (type: string, data: Json) => ({ id: "evt_1", type, data }) as unknown as OpenCodeEvent
const job = (status: string, more: Json = {}) =>
  event("experimental.job.updated", {
    info: {
      id: "job_1",
      kind: "shell",
      sessionID: parent,
      shellID: "sh_1",
      command: "make",
      title: "Build it",
      status,
      time: { started: 1_500 },
      ...more,
    },
  })
const ofChild = (update: Json) =>
  ({
    rootSessionId: parent,
    parentSessionId: parent,
    childSessionId: child,
    title: "Find the tests",
    ...update,
  }) as unknown as ACPChild.Update

describe("acp pager background commands", () => {
  test("shows a command, what it wrote and how it ended", async () => {
    const { tasks, until, calls } = start()
    tasks.event(job("running"))
    const began = await until((message) => message.method === "_x.ai/task_backgrounded")
    expect(began.params).toMatchObject({
      sessionId: parent,
      update: { task_id: "job_1", command: "make", description: "Build it", cwd: "/work", output_file: "/tmp/out.txt" },
    })
    const wrote = await until((message) => message.method === "session/update")
    expect(wrote.params.update).toMatchObject({ toolCallId: "job:job_1", rawOutput: { output_for_prompt: "built" } })
    expect(await Effect.runPromise(tasks.stopTask("job_1"))).toEqual({ result: { taskId: "job_1", outcome: "killed" } })
    expect(calls).toEqual([["cancel", "job_1"]])
    tasks.event(job("cancelled", { time: { started: 1_500, completed: 4_000 } }))
    const done = await until((message) => message.method === "_x.ai/task_completed")
    expect(done.params.update.task_snapshot).toMatchObject({
      output: "built",
      exit_code: null,
      explicitly_killed: true,
      start_time: { secs_since_epoch: 1, nanos_since_epoch: 500_000_000 },
    })
    expect(await Effect.runPromise(tasks.stopTask("job_1"))).toMatchObject({ result: { outcome: "not_found" } })
  })
})

describe("acp pager subagents", () => {
  test("announces a subagent before drawing in its view, and gives its answer at the end", async () => {
    const { sent, tasks, calls } = start()
    const text = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Two files." } }
    const call = { sessionUpdate: "tool_call", toolCallId: "call_1", title: "Find the tests: read" }
    void tasks.child(ofChild({ type: "status", status: "running" }))
    void tasks.child(ofChild({ type: "update", update: call }))
    await tasks.child(ofChild({ type: "update", update: text }))
    expect(sent[0].params.update).toMatchObject({
      sessionUpdate: "subagent_spawned",
      subagent_type: "explore",
      description: "Find the tests",
      model: "sonnet",
    })
    expect(sent[1]).toEqual({ drawn: child, update: { ...call, title: "read" } })
    await Effect.runPromise(tasks.stopSubagent(child))
    expect(calls).toEqual([
      ["cancel", child],
      ["interrupt", child],
    ])
    await tasks.child(ofChild({ type: "status", status: "completed" }))
    expect(sent.at(-1)!.params.update).toMatchObject({
      sessionUpdate: "subagent_finished",
      status: "completed",
      tool_calls: 1,
      output: "Two files.",
    })
    expect(await Effect.runPromise(tasks.stopSubagent(child))).toMatchObject({ result: { cancelled: false } })
  })
})

describe("acp pager turns of the engine's own", () => {
  const began = event("session.execution.started", { sessionID: parent })

  test("announces one, can stop it, and says when it is over", async () => {
    const { sent, tasks, calls, until } = start()
    expect(tasks.interrupt(parent)).toBe(false)
    tasks.event(began)
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        method: "_x.ai/queue/changed",
        params: { sessionId: parent, entries: [], runningPromptId: "task-completed-evt_1" },
      },
    ])
    expect(tasks.interrupt(parent)).toBe(true)
    tasks.event(event("session.execution.interrupted", { sessionID: parent }))
    const over = await until((message) => message.params.update?.sessionUpdate === "turn_completed")
    expect(over.params.update).toMatchObject({ prompt_id: "task-completed-evt_1", stop_reason: "cancelled" })
    expect(calls).toEqual([["interrupt", parent]])
  })

  test("leaves the turns of the UI's own prompts, and other sessions, alone", () => {
    const own = start({ prompting: true })
    own.tasks.event(began)
    expect(own.sent).toEqual([])
    const other = start()
    other.tasks.event(event("session.execution.started", { sessionID: child }))
    expect(other.sent).toEqual([])
  })
})
