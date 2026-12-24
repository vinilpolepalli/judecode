import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * What Jude's background training has to say, such as that it now picks the model for routine steps. Each message is
 * marked shown when it is taken, in the file the other UI's notices use, so only one of them shows it.
 */

type Policy = { types?: Record<string, { enabled?: boolean; notice?: string; message?: string }> }

const file = () =>
  path.join(process.env.JUDE_CODE_HOME || path.join(os.homedir(), ".jude-code"), "decisions", "policy.json")

export function take(from = file()): string[] {
  if (!fs.existsSync(from)) return []
  const policy: Policy = JSON.parse(fs.readFileSync(from, "utf8"))
  const pending = Object.values(policy.types ?? {}).filter(
    (type) => type.enabled && type.notice === "pending" && type.message,
  )
  if (pending.length === 0) return []
  for (const type of pending) type.notice = "shown"
  const next = `${from}.${process.pid}.tmp`
  fs.writeFileSync(next, JSON.stringify(policy, null, 2) + "\n")
  fs.renameSync(next, from)
  return pending.map((type) => type.message!)
}

export * as PagerNotice from "./pager-notice"
