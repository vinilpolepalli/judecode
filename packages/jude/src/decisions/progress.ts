import fs from "node:fs"
import { ensure } from "../home.ts"
import * as Policy from "./policy.ts"

/** What a pass (pass.ts) is doing now, written down so that setup can show it and the pass can go on without setup. */
export interface Progress {
  readonly pid: number
  readonly stage: "tools" | "read" | "train" | "done" | "failed"
  /** 0 to 1, within the stage. */
  readonly share?: number
  /** The outcome in a sentence, once it is done. */
  readonly said?: string
  readonly at: number
}

/** A session file that changed more recently than this is still in use, and is read once it has been quiet this long. */
export const QUIET_MS = 10 * 60_000

export function readProgress(): Progress | undefined {
  try {
    return JSON.parse(fs.readFileSync(Policy.paths().progress, "utf8")) as Progress
  } catch {
    return undefined
  }
}

let written = 0

export function writeProgress(progress: Omit<Progress, "pid" | "at">) {
  const at = Date.now()
  if (progress.share !== undefined && progress.share < 1 && at - written < 200) return
  written = at
  ensure(Policy.dir())
  const file = Policy.paths().progress
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify({ ...progress, pid: process.pid, at }))
  fs.renameSync(`${file}.${process.pid}`, file)
}
