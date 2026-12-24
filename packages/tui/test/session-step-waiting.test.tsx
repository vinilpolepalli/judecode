import { test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_step_waiting",
  title: "Step waiting",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const model = { providerID: "fixture", id: "fixture-model" }

test("a step that shows nothing says what it is waiting for, until text arrives", async () => {
  await using app = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: [{ type: "user", id: "msg_ask", text: "hello there", time: { created: 1 } }], cursor: {} })
    },
  })
  await app.waitForFrame((frame) => frame.includes("hello there") && frame.includes("interrupt"))
  const waiting = (data: { phase: "sent" | "thinking"; elapsed: number; timeout?: number }) =>
    app.events.emit({
      id: `evt_waiting_${data.phase}`,
      created: 2,
      type: "session.step.waiting",
      data: { sessionID: session.id, assistantMessageID: "msg_reply", model, ...data },
    })

  waiting({ phase: "sent", elapsed: 5_000, timeout: 60_000 })
  await app.waitForFrame((frame) => frame.includes("hasn't answered yet · 5s of 60s"))
  await app.waitForFrame((frame) => frame.includes("hasn't answered yet · 6s of 60s"), { maxPasses: 200 })
  waiting({ phase: "thinking", elapsed: 21_000 })
  await app.waitForFrame((frame) => frame.includes("fixture-model is thinking · 21s"))

  app.events.emit({
    id: "evt_text",
    created: 3,
    type: "session.text.delta",
    data: { sessionID: session.id, assistantMessageID: "msg_reply", ordinal: 0, delta: "Hi" },
  })
  await app.waitForFrame((frame) => !frame.includes("is thinking"))
}, 20000)
