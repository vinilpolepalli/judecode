export * as StepSnapshot from "./step-snapshot.js"

import { Deferred, Effect, Fiber, Option, Scope } from "effect"
import { Snapshot } from "../../snapshot.js"

/** How long an answer that has arrived may wait, so that `Step.Started` can carry a snapshot that is nearly done. */
const GRACE = "1 second"
/** How long local tools and the end of a step wait for a snapshot. */
const PATIENCE = "10 seconds"
/** The same, after a snapshot that took longer than that. */
const PATIENCE_WHEN_SLOW = "1 second"
/** A capture that is still running after this long is stopped, and none is tried again until the location reloads. */
const GIVE_UP = "10 minutes"

/**
 * The snapshots around a step. A snapshot of a large working tree can take minutes, and undo is not worth holding a
 * message up for that long, so a step goes on without one that is late. Undo then leaves that step's changes alone.
 */
export const make = Effect.gen(function* () {
  const snapshots = yield* Snapshot.Service
  const scope = yield* Scope.Scope
  // The capture that outlasted its step. It goes on, because the next one is fast once the store is filled.
  let overdue: Fiber.Fiber<Snapshot.ID | undefined> | undefined
  let slow = false
  let off = false

  /** Starts a capture. Whoever needs it waits on the result, for a limited time that starts now. */
  const begin = Effect.fnUntraced(function* () {
    if (off || overdue)
      return { settled: Effect.undefined, soon: Effect.void, current: () => undefined, done: () => true }
    const outcome = Deferred.makeUnsafe<Snapshot.ID | undefined>()
    let result: { readonly id: Snapshot.ID | undefined } | undefined
    const settle = (id: Snapshot.ID | undefined) => {
      if (result) return
      result = { id }
      Deferred.doneUnsafe(outcome, Effect.succeed(id))
    }
    const limit = slow ? PATIENCE_WHEN_SLOW : PATIENCE
    const capture: Fiber.Fiber<Snapshot.ID | undefined> = yield* snapshots.capture().pipe(
      Effect.timeoutOption(GIVE_UP),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () => {
            off = true
            return Effect.logWarning(
              "stopped a snapshot of the working tree; undo no longer covers file changes here",
              {
                after: GIVE_UP,
              },
            ).pipe(Effect.as(undefined))
          },
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (overdue === capture) overdue = undefined
        }),
      ),
      Effect.forkIn(scope),
    )
    // Waits in its own fiber, because a step reads the result where it can no longer be interrupted.
    const waiting = yield* Fiber.join(capture).pipe(
      Effect.timeoutOption(limit),
      Effect.flatMap(
        Option.match({
          onSome: (id) =>
            Effect.sync(() => {
              slow = false
              settle(id)
            }),
          onNone: () => {
            overdue = capture
            slow = true
            return Effect.logWarning("went on without a snapshot of the working tree; undo leaves this step alone", {
              after: limit,
            })
          },
        }),
      ),
      Effect.forkIn(scope),
    )
    // However it ends, also when the location closed before it began: a step that waits must go on.
    waiting.addObserver(() => settle(undefined))
    yield* Effect.addFinalizer(() => (overdue === capture ? Effect.void : Fiber.interrupt(capture)))
    return {
      /** The snapshot, or nothing when it failed or took too long. */
      settled: Deferred.await(outcome),
      /** Waits only as long as an answer may be held back. */
      soon: Deferred.await(outcome).pipe(Effect.timeoutOption(GRACE), Effect.asVoid),
      current: () => result?.id,
      done: () => result !== undefined,
    }
  })

  return { begin }
})
