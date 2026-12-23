/**
 * Jude Code's fast mode: Claude Sonnet 5.5 at medium effort, the one model and effort it was measured on. It is faster
 * and cheaper, and solves somewhat fewer tasks, so it is off unless someone asks for it.
 */
export function fastVariant(model: { id: string; variants?: readonly { id: string }[] } | undefined) {
  if (!model || !/claude-sonnet-5[.-]5(?!\d)/.test(model.id)) return
  return model.variants?.find((variant) => variant.id === "medium")?.id
}

/**
 * Whether a session has to write its whole conversation to the cache again when its effort changes. Anthropic's own
 * protocol, which Vertex also speaks, takes a new effort within the conversation. Bedrock, where this was measured, does
 * not, and the other routes to Claude have no way to say it either.
 */
export function effortRewritesCache(
  model: { providerID: string; id: string },
  session: { tokens: { input: number; cache: { read: number; write: number } } } | undefined,
) {
  if (!model.id.includes("claude") || /^(anthropic$|google-vertex)/.test(model.providerID) || !session) return false
  const { input, cache } = session.tokens
  return input + cache.read + cache.write > 0
}

export const CACHE_REWRITE = "The next message writes the whole conversation to the cache again, which costs extra."
