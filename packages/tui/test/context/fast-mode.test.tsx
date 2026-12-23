import { expect, test } from "bun:test"
import { model, renderLocal, session } from "../fixture/local"
import { CACHE_REWRITE, effortRewritesCache, fastVariant } from "../../src/util/fast"

const sonnet = "global.anthropic.claude-sonnet-5-5"
const used = { input: 10, output: 5, reasoning: 0, cache: { read: 9_000, write: 1_000 } }

test("is Claude Sonnet 5.5 at medium effort, and no other model", () => {
  const efforts = ["low", "medium", "high"]
  for (const id of [sonnet, "claude-sonnet-5-5", "anthropic/claude-sonnet-5.5"])
    expect(fastVariant(model(id, efforts))).toBe("medium")
  for (const id of ["claude-sonnet-5-6", "claude-sonnet-5-50", "claude-opus-5-5", "gpt-6.2-sol"])
    expect(fastVariant(model(id, efforts))).toBeUndefined()
  expect(fastVariant(model(sonnet, ["high"]))).toBeUndefined()
  expect(fastVariant(undefined)).toBeUndefined()
})

test("the setting starts new sessions in fast mode until an effort is picked", async () => {
  await using setup = await renderLocal({ models: [model(sonnet, ["low", "medium", "high"])], args: { fast: true } })
  expect(setup.local.model.fast.on()).toBe(true)
  expect(setup.local.model.variant.current()).toBe("medium")
  setup.local.model.variant.set("high")
  expect(setup.local.model.variant.current()).toBe("high")
  setup.local.model.variant.set(undefined)
  expect(setup.local.model.variant.current()).toBeUndefined()
})

test("the setting leaves other models and saved sessions alone", async () => {
  await using setup = await renderLocal({
    models: [model("other", ["low", "medium"]), model(sonnet, ["low", "medium"])],
    sessions: [session("ses_old", { providerID: "provider", id: sonnet })],
    args: { fast: true },
  })
  expect(setup.local.model.current()?.modelID).toBe("other")
  expect(setup.local.model.variant.current()).toBeUndefined()
  expect(setup.local.model.fast.available()).toBe(false)
  await setup.data.session.sync("ses_old")
  setup.route.navigate({ type: "session", sessionID: "ses_old" })
  expect(setup.local.model.fast.available()).toBe(true)
  expect(setup.local.model.fast.on()).toBe(false)
})

test("/fast switches a new session on and off, and says nothing about the cache there", async () => {
  await using setup = await renderLocal({ models: [model(sonnet, ["low", "medium"])] })
  expect(setup.local.model.fast.on()).toBe(false)
  setup.local.model.fast.toggle()
  expect(setup.local.model.variant.current()).toBe("medium")
  expect(setup.toast.currentToast?.title).toBe("Fast mode on")
  expect(setup.toast.currentToast?.message).not.toContain("cache")
  setup.local.model.fast.toggle()
  expect(setup.toast.currentToast?.title).toBe("Fast mode off")
  expect(setup.local.model.variant.current()).toBeUndefined()
})

test("changing effort in a session that has run says that the cache is written again", async () => {
  await using setup = await renderLocal({
    models: [model(sonnet, ["low", "medium"])],
    sessions: [{ ...session("ses_used", { providerID: "provider", id: sonnet }), tokens: used }],
  })
  await setup.data.session.sync("ses_used")
  setup.route.navigate({ type: "session", sessionID: "ses_used" })
  setup.local.model.fast.toggle()
  expect(setup.toast.currentToast?.title).toBe("Fast mode on")
  expect(setup.toast.currentToast?.message).toEndWith(CACHE_REWRITE)
  setup.local.model.variant.set("low")
  expect(setup.toast.currentToast).toMatchObject({ title: "Effort changed", message: CACHE_REWRITE })
})

test("only routes that cannot change effort within a conversation write the cache again", () => {
  const claude = (providerID: string) => ({ providerID, id: sonnet })
  expect(effortRewritesCache(claude("amazon-bedrock"), { tokens: used })).toBe(true)
  expect(effortRewritesCache(claude("anthropic"), { tokens: used })).toBe(false)
  expect(effortRewritesCache(claude("google-vertex"), { tokens: used })).toBe(false)
  expect(effortRewritesCache({ providerID: "amazon-bedrock", id: "openai.gpt-6.2-sol" }, { tokens: used })).toBe(false)
  expect(effortRewritesCache(claude("amazon-bedrock"), { tokens: { input: 0, cache: { read: 0, write: 0 } } })).toBe(
    false,
  )
})
