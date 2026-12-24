import type { ClientCapabilities } from "@agentclientprotocol/sdk"

export const ChildSessionUpdates = "opencode/child-session-updates"
/** Sends what a running tool has reported so far, which plain ACP clients are not sent. */
export const ToolProgress = "judecode/tool-progress"

/** The client shows forms, such as the model's questions, from the engine's own events and answers them itself. */
export const OwnForms = "judecode/own-forms"

/** The client shows a session's turns whenever they come, also one that nothing it knows of has started. */
export const Follow = "judecode/follow"

export type Capabilities = ReturnType<typeof parse>

export function parse(client: ClientCapabilities | undefined) {
  const elicitation = client?.elicitation
  const compaction = client?.session?.compaction
  return {
    childSessionUpdates: client?._meta?.[ChildSessionUpdates] === true,
    ...(client?._meta?.[ToolProgress] === true ? { toolProgress: true } : {}),
    ...(client?._meta?.[OwnForms] === true ? { ownForms: true } : {}),
    ...(client?._meta?.[Follow] === true ? { follow: true } : {}),
    formElicitation: elicitation?.form !== undefined && elicitation.form !== null,
    compaction: compaction !== undefined && compaction !== null,
  }
}

export * as ACPCapabilities from "./capabilities"
