/**
 * One shape for every coding agent's saved sessions. A reader turns a transcript into this stream of events, in the
 * order the model saw them, and the labeler reads the stream once. Nothing here touches the disk except `lines`.
 */

export type SourceName = "claude-code" | "codex" | "opencode" | "capy"

/** One saved context: a main session, or a subagent's own session. */
export interface Transcript {
  readonly source: SourceName
  /** Unique within the source. */
  readonly id: string
  /** The session it all started from: a subagent carries its parent's, so a split by root never cuts a session in two. */
  readonly root: string
  readonly path: string
  readonly bytes: number
  /** Changes whenever the transcript does. */
  readonly stamp: string
}

export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: unknown
}

/** Tokens of one model call. `input` is what was neither read from nor written to the cache. */
export interface Usage {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  /** The part of `cacheWrite` kept for an hour instead of five minutes. */
  readonly cacheWriteHour?: number
  readonly output: number
}

export type Event =
  /** Text the model was given that is neither a request nor a tool result: system prompt, reminders, summaries. */
  | { readonly type: "context"; readonly text: string }
  | { readonly type: "prompt"; readonly ts: number; readonly text: string; readonly by: "user" | "agent" | "system"; readonly cwd?: string }
  /** One model call: what it said and the tools it called. */
  | { readonly type: "step"; readonly ts: number; readonly model?: string; readonly text: string; readonly calls: ReadonlyArray<ToolCall>; readonly usage?: Usage; readonly cwd?: string; /** What the call cost, when the agent gives money and no tokens. */ readonly usd?: number }
  | {
      readonly type: "result"
      readonly ts: number
      readonly call: string
      readonly output: string
      readonly ok: boolean
      readonly exit: number | null
      /** The agent only got a preview; the full output went to this file. */
      readonly saved?: string
      /** The transcript has only the start of the output, or none of it yet: what is missing may say how it went. */
      readonly cut?: true
    }
  /** The conversation was summarised: earlier tool results are no longer sent. */
  | { readonly type: "compact"; readonly ts: number }

export interface Source {
  readonly name: SourceName
  /** Where this agent keeps its sessions on this computer. */
  readonly home: () => string
  /** Every transcript under `dir`, without reading any. */
  readonly list: (dir: string) => Transcript[]
  readonly read: (transcript: Transcript) => AsyncIterable<Event>
}

/** A file's lines, one at a time, so a transcript of any size needs only its longest line in memory. */
export async function* lines(stream: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder()
  let rest = ""
  for await (const chunk of stream) {
    const from = rest.length
    rest += decoder.decode(chunk, { stream: true })
    let start = 0
    for (let end = rest.indexOf("\n", from); end >= 0; end = rest.indexOf("\n", start)) {
      if (end > start) yield rest.slice(start, end)
      start = end + 1
    }
    if (start) rest = rest.slice(start)
  }
  if (rest.trim()) yield rest
}

export type Json = Record<string, any>

/** A transcript's line as an object, or undefined: a crash can leave half a line at the end of a file. */
export function parse(line: string): Json | undefined {
  try {
    const value = JSON.parse(line)
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** The text of a content field: a string, or a list of blocks of which only the text ones count. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.flatMap((b) => (typeof b === "string" ? [b] : typeof b?.text === "string" ? [b.text] : [])).join("\n")
}

export const time = (value: unknown) => {
  const ts = typeof value === "number" ? value : Date.parse(String(value))
  return Number.isFinite(ts) ? ts : 0
}
