export * as IdentityPlugin from "./identity.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { Slim } from "../slim.js"
import { Variant } from "../variant.js"
import { OptimizePlugin } from "./optimize.js"

// Without thinking up front a model can reason at length in its reply, which costs as much and which Anthropic's filter
// may stop. Its long files are safer outside a program (see `modelTools`), and a check that only calls the code can pass
// while a control does the opposite of what it should.
const DIRECT = [
  "Between tool calls write at most two sentences: what you found and what you do next. Work details out in the code and its checks, not in the reply.",
  "`write` works in a program and as a direct call. Write a long file with a direct call, where nothing in it needs escaping.",
  "Keep checks short. One that ran into its time limit hung or did too much: change it before you run it again.",
  "Before you finish something that has a screen, use it as a person would, through its own keys and buttons, and look at it: each control must do what it says, and nothing may cover what matters.",
].join("\n\n")

export function identity(model: { readonly name: string; readonly ref: Model.Ref }) {
  if (Slim.enabled())
    return [
      `Your model: ${model.name}, \`${model.ref.providerID}/${model.ref.id}\``,
      ...(model.ref.variant === Variant.DIRECT ? [DIRECT] : []),
    ].join("\n\n")
  return [
    "# Your Model",
    `- Name: ${model.name}`,
    `- Provider ID: ${model.ref.providerID}`,
    `- Model ID: ${model.ref.id}`,
  ].join("\n")
}

export const Plugin = define({
  id: "opencode.prompt.identity",
  effect: Effect.fn("IdentityPlugin")(function* (ctx) {
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const model = yield* OptimizePlugin.resolveModel(ctx, event)
        event.system.splice(1, 0, SystemPart.make(identity({ name: model.name, ref: event.model })))
      }).pipe(Effect.catch(() => Effect.void))
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
})
