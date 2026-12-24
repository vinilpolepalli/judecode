import { EOL } from "os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.debug.commands.tools,
  Effect.fn("cli.debug.tools")(function* () {
    const { SearchTool } = yield* Effect.promise(() => import("@opencode/server/search-tool"))
    process.stdout.write((yield* SearchTool.fetch) + EOL)
  }),
)
