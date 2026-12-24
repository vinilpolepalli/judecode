import type { OpenCodeClient } from "@opencode/client/effect"
import { Effect } from "effect"
import { homedir } from "node:os"

/** What the MCP servers and Skills windows of the Rust UI show, and what can be done in them. */

type Server = Effect.Success<ReturnType<OpenCodeClient["mcp"]["list"]>>["data"][number]
type Skill = Effect.Success<ReturnType<OpenCodeClient["skill"]["list"]>>["data"][number]

/** The UI's words for the state of a server. */
const Status = {
  connected: "ready",
  pending: "initializing",
  disabled: "unavailable",
  failed: "unavailable",
  needs_auth: "unavailable",
} satisfies Record<Server["status"]["status"], string>

function note(status: Server["status"]) {
  switch (status.status) {
    case "connected":
      return "connected; the model can use its tools"
    case "pending":
      return "connecting"
    case "disabled":
      return "turned off; space turns it on"
    case "failed":
      return status.error
    case "needs_auth":
      return "needs a sign-in; i starts it"
  }
}

export function server(item: Server) {
  const { status } = item.status
  return {
    name: item.name,
    ...(item.title ? { displayName: item.title } : {}),
    source: "local",
    session: {
      enabled: status !== "disabled",
      status: Status[status],
      tools: [],
      authRequired: status === "needs_auth",
      note: note(item.status),
    },
  }
}

export function skill(item: Skill, directory: string) {
  return {
    name: item.id,
    ...(String(item.name) === item.id ? {} : { display_name: item.name }),
    description: item.description ?? "",
    has_user_specified_description: item.description !== undefined,
    path: item.path,
    scope: item.path.startsWith(`${directory}/`) ? "repo" : item.path.startsWith(homedir()) ? "user" : "bundled",
  }
}

export const make = (client: OpenCodeClient) => ({
  servers: Effect.fn("cli.acp.pager.lists.servers")(function* (directory: string) {
    const listed = yield* client.mcp.list({ location: { directory } })
    return { result: { servers: listed.data.map(server), sessionMcpResolved: true } }
  }),
  skills: Effect.fn("cli.acp.pager.lists.skills")(function* (directory: string) {
    const listed = yield* client.skill.list({ location: { directory } })
    return { skills: listed.data.map((item) => skill(item, directory)) }
  }),
  toggle: Effect.fn("cli.acp.pager.lists.toggle")(function* (directory: string, name: string, enabled: boolean) {
    const input = { server: name, location: { directory } }
    yield* enabled ? client.experimental.mcp.connect(input) : client.experimental.mcp.disconnect(input)
    return {}
  }),
  /** What a server that wants a sign-in is called in the list of sign-ins. */
  signIn: Effect.fn("cli.acp.pager.lists.signIn")(function* (directory: string, name: string) {
    const listed = yield* client.mcp.list({ location: { directory } })
    return listed.data.find((item) => item.name === name)?.integrationID
  }),
})

export * as PagerLists from "./pager-lists"
