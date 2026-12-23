import path from "path"
import { getTreeSitterClient } from "@opentui/core"
import { Global } from "@opencode/util/global"

/** OpenTUI's highlighter, with the grammars it downloads in judecode's cache and not in ~/.local/share/opentui. */
export function highlighter() {
  const client = getTreeSitterClient()
  client.setDataPath(path.join(Global.Path.cache, "opentui")).catch(() => {})
  return client
}
