import type { Model } from "@opencode/schema/model"
import { Variant } from "../variant.js"

const fullCodeModeHidden = ["glob", "grep", "webfetch"] as const

export interface ModelTools {
  readonly hidden: Set<string>
  readonly direct: Set<string>
  readonly both: Set<string>
}

export function modelTools(input: {
  readonly model?: Model.Info
  readonly variant?: Model.VariantID
  readonly websearch: boolean
  readonly fullCodeMode: boolean
}): ModelTools {
  const hidden = new Set<string>()
  if (!input.websearch) hidden.add("websearch")
  // Code Mode programs search and fetch through shell and their `fetch` global, so these tools only add noise.
  if (input.fullCodeMode) for (const name of fullCodeModeHidden) hidden.add(name)

  // GPT-5+ edits with patch; every other model edits with edit and write.
  if (input.model) {
    for (const name of usesPatch(input.model) ? ["edit", "write"] : ["patch"]) hidden.add(name)
  }

  // In a program a file is a string inside the code: one unescaped backtick in a long file fails the whole program, and
  // the model writes all of it again. The variant for large builds says to write such files directly.
  const both = new Set<string>(input.fullCodeMode && input.variant === Variant.DIRECT ? ["write"] : [])

  return { hidden, direct: new Set<string>(), both }
}

function usesPatch(model: Model.Info) {
  const id = model.id.toLowerCase()
  const modelID = model.modelID.toLowerCase()
  return (
    (id.includes("gpt-") || modelID.includes("gpt-")) &&
    !id.includes("oss") &&
    !modelID.includes("oss") &&
    !id.includes("gpt-4") &&
    !modelID.includes("gpt-4")
  )
}
