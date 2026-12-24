import { afterEach, expect, mock, spyOn, test } from "bun:test"
import {
  OpenCode,
  type AgentInfo,
  type ModelInfo,
  type ModelRef,
  type PluginInfo,
  type SessionInfo,
} from "@opencode/client/promise"
import { fastModel, noteReplaced } from "../../src/run/run"

const sonnet = { providerID: "amazon-bedrock", id: "global.anthropic.claude-sonnet-5-5" }
const opus = { providerID: "amazon-bedrock", id: "global.anthropic.claude-opus-5-5" }
const location = { directory: "/project", project: { id: "project", directory: "/project", canonical: "/project" } }

const plugin: PluginInfo = { id: "config", source: { type: "builtin" }, features: {}, state: { status: "active" } }

function info(ref: ModelRef): ModelInfo {
  return {
    ...ref,
    modelID: ref.id,
    name: ref.id,
    status: "active",
    enabled: true,
    capabilities: { input: ["text"], output: ["text"], tools: true },
    cost: [],
    limit: { context: 1_000_000, output: 128_000 },
    time: { released: 0 },
    variants: [{ id: "medium" }, { id: "high" }],
  }
}

function agent(id: string, model?: ModelRef): AgentInfo {
  return {
    id,
    name: id,
    model,
    mode: "primary",
    hidden: false,
    permissions: [],
    request: { settings: {}, headers: {}, body: {} },
  }
}

function client(fallback: ModelRef, agents = [agent("build")]) {
  const client = OpenCode.make({ baseUrl: "https://judecode.test" })
  let asked = 0
  const cold = () => asked < 2
  spyOn(client.plugin, "list").mockImplementation(async () => {
    asked += 1
    return { location, data: cold() ? [] : [plugin] }
  })
  spyOn(client.agent, "list").mockResolvedValue({ location, data: agents })
  spyOn(client.model, "list").mockResolvedValue({ location, data: [info(sonnet), info(opus)] })
  spyOn(client.model, "default").mockImplementation(async () => ({ location, data: info(cold() ? opus : fallback) }))
  return client
}

function used(model: ModelRef): SessionInfo {
  return {
    id: "ses_used",
    projectID: "project",
    title: "used",
    location: { directory: "/project" },
    model,
    cost: 0,
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 9_000, write: 1_000 } },
    time: { created: 1, updated: 1 },
  }
}

function stderr() {
  const lines: string[] = []
  spyOn(process.stderr, "write").mockImplementation((line) => {
    lines.push(String(line))
    return true
  })
  return () => lines.join("")
}

afterEach(() => mock.restore())

test("asks for medium effort on the model the run would have used", async () => {
  const said = stderr()
  const next = { location, session: undefined, model: undefined, agent: undefined }
  expect(await fastModel({ ...next, client: client(sonnet) }, true)).toEqual({ ...sonnet, variant: "medium" })
  expect(await fastModel({ ...next, client: client(opus), model: sonnet }, true)).toEqual({
    ...sonnet,
    variant: "medium",
  })
  expect(await fastModel({ ...next, client: client(opus, [agent("build", sonnet)]) }, true)).toEqual({
    ...sonnet,
    variant: "medium",
  })
  expect(said()).toBe("")
})

test("leaves another model alone, and says so only when --fast was typed", async () => {
  const said = stderr()
  const next = { location, session: undefined, model: undefined, agent: undefined }
  expect(await fastModel({ ...next, client: client(opus) }, false)).toBeUndefined()
  expect(said()).toBe("")
  expect(await fastModel({ ...next, client: client(sonnet), model: opus }, true)).toEqual(opus)
  expect(said()).toContain("--fast is for Claude Sonnet 5.5")
})

test("the setting leaves an effort from the agent's configuration alone, and --fast does not", async () => {
  const next = { location, session: undefined, model: undefined, agent: undefined }
  const configured = client(opus, [agent("build", { ...sonnet, variant: "high" })])
  expect(await fastModel({ ...next, client: configured }, false)).toBeUndefined()
  expect(await fastModel({ ...next, client: configured }, true)).toEqual({ ...sonnet, variant: "medium" })
})

test("says that the settings name a missing model, and which one runs instead", async () => {
  const said = stderr()
  const start = (model: string | undefined, agents?: AgentInfo[]) => {
    const started = client(sonnet, agents)
    spyOn(started.config, "get").mockResolvedValue([{ type: "document", info: { model } }])
    return noteReplaced(started, location)
  }
  await start(undefined)
  await start(`${opus.providerID}/${opus.id}`)
  await start("amazon-bedrock/gone", [agent("build", sonnet)])
  expect(said()).toBe("")
  await start("amazon-bedrock/gone")
  expect(said()).toContain("Your settings name the model amazon-bedrock/gone, which isn't available.")
  expect(said()).toContain(`New sessions start on ${sonnet.id} instead.`)
})

test("says that a session already under way writes its cache again", async () => {
  const said = stderr()
  const next = { location, client: client(sonnet), agent: "build" }
  const running = { ...sonnet, variant: "medium" }
  expect(await fastModel({ ...next, session: used(running), model: running }, true)).toEqual(running)
  expect(said()).toBe("")
  expect(await fastModel({ ...next, session: used(sonnet), model: sonnet }, true)).toEqual(running)
  expect(said()).toContain("writes the whole conversation to the cache again")
})
