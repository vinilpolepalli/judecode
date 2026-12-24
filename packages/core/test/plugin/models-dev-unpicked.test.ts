import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Model } from "@opencode/core/model"
import { ModelsDev } from "@opencode/core/models-dev"
import { PINNED } from "@opencode/core/models-dev/pinned"
import { Unpicked } from "@opencode/core/models-dev/unpicked"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ModelsDevPlugin } from "@opencode/core/plugin/models-dev"
import { Provider } from "@opencode/core/provider"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(Layer.empty)
const bundled = AppNodeBuilder.build(ModelsDev.node, [ModelsDev.node.replace(ModelsDev.configured({ fetch: false }))])
const split = (key: string) => {
  const end = key.indexOf("/")
  return { providerID: Provider.ID.make(key.slice(0, end)), id: Model.ID.make(key.slice(end + 1)) }
}

// The bundled list, as someone sees it who is signed in to the given providers and picked nothing.
const signedIn = Effect.gen(function* () {
  const context = yield* Layer.build(PluginTestLayer)
  const host = yield* PluginHost.make(Context.get(context, Plugin.Service), "test").pipe(Effect.provideContext(context))
  yield* ModelsDevPlugin.effect(host).pipe(Effect.provide(bundled), Effect.provideContext(context))
  const providers = Context.get(context, Provider.Service)
  const models = Context.get(context, Model.Service)
  return <A>(ids: readonly string[], use: (models: Model.Interface) => Effect.Effect<A>) =>
    Effect.gen(function* () {
      yield* providers.transform((editor) => {
        for (const id of ids)
          editor.update(Provider.ID.make(id), (provider) => {
            provider.activation = "enabled"
          })
      })
      return yield* use(models)
    }).pipe(Effect.scoped)
})

it.live("the bundled list is the pinned one", () =>
  Effect.gen(function* () {
    const file = Bun.file(new URL("../../src/models-dev/snapshot.txt", import.meta.url))
    const text = yield* Effect.promise(() => file.text())
    expect(new Bun.CryptoHasher("sha256").update(text).digest("hex")).toBe(PINNED.bundled)
  }),
)

it.live("without setup and without a pick, each provider starts on the model of the setup", () =>
  withEnv({ OPENCODE_DISABLE_FREE_MODELS: "1" }, () =>
    Effect.gen(function* () {
      const user = yield* signedIn
      const start = (...ids: string[]) =>
        user(ids, (models) => models.default()).pipe(Effect.map((model) => model && `${model.providerID}/${model.id}`))
      expect(yield* start("anthropic")).toBe("anthropic/claude-sonnet-5-5")
      expect(yield* start("openai")).toBe("openai/gpt-6.2-sol")
      expect(yield* start("amazon-bedrock")).toBe("amazon-bedrock/global.anthropic.claude-sonnet-5-5")
      expect(yield* start("openrouter")).toBe("openrouter/anthropic/claude-sonnet-5.5")
      // Which provider is used when there are several is as it was.
      expect(yield* start("anthropic", "openai")).toBe("openai/gpt-6.2-sol")
      expect(yield* start("anthropic", "amazon-bedrock")).toBe("amazon-bedrock/global.anthropic.claude-sonnet-5-5")
      expect(yield* start("openai", "amazon-bedrock")).toBe("amazon-bedrock/global.anthropic.claude-sonnet-5-5")
    }),
  ),
)

it.live("OpenRouter without Sonnet 5.5 starts on GPT-6.2 Sol, and a picked model stays", () =>
  withEnv({ OPENCODE_DISABLE_FREE_MODELS: "1" }, () =>
    Effect.gen(function* () {
      const user = yield* signedIn
      const start = (change: (editor: Model.Editor) => void) =>
        user(["openrouter"], (models) =>
          models.transform(change).pipe(
            Effect.andThen(models.default()),
            Effect.map((model) => String(model?.id)),
            Effect.scoped,
          ),
        )
      const openrouter = Provider.ID.make("openrouter")
      expect(yield* start((editor) => editor.remove(openrouter, Model.ID.make("anthropic/claude-sonnet-5.5")))).toBe(
        "openai/gpt-6.2-sol",
      )
      expect(
        yield* start((editor) => editor.default.set(openrouter, Model.ID.make("anthropic/claude-fable-5.2"))),
      ).toBe("anthropic/claude-fable-5.2")
    }),
  ),
)

it.live(
  "a newer list moves nobody off the model their provider starts on",
  () =>
    withEnv({ OPENCODE_DISABLE_FREE_MODELS: "1" }, () =>
      Effect.gen(function* () {
        const user = yield* signedIn
        const moved: string[] = []
        for (const recorded of Unpicked.STARTS) {
          const { providerID, id } = split(recorded)
          // OpenRouter's second choice.
          if (recorded === "openrouter/openai/gpt-6.2-sol") continue
          const now = yield* user([providerID], (models) =>
            Effect.all({ listed: models.get(providerID, id), start: models.default() }),
          )
          if (now.listed && now.start?.id !== id) moved.push(`${recorded} -> ${now.start?.id}`)
        }
        expect(moved).toEqual([])
      }),
    ),
  30_000,
)

it.live(
  "a newer list changes no small model for titles",
  () =>
    withEnv({ OPENCODE_DISABLE_FREE_MODELS: "1" }, () =>
      Effect.gen(function* () {
        const user = yield* signedIn
        const title = (key: string) => {
          const { providerID, id } = split(key)
          return user([providerID], (models) =>
            Effect.gen(function* () {
              const model = yield* models.get(providerID, id)
              return model && (yield* models.small(model))?.id
            }),
          )
        }
        for (const [asked, small] of [
          ["anthropic/claude-sonnet-5-5", "claude-haiku-5-5"],
          ["anthropic/claude-opus-5-6", "claude-haiku-5-5"],
          ["openai/gpt-6.2-sol", "gpt-6-luna"],
          ["openai/gpt-6.3-astra", "gpt-6-luna"],
          ["amazon-bedrock/global.anthropic.claude-sonnet-5-5", "global.anthropic.claude-haiku-5-5"],
          ["amazon-bedrock/global.anthropic.claude-opus-5-6", "global.anthropic.claude-haiku-5-5"],
          ["amazon-bedrock/global.openai.gpt-6.3-astra", "global.openai.gpt-6-luna"],
          ["amazon-bedrock/in.anthropic.claude-opus-5", "in.anthropic.claude-haiku-4-5-20251001-v1:0"],
          ["openrouter/anthropic/claude-opus-5.6", "anthropic/claude-haiku-5.5"],
          ["openrouter/openai/gpt-6.3-astra", "openai/gpt-6-luna"],
        ] as const)
          expect({ asked, small: yield* title(asked) }).toEqual({ asked, small: Model.ID.make(small) })
        const moved: string[] = []
        for (const recorded of Unpicked.SMALL) {
          const now = yield* title(recorded)
          if (now && now !== split(recorded).id) moved.push(`${recorded} -> ${now}`)
        }
        expect(moved).toEqual([])
      }),
    ),
  30_000,
)

it.live("offers GPT-6.3 Astra, Opus 5.6 and Sonnet 5.6 with their efforts", () =>
  Effect.gen(function* () {
    const user = yield* signedIn
    for (const key of [
      "amazon-bedrock/global.openai.gpt-6.3-astra",
      "amazon-bedrock/global.anthropic.claude-opus-5-6",
      "amazon-bedrock/global.anthropic.claude-sonnet-5-6",
      "anthropic/claude-opus-5-6",
      "anthropic/claude-sonnet-5-6",
      "openai/gpt-6.3-astra",
      "openrouter/openai/gpt-6.3-astra",
      "openrouter/anthropic/claude-opus-5.6",
      "openrouter/anthropic/claude-sonnet-5.6",
    ]) {
      const { providerID, id } = split(key)
      const model = (yield* user([providerID], (models) => models.available())).find((model) => model.id === id)
      expect({ key, efforts: model?.variants.map((variant) => String(variant.id)) }).toEqual({
        key,
        efforts: ["low", "medium", "high", "xhigh", "max"],
      })
    }
    const lists = yield* ModelsDev.Service.use((service) => service.get()).pipe(Effect.provide(bundled))
    const plans = lists.find((item) => item.info.id === "openai")?.subscriptions
    expect(plans?.["openai-chatgpt"]).toContain("gpt-6.3-astra")
    expect(plans?.["openai-codex"]).toContain("gpt-6.3-astra")
  }),
)
