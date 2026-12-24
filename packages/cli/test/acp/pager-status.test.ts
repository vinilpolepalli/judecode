import { describe, expect, test } from "bun:test"
import { PagerStatus } from "../../src/acp/pager-status"

const script = (code: string) => JSON.stringify({ code })

describe("acp pager status words", () => {
  test("names the file a half-written script is writing", () => {
    const whole = script(`await tools.write({path:"site/index.html", content:"<p>tools.shell({command:'x'})</p>"})`)
    expect(PagerStatus.about("execute", whole.slice(0, 40))).toBe("Writing a file")
    expect(PagerStatus.about("execute", whole.slice(0, 80))).toBe("Writing index.html")
    expect(PagerStatus.about("execute", whole)).toBe("Writing index.html")
  })

  test("goes by the latest call", () => {
    const code = `await tools.edit({path:"a.py",oldString:"1",newString:"2"})\nconst r = await tools.shell({command:"make`
    expect(PagerStatus.about("execute", script(code).slice(0, -2))).toBe("Writing a command")
  })

  test("reads the path of a call that is not in a script", () => {
    expect(PagerStatus.about("edit", '{"path":"src/a \\"b\\".ts","oldString":"x')).toBe('Editing a \\"b\\".ts')
    expect(PagerStatus.about("write", '{"pa')).toBe("Writing a file")
  })

  test("says something before anything is known", () => {
    expect(PagerStatus.about("execute", "")).toBe("Writing code")
    expect(PagerStatus.about("execute", '{"code":"const x = 1')).toBe("Writing code")
    expect(PagerStatus.about("shell", "")).toBe("Writing a command")
  })
})

describe("acp pager status events", () => {
  const started = (id: string) => ({
    type: "session.tool.input.started",
    data: { sessionID: "s", id, name: "execute" },
  })
  const delta = (id: string, text: string) => ({
    type: "session.tool.input.delta",
    data: { sessionID: "s", id, delta: text },
  })

  function track() {
    const sent: Record<string, any>[] = []
    const clock = { now: 0 }
    const status = PagerStatus.make((message) => sent.push(message), { now: () => clock.now })
    return { sent, clock, status, names: () => sent.map((message) => message.params.update?.name) }
  }

  test("tells the UI once that the engine has its prompt", () => {
    const { sent, status } = track()
    status.prompt("s", "p1")
    status.event({ type: "session.usage.updated", data: { sessionID: "s" } })
    status.event({ type: "session.inbox.enqueued", data: { sessionID: "other" } })
    expect(sent).toEqual([])
    status.event({ type: "session.inbox.enqueued", data: { sessionID: "s" } })
    status.event({ type: "session.inbox.delivered", data: { sessionID: "s" } })
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        method: "_x.ai/queue/changed",
        params: { sessionId: "s", entries: [], runningPromptId: "p1" },
      },
    ])
  })

  test("follows a call while it is written, and says a long silence again", () => {
    const { clock, names, status } = track()
    status.event(started("c"))
    clock.now = 300
    status.event(delta("c", '{"code":"await tools.write({path:\\"a.html\\",content:\\"'))
    clock.now = 600
    status.event(delta("c", "more"))
    status.repeat()
    expect(names()).toEqual(["judecode:Writing code", "judecode:Writing a.html"])
    clock.now = 3_400
    status.repeat()
    expect(names()).toHaveLength(3)
    status.event({ type: "session.tool.called", data: { sessionID: "s", id: "c" } })
    clock.now = 9_000
    status.repeat()
    expect(names()).toHaveLength(3)
  })

  test("tells a request without an answer from a model that thinks", () => {
    const { names, status } = track()
    const model = { providerID: "openai", id: "gpt-6.2-astra" }
    const waiting = (value: object) =>
      status.event({ type: "session.step.waiting", data: { sessionID: "s", model, elapsed: 5_000, ...value } })
    waiting({ phase: "sent", timeout: 60_000 })
    waiting({ phase: "thinking" })
    expect(names()).toEqual([
      "judecode-wait:openai hasn't answered yet, trying again after 60s",
      "judecode-wait:gpt-6.2-astra is thinking",
    ])
  })

  test("counts the tries of a step that gets no answer", () => {
    const { names, status } = track()
    const data = { sessionID: "s", model: { providerID: "openai", id: "gpt-6.2-sol" }, phase: "sent", elapsed: 5_000 }
    const waiting = () => status.event({ type: "session.step.waiting", data })
    status.event({
      type: "session.retry.scheduled",
      data: { sessionID: "s", attempt: 1, error: { message: "No answer" } },
    })
    waiting()
    status.event({ type: "session.step.ended", data: { sessionID: "s" } })
    waiting()
    expect(names().filter(Boolean)).toEqual([
      "judecode-wait:openai hasn't answered yet (try 2)",
      "judecode-wait:openai hasn't answered yet",
    ])
  })
})
