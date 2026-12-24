import { expect, test } from "bun:test"
import { LastCheckPlugin } from "@opencode/core/plugin/last-check"

const user = { type: "user", text: "Build a game" }
const reply = (variant: string | undefined, name: string, input: unknown, extra = {}) => ({
  type: "assistant",
  model: { id: "claude-sonnet-5-5", providerID: "test", variant },
  content: [{ type: "tool", name, state: { status: "completed", input } }],
  ...extra,
})
const browser = { code: "await tools.shell({ command: 'node shot.mjs # puppeteer-core' })" }
const page = { path: "/game/index.html", content: "<canvas>" }
const sent = { type: "synthetic", text: "", metadata: { source: "last-check" } }
const due = (...messages: ReadonlyArray<object>) =>
  LastCheckPlugin.due(messages as unknown as Parameters<typeof LastCheckPlugin.due>[0])

test("sends the variant without thinking back once after it built something with a screen", () => {
  expect(due(user, reply("direct", "write", page))).toBe(true)
  expect(due(user, reply("direct", "execute", browser))).toBe(true)
  expect(due(user, reply("direct", "execute", { code: "await tools.write({ path: 'index.html', content })" }))).toBe(true)
  expect(due(user, reply("direct", "write", page), sent, reply("direct", "execute", browser))).toBe(false)
  // The next message from the person is a new turn.
  expect(due(user, reply("direct", "write", page), sent, user, reply("direct", "write", page))).toBe(true)
  expect(due(user, reply("direct", "write", page), user, reply("direct", "execute", { code: "return 1" }))).toBe(false)
})

test("leaves other variants, work without a screen and failed turns alone", () => {
  expect(due(user, reply("medium", "write", page))).toBe(false)
  expect(due(user, reply(undefined, "execute", browser))).toBe(false)
  expect(due(user, reply("direct", "write", { path: "/src/parser.ts", content: "" }))).toBe(false)
  expect(due(user, reply("direct", "execute", { code: "return tools.read({ path: 'index.html' })" }))).toBe(false)
  expect(due(user, reply("direct", "write", page, { error: { type: "aborted", message: "" } }))).toBe(false)
  expect(due()).toBe(false)
})
