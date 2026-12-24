/** What to tell someone whose model can't be used: which ones come closest, and how to get a newer model list. */

type Named = { readonly providerID: string; readonly id: string }
type Offered = Named & {
  readonly time: { readonly released: number }
  readonly experimental?: { readonly speed?: unknown }
}

/**
 * The offered models that come closest: first the same model under a longer name, then those with the most words in
 * common, the newest first. Models of the same provider are preferred to the same model elsewhere.
 */
export function similarModels(asked: Named, offered: readonly Offered[], count = 3) {
  const own = offered.filter((model) => model.providerID === asked.providerID)
  const wanted = words(asked.id)
  return (own.length > 0 ? own : offered)
    .filter((model) => !model.experimental?.speed)
    .map((model) => {
      const has = words(model.id)
      const shared = [...wanted].filter((word) => has.has(word)).length
      const same = shared === wanted.size && version(model.id) === version(asked.id)
      return { model, same, close: (2 * shared) / (wanted.size + has.size || 1) }
    })
    .filter((item) => item.close >= 0.5)
    .sort(
      (a, b) => Number(b.same) - Number(a.same) || b.close - a.close || b.model.time.released - a.model.time.released,
    )
    .slice(0, count)
    .map(({ model }) => `${model.providerID}/${model.id}`)
}

/** `listed` is the day of the model list in use, left out when the live list is on. */
export function unavailableModelHelp(asked: Named, offered: readonly Offered[], listed?: string) {
  const similar = similarModels(asked, offered)
  const signedIn = offered.some((model) => model.providerID === asked.providerID)
  return [
    ...(signedIn
      ? []
      : ["Nobody is signed in to this provider here, or its name is wrong. `judecode setup` signs you in."]),
    ...(similar.length > 0 ? [`Similar models you can use: ${similar.join(", ")}.`] : []),
    ...(signedIn && listed
      ? [
          `This version's model list is from ${day(listed)}. To load today's, run \`OPENCODE_DISABLE_MODELS_FETCH=0 judecode service restart\` and start judecode again.`,
        ]
      : []),
  ].join(" ")
}

const words = (id: string) => new Set(id.toLowerCase().match(/[a-z]+/g) ?? [])
const version = (id: string) => (id.match(/\d+/g) ?? []).join(".")
const day = (date: string) =>
  new Date(date).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
