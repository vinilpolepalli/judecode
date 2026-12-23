import fs from "node:fs"
import path from "node:path"
import { root } from "./home.ts"

/**
 * What the installer set up, from <JUDE_CODE_HOME>/install.json (written by the `install` script). Undefined for a
 * source checkout or an npm install, which have no installer run.
 *
 * For the first-run flow (sign-in picker, then the one-line consent for the background improver and the call log):
 * - With no provider connected, the agent has no default model: OpenCode's free hosted models are off
 *   (packages/cli/src/jude-defaults.ts) and its hosted provider is not registered (packages/core/src/plugin/provider.ts).
 *   The TUI then takes its existing "connect an integration" path (packages/tui/src/component/prompt/index.tsx, and
 *   `useConnected()` in packages/tui/src/app.tsx), which is where a sign-in picker plugs in.
 * - `training` says whether the installer set up on-device training: "on" only when the user agreed and the Mac
 *   supports MLX. The consent prompt can default to it, and must still ask before the background improver runs.
 */
export interface InstallInfo {
  readonly version: string
  readonly target: string
  readonly mlx_supported: boolean
  readonly training: "on" | "off"
  readonly installed_by: string
}

export function installInfo(home = root()): InstallInfo | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8")) as InstallInfo
  } catch {
    return undefined
  }
}

/** Whether this machine can train locally: Apple silicon (MLX). The installer's answer wins when there is one. */
export function canTrain(info = installInfo()) {
  return info ? info.mlx_supported : process.platform === "darwin" && process.arch === "arm64"
}
