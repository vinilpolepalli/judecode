import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { root } from "../home.ts"
import { parse, time, type Event, type Json, type Source, type ToolCall, type Transcript } from "./events.ts"

/**
 * Capy: threads saved by the program in capy-export.ts, one folder per thread or subagent, with thread.json and the
 * transcript's pages. Pages from Capy's public API have the same shape without the calls' inputs and results.
 *
 * Capy gives only the start of what a call was given and returned: 2,000 and 4,000 characters, or 1,000 and 2,000 for
 * calls made inside a program. A command's one-line summary goes on to 4,000, so its end is put back from there. A
 * result that was cut, or that arrived after the call returned, is marked, because its end is where a test run says how
 * it went. There are no tokens per step, and a finished background command reports nowhere.
 */
export const capy: Source = { name: "capy", home: () => path.join(root(), "capy"), list, read }

interface Thread {
  readonly id: string
  readonly title?: string | null
  readonly status?: string
  readonly cost?: { tokens?: number; turns?: number }
  readonly tasks?: { title: string | null; label: string; cost: { tokens: number; turns: number } }[]
  readonly listed?: boolean
  /** What the public API gives a subagent. */
  readonly threadId?: string
  readonly parentId?: string
}

interface Cost {
  readonly dollars?: string
  readonly turns?: number
}

const pages = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => /^\d+\.json$/.test(f))
    .sort()
    .map((f) => path.join(dir, f))

function list(dir: string): Transcript[] {
  if (!fs.existsSync(dir)) return []
  const threads = fs.readdirSync(dir).sort().flatMap((name) => {
    const folder = path.join(dir, name)
    const about = path.join(folder, "thread.json")
    if (!fs.existsSync(about)) return []
    const saved = path.join(folder, "saved")
    const [, at, status] = fs.existsSync(saved) ? fs.readFileSync(saved, "utf8").trim().split(" ") : []
    // A long thread can be left half read when the program that saves it runs out of calls.
    if (status === "partial") return []
    const thread = parse(fs.readFileSync(about, "utf8")) as Thread | undefined
    const files = pages(folder)
    return thread?.id && files.length ? [{ thread, folder, bytes: files.reduce((sum, f) => sum + fs.statSync(f).size, 0), at }] : []
  })
  // Capy names a thread's subagents, and theirs, by title and tokens only.
  const parents = new Map<string, string>(threads.filter(({ thread }) => thread.listed !== false).flatMap(({ thread }) => (thread.tasks ?? []).map((t) => [`${t.title}|${t.cost.tokens}`, thread.id] as const)))
  return threads.map(({ thread, folder, bytes, at }) => ({
    source: "capy" as const,
    id: thread.id,
    root: thread.threadId ?? thread.parentId ?? (thread.listed === false ? parents.get(`${thread.title}|${thread.cost?.tokens}`) : undefined) ?? thread.id,
    path: folder,
    bytes,
    stamp: `${bytes}:${at ?? ""}`,
  }))
}

/** What the agent says to people and other agents, or how it comes to rest. A step made of these alone is a last word, not work. */
const TALK = /^(message_agent|message_user|end_turn|handoff|edit_message|wait)$/
/** Calls one after another belong to one model call when Capy gives them the same time; a message follows within a moment. */
const TOGETHER = 1_500
const FOOTER = /\n*Command exited with code (-?\d+) in ([\d.]+)s\.?\s*$/
const PENDING = /^(Still running after|Background operation|Detached process running)/

interface Step {
  readonly ts: number
  /** When its latest calls were made: a message can come a moment before them. */
  at: number
  readonly model?: string
  text: string[]
  calls: ToolCall[]
  results: Event[]
}

async function* read(transcript: Transcript): AsyncIterable<Event> {
  const seen = new Set<string>()
  const about = parse(fs.readFileSync(path.join(transcript.path, "thread.json"), "utf8")) as { model?: { id?: string }; cost?: Cost & { own?: Cost } } | undefined
  const subagent = transcript.root !== transcript.id
  // Capy gives each session a folder of its own, except the subagents that share their parent's.
  const cwd = [transcript.id, transcript.root].map((id) => path.join(os.homedir(), ".capy", "worktrees", id)).find((dir) => fs.existsSync(dir))
  const cost = about?.cost?.own ?? about?.cost
  const usd = cost?.turns ? Number(String(cost.dollars).replace(/[$,]/g, "")) / cost.turns : 0
  let step: Step | undefined
  function* flush(): Iterable<Event> {
    if (!step) return
    yield { type: "step", ts: step.ts, model: step.model, text: step.text.join("\n"), calls: step.calls, usd, cwd }
    yield* step.results
    step = undefined
  }

  for (const file of pages(transcript.path)) {
    const page = parse(await Bun.file(file).text())
    for (const item of (Array.isArray(page?.items) ? page.items : []) as Json[]) {
      // A page is stretched to keep a call with its result, so the next one can repeat it.
      if (seen.has(item.id)) continue
      seen.add(item.id)
      const ts = time(item.createdAt)
      if (item.source === "user") {
        yield* flush()
        const text = String(item.text ?? "")
        if (text.trim()) yield { type: "prompt", ts, text, by: item.sender || (subagent && !item.authorName) ? "agent" : "user", cwd }
        continue
      }
      const last = step?.results.at(-1)
      const talk = item.source === "assistant"
      if (!step || (talk ? ts - Math.max(step.ts, last && "ts" in last ? last.ts : 0) > TOGETHER : ts !== step.at && !(step.calls.length === 0 && ts - step.ts <= TOGETHER))) {
        yield* flush()
        step = { ts, at: ts, model: item.model ?? about?.model?.id, text: [], calls: [], results: [] }
      }
      if (talk) step.text.push(String(item.text ?? ""))
      else if (!TALK.test(item.tool)) {
        step.at = ts
        for (const [call, result] of actions(item)) {
          step.calls.push(call)
          if (result) step.results.push(result)
        }
      }
    }
  }
  yield* flush()
}

/** One transcript entry as the calls it made: a program's own calls stand for the program. */
function actions(item: Json): [ToolCall, Event | undefined][] {
  const ts = time(item.createdAt)
  const inner = (Array.isArray(item.calls) ? (item.calls as Json[]) : []).filter((c) => c.input)
  if (item.tool === "execute" && inner.length)
    return inner.map((c, i) => {
      const id = `${item.id}.${i}`
      const name = String(c.tool).replace(/^capy[._]/, "")
      return [{ id, name, input: inputOf(name, c.input) }, c.result && programResult(id, ts + (Number(c.durationMs) || 0), c.result)]
    })
  const name = String(item.tool)
  const input = item.input ? inputOf(name, item.input, String(item.text ?? "")) : name === "bash" ? { command: String(item.text ?? "") } : {}
  return [[{ id: String(item.id), name, input }, item.result && result(String(item.id), ts, item.result)]]
}

function result(id: string, ts: number, r: Json): Event {
  const text = String(r.text ?? "")
  const footer = FOOTER.exec(text)
  const pending = PENDING.test(text)
  const exit = footer ? Number(footer[1]) : null
  return {
    type: "result",
    ts: ts + (footer ? Number(footer[2]) * 1000 : 0),
    call: id,
    output: pending ? "" : footer ? text.slice(0, footer.index).replace(/^\(no output\)$/, "") : text,
    ok: !r.is_error && !exit,
    exit,
    ...(pending || (!footer && Number(r.chars) > 4_000) ? { cut: true as const } : {}),
  }
}

/** Inside a program a command's result is its fields as JSON, cut in the middle of a string. */
function programResult(id: string, ts: number, r: Json): Event {
  const text = String(r.text ?? "")
  const exit = /^\{[^{]*?"exit_code":(-?\d+|null)/.exec(text)?.[1]
  const cut = Number(r.chars) > 2_000
  if (exit === undefined) return { type: "result", ts, call: id, output: text, ok: !r.is_error, exit: null, ...(cut ? { cut: true as const } : {}) }
  const code = exit === "null" ? null : Number(exit)
  return { type: "result", ts, call: id, output: field(text, "output") ?? "", ok: !r.is_error && !code, exit: code, ...(cut ? { cut: true as const } : {}) }
}

/** A string field of JSON that may stop anywhere. */
function field(json: string, name: string) {
  const at = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(json)?.[1]
  if (at === undefined) return undefined
  try {
    return JSON.parse(`"${at.replace(/\\u[0-9a-f]{0,3}$/i, "")}"`) as string
  } catch {
    return at
  }
}

function inputOf(tool: string, input: Json, summary = ""): Json {
  const text = String(input.text ?? "")
  const whole = parse(text)
  if (whole) return whole
  const out: Json = {}
  for (const name of ["command", "path", "code", "pattern", "url"]) {
    const value = field(text, name)
    if (value !== undefined) out[name] = value
  }
  if (tool === "bash" && out.command) out.command = rest(out.command, summary)
  return out
}

/**
 * Puts back the end of a command from its summary, which has the same words on one line. What a heredoc feeds in is
 * closed on a line of its own again, so what the command runs after it can be told from the text it wrote.
 */
function rest(command: string, summary: string) {
  const flat = command.replace(/\s+/g, " ").trimEnd()
  if (flat.length < 60 || summary.length <= flat.length) return command
  const at = summary.indexOf(flat.slice(-40), Math.max(0, flat.length - 200))
  if (at < 0) return command
  const open = [...command.matchAll(/<<-?\s*(['"]?)(\w+)\1/g)].at(-1)?.[2]
  const more = summary.slice(at + 40)
  return command + (open ? more.replace(new RegExp(` ${open}(?= |$)`), `\n${open}\n`) : more)
}
