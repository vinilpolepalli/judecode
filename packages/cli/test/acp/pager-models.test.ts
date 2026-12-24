import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import type { IntegrationInfo } from "@opencode/client"
import { PagerLogin } from "../../src/acp/pager-login"
import { PagerModels } from "../../src/acp/pager-models"

const model = (providerID: string, id: string, levels: string[] = [], base?: string) => ({
  providerID: Provider.ID.make(providerID),
  id: Model.ID.make(id),
  name: id,
  variants: levels.map((level) => ({ id: Model.VariantID.make(level) })),
  limit: { context: 1000, output: 100 },
  ...(base ? { experimental: { speed: { base: Model.ID.make(base), id: "fast", faster: true } } } : {}),
})
const sonnet = model("anthropic", "claude-sonnet-5-5", ["low", "medium", "high"])
const gpt = model("openai", "gpt-6.2", ["low", "high"])
const models = [gpt, model("openai", "gpt-6.2-fast", ["low", "high"], "gpt-6.2"), sonnet]
const nothing = { recent: [], favorite: [], variant: {}, speed: {} }
const rule = { models, first: gpt, agent: undefined, configured: undefined, saved: nothing, fast: false }
const plain = (picked: unknown) => JSON.parse(JSON.stringify(picked))

describe("acp pager model of a new session", () => {
  test("goes from the agent's model to the settings, the last one used and the first", () => {
    const last = {
      ...nothing,
      recent: [
        { providerID: "gone", modelID: "x" },
        { providerID: "anthropic", modelID: "claude-sonnet-5-5" },
      ],
    }
    expect(plain(PagerModels.choose(rule))).toEqual({ providerID: "openai", id: "gpt-6.2" })
    expect(PagerModels.choose({ ...rule, saved: last })?.id).toBe(sonnet.id)
    expect(PagerModels.choose({ ...rule, saved: last, configured: gpt })?.id).toBe(gpt.id)
    expect(PagerModels.choose({ ...rule, configured: gpt, agent: sonnet })?.id).toBe(sonnet.id)
    expect(PagerModels.choose({ ...rule, models: [], first: undefined })).toBeUndefined()
  })

  test("keeps the effort last used with the model, and fast mode only when nobody chose one", () => {
    const start = { ...rule, configured: sonnet }
    const saved = (effort: string) => ({ ...nothing, variant: { "anthropic/claude-sonnet-5-5": effort } })
    expect(PagerModels.choose({ ...start, saved: saved("low") })?.variant).toBe(Model.VariantID.make("low"))
    expect(PagerModels.choose({ ...start, fast: true })?.variant).toBe(Model.VariantID.make("medium"))
    expect(PagerModels.choose({ ...start, fast: true, saved: saved("default") })?.variant).toBeUndefined()
    expect(PagerModels.choose({ ...start, saved: saved("gone") })?.variant).toBeUndefined()
  })

  test("keeps the speed last used with the model", () => {
    const saved = { ...nothing, speed: { "openai/gpt-6.2": "fast" }, variant: { "openai/gpt-6.2": "high" } }
    expect(plain(PagerModels.choose({ ...rule, saved }))).toEqual({
      providerID: "openai",
      id: "gpt-6.2-fast",
      variant: "high",
    })
  })
})

describe("acp pager model list", () => {
  const names = new Map([["anthropic", "Anthropic"]])

  test("lists each model with its efforts, and leaves out its speeds", () => {
    const saved = { ...nothing, variant: { "openai/gpt-6.2": "low" } }
    const current = { providerID: "anthropic", id: "claude-sonnet-5-5", variant: "medium" }
    const state = PagerModels.describe({ models, names, signIn: [], current, saved })
    expect(state.currentModelId).toBe("anthropic/claude-sonnet-5-5")
    expect(
      state.availableModels.map((item: any) => [item.modelId, item.description, item._meta.reasoningEffort]),
    ).toEqual([
      ["anthropic/claude-sonnet-5-5", "Anthropic", "medium"],
      ["openai/gpt-6.2", "openai", "low"],
    ])
    expect(state.availableModels[1]._meta.reasoningEfforts).toEqual([{ value: "low" }, { value: "high" }])
  })

  test("offers the effort that starts without planning, and says what it is for", () => {
    const direct = model("anthropic", "claude-sonnet-5-5", ["medium", "direct"])
    const state = PagerModels.describe({ models: [direct], names, signIn: [], current: undefined, saved: nothing })
    expect(state.availableModels[0]._meta.reasoningEfforts).toEqual([
      { value: "medium", description: "Fast mode: faster and cheaper, solves somewhat fewer tasks" },
      { value: "direct", description: "Starts without planning: for building something new from one request" },
    ])
    const start = { ...rule, models: [direct], first: direct }
    expect(PagerModels.choose(start)?.variant).toBeUndefined()
    expect(PagerModels.choose({ ...start, fast: true })?.variant).toBe(Model.VariantID.make("medium"))
  })

  test("has no model when nobody signed in", () => {
    const signIn = [{ id: "openai", name: "OpenAI", note: "" }]
    const state = PagerModels.describe({ models: [], names, signIn, current: undefined, saved: nothing })
    expect(state).toEqual({ currentModelId: "", availableModels: [], _meta: { signIn } })
  })
})

describe("acp pager providers", () => {
  const provider = (id: string, more: Partial<IntegrationInfo> = {}): IntegrationInfo => ({
    id,
    name: id.toUpperCase(),
    methods: [{ type: "key" }],
    connections: [],
    ...more,
  })

  test("puts the well-known ones first and says what is connected", () => {
    const account = { type: "credential" as const, id: "cred_1", label: "work", method: "key" as const }
    const list = PagerLogin.choices([
      provider("zed"),
      provider("abacus"),
      provider("anthropic", { connections: [account] }),
      provider("openai", { connections: [{ type: "env", name: "OPENAI_API_KEY" }] }),
      provider("github", { metadata: { source: "mcp" } }),
      provider("opencode-go"),
      provider("only-env", { methods: [{ type: "env", names: ["X"] }] }),
    ])
    expect(list).toEqual([
      { id: "openai", name: "OPENAI", note: "connected with $OPENAI_API_KEY" },
      { id: "anthropic", name: "ANTHROPIC", note: "connected: work" },
      { id: "abacus", name: "ABACUS", note: "" },
      { id: "zed", name: "ZED", note: "" },
    ])
  })
})
