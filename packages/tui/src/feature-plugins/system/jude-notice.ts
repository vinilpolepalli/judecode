import { Plugin } from "@opencode/plugin/tui"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Jude Code: one short notice when the background improver switches a decision type on ("Jude now picks the model for
 * routine steps..."). The improver marks the type `notice: "pending"` in ~/.jude-code/decisions/policy.json; this
 * shows it once and marks it shown.
 */
const policyFile = () => path.join(process.env.JUDE_CODE_HOME || path.join(os.homedir(), ".jude-code"), "decisions", "policy.json")

type Policy = { types?: Record<string, { enabled?: boolean; notice?: string; message?: string }> }

function take() {
  const file = policyFile()
  if (!fs.existsSync(file)) return []
  const policy = JSON.parse(fs.readFileSync(file, "utf8")) as Policy
  const pending = Object.values(policy.types ?? {}).filter((t) => t.enabled && t.notice === "pending" && t.message)
  if (!pending.length) return []
  for (const t of pending) t.notice = "shown"
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(policy, null, 2) + "\n")
  fs.renameSync(tmp, file)
  return pending.map((t) => t.message!)
}

export default Plugin.define({
  id: "jude.notice",
  setup(context) {
    const check = () => {
      try {
        for (const message of take()) context.ui.toast.show({ title: "Jude", message, variant: "info", duration: 8000 })
      } catch {}
    }
    check()
    const timer = setInterval(check, 60_000)
    return () => clearInterval(timer)
  },
})
