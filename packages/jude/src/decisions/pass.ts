import { more } from "../chats/learn.ts"
import { selfCommand } from "../home.ts"
import { cycle, lock } from "./daemon.ts"
import * as Policy from "./policy.ts"
import { QUIET_MS, writeProgress } from "./progress.ts"

/**
 * One look at what is new, in a process of its own: read the sessions of other coding agents (when the user agreed to
 * that), and train and test the small models on them and on judecode's own once there is enough. The agent never waits
 * for it: the sessions go into a file of their own, and it runs at low priority.
 */
export async function pass(options: { quietMs?: number; log?: (line: string) => void } = {}) {
  const release = lock("pass")
  if (!release) return { skipped: "another pass is running", seconds: 0 }
  try {
    if (Policy.learningOn()) {
      writeProgress({ stage: "read", share: 0 })
      await more({ quietMs: options.quietMs ?? QUIET_MS, progress: (done, total) => writeProgress({ stage: "read", share: total ? done / total : 1 }) })
    }
    writeProgress({ stage: "train" })
    const result = await cycle({ light: true, log: options.log })
    writeProgress({ stage: "done", said: sentence(result) })
    return result
  } catch (error) {
    writeProgress({ stage: "failed", said: error instanceof Error ? error.message : String(error) })
    throw error
  } finally {
    release()
  }
}

function sentence(r: Awaited<ReturnType<typeof cycle>>) {
  if (!r.types) return "There is too little to learn from yet. It trains by itself once there is more."
  const on = Object.values(r.types).filter((t) => t.on).length
  const all = Object.keys(r.types).length
  return `Trained and tested ${all} small model${all === 1 ? "" : "s"} in ${r.seconds} s. ${on || "None"} passed the test. Training goes on by itself as you work.`
}

/** What setup starts: fetch what judecode would otherwise fetch while the agent works, then the first pass. */
export async function prepare() {
  writeProgress({ stage: "tools" })
  // Offline this fails, and the first search fetches it as before.
  await Bun.spawn([...selfCommand(), "debug", "tools"], { stdin: "ignore", stdout: "inherit", stderr: "inherit", timeout: 60_000 }).exited
  if (!Policy.improverOn()) return writeProgress({ stage: "done", said: "Ready." })
  return pass({ quietMs: 1 })
}
