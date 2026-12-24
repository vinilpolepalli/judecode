import { basename } from "node:path"

/**
 * What the Rust UI's status line says while a turn runs, from the engine's own events.
 *
 * The UI draws a line for a tool call that is still being written. That line is used here for everything a turn can be
 * busy with before there is something to show in the conversation.
 */

type Json = Record<string, any>
type Event = { readonly type: string; readonly data: Json }
type Line = { text: string; waiting: boolean; at: number }
type Writing = { readonly tool: string; raw: string; read: number }

/** The UI drops a line it has not heard about for ten seconds. */
const RepeatEvery = 3_000
/** How often a call that is being written is read again to see what it is about. */
const ReadEvery = 250

type Options = {
  readonly now?: () => number
  readonly names?: (model: { providerID: string; id: string }) => { model?: string; provider?: string }
}

export function make(send: (message: Json) => unknown, { now = Date.now, names = () => ({}) }: Options = {}) {
  const prompts = new Map<string, string>()
  const lines = new Map<string, Line>()
  const writing = new Map<string, Writing>()
  /** How often a step has been tried again. */
  const retried = new Map<string, number>()

  const update = (sessionID: string, value: Json) =>
    send({ jsonrpc: "2.0", method: "_x.ai/session/update", params: { sessionId: sessionID, update: value } })

  const say = (sessionID: string, text: string, waiting = false) => {
    const line = lines.get(sessionID)
    if (line?.text === text && line.waiting === waiting && now() - line.at < RepeatEvery) return
    lines.set(sessionID, { text, waiting, at: now() })
    const name = `${waiting ? "judecode-wait:" : "judecode:"}${text}`
    update(sessionID, { sessionUpdate: "tool_call_delta_chunk", tool_index: 0, name })
  }

  const accept = (sessionID: string) => {
    const prompt = prompts.get(sessionID)
    if (prompt === undefined) return
    prompts.delete(sessionID)
    const params = { sessionId: sessionID, entries: [], runningPromptId: prompt }
    send({ jsonrpc: "2.0", method: "_x.ai/queue/changed", params })
  }

  const event = (input: Event) => {
    const data = input.data
    const sessionID: string | undefined = data?.sessionID
    if (sessionID === undefined) return
    switch (input.type) {
      case "session.inbox.enqueued":
      case "session.inbox.delivered":
      case "session.execution.started":
      case "session.compaction.started":
        return accept(sessionID)
      case "session.step.started":
        accept(sessionID)
        lines.delete(sessionID)
        return
      case "session.step.waiting": {
        const name = names(data.model)
        if (data.phase !== "sent") return say(sessionID, `${name.model ?? data.model.id} is thinking`, true)
        const tries = retried.get(sessionID)
        const text = `${name.provider ?? data.model.providerID} hasn't answered yet${tries ? ` (try ${tries + 1})` : ""}`
        const limit = data.timeout === undefined ? "" : `, trying again after ${Math.round(data.timeout / 1000)}s`
        return say(sessionID, text + limit, true)
      }
      case "session.tool.input.started":
        writing.set(data.id, { tool: data.name, raw: "", read: now() })
        return say(sessionID, about(data.name, ""))
      case "session.tool.input.delta": {
        const call = writing.get(data.id)
        if (!call) return
        call.raw += data.delta
        if (now() - call.read < ReadEvery) return
        call.read = now()
        return say(sessionID, about(call.tool, call.raw))
      }
      case "session.retry.scheduled":
        lines.delete(sessionID)
        retried.set(sessionID, data.attempt)
        return update(sessionID, {
          sessionUpdate: "retry_state",
          type: "retrying",
          attempt: data.attempt,
          max_retries: 0,
          reason: data.error?.message ?? "",
        })
      case "session.tool.input.ended":
        writing.delete(data.id)
        return
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.tool.called":
      case "session.step.ended":
      case "session.step.failed":
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        lines.delete(sessionID)
        if (!input.type.endsWith(".delta") && input.type !== "session.step.failed") retried.delete(sessionID)
    }
  }

  return {
    /** The UI waits to hear that the agent has this prompt. */
    prompt: (sessionID: string, promptID: unknown) => {
      if (typeof promptID === "string") prompts.set(sessionID, promptID)
    },
    accept,
    event,
    /** Says the current lines again, so that a long silence does not end them. */
    repeat: () => {
      for (const [sessionID, line] of lines) say(sessionID, line.text, line.waiting)
    },
  }
}

const Calls =
  /\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|"[^"\\]*(?:\\[^][^"\\]*)*(?:"|$)|'[^'\\]*(?:\\[^][^'\\]*)*(?:'|$)|`[^`\\]*(?:\\[^][^`\\]*)*(?:`|$)|\btools\.([\w.]+)\(\s*(?:\{[^"'`{}]*?\bpath\s*:\s*(["'`])([^"'`\n]*)\2)?/g
const Path = /"(?:path|filePath|file_path)"\s*:\s*"((?:[^"\\]|\\.)*)"/
const Escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r" }

/**
 * What a call that is still being written will do, such as "Writing index.html". A script goes by its latest call.
 * Claude's calls arrive in one piece when they are done, so until then all that is known is that it writes code.
 */
export function about(tool: string, raw: string): string {
  if (tool !== "execute") return doing(tool, raw.match(Path)?.[1])
  const code = raw.startsWith("{") ? unescape(raw.slice(raw.indexOf('"', raw.indexOf(":")) + 1)) : raw
  const call = [...code.matchAll(Calls)].findLast((match) => match[1] !== undefined)
  return call ? doing(call[1], call[3]) : "Writing code"
}

/** What a tool does, for the status line. */
export function doing(tool: string, path: string | undefined): string {
  const file = path ? basename(path) : undefined
  switch (tool) {
    case "write":
      return `Writing ${file ?? "a file"}`
    case "edit":
    case "patch":
      return `Editing ${file ?? "a file"}`
    case "read":
      return `Reading ${file ?? "a file"}`
    case "shell":
      return "Writing a command"
    case "grep":
    case "glob":
      return "Searching the project"
    case "subagent":
      return "Writing a task for a subagent"
    default:
      return `Preparing ${tool}`
  }
}

function unescape(text: string) {
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|([^]))/g, (_, hex: string | undefined, char: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : (Escapes[char] ?? char),
  )
}

export * as PagerStatus from "./pager-status"
