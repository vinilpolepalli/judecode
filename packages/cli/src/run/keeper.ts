import { spawn } from "node:child_process"
import type { PersistentPty } from "@opencode/schema/persistent-pty"
import { selfCommand } from "../util/process"

/** Holds the ticket for a run's process daemon. It is not an argument, because other users can read those. */
export const KEEPER = "JUDE_KEEP_COMMANDS"

/** Starts a process that owns the daemon from now on (`Keeper.keep`). False if it could not take over. */
export function startKeeper(handoff: PersistentPty.Handoff, timeout = 10_000) {
  const [program, ...args] = selfCommand()
  if (!program) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    // It gets none of the run's own input and output, or whoever reads those would wait for it too.
    const child = spawn(program, [...args, "keep-commands"], {
      cwd: "/",
      detached: true,
      env: { ...process.env, [KEEPER]: JSON.stringify(handoff) },
      stdio: ["ignore", "pipe", "ignore"],
    })
    const done = (kept: boolean) => {
      clearTimeout(timer)
      child.stdout.destroy()
      child.unref()
      resolve(kept)
    }
    const timer = setTimeout(done, timeout, false)
    child.stdout.once("data", () => done(true))
    child.once("error", () => done(false))
    child.once("exit", () => done(false))
  })
}
