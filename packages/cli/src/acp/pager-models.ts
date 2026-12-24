import type { IntegrationInfo } from "@opencode/client"
import type { OpenCodeClient } from "@opencode/client/effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import {
  createModelPreferenceRepository,
  modelPreferenceKey,
  normalizeModelVariant,
  type ModelPreference,
  type ModelPreferenceModel,
} from "@opencode/tui/model-preference"
import { DIRECT, DIRECT_USE } from "@opencode/tui/util/direct"
import { fastVariant } from "@opencode/tui/util/fast"
import { replacedHelp } from "@opencode/tui/util/unavailable-model"
import { Effect } from "effect"
import type { Catalog } from "./catalog"
import { PagerLogin } from "./pager-login"

/**
 * The model list the Rust UI shows, and which model a new session starts with.
 *
 * The last model and the effort chosen for each one are kept in the file the other UI keeps them in, with its rules, so
 * both UIs start a session the same way.
 */

type Json = Record<string, any>
type Listed = Pick<Model.Info, "id" | "providerID" | "name" | "variants" | "experimental" | "limit"> &
  Partial<Pick<Model.Info, "capabilities" | "settings" | "body">>

const Efforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", DIRECT])
const WithoutPlanning = `Starts without planning: ${DIRECT_USE}`
const OwnEffort = "The model's own effort"
const Nothing: ModelPreference = { recent: [], favorite: [], variant: {}, speed: {} }

export interface Interface {
  /** What people call a model and its provider, and the size of the conversation it can read. */
  readonly names: (model: { readonly providerID: string; readonly id: string }) => {
    model?: string
    provider?: string
    context?: number
  }
  /** The `models` field of a session's reply, and the body of a model update. */
  readonly state: (directory: string, current: Model.Ref | undefined) => Effect.Effect<Json, unknown>
  /** The model a new session starts with, or nothing when there is none to choose from. */
  readonly initial: (catalog: Catalog, directory: string) => Effect.Effect<Model.Ref | undefined>
  /** Says once that the model in the settings is missing and which one a session started with instead. */
  readonly replaced: () => string | undefined
  /** The effort last used with a model. */
  readonly effort: (id: string) => Promise<string | undefined>
  readonly chosen: (id: string, effort?: string) => Promise<void>
  /** The effort that is a model's fast mode. */
  readonly fast: (model: { readonly providerID: string; readonly id: string }) => string | undefined
  /** Keeps the effort new sessions run a model at. Without one it runs at its own. */
  readonly keep: (id: string, effort: string | undefined) => Promise<void>
}

export function make(input: {
  readonly client: OpenCodeClient
  readonly file: string
  readonly fast: () => boolean
}): Interface {
  const repository = createModelPreferenceRepository(input.file)
  const remembered = () => repository.load().catch(() => Nothing)
  const known = { models: new Map<string, Listed>(), providers: new Map<string, string>() }
  let replaced: { readonly text: string; told: boolean } | undefined
  return {
    names: ({ providerID, id }) => ({
      model: known.models.get(`${providerID}/${id}`)?.name,
      context: known.models.get(`${providerID}/${id}`)?.limit.context,
      provider: known.providers.get(providerID),
    }),
    state: Effect.fnUntraced(function* (directory, current) {
      const location = { directory }
      const [models, providers, integrations, saved] = yield* Effect.all(
        [
          input.client.model.list({ location }),
          input.client.provider.list({ location }),
          input.client.integration.list({ location }),
          Effect.promise(remembered),
        ],
        { concurrency: "unbounded" },
      )
      for (const provider of providers.data) known.providers.set(provider.id, provider.name)
      for (const model of models.data) known.models.set(`${model.providerID}/${model.id}`, model)
      return describe({
        models: models.data.filter((model) => model.enabled),
        names: known.providers,
        signIn: PagerLogin.choices(integrations.data as unknown as IntegrationInfo[]),
        current: current ?? (yield* input.client.model.default({ location })).data,
        saved,
      })
    }),
    initial: Effect.fnUntraced(function* (catalog, directory) {
      const location = { directory }
      const [saved, agents, entries] = yield* Effect.all(
        [
          Effect.promise(remembered),
          input.client.agent.list({ location }).pipe(
            Effect.map((agents) => agents.data),
            Effect.orElseSucceed(() => []),
          ),
          input.client.config.get({ location }).pipe(Effect.orElseSucceed(() => [])),
        ],
        { concurrency: "unbounded" },
      )
      const entry = entries.findLast((entry) => entry.type === "document" && entry.info.model !== undefined)
      const asked = entry?.type === "document" ? configured(entry.info.model) : undefined
      const agent = agents.find((agent) => agent.id === catalog.defaultModeID)?.model
      const find = (model: Picked) =>
        catalog.models.find((item) => item.providerID === model.providerID && item.id === model.id)
      const picked = choose({
        models: catalog.models,
        first: catalog.defaultModel,
        agent,
        configured: asked,
        saved,
        fast: input.fast(),
      })
      if (!replaced && !agent && asked && picked && !find(asked))
        replaced = { text: replacedHelp(asked, find(picked)?.name ?? picked.id, catalog.models), told: false }
      return picked
    }),
    replaced: () => {
      if (!replaced || replaced.told) return undefined
      replaced.told = true
      return replaced.text
    },
    effort: async (id) => normalizeModelVariant((await remembered()).variant[id]),
    async chosen(id, effort) {
      const { providerID, modelID } = split(id)
      await repository.addRecent({ providerID, modelID })
      if (effort !== undefined) await repository.saveVariant({ providerID, modelID }, effort)
    },
    fast: ({ providerID, id }) => fastVariant(known.models.get(`${providerID}/${id}`)),
    async keep(id, effort) {
      const { providerID, modelID } = split(id)
      await repository.saveVariant({ providerID, modelID }, effort)
    },
  }
}

export function describe(input: {
  readonly models: ReadonlyArray<Listed>
  readonly names: ReadonlyMap<string, string>
  readonly signIn: ReadonlyArray<PagerLogin.Choice>
  readonly current: { readonly providerID: string; readonly id: string; readonly variant?: string } | undefined
  readonly saved: ModelPreference
}): Json {
  const ids = new Set(input.models.map((model) => `${model.providerID}/${model.id}`))
  const current = input.current && `${input.current.providerID}/${input.current.id}`
  return {
    currentModelId: current && ids.has(current) ? current : "",
    availableModels: input.models
      .map((model) => ({ model, id: `${model.providerID}/${model.id}` }))
      // A model's faster and slower speeds are not models of their own.
      .filter(({ model, id }) => {
        const base = model.experimental?.speed?.base
        return id === current || base === undefined || !ids.has(`${model.providerID}/${base}`)
      })
      .toSorted(
        (a, b) => a.model.providerID.localeCompare(b.model.providerID) || a.model.name.localeCompare(b.model.name),
      )
      .map(({ model, id }) => {
        const levels = model.variants.map((variant) => String(variant.id)).filter((level) => Efforts.has(level))
        const fast = fastVariant(model)
        const effort = id === current ? input.current?.variant : normalizeModelVariant(input.saved.variant[id])
        return {
          modelId: id,
          name: model.name,
          description: input.names.get(model.providerID) ?? model.providerID,
          _meta: {
            totalContextTokens: model.limit.context,
            ...(levels.length > 0
              ? {
                  supportsReasoningEffort: true,
                  reasoningEfforts: [
                    // No effort is sent for it, as for someone who never picks one.
                    {
                      value: "default",
                      label: ["Default", ...own(model).map((level) => `(${level})`)].join(" "),
                      description: fast ? `Normal mode: ${OwnEffort.toLowerCase()}` : OwnEffort,
                      default: true,
                    },
                    ...levels.map((value) => ({
                      value,
                      ...(value === fast
                        ? { description: "Fast mode: faster and cheaper, solves somewhat fewer tasks" }
                        : {}),
                      ...(value === DIRECT ? { description: WithoutPlanning } : {}),
                    })),
                  ],
                }
              : {}),
            ...(fast ? { fastEffort: fast } : {}),
            ...(effort !== undefined && levels.includes(effort) ? { reasoningEffort: effort } : {}),
          },
        }
      }),
    _meta: { signIn: input.signIn },
  }
}

/** The effort a model runs at by itself, if the model list says so and the settings don't ask for another. */
function own(model: Listed): string[] {
  const level = model.capabilities?.effort
  const variant = model.variants.find((variant) => variant.id === level)
  if (!level || !variant) return []
  const set = (["settings", "body"] as const).some((part) =>
    Object.keys(variant[part] ?? {}).some((key) => model[part]?.[key] !== undefined),
  )
  return set ? [] : [level]
}

type Picked = { readonly providerID: string; readonly id: string; readonly variant?: string }

/** The other UI's rule: the agent's model, then the one in the settings, then the last one used, then the first. */
export function choose(input: {
  readonly models: ReadonlyArray<Listed>
  readonly first: Picked | undefined
  readonly agent: Picked | undefined
  readonly configured: Picked | undefined
  readonly saved: ModelPreference
  readonly fast: boolean
}): Model.Ref | undefined {
  const find = (model: Picked | undefined) =>
    model && input.models.find((item) => item.providerID === model.providerID && item.id === model.id)
  const recent = input.saved.recent.map((model) => ({ providerID: model.providerID, id: model.modelID }))
  const picked = [input.agent, input.configured, ...recent, input.first].flatMap((model) => find(model) ?? [])[0]
  if (!picked) return undefined
  const base = picked.experimental?.speed?.base
  const standard = (base !== undefined && find({ providerID: picked.providerID, id: base })) || picked
  const speed = input.saved.speed[key(picked)]
  const speeds = input.models.filter(
    (model) => model.providerID === standard.providerID && model.experimental?.speed?.base === standard.id,
  )
  const target = (speed && speeds.find((model) => model.experimental?.speed?.id === speed)) || picked
  const same = (model: Picked | undefined) => model?.providerID === picked.providerID && model.id === picked.id
  const variant = normalizeModelVariant(
    [standard, target, ...speeds]
      .map((model) => input.saved.variant[key(model)])
      .find((value) => value !== undefined) ??
      (same(input.agent) ? input.agent?.variant : undefined) ??
      (same(input.configured) ? input.configured?.variant : undefined) ??
      (input.fast ? fastVariant({ id: target.id, variants: target.variants }) : undefined),
  )
  const known = target.variants.find((item) => item.id === variant)?.id
  return { providerID: target.providerID, id: target.id, ...(known ? { variant: known } : {}) }
}

function key(model: Picked) {
  return modelPreferenceKey({ providerID: model.providerID, modelID: model.id })
}

function configured(value: unknown): Picked | undefined {
  if (typeof value === "string") {
    const { providerID, modelID } = split(value)
    return { providerID, id: modelID }
  }
  const model = value as { providerID: string; model: string; variant?: string } | undefined
  return model && { providerID: model.providerID, id: model.model, variant: model.variant }
}

function split(id: string): ModelPreferenceModel {
  const end = id.indexOf("/")
  return { providerID: Provider.ID.make(id.slice(0, end)), modelID: Model.ID.make(id.slice(end + 1)) }
}

export * as PagerModels from "./pager-models"
