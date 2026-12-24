import { describe, expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client/effect"
import { Effect } from "effect"
import { homedir } from "node:os"
import { PagerLists } from "../../src/acp/pager-lists"

type Server = Parameters<typeof PagerLists.server>[0]
type Skill = Parameters<typeof PagerLists.skill>[0]

const server = (status: object, more: object = {}) =>
  PagerLists.server({ name: "stock", status, ...more } as unknown as Server)
const skill = (value: object) => PagerLists.skill(value as unknown as Skill, "/work/app")

describe("acp pager MCP servers", () => {
  test("says why a server has no tools", () => {
    expect(server({ status: "failed", error: "spawn stock ENOENT" }).session).toMatchObject({
      enabled: true,
      status: "unavailable",
      note: "spawn stock ENOENT",
    })
    expect(server({ status: "disabled" }).session).toMatchObject({ enabled: false, status: "unavailable" })
    expect(server({ status: "needs_auth" }).session).toMatchObject({ enabled: true, authRequired: true })
    expect(server({ status: "connected" }, { title: "Stock room" })).toMatchObject({
      name: "stock",
      displayName: "Stock room",
      session: { enabled: true, status: "ready", authRequired: false },
    })
  })

  test("turns a server on and off in the session's folder", async () => {
    const calls: unknown[] = []
    const lists = PagerLists.make({
      experimental: {
        mcp: {
          connect: (input: unknown) => Effect.sync(() => void calls.push(["connect", input])),
          disconnect: (input: unknown) => Effect.sync(() => void calls.push(["disconnect", input])),
        },
      },
    } as unknown as OpenCodeClient)
    await Effect.runPromise(lists.toggle("/work/app", "stock", true))
    await Effect.runPromise(lists.toggle("/work/app", "stock", false))
    const input = { server: "stock", location: { directory: "/work/app" } }
    expect(calls).toEqual([
      ["connect", input],
      ["disconnect", input],
    ])
  })
})

describe("acp pager skills", () => {
  test("tells where a skill comes from", () => {
    const from = (path: string) => skill({ id: "release", name: "release", path }).scope
    expect(from("/work/app/.claude/skills/release/SKILL.md")).toBe("repo")
    expect(from("/work/app-two/skills/release/SKILL.md")).toBe("bundled")
    expect(from(`${homedir()}/.claude/skills/release/SKILL.md`)).toBe("user")
  })
})
