export * as Keeper from "./keeper"

import path from "node:path"
import { makeDaemonTransport } from "@opencode/core/persistent-pty/daemon"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { Effect, Schema } from "effect"

/**
 * Owns the process daemon of a one-off run that has ended, for as long as a command the run left behind is running.
 * Without an owner the daemon would stop its commands, and it also writes their output to their files. `ready` is
 * called once it has taken over, and not at all if it could not or nothing runs.
 */
export const keep = (ticket: string, ready: () => void) =>
  Effect.gen(function* () {
    const handoff = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(ticket)
    const daemon = yield* makeDaemonTransport(
      path.dirname(handoff.directory),
      path.basename(handoff.directory),
      () => Promise.reject(new Error("The keeper starts no daemon")),
      handoff,
    )
    const response = yield* daemon.requestIfRunning({ op: "list", mode: "pipe" })
    const processes = response?.type === "processes" ? response.processes : []
    const running = processes.filter((item) => item.lifecycle.status === "running")
    if (running.length === 0) return
    ready()
    yield* Effect.forEach(running, (item) => daemon.wait(item.id).pipe(Effect.ignore), {
      concurrency: "unbounded",
      discard: true,
    })
  }).pipe(Effect.scoped, Effect.ignore)
