import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { close, setSetting, setting } from "../db.ts"
import * as Policy from "../decisions/policy.ts"
import { forgetChats } from "../decisions/store.ts"
import { program } from "./capy-export.ts"
import { capy } from "./capy.ts"
import { claudeCode } from "./claude-code.ts"
import { codex } from "./codex.ts"
import type { Event, Source, Transcript } from "./events.ts"
import { label } from "./label.ts"
import { opencode } from "./opencode.ts"
import { expand, LeftOut, parseList } from "./place.ts"
import * as Pulls from "./pulls.ts"
import * as Learned from "./set.ts"
import { settle } from "./settle.ts"
import { hash, leaves } from "./strings.ts"

const SOURCES: Record<string, Source> = { "claude-code": claudeCode, codex, opencode, capy }

const out = (text: string) => process.stdout.write(text + "\n")
const count = (n: number) => n.toLocaleString("en-US")
const day = (ts: number) => new Date(ts).toISOString().slice(0, 10)

/** What to read. The background improver reads new sessions with the choices of the last `judecode learn`. */
const CHOICES = {
  from: { type: "string", multiple: true },
  dir: { type: "string" },
  "skip-with": { type: "string" },
  "skip-in": { type: "string", multiple: true },
  types: { type: "string" },
  without: { type: "string" },
} as const

interface Choices {
  readonly from?: string[]
  readonly dir?: string
  readonly "skip-with"?: string
  readonly "skip-in"?: string[]
  readonly types?: string
  readonly without?: string
}

const CHOSEN = "learn.choices"

/** Read what is new, with the last choices, and leave out sessions that changed in the last `quietMs`: they are still going. */
export async function more(options: { quietMs: number; progress?: (done: number, total: number) => void }) {
  const choices = JSON.parse(setting(CHOSEN) ?? "{}") as Choices
  const result = await read(choices, { ...options, say: () => {} })
  close(Learned.file())
  return result
}

/** The session files the background improver would read now. */
export function waiting() {
  const choices = JSON.parse(setting(CHOSEN) ?? "{}") as Choices
  return (choices.from ?? Object.keys(SOURCES)).flatMap((name) => SOURCES[name]!.list(choices.dir ?? SOURCES[name]!.home()))
}

export async function command(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      ...CHOICES,
      pulls: { type: "string" },
      "capy-export": { type: "boolean", default: false },
      status: { type: "boolean", default: false },
      forget: { type: "boolean", default: false },
    },
  })
  if (values["capy-export"]) {
    out(program({ dir: capy.home(), skip: values["skip-with"] }))
    return 0
  }
  if (values.pulls) out(Pulls.fetch(values.pulls) ? `your pull requests since ${values.pulls}: ${count(Pulls.read().length)}` : "could not read your pull requests (is gh signed in?)")
  const names = values.from ?? Object.keys(SOURCES)
  const unknown = names.find((n) => !SOURCES[n])
  if (unknown || (values.dir && names.length !== 1)) {
    out(unknown ? `unknown agent: ${unknown} (known: ${Object.keys(SOURCES).join(", ")})` : "--dir needs one --from")
    return 2
  }
  if (values.forget) {
    // Off first, so that the background improver does not read it all again.
    setSetting("learn", "off")
    close(Learned.file())
    fs.rmSync(Learned.dir(), { recursive: true, force: true })
    const records = forgetChats()
    const models = Policy.forgetModels()
    out(`deleted ${Learned.dir()}${records ? `, its ${count(records)} records in the call log` : ""}${models ? `, and the ${models} small models trained so far` : ""}. New sessions are no longer read (judecode config learn on).`)
    return 0
  }
  if (values.status) {
    out(report(Learned.summary()))
    return 0
  }
  const { from, dir, types, without } = values
  const choices: Choices = {
    from,
    dir: dir && path.resolve(dir),
    "skip-with": values["skip-with"],
    "skip-in": values["skip-in"]?.map((f) => path.resolve(expand(f))),
    types,
    without: without && path.resolve(without),
  }
  setSetting(CHOSEN, JSON.stringify(choices))
  const { failed, tried, stopping } = await read(choices, { say: out })
  out(`\n${report(Learned.summary())}`)
  if (stopping) out("\nStopped early. Run it again to go on from here.")
  else if (!Policy.learningOn()) out("\nTo read new sessions too, as they come: judecode config learn on")
  return stopping ? 130 : failed.length && failed.length === tried ? 1 : 0
}

async function read(values: Choices, options: { say: (line: string) => void; quietMs?: number; progress?: (done: number, total: number) => void }) {
  const say = options.say
  const leftOut = values.without ? new LeftOut(parseList(fs.readFileSync(values.without, "utf8"))) : undefined
  // Read again when the list changes.
  const types = values.types?.split(",")
  const folders = values["skip-in"] ?? []
  const rules = [values["skip-with"], ...folders, values.types, leftOut && hash(fs.readFileSync(values.without!, "utf8"))].filter(Boolean).join("|")
  const before = Date.now() - (options.quietMs ?? 0)
  const quiet = (t: Transcript) => !options.quietMs || (fs.statSync(t.path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < before
  const work: { source: Source; transcript: Transcript }[] = []
  for (const name of values.from ?? Object.keys(SOURCES)) {
    const source = SOURCES[name]!
    const all = source.list(values.dir ?? source.home())
    const todo = Learned.pending(all, rules).filter(quiet)
    say(all.length ? `${name}: ${count(all.length)} session files, ${count(todo.length)} to read` : `${name}: no sessions found`)
    work.push(...todo.map((transcript) => ({ source, transcript })))
  }
  // With nothing new there is nothing to work out again either.
  if (options.quietMs && !work.length) return { tried: 0, failed: [], stopping: false }

  let stopping = false
  const stop = () => {
    // Each transcript is written whole or not at all, so leaving at once loses nothing but the one being read.
    if (stopping) process.exit(130)
    stopping = true
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  const bytes = work.reduce((sum, w) => sum + w.transcript.bytes, 0)
  const progress = options.progress ? follow(options.progress, bytes) : meter(bytes, work.length)
  const skip = values["skip-with"] ? new RegExp(values["skip-with"]) : undefined
  const failed: string[] = []
  try {
    for (const { source, transcript } of work) {
      // Reading a local file never leaves the microtask queue, so without this a Ctrl-C would wait for the very end.
      await new Promise(setImmediate)
      if (stopping) break
      try {
        const hit: { found?: string } = {}
        const labelled = await label(skip || folders.length ? watch(source.read(transcript), skip, folders, hit) : source.read(transcript), { leftOut })
        Learned.save(transcript, types ? { ...labelled, found: labelled.found.filter((f) => types.includes(f.type)) } : labelled, { skip: rules, skipped: hit.found })
      } catch (error) {
        failed.push(`${transcript.path}: ${error instanceof Error ? error.message : String(error)}`)
      }
      progress(transcript.bytes)
    }
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  }
  settle(Learned.open(), Learned.file(), { tests: !options.quietMs })
  Learned.split()
  if (failed.length) say(`\ncould not read ${failed.length} session files (tried again next time):\n${failed.slice(0, 5).join("\n")}`)
  return { tried: work.length, failed, stopping }
}

function follow(progress: (done: number, total: number) => void, total: number) {
  let done = 0
  return (size: number) => progress((done += size), total)
}

/** Passes the events on and notes whether any text in them matches, or the session ran in one of the folders. */
async function* watch(events: AsyncIterable<Event>, pattern: RegExp | undefined, folders: string[], hit: { found?: string }) {
  let first = true
  for await (const event of events) {
    if (pattern && !hit.found && pattern.test(event.type === "result" ? event.output : event.type === "step" ? `${event.text}\n${leaves(event.calls.map((c) => c.input))}` : event.type === "compact" ? "" : event.text)) hit.found = "--skip-with"
    if (first && "cwd" in event && event.cwd) {
      first = false
      if (folders.some((f) => event.cwd === f || event.cwd!.startsWith(`${f}/`))) hit.found = "--skip-in"
    }
    yield event
  }
}

function meter(bytes: number, files: number) {
  let done = 0
  let n = 0
  let shown = 0
  return (size: number) => {
    done += size
    n++
    const share = bytes ? done / bytes : 1
    if (process.stdout.isTTY) process.stdout.write(`\r${Math.floor(share * 100)}%  ${count(n)} of ${count(files)} files${n === files ? "\n" : ""}`)
    else if (share - shown >= 0.1 || n === files) {
      shown = share
      out(`${Math.floor(share * 100)}%  ${count(n)} of ${count(files)} files`)
    }
  }
}

function report(s: Learned.Summary) {
  if (!s.sources.length) return "Nothing learned yet. Run `judecode learn`."
  const rows = [
    ["decision", "records", "yes", "no", "sessions", "train", "valid", "held out"],
    ...s.types.map((t) => [t.type, count(t.records), count(t.yes), count(t.records - t.yes), count(t.sessions), count(t.train), count(t.valid), count(t.holdout)]),
  ]
  const width = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)))
  const late = s.types.reduce((sum, t) => sum + t.late, 0)
  return [
    ...s.sources.map((x) => `${x.source}: ${count(x.transcripts)} session files from ${count(x.sessions)} sessions, ${day(x.first)} to ${day(x.last)}${x.skipped ? `, ${count(x.skipped)} left out` : ""}`),
    `${count(s.totals.steps)} model calls, ${count(s.totals.results)} tool results, ${count(s.totals.long)} of them over 2,000 characters${s.totals.alreadyCut ? ` (${count(s.totals.alreadyCut)} already cut short by the agent)` : ""}`,
    "",
    ...rows.map((r) => r.map((cell, i) => (i ? cell.padStart(width[i]!) : cell.padEnd(width[i]!))).join("  ")),
    ...(late ? [`${count(late)} records are in no split: they are from older sessions that were still going when the held-out ones began.`] : []),
    "",
    `Kept in ${Learned.dir()}, on this computer only.`,
  ].join("\n")
}
