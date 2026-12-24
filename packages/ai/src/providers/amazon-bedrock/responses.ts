import type { ProviderPackage } from "../../provider-package.js"
import { OpenResponses } from "../../protocols/open-responses.js"
import { BedrockAuth } from "../../protocols/utils/bedrock-auth.js"
import { Route } from "../../route/client.js"
import {
  AIError,
  LanguageModel,
  ProviderInternalError,
  type LLMRequest,
  type ProviderOptions,
} from "../../schema/index.js"
import { id, model as converseModel } from "../amazon-bedrock.js"
import type { Settings } from "../amazon-bedrock-mantle.js"
import { withOpenAIOptions, type OpenAIProviderOptionsInput } from "../openai-options.js"

export type { Settings }

// OpenAI's Responses API on Bedrock Runtime, which serves GPT's inference profiles (`global.openai.gpt-6.2-sol`).
// Converse serves them too, but takes a tool's input as JSON only, and a program inside a JSON string goes wrong when
// the model forgets to escape a quote.
const route = Route.make({
  id: "bedrock-responses",
  provider: id,
  providerMetadataKey: "bedrock",
  protocol: OpenResponses.protocol,
  endpoint: { path: OpenResponses.PATH },
  transport: OpenResponses.httpTransport,
  options: { providerOptions: { store: false, include: ["reasoning.encrypted_content"] } },
})

// Settings only Converse can carry out. A model that has one, such as a guardrail, stays on Converse.
const CONVERSE_OPTIONS = ["guardrail", "requestMetadata", "outputFormat", "effort"]
const CONVERSE_BODY = [
  "additionalModelRequestFields",
  "guardrailConfig",
  "inferenceConfig",
  "outputConfig",
  "performanceConfig",
  "promptVariables",
  "requestMetadata",
  "serviceTier",
  "toolConfig",
]

// Models Bedrock refused over the Responses API since this process started, by account, and the accounts that were told.
const refused = new Set<string>()
const told = new Set<string>()

/** Forget every refusal. */
export const reset = () => {
  refused.clear()
  told.clear()
}

export const model: ProviderPackage.Model<Settings, OpenAIProviderOptionsInput> = (modelID, settings = {}) => {
  const { apiKey, auth, baseURL, credentials, profile, region, topP, headers, body, ...providerOptions } = settings
  const converse = converseModel(modelID, converseSettings(settings))
  if (
    CONVERSE_OPTIONS.some((key) => providerOptions[key] !== undefined) ||
    CONVERSE_BODY.some((key) => body?.[key] !== undefined)
  )
    return converse
  const resolved = BedrockAuth.resolveRegion({ region, credentials })
  const account = JSON.stringify([baseURL, resolved, profile, credentials?.accessKeyId, apiKey])
  const key = `${account} ${modelID}`
  let hint = ""
  return route
    .with({
      ...withOpenAIOptions(modelID, {
        topP,
        headers: headers === undefined ? undefined : { ...headers },
        http: body === undefined ? undefined : { body: { ...body } },
        providerOptions,
      }),
      endpoint: { baseURL: `${baseURL ?? `https://bedrock-runtime.${resolved}.amazonaws.com`}/openai/v1` },
      auth: BedrockAuth.resolveAuth({ apiKey, credentials, profile }, resolved, {
        name: "Bedrock Responses",
        mode: auth,
      }),
      fallback: {
        refused: (error) => {
          if (error && isRefusal(error)) {
            refused.add(key)
            // The policy names what it lacks: "... not authorized to perform: bedrock:InvokeModel on resource: ...:project/default".
            if (error.message.includes("project/default"))
              hint = " To change that, allow bedrock:InvokeModel on project/default."
          }
          return refused.has(key)
        },
        notice: () => {
          if (told.has(account)) return undefined
          told.add(account)
          return new AIError({
            reason: new ProviderInternalError({
              message: `AWS refused ${modelID} over Bedrock's Responses API, so it goes through Converse.${hint}`,
            }),
          })
        },
        request: (request) => overConverse(request, converse),
      },
    })
    .model<OpenAIProviderOptionsInput>({ id: modelID })
}

// AWS checks the same permission as for Converse, but on the account's default project as well as on the model. A policy
// that lists its models one by one therefore allows Converse only.
const isRefusal = (error: AIError) =>
  (error.status === 403 && error.code === "access_denied") ||
  (error.status === 404 && error.code === "model_not_found") ||
  (error.status === 400 && /model identifier is invalid/i.test(error.message))

const converseOptions = <Options extends ProviderOptions>({ reasoningEffort, ...options }: Options) =>
  reasoningEffort === undefined ? options : { effort: reasoningEffort, ...options }

// Converse names only Bedrock's own tiers. A model reads its own, such as `ultrafast`, as one of its request fields.
const converseSettings = ({ serviceTier, ...settings }: Settings) => {
  const options = converseOptions(settings)
  if (serviceTier === undefined) return options
  if (["default", "flex", "priority", "reserved"].includes(serviceTier)) return { ...options, serviceTier }
  return { ...options, body: { ...settings.body, additionalModelRequestFields: { service_tier: serviceTier } } }
}

const overConverse = (request: LLMRequest, converse: LanguageModel): LLMRequest => ({
  ...request,
  providerOptions: request.providerOptions && converseOptions(request.providerOptions),
  model: LanguageModel.update(request.model, {
    route: converse.route,
    options: {
      ...request.model.options,
      providerOptions: converse.options?.providerOptions,
      http: { ...request.model.options?.http, body: converse.options?.http?.body },
    },
  }),
})
