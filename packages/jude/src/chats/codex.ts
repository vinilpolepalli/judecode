import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import { lines, parse, textOf, time, type Event, type Json, type Source, type ToolCall, type Transcript, type Usage } from "./events.ts"

/**
 * Codex: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl, zstd-compressed once a week old, and moved flat
 * into archived_sessions when archived. Each line is {timestamp, type, payload}. The model's view is the response_item
 * lines; the event_msg lines repeat the same content for display, so only their token counts are used.
 *
 * Written from Codex's own source (protocol/src/models.rs, protocol.rs) and tested on fixtures, not on real history.
 */
export const codex: Source = {
  name: "codex",
  home: () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  list,
  read,
}

function list(dir: string): Transcript[] {
  return ["sessions", "archived_sessions"].flatMap((folder) => {
    const base = path.join(dir, folder)
    if (!fs.existsSync(base)) return []
    return fs
      .readdirSync(base, { recursive: true, encoding: "utf8" })
      .filter((rel) => /(^|[\\/])rollout-.*\.jsonl(\.zst)?$/.test(rel))
      .sort()
      .flatMap((rel) => {
        const file = path.join(base, rel)
        const stat = fs.statSync(file, { throwIfNoEntry: false })
        if (!stat?.isFile()) return []
        const meta = head(file)
        const id = String(meta?.id ?? path.basename(rel).replace(/\.jsonl(\.zst)?$/, ""))
        // session_id is the root thread's id for the whole tree; older files only name their direct parent.
        const root = String(meta?.session_id ?? meta?.source?.subagent?.thread_spawn?.parent_thread_id ?? meta?.parent_thread_id ?? id)
        return [{ source: "codex" as const, id: path.basename(rel).replace(/\.jsonl(\.zst)?$/, ""), root, path: file, bytes: stat.size, stamp: `${stat.size}:${Math.floor(stat.mtimeMs)}` }]
      })
  })
}

const open = (file: string): AsyncIterable<Uint8Array> =>
  file.endsWith(".zst") ? fs.createReadStream(file).pipe(zlib.createZstdDecompress()) : Bun.file(file).stream()

/** The first line, session_meta, read without the rest of the file. */
function head(file: string): Json | undefined {
  if (file.endsWith(".zst")) {
    const row = parse(new TextDecoder().decode(Bun.zstdDecompressSync(fs.readFileSync(file))).split("\n", 1)[0]!)
    return row?.type === "session_meta" ? row.payload : undefined
  }
  const fd = fs.openSync(file, "r")
  try {
    let text = ""
    const buffer = Buffer.alloc(65_536)
    // base_instructions can make the first line long.
    for (let n = fs.readSync(fd, buffer); n > 0 && text.length < 4_000_000; n = fs.readSync(fd, buffer)) {
      text += buffer.toString("utf8", 0, n)
      if (text.includes("\n")) break
    }
    const row = parse(text.split("\n", 1)[0]!)
    return row?.type === "session_meta" ? row.payload : undefined
  } finally {
    fs.closeSync(fd)
  }
}

async function* read(transcript: Transcript): AsyncIterable<Event> {
  let own = false
  let from = 0
  let cwd: string | undefined
  let model: string | undefined
  let step: { ts: number; text: string[]; calls: ToolCall[]; results: Event[]; usage?: Usage } | undefined
  function* flush(): Iterable<Event> {
    if (!step) return
    yield { type: "step", ts: step.ts, model, text: step.text.join("\n"), calls: step.calls, usage: step.usage, cwd }
    yield* step.results
    step = undefined
  }

  for await (const line of lines(open(transcript.path))) {
    const row = parse(line)
    const item = row?.payload as Json | undefined
    if (!row || !item) continue
    const ts = time(row.timestamp)
    if (row.type === "session_meta") {
      // A forked file can carry its parent's session_meta further down: only the first line is this file's own.
      if (own) continue
      own = true
      cwd = item.cwd
      from = Number(item.subagent_history_start_ordinal) || 0
      const base = textOf(item.base_instructions?.text ?? item.instructions)
      if (base) yield { type: "context", text: base }
      continue
    }
    if (row.type === "turn_context") {
      cwd = item.cwd ?? cwd
      model = item.model ?? model
      continue
    }
    if (row.type === "compacted") {
      yield* flush()
      yield { type: "compact", ts }
      if (typeof item.message === "string" && item.message) yield { type: "context", text: item.message }
      continue
    }
    if (row.type === "event_msg") {
      const last = item.type === "token_count" ? (item.info?.last_token_usage as Json | undefined) : undefined
      if (last && step)
        step.usage = {
          input: Math.max(0, (Number(last.input_tokens) || 0) - (Number(last.cached_input_tokens) || 0) - (Number(last.cache_write_input_tokens) || 0)),
          cacheRead: Number(last.cached_input_tokens) || 0,
          cacheWrite: Number(last.cache_write_input_tokens) || 0,
          output: Number(last.output_tokens) || 0,
        }
      continue
    }
    if (row.type !== "response_item") continue
    // Context a subagent inherited from its parent is given text, not the subagent's own work.
    if (from && Number(row.ordinal) < from) {
      yield { type: "context", text: textOf(item.content ?? item.output ?? item.arguments) }
      continue
    }

    const call = callOf(item)
    if (call) {
      // One response can hold several calls. Once a result is back, the next call belongs to the next response.
      if (step?.results.length) yield* flush()
      step ??= { ts, text: [], calls: [], results: [] }
      step.calls.push(call)
      continue
    }
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      const event = result(item, ts)
      if (step) step.results.push(event)
      else yield event
      continue
    }
    if (item.type === "message") {
      const text = textOf(item.content)
      if (item.role === "assistant") {
        if (step?.results.length || step?.calls.length) yield* flush()
        step ??= { ts, text: [], calls: [], results: [] }
        step.text.push(text)
        continue
      }
      if (!text.trim()) continue
      yield* flush()
      // AGENTS.md, the environment and similar are sent as user messages that open with a tag or a heading.
      if (item.role !== "user" || /^\s*(<[a-z_]+|# AGENTS\.md instructions)/i.test(text)) yield { type: "context", text }
      else yield { type: "prompt", ts, text, by: transcript.root === transcript.id || transcript.id.endsWith(transcript.root) ? "user" : "agent", cwd }
    }
  }
  yield* flush()
}

function callOf(item: Json): ToolCall | undefined {
  if (item.type === "function_call") return { id: String(item.call_id), name: String(item.name), input: input(parse(String(item.arguments ?? "{}")) ?? {}) }
  // apply_patch and other freeform tools pass their text as is.
  if (item.type === "custom_tool_call") return { id: String(item.call_id), name: String(item.name), input: item.name === "apply_patch" ? { patchText: String(item.input ?? "") } : { input: String(item.input ?? "") } }
  if (item.type === "local_shell_call") return { id: String(item.call_id ?? item.id), name: "shell", input: input({ command: item.action?.command }) }
  return undefined
}

/** The shell tools name their command `cmd` or `command`, as a string or as argv ("bash", "-lc", script). */
function input(args: Json): Json {
  const raw = args.command ?? args.cmd
  if (raw === undefined) return args
  const argv = Array.isArray(raw) ? raw.map(String) : undefined
  const command = argv ? (/(^|\/)(ba|z|da)?sh$/.test(argv[0] ?? "") && /^-\w*c$/.test(argv[1] ?? "") ? argv.slice(2).join(" ") : argv.join(" ")) : String(raw)
  const { cmd: _, ...rest } = args
  return { ...rest, command }
}

function result(item: Json, ts: number): Event {
  let output = textOf(typeof item.output === "object" && !Array.isArray(item.output) ? item.output?.content : item.output)
  let exit: number | null = null
  // Older versions wrapped the output in JSON with its metadata; newer ones put a few header lines above it.
  const wrapped = output.startsWith("{") ? parse(output) : undefined
  if (wrapped && typeof wrapped.output === "string") {
    output = wrapped.output
    exit = Number.isInteger(wrapped.metadata?.exit_code) ? wrapped.metadata.exit_code : null
  } else {
    const code = /^(?:[^\n]*\n){0,5}?(?:Exit code:|Process exited with code) (-?\d+)/.exec(output)
    if (code) exit = Number(code[1])
    const body = /^(?:[^\n]*\n){0,8}?Output:\n/.exec(output)
    if (code && body) output = output.slice(body[0].length)
  }
  return { type: "result", ts, call: String(item.call_id), output, ok: item.output?.success !== false && (exit === null || exit === 0), exit }
}
