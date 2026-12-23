import os from "os"
import path from "path"

// Jude Code: every global path lives under one directory, ~/.jude-code (JUDE_CODE_HOME overrides it), so the fork
// never reads or writes OpenCode's XDG directories or ~/.jude, which belongs to the Jude production system.
const home = os.homedir()
const base = process.env.JUDE_CODE_HOME || (home ? path.join(home, ".jude-code") : undefined)

/** The directories that root Jude Code's global paths. `app` names the tmp directory only. */
export function roots(app: string) {
  return {
    data: path.join(base!, "data"),
    cache: path.join(base!, "cache"),
    config: path.join(base!, "config"),
    state: path.join(base!, "state"),
    tmp: path.join(os.tmpdir(), app === "opencode" ? "jude-code" : app),
  }
}
