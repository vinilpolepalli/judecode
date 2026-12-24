export * as SearchTool from "./search-tool.js"

import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"

/** The path of ripgrep, fetched first when this computer doesn't have it. The agent's first search would do the same. */
export const fetch = RipgrepBinary.Service.pipe(
  Effect.flatMap((ripgrep) => ripgrep.filepath),
  Effect.provide(LayerNode.compile(RipgrepBinary.node)),
)
