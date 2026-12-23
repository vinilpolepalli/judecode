import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { lines, parse, textOf, time, type Event, type Json, type Source, type ToolCall, type Transcript, type Usage } from "./events.ts"
import { leaves } from "./strings.ts"

/**
 * Claude Code: ~/.claude/projects/<project>/<session>.jsonl, with each subagent's own transcript in a folder named
 * subagents under <project>/<session>. One line per content block: the blocks of one model call share a message id, and
 * results or reminders can land between them, so a step is put back together before it and what followed are passed on.
 */
export const claudeCode: Source = {
  name: "claude-code",
  home: () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects"),
  list,
  read,
}

function list(dir: string): Transcript[] {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((rel) => rel.endsWith(".jsonl") && path.basename(rel) !== "journal.jsonl")
    .sort()
    .flatMap((rel) => {
      const file = path.join(dir, rel)
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      if (!stat?.isFile()) return []
      const parts = rel.split(path.sep)
      return [
        {
          source: "claude-code" as const,
          id: rel.slice(0, -".jsonl".length),
          root: (parts[1] ?? parts[0]!).replace(/\.jsonl$/, ""),
          path: file,
          bytes: stat.size,
          stamp: `${stat.size}:${Math.floor(stat.mtimeMs)}`,
        },
      ]
    })
}

interface Step {
  readonly id: string
  readonly ts: number
  readonly model?: string
  readonly cwd?: string
  text: string[]
  calls: ToolCall[]
  usage?: Usage
  after: Event[]
}

async function* read(transcript: Transcript): AsyncIterable<Event> {
  const subagent = transcript.path.includes(`${path.sep}subagents${path.sep}`)
  let step: Step | undefined
  function* flush(): Iterable<Event> {
    if (!step) return
    yield { type: "step", ts: step.ts, model: step.model, text: step.text.join("\n"), calls: step.calls, usage: step.usage, cwd: step.cwd }
    yield* step.after
    step = undefined
  }
  function* pass(event: Event): Iterable<Event> {
    if (step) step.after.push(event)
    else yield event
  }

  for await (const line of lines(Bun.file(transcript.path).stream())) {
    const row = parse(line)
    if (!row) continue
    // Before subagents had files of their own, their lines sat in the main session's file.
    if (row.isSidechain && !subagent) continue

    if (row.type === "assistant") {
      const message = row.message as Json | undefined
      if (!message || message.model === "<synthetic>") continue
      const id = String(message.id ?? row.uuid)
      if (step?.id !== id) {
        yield* flush()
        step = { id, ts: time(row.timestamp), model: message.model, cwd: row.cwd, text: [], calls: [], after: [] }
      }
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === "text" && typeof block.text === "string") step.text.push(block.text)
        if (block?.type === "tool_use") step.calls.push({ id: String(block.id), name: String(block.name), input: block.input })
      }
      const u = message.usage as Json | undefined
      if (u)
        step.usage = {
          input: Number(u.input_tokens) || 0,
          cacheRead: Number(u.cache_read_input_tokens) || 0,
          cacheWrite: Number(u.cache_creation_input_tokens) || 0,
          ...(u.cache_creation?.ephemeral_1h_input_tokens ? { cacheWriteHour: Number(u.cache_creation.ephemeral_1h_input_tokens) } : {}),
          output: Number(u.output_tokens) || 0,
        }
      continue
    }

    if (row.type === "user") {
      const content = (row.message as Json | undefined)?.content
      const blocks: Json[] = Array.isArray(content) ? content : []
      for (const block of blocks.filter((b) => b?.type === "tool_result")) yield* pass(result(block, time(row.timestamp)))
      const text = typeof content === "string" ? content : textOf(blocks.filter((b) => b?.type === "text"))
      if (!text.trim()) continue
      const by = author(row, text, subagent)
      yield* pass(by ? { type: "prompt", ts: time(row.timestamp), text, by, cwd: row.cwd } : { type: "context", text })
      continue
    }

    if (row.type === "system" && row.subtype === "compact_boundary") yield* pass({ type: "compact", ts: time(row.timestamp) })
    if (row.type === "attachment") {
      const text = leaves(row.attachment)
      if (text) yield* pass({ type: "context", text })
    }
  }
  yield* flush()
}

/** Who asked for what this user line says, or undefined when it asks for nothing (skill text, reminders, summaries). */
function author(row: Json, text: string, subagent: boolean) {
  const from = row.origin?.kind
  if (from === "human") return "user" as const
  if (from === "peer" || from === "coordinator") return "agent" as const
  if (from) return "system" as const
  if (row.isMeta || row.isCompactSummary || /^<(local-command|system-reminder)/.test(text)) return undefined
  return subagent ? ("agent" as const) : ("user" as const)
}

function result(block: Json, ts: number): Event {
  const output = textOf(block.content)
  const code = /^(?:Error: )?Exit code (\d+)\b/.exec(output)
  const saved = /^<persisted-output>[\s\S]{0,200}?saved to: (.+)/.exec(output)?.[1]?.trim()
  return { type: "result", ts, call: String(block.tool_use_id), output, ok: !block.is_error, exit: block.is_error ? (code ? Number(code[1]) : 1) : 0, saved }
}
