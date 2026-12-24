import { expect, test } from "bun:test"
import { similarModels, unavailableModelHelp } from "./unavailable-model.js"

const model = (name: string, released: string, speed = false) => {
  const end = name.indexOf("/")
  return {
    providerID: name.slice(0, end),
    id: name.slice(end + 1),
    time: { released: Date.parse(released) },
    ...(speed ? { experimental: { speed: { base: "x" } } } : {}),
  }
}
const ask = (name: string) => model(name, "2026-12-24")
const bedrock = [
  model("amazon-bedrock/global.openai.gpt-6.2-astra", "2026-11-17"),
  model("amazon-bedrock/us.openai.gpt-6.2-astra", "2026-11-17"),
  model("amazon-bedrock/global.openai.gpt-6-astra", "2026-09-04"),
  model("amazon-bedrock/global.anthropic.claude-opus-5-5", "2026-09-22"),
  model("amazon-bedrock/anthropic.claude-opus-5-5", "2026-09-22"),
  model("amazon-bedrock/global.anthropic.claude-opus-5-6", "2026-12-21"),
  model("amazon-bedrock/global.anthropic.claude-sonnet-5-5", "2026-09-28"),
]

test("names the closest models of the same provider, the newest first", () => {
  expect(similarModels(ask("amazon-bedrock/global.openai.gpt-6.3-astra"), bedrock)).toEqual([
    "amazon-bedrock/global.openai.gpt-6.2-astra",
    "amazon-bedrock/global.openai.gpt-6-astra",
    "amazon-bedrock/us.openai.gpt-6.2-astra",
  ])
})

test("puts the same version first when only the name's form was wrong", () => {
  expect(similarModels(ask("amazon-bedrock/claude-opus-5.6"), bedrock)[0]).toBe(
    "amazon-bedrock/global.anthropic.claude-opus-5-6",
  )
})

test("leaves out speeds of a model, and models that only share a word", () => {
  const offered = [
    model("openai/gpt-5.6-luna", "2026-07-01"),
    model("openai/gpt-6.2-sol", "2026-11-17"),
    model("openai/gpt-6.2-sol-fast", "2026-11-17", true),
    model("openai/o4-mini-high", "2026-01-01"),
  ]
  expect(similarModels(ask("openai/gpt-5.6-sol"), offered)).toEqual(["openai/gpt-6.2-sol", "openai/gpt-5.6-luna"])
  expect(similarModels(ask("openai/o3"), [offered[0]!])).toEqual([])
})

test("says how to load a newer list, unless the live one is on", () => {
  const asked = ask("amazon-bedrock/global.openai.gpt-6.3-astra")
  const help = unavailableModelHelp(asked, bedrock, "2026-12-24T18:22:30Z")
  expect(help).toStartWith("Similar models you can use: amazon-bedrock/global.openai.gpt-6.2-astra, ")
  expect(help).toContain("from 24 December 2026")
  expect(help).toContain("`OPENCODE_DISABLE_MODELS_FETCH=0 judecode service restart`")
  expect(unavailableModelHelp(asked, bedrock)).not.toContain("OPENCODE")
})

test("speaks of signing in, and not of the list, when the provider offers nothing here", () => {
  const help = unavailableModelHelp(ask("anthropic/claude-opus-5-6"), bedrock, "2026-12-24T18:22:30Z")
  expect(help).toContain("`judecode setup`")
  expect(help).toContain("Similar models you can use: amazon-bedrock/global.anthropic.claude-opus-5-6")
  expect(help).not.toContain("OPENCODE")
  expect(unavailableModelHelp(ask("nobody/x"), [], "2026-12-24")).not.toContain("Similar")
})
