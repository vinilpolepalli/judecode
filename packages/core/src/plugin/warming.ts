export * as WarmingPlugin from "./warming.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import type { Session } from "@opencode/schema/session"
import { ONE_OFF } from "@opencode/schema/session-metadata"
import { ConfigWarming } from "@opencode/schema/config/warming"
import { Cause, Clock, Data, DateTime, Deferred, Duration, Effect, FiberMap, Option, Schema, Stream } from "effect"
import { Config } from "../config.js"
import { SessionUsage } from "../session/usage.js"
import { resolveModel } from "./optimize.js"

const decodeWarming = Schema.decodeUnknownOption(ConfigWarming.Warming)

const defaults = {
  prompt: "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK",
  interval: "auto" as "auto" | Duration.Duration,
  duration: "auto" as "auto" | Duration.Duration,
}

/** `ttl` is how long the provider keeps a cache entry after the request that last sent it. */
interface Settings {
  readonly prompt: string
  readonly interval: Duration.Duration
  readonly duration: Duration.Duration
  readonly ttl: Duration.Duration
}

/** Whether a session is warmed after a request, and why not. */
type Decision = Data.TaggedEnum<{
  Warm: { readonly settings: Settings }
  /** Turned off, or left to the default on a model that it doesn't cover. */
  Off: {}
  /** `"auto"` timing on a cache that lasts longer than `duration`, so no ping is needed before the window closes. */
  CacheOutlivesWindow: {}
  /** An explicit interval that isn't positive and shorter than a finite `duration`. */
  InvalidInterval: { readonly interval: Duration.Duration; readonly duration: Duration.Duration }
}>
const Decision = Data.taggedEnum<Decision>()

/** What is known of a session's cache. */
interface Kept {
  /** The lifetime it is written for. */
  readonly ttl: Provider.CacheTTL | undefined
  /** When a request or ping last used it, or the answer to that request ended. */
  readonly used: number
  /** When a request that wasn't a ping did. */
  readonly active: number
}

// The interval for "auto" when the cache's lifetime is unknown, a little under the five minutes most explicit caches last.
const fallbackInterval = Duration.minutes(4)
const fallbackTTL = Duration.minutes(5)

// How long "auto" warms after the last real request. Chosen by replaying long recorded sessions, where warming for longer
// cost as much as it saved.
const window = (ttl: Duration.Duration | undefined) =>
  ttl && Duration.isGreaterThanOrEqualTo(ttl, Duration.hours(1)) ? Duration.hours(3) : Duration.minutes(30)

export const Plugin = define({
  id: "opencode.warming",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const kept = new Map<Session.ID, Kept>()

    // A session starts on the short lifetime. Once its cache ran out in a pause that the long one and its pings would
    // have covered, the next request, which has to write everything again anyway, writes for the long one. Changing it
    // at any other time would throw the cache away: a request only reads entries written for its own lifetime.
    const lifetime = (session: Session.Info, cache: ReturnType<typeof describe>, now: number) => {
      const idle = session.time.idle && DateTime.toEpochMillis(session.time.idle)
      const before =
        kept.get(session.id) ??
        (session.fork && kept.get(session.fork.sessionID)) ??
        (idle === undefined ? undefined : { ttl: cache.ttl, used: idle, active: idle })
      if (!cache.long || !before) return cache.ttl
      if (before.ttl === cache.long) return cache.long
      const long = parseTTL(cache.long)
      const reach = Duration.toMillis(Duration.sum(long, window(long)))
      const lapsed = now - before.used > Duration.toMillis(parseTTL(cache.ttl))
      return lapsed && now - before.active <= reach ? cache.long : cache.ttl
    }

    // A model's or provider's `cache.warming` overrides the top-level `warming`. With neither, a model is warmed when
    // it charges extra for cache writes and is known to keep them five minutes from their last use.
    const decide = Effect.fn("WarmingPlugin.decide")(function* (
      event: SessionHooks["context"],
      session: Session.Info,
      model: Model.Info | undefined,
    ) {
      const configured = model?.settings?.cache?.warming
      const local = configured === undefined ? undefined : Option.getOrUndefined(decodeWarming(configured))
      if (configured !== undefined && local === undefined)
        yield* Effect.logWarning("invalid cache.warming setting; using the top-level warming setting", {
          model: event.model,
        })
      const global = Config.latest(yield* config.entries(), "warming")
      const cache = describe(model)
      if (!(local ?? global ?? cache.renewed)) return { decision: Decision.Off() }
      // The keep-alive prompt is only set at the top level; a model's setting changes timing.
      const settings = {
        ...defaults,
        ...(typeof global === "object" ? global : {}),
        ...(typeof local === "object" ? local : {}),
      }
      const chosen = lifetime(session, cache, yield* Clock.currentTimeMillis)
      const ttl = chosen && parseTTL(chosen)
      const duration = settings.duration === "auto" ? window(ttl) : settings.duration
      // "auto" pings at 90% of the cache's lifetime, so it lands before the cache expires.
      const interval =
        settings.interval === "auto" ? (ttl ? Duration.times(ttl, 0.9) : fallbackInterval) : settings.interval
      const decision = () => {
        // A cache that outlives the window, such as "24h" with the default, needs no keep-alive.
        if (
          settings.interval === "auto" &&
          Duration.isFinite(duration) &&
          Duration.isGreaterThanOrEqualTo(interval, duration)
        )
          return Decision.CacheOutlivesWindow()
        const valid =
          Duration.isFinite(duration) &&
          Duration.isGreaterThan(interval, Duration.zero) &&
          Duration.isLessThan(interval, duration)
        // Without a known lifetime, an explicit interval longer than five minutes implies a cache that lasts at least that long.
        if (valid)
          return Decision.Warm({
            settings: { prompt: settings.prompt, interval, duration, ttl: ttl ?? Duration.max(fallbackTTL, interval) },
          })
        return Decision.InvalidInterval({ interval, duration })
      }
      return {
        decision: decision(),
        prompt: settings.prompt,
        ttl: chosen,
        // Asking for the default lifetime by name would change nothing, so only the long one is sent.
        ask: chosen === cache.long ? cache.long : undefined,
      }
    })

    // Each warmed session's loop. A real request replaces it, and closing the plugin interrupts them all.
    const loops = yield* FiberMap.make<Session.ID>()
    // A ping during a model request would compete with it, which stalls single-slot local models. A request runs from
    // its context or compaction hook, because `session.step.started` waits for the first response chunk, until an end
    // event completes and removes its entry.
    const running = new Map<Session.ID, Deferred.Deferred<void>>()
    // Sessions already told their cache outlives the window; the check runs on every request.
    const outlived = new Set<Session.ID>()
    // Subagents and one-off runs: nobody prompts them again, so they are finished when their turn ends, even while a
    // command of theirs still runs. If its notice starts another turn, that turn's requests warm them again.
    const finishing = new Set<Session.ID>()

    // The interval counts from when the latest request or ping was sent, since that is when the cache's lifetime starts.
    const warm = Effect.fn("WarmingPlugin.warm")(function* (
      sessionID: Session.ID,
      settings: Settings,
      cache: { readonly cost: Model.Info["cost"]; readonly ttl: Provider.CacheTTL | undefined },
      sent: number,
    ) {
      const expires = sent + Duration.toMillis(settings.duration)
      let spent = 0
      while (true) {
        const due = Math.min(sent + Duration.toMillis(settings.interval), expires)
        yield* Effect.sleep(Duration.millis(due - (yield* Clock.currentTimeMillis)))
        if ((yield* Clock.currentTimeMillis) >= expires) return
        const request = running.get(sessionID)
        if (request) {
          // Ping as soon as the request ends, unless it outlasted the cache: then a ping would only write a new one,
          // so the next real request starts warming again.
          const remaining = sent + Duration.toMillis(settings.ttl) - (yield* Clock.currentTimeMillis)
          const ended = yield* Deferred.await(request).pipe(
            Effect.timeoutOption(Duration.millis(Math.max(0, remaining))),
          )
          if (Option.isNone(ended)) return
        }

        sent = yield* Clock.currentTimeMillis
        yield* Effect.logInfo("warming session", { sessionID })
        const result = yield* ctx.session
          .generate({ sessionID, prompt: settings.prompt })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("failed to warm session", { sessionID, cause }).pipe(Effect.as(undefined)),
            ),
          )
        if (!result) continue
        // A ping that wrote more than it read rebuilt the cache instead of keeping it, so later pings would keep
        // paying for that. Providers that report no cache usage never count as a miss.
        const { read, write } = result.tokens.cache
        if (read < write)
          return yield* Effect.logInfo("stopped warming session after a cache miss", { sessionID, read, write })
        // Letting the cache expire costs one write of the whole context. Pings never add up to more than that.
        spent += result.cost
        const rewrite = SessionUsage.calculateCost(
          cache.cost,
          { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: read + write } },
          cache.ttl && { [cache.ttl]: read + write },
        )
        if (spent + result.cost > rewrite)
          return yield* Effect.logInfo("stopped warming session: more pings would cost more than a new cache", {
            sessionID,
            spent,
            rewrite,
          })
      }
    })

    const hook = (tracked: boolean) => (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        // A generate request without history sends only its prompt, so it neither uses nor renews the session's cache.
        if (!tracked && event.messages.length === 1) return
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
        if (tracked && !running.has(event.sessionID)) running.set(event.sessionID, yield* Deferred.make<void>())
        // Warming must never fail the request it hooks, so an unreadable catalog falls back to the top-level setting.
        const model = yield* resolveModel(ctx, event).pipe(Effect.orElseSucceed(() => undefined))
        const { decision, prompt, ttl, ask } = yield* decide(event, session, model)
        // Our own ping runs these hooks too. Once generate exposes request metadata, tag it instead.
        const ping = prompt !== undefined && text(event) === prompt
        const now = yield* Clock.currentTimeMillis
        if (ask) event.cache = { ttl: ask }
        if (Decision.$is("Off")(decision)) kept.delete(event.sessionID)
        else
          kept.set(event.sessionID, {
            ttl,
            used: now,
            active: ping ? (kept.get(event.sessionID)?.active ?? now) : now,
          })
        if (ping) return
        if (session.parentID || session.metadata?.[ONE_OFF] === true) finishing.add(event.sessionID)
        const stop = FiberMap.remove(loops, event.sessionID)
        yield* Decision.$match(decision, {
          Warm: ({ settings }) =>
            Effect.gen(function* () {
              outlived.delete(event.sessionID)
              if (!(yield* FiberMap.has(loops, event.sessionID)))
                yield* Effect.logInfo("scheduled session warming", {
                  sessionID: event.sessionID,
                  interval: settings.interval,
                })
              // Replacing the loop restarts the interval and the window, and cancels a ping in flight.
              yield* FiberMap.run(
                loops,
                event.sessionID,
                warm(event.sessionID, settings, { cost: model?.cost ?? [], ttl }, now),
              )
            }),
          Off: () => stop,
          InvalidInterval: (decision) =>
            Effect.logWarning("warming interval must be positive and shorter than a finite duration", {
              interval: decision.interval,
              duration: decision.duration,
            }).pipe(Effect.andThen(stop)),
          CacheOutlivesWindow: () =>
            Effect.gen(function* () {
              yield* stop
              if (outlived.has(event.sessionID)) return
              outlived.add(event.sessionID)
              yield* Effect.logInfo("not warming: the prompt cache outlives the warming window", {
                sessionID: event.sessionID,
                model: event.model,
              })
            }),
        })
      })
    yield* ctx.session.hook("context", hook(true))
    yield* ctx.session.hook("compaction", hook(true))
    // Generate requests report no end, so they don't count as running.
    yield* ctx.session.hook("generate", hook(false))

    // A turn always ends with an execution event and a compaction with its own, so a request that ends without its
    // own event can't stay running past them.
    yield* ctx.event
      .subscribe({
        types: [
          "session.step.streamed",
          "session.step.failed",
          "session.compaction.ended",
          "session.compaction.failed",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.archived",
          "session.deleted",
        ],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const sessionID = event.data.sessionID
            const request = running.get(sessionID)
            running.delete(sessionID)
            // An answer that took longer than the cache lasts is no pause: the next request follows at once, and an hour
            // would only make every later write dearer.
            const cache = kept.get(sessionID)
            if (request && cache) kept.set(sessionID, { ...cache, used: yield* Clock.currentTimeMillis })
            if (request) yield* Deferred.succeed(request, undefined)
            const over = event.type === "session.archived" || event.type === "session.deleted"
            const ended = event.type.startsWith("session.execution.") && finishing.has(sessionID)
            if (!over && !ended) return
            yield* FiberMap.remove(loops, sessionID)
            finishing.delete(sessionID)
            if (event.type !== "session.deleted") return
            outlived.delete(sessionID)
            kept.delete(sessionID)
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})

/** What the model's settings and catalog prices say about its prompt cache. */
function describe(model: Model.Info | undefined) {
  const price = model?.cost.find((cost) => cost.tier === undefined)
  const charged = price !== undefined && price.cache.write > price.input
  const listed = Object.keys(price?.cache.lifetimes ?? {}) as Provider.CacheTTL[]
  // Some resellers list one write price for a Claude model and no lifetime; Claude's own default is five minutes.
  const initial = listed[0] ?? (charged && model?.id.toLowerCase().includes("claude") ? "5m" : undefined)
  const configured = model?.settings?.cache?.ttl
  // Claude Agent leaves the cache to Claude Code, which picks its own lifetimes and starts a process for every request.
  const renewed = charged && initial === "5m" && model?.providerID !== Provider.ID.claudeAgent
  return {
    ttl: configured ?? initial,
    renewed,
    long: renewed && configured === undefined && listed.includes("1h") ? ("1h" as const) : undefined,
  }
}

function text(event: SessionHooks["context"]) {
  const message = event.messages.at(-1)
  if (message?.role !== "user" || message.content.length !== 1) return
  const part = message.content[0]
  return part?.type === "text" ? part.text : undefined
}

const units = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }

function parseTTL(ttl: Provider.CacheTTL): Duration.Duration
function parseTTL(ttl: Provider.CacheTTL | undefined): Duration.Duration | undefined
function parseTTL(ttl: Provider.CacheTTL | undefined) {
  const match = ttl?.match(/^([\d.]+)(ms|s|m|h|d)$/)
  if (match) return Duration.millis(Number(match[1]) * units[match[2] as keyof typeof units])
}
