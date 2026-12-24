import type { BunPlugin } from "bun"
import { Effect, Schema } from "effect"
import { ModelsDev } from "../src/models-dev"
import { Provider } from "../src/provider"

// A floor, not equality: guards against an error page or a truncated body
// that still parses as a small object.
const MINIMUM_PROVIDERS = 100
export const committedSnapshot = new URL("../src/models-dev/snapshot.txt", import.meta.url)

export const pin = new URL("../src/models-dev/pinned.ts", import.meta.url)

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

/** Downloads the list, and says when and from where, with the hashes of what was published and of what is bundled. */
export async function fetchModelsSnapshot() {
  const source = process.env.OPENCODE_MODELS_URL || "https://models.opencode.ai"
  const url = `${source}${ModelsDev.catalogPath}`
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`${url} returned ${response.status} ${response.statusText}`)
  const published = await response.text()
  const snapshot = await validateModelsSnapshot(trim(published))
  const fetched = new Date().toISOString().replace(/\.\d+/, "")
  return { ...snapshot, pinned: { url, fetched, published: sha256(published), bundled: sha256(snapshot.text) } }
}

// Model fields opencode never reads. Dropping them keeps the bundled copy small; every
// other field, including ones models.dev adds later, is kept as published.
const UNUSED_MODEL_FIELDS = new Set([
  "description",
  "canonical_id",
  "knowledge",
  "last_updated",
  "deprecation_date",
  "open_weights",
  "metadata",
])

const Catalog = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.StructWithRest(
      Schema.Struct({ models: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
)

const Unknowns = Schema.Record(Schema.String, Schema.Unknown)
const Apis = Schema.Record(
  Schema.String,
  Schema.StructWithRest(Schema.Struct({ sdk: Schema.optional(Unknowns) }), [Unknowns]),
)

function trim(text: string) {
  const catalog = Schema.decodeUnknownSync(Catalog)(text)
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(catalog).map(([id, provider]) => [
        id,
        {
          ...provider,
          models: Object.fromEntries(
            Object.entries(provider.models).map(([modelID, model]) => [
              modelID,
              Object.fromEntries(
                Object.entries(model)
                  .filter(([key]) => !UNUSED_MODEL_FIELDS.has(key))
                  .map(([key, value]) => [key, key === "api" ? loadable(value) : value]),
              ),
            ]),
          ),
        },
      ]),
    ),
  )
}

// The published list also names packages of newer versions of @opencode/ai. Core takes those for no package at all, so
// they are left out here, and what is bundled names only what this version can load.
function loadable(api: unknown) {
  return Object.fromEntries(
    Object.entries(Schema.decodeUnknownSync(Apis)(api)).map(([name, entry]) => {
      const { opencodeai, ...sdk } = entry.sdk ?? {}
      const missing =
        typeof opencodeai === "string" &&
        opencodeai.startsWith("@opencode/ai/") &&
        !Provider.builtinPackages.has(opencodeai)
      return [name, missing ? { ...entry, sdk } : entry]
    }),
  )
}

async function validateModelsSnapshot(text: string) {
  const providers = (await Effect.runPromise(ModelsDev.decodeSnapshot(text))).length
  if (providers < MINIMUM_PROVIDERS)
    throw new Error(`models.dev catalog has ${providers} providers, expected at least ${MINIMUM_PROVIDERS}`)
  return { text, providers }
}

export async function bundledModelsSnapshot() {
  const file = process.env.OPENCODE_MODELS_SNAPSHOT
  if (!file) return Bun.file(committedSnapshot).text()
  const snapshot = await validateModelsSnapshot(await Bun.file(file).text())
  console.log(`bundling models.dev catalog from ${file} (${snapshot.providers} providers)`)
  return snapshot.text
}

/** Embeds the catalog already normalized. A file, not a string, so its bytes stay out of the module that loads it. */
export async function prebuiltModelsPlugin(text: string, file: string): Promise<BunPlugin> {
  const { text: normalized, ...rest } = await Effect.runPromise(ModelsDev.prebuild(text))
  await Bun.write(file, normalized)
  return {
    name: "opencode-models-prebuilt",
    setup(build) {
      build.onLoad({ filter: /models-dev[/\\]prebuilt\.ts$/ }, () => ({
        loader: "js",
        contents: `import { readFileSync } from "node:fs"
import file from ${JSON.stringify(file.replaceAll("\\", "/"))} with { type: "file" }
export default { ...${JSON.stringify(rest)}, read: () => readFileSync(file, "utf8") }`,
      }))
    },
  }
}

export function modelsSnapshotPlugin(text: string): BunPlugin {
  return {
    name: "opencode-models-snapshot",
    setup(build) {
      build.onLoad({ filter: /models-dev[/\\]snapshot\.txt$/ }, () => ({ contents: text, loader: "text" }))
    },
  }
}
