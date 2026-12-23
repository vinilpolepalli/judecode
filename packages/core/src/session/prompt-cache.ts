export * as PromptCache from "./prompt-cache.js"

import type { CachePolicy } from "@opencode/ai/effect"
import { Clock, Context, Effect } from "effect"
import type { SessionSchema } from "./schema.js"

/** Prompt caches expire this long after their last use unless the request asks for another lifetime. */
const DEFAULT_LIFETIME = 5 * 60_000

const DURATION_UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/** Milliseconds a prompt cache entry lives, from a `cache.ttl` such as "5m" or "1h". */
export const lifetime = (ttl: string | undefined) => {
  const match = ttl?.match(/^(\d+)(ms|s|m|h|d)$/)
  return match ? Number(match[1]) * DURATION_UNITS[match[2] as keyof typeof DURATION_UNITS] : DEFAULT_LIFETIME
}

/**
 * When each session's prompt cache runs out, in epoch milliseconds. A keep-alive ping, or writing for an hour, makes that
 * later than the latest response shows. Nothing is known after a restart.
 */
export const Until = Context.Reference<Map<SessionSchema.ID, number>>("@opencode/PromptCache/Until", {
  defaultValue: () => new Map(),
})

/**
 * Records that the provider answered a request with the session's history, sent at `sent`. Only then has it certainly
 * read or written the cache, whose lifetime counts from when the request was sent.
 */
export const answered = Effect.fnUntraced(function* (
  sessionID: SessionSchema.ID,
  sent: number,
  cache: CachePolicy | undefined,
) {
  const until = yield* Until
  const expires = sent + lifetime(typeof cache === "object" ? cache.ttl : undefined)
  until.set(sessionID, Math.max(until.get(sessionID) ?? 0, expires))
})

/** The time a step is sent. What was known is dropped, since the step may be the first with another model or lifetime. */
export const sending = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
  ;(yield* Until).delete(sessionID)
  return yield* Clock.currentTimeMillis
})
