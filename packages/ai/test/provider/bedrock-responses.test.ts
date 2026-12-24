import { EventStreamCodec } from "@smithy/eventstream-codec"
import { fromUtf8, toUtf8 } from "@smithy/util-utf8"
import { beforeEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import { ai, LanguageModel, Message, ToolCallPart, ToolDefinition } from "../../src/effect.js"
import * as BedrockResponses from "../../src/providers/amazon-bedrock/responses.js"
import { LLMClient } from "../../src/route.js"
import { compileRequest } from "../../src/route/client.js"
import { it } from "../lib/effect.js"
import { dynamicResponse, json, type HandlerInput } from "../lib/http.js"
import { sseEvents } from "../lib/sse.js"

const SOL = "global.openai.gpt-6.2-sol"
const LUNA = "global.openai.gpt-6-luna"
const settings = {
  region: "us-east-2",
  credentials: {
    region: "us-east-2",
    accessKeyId: "[redacted]",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  },
}
const execute = ToolDefinition.make({
  name: "execute",
  description: "Run a program.",
  inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  freeform: { type: "text", field: "code" },
})

const configured = (id = SOL, more: BedrockResponses.Settings = {}) =>
  LanguageModel.update(BedrockResponses.model(id, { ...settings, ...more }), {
    capabilities: { tools: { freeform: ["text", "lark", "regex"] } },
  })

const codec = new EventStreamCodec(toUtf8, fromUtf8)
const converseAnswer = codec.encode({
  headers: {
    ":message-type": { type: "string", value: "event" },
    ":event-type": { type: "string", value: "messageStop" },
    ":content-type": { type: "string", value: "application/json" },
  },
  body: new TextEncoder().encode(JSON.stringify({ stopReason: "end_turn" })),
})
const responsesAnswer = sseEvents({
  type: "response.completed",
  response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } },
})

const DENIED = {
  status: 403,
  error: {
    message: "User: arn:aws:iam::1:user/a is not authorized to perform: bedrock:InvokeModel on project/default",
    type: "permission_denied_error",
    param: null,
    code: "access_denied",
  },
}

/** Bedrock for an account the Responses API refuses with `refusal`. */
const refusing = (refusal: typeof DENIED | undefined, seen: Array<{ url: string; body: any }>) =>
  dynamicResponse((input: HandlerInput) =>
    Effect.sync(() => {
      const url = decodeURIComponent(new URL(input.request.url).pathname)
      seen.push({ url, body: JSON.parse(input.text) })
      if (url.endsWith("/converse-stream"))
        return input.respond(converseAnswer, { headers: { "content-type": "application/vnd.amazon.eventstream" } })
      if (refusal) return json(input, { error: refusal.error }, { status: refusal.status })
      return input.respond(responsesAnswer, { headers: { "content-type": "text/event-stream" } })
    }),
  )

beforeEach(() => BedrockResponses.reset())

describe("GPT over the Responses API on Bedrock Runtime", () => {
  it.effect("sends a program as raw text, and keeps nothing at AWS", () =>
    Effect.gen(function* () {
      const prepared = yield* compileRequest(
        ai.request({ model: configured(SOL, { reasoningEffort: "low" }), prompt: "Hi", tools: [execute] }),
      )
      expect(prepared.route).toBe("bedrock-responses")
      expect(prepared.model.route.endpoint.baseURL).toBe("https://bedrock-runtime.us-east-2.amazonaws.com/openai/v1")
      expect(prepared.model.route.providerMetadataKey).toBe("bedrock")
      expect(prepared.body).toMatchObject({
        model: SOL,
        store: false,
        include: ["reasoning.encrypted_content"],
        reasoning: { effort: "low" },
        tools: [{ type: "custom", name: "execute" }],
      })
    }),
  )

  it.effect("carries on a conversation that began over Converse", () =>
    Effect.gen(function* () {
      const prepared = yield* compileRequest(
        ai.request({
          model: configured(),
          tools: [execute],
          messages: [
            Message.user("Go"),
            Message.assistant([
              { type: "reasoning", text: "", providerMetadata: { bedrock: { redactedData: "c2VjcmV0" } } },
              ToolCallPart.make({ id: "tooluse_1", name: "execute", input: { code: 'print("a")' } }),
            ]),
            Message.tool({ id: "tooluse_1", name: "execute", result: { type: "text", value: "a" } }),
          ],
        }),
      )
      expect(prepared.body.input.slice(1)).toEqual([
        { type: "custom_tool_call", call_id: "tooluse_1", name: "execute", input: 'print("a")' },
        { type: "custom_tool_call_output", call_id: "tooluse_1", output: "a" },
      ])
    }),
  )

  for (const [name, refusal] of [
    ["an account whose policy lists single models", DENIED],
    [
      "an account or region without the model on this API",
      { status: 404, error: { ...DENIED.error, code: "model_not_found", message: "The model does not exist" } },
    ],
    [
      "a region that doesn't know the id",
      {
        status: 400,
        error: { ...DENIED.error, code: "validation_error", message: "The provided model identifier is invalid." },
      },
    ],
  ] as const)
    it.effect(`uses Converse for ${name}`, () =>
      Effect.gen(function* () {
        const seen: Array<{ url: string; body: any }> = []
        const request = ai.request({
          model: configured(SOL, { reasoningEffort: "high" }),
          prompt: "Hi",
          tools: [execute],
        })
        yield* LLMClient.generate(request).pipe(Effect.provide(refusing(refusal, seen)))
        yield* LLMClient.generate(request).pipe(Effect.provide(refusing(refusal, seen)))

        expect(seen.map((item) => item.url)).toEqual([
          "/openai/v1/responses",
          `/model/${SOL}/converse-stream`,
          `/model/${SOL}/converse-stream`,
        ])
        expect(seen[1].body.additionalModelRequestFields).toEqual({ reasoning: { effort: "high" } })
        expect(seen[1].body.toolConfig.tools[0].toolSpec.inputSchema.json.properties).toEqual({
          code: { type: "string" },
        })
      }),
    )

  it.effect("keeps the service tier on Converse, a model's own tier as one of its fields", () =>
    Effect.gen(function* () {
      for (const [serviceTier, expected] of [
        ["priority", { serviceTier: { type: "priority" } }],
        ["ultrafast", { additionalModelRequestFields: { service_tier: "ultrafast", reasoning: { effort: "low" } } }],
      ] as const) {
        BedrockResponses.reset()
        const seen: Array<{ url: string; body: any }> = []
        yield* LLMClient.generate(
          ai.request({ model: configured(SOL, { serviceTier, reasoningEffort: "low" }), prompt: "Hi" }),
        ).pipe(Effect.provide(refusing(DENIED, seen)))
        expect(seen[0].body.service_tier).toBe(serviceTier)
        expect(seen[1].body).toMatchObject(expected)
      }
    }),
  )

  it.effect("tells a caller that retries, once for each account", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: string; body: any }> = []
      const send = (id: string) =>
        LLMClient.generate(ai.request({ model: configured(id), prompt: "Hi" }), { failOnFallback: true }).pipe(
          Effect.provide(refusing(DENIED, seen)),
        )
      const error = yield* Effect.flip(send(SOL))
      expect(error.isRetryable).toBe(true)
      expect(error.message).toBe(
        `AWS refused ${SOL} over Bedrock's Responses API, so it goes through Converse. To change that, allow bedrock:InvokeModel on project/default.`,
      )

      yield* send(SOL)
      yield* send(LUNA)
      expect(seen.map((item) => item.url.split("/").at(-1))).toEqual([
        "responses",
        "converse-stream",
        "responses",
        "converse-stream",
      ])
    }),
  )

  it.effect("still tells it when a caller that doesn't retry was refused first", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: string; body: any }> = []
      const request = ai.request({ model: configured(), prompt: "Hi" })
      yield* LLMClient.generate(request).pipe(Effect.provide(refusing(DENIED, seen)))
      const error = yield* LLMClient.generate(request, { failOnFallback: true }).pipe(
        Effect.provide(refusing(DENIED, seen)),
        Effect.flip,
      )
      expect(error.message).toContain("allow bedrock:InvokeModel on project/default")
      expect(seen).toHaveLength(2)
    }),
  )

  it.effect("leaves every other failure as it is", () =>
    Effect.gen(function* () {
      for (const [status, code, message] of [
        [401, "invalid_api_key", "The security token included in the request is invalid."],
        [400, "unknown_parameter", "Unknown parameter: 'nonsense'."],
        [429, "rate_limit_exceeded", "Too many tokens, please wait before trying again."],
      ] as const) {
        const seen: Array<{ url: string; body: any }> = []
        const error = yield* LLMClient.generate(ai.request({ model: configured(), prompt: "Hi" })).pipe(
          Effect.provide(refusing({ status, error: { ...DENIED.error, code, message } }, seen)),
          Effect.flip,
        )
        expect(error.message).toContain(message)
        expect(seen).toHaveLength(1)
      }
    }),
  )

  it.effect("stays on Converse for settings that only Converse has", () =>
    Effect.gen(function* () {
      const guarded = yield* compileRequest(
        ai.request({
          model: BedrockResponses.model(SOL, {
            ...settings,
            reasoningEffort: "low",
            guardrail: { identifier: "g", version: "1" },
          }),
          prompt: "Hi",
        }),
      )
      expect(guarded.route).toBe("bedrock-converse")
      expect(guarded.body).toMatchObject({
        guardrailConfig: { guardrailIdentifier: "g", guardrailVersion: "1" },
        additionalModelRequestFields: { reasoning: { effort: "low" } },
      })
      const fields = { additionalModelRequestFields: { reasoning: { effort: "low" } } }
      expect(BedrockResponses.model(SOL, { ...settings, body: fields }).route.id).toBe("bedrock-converse")
    }),
  )
})
