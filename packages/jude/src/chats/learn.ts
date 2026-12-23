import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { close } from "../db.ts"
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

export async function command(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      from: { type: "string", multiple: true },
      dir: { type: "string" },
      "skip-with": { type: "string" },
      "skip-in": { type: "string", multiple: true },
      types: { type: "string" },
      without: { type: "string" },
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
  const leftOut = values.without ? new LeftOut(parseList(fs.readFileSync(values.without, "utf8"))) : undefined
  // Read again when the list changes.
  const types = values.types?.split(",")
  const folders = (values["skip-in"] ?? []).map((f) => path.resolve(expand(f)))
  const rules = [values["skip-with"], ...folders, values.types, leftOut && hash(fs.readFileSync(values.without!, "utf8"))].filter(Boolean).join("|")
  const names = values.from ?? Object.keys(SOURCES)
  const unknown = names.find((n) => !SOURCES[n])
  if (unknown || (values.dir && names.length !== 1)) {
    out(unknown ? `unknown agent: ${unknown} (known: ${Object.keys(SOURCES).join(", ")})` : "--dir needs one --from")
    return 2
  }
  if (values.forget) {
    close(Learned.file())
    fs.rmSync(Learned.dir(), { recursive: true, force: true })
    out(`deleted ${Learned.dir()}`)
    return 0
  }
  if (values.status) {
    out(report(Learned.summary()))
    return 0
  }

  const work: { source: Source; transcript: Transcript }[] = []
  for (const name of names) {
    const source = SOURCES[name]!
    const all = source.list(values.dir ?? source.home())
    const todo = Learned.pending(all, rules)
    out(all.length ? `${name}: ${count(all.length)} session files, ${count(todo.length)} to read` : `${name}: no sessions found`)
    work.push(...todo.map((transcript) => ({ source, transcript })))
  }

  let stopping = false
  const stop = () => {
    // Each transcript is written whole or not at all, so leaving at once loses nothing but the one being read.
    if (stopping) process.exit(130)
    stopping = true
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  const progress = meter(work.reduce((sum, w) => sum + w.transcript.bytes, 0), work.length)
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
  settle(Learned.open(), Learned.file())
  Learned.split()
  if (failed.length) out(`\ncould not read ${failed.length} session files (tried again next time):\n${failed.slice(0, 5).join("\n")}`)
  out(`\n${report(Learned.summary())}`)
  if (stopping) out("\nStopped early. Run it again to go on from here.")
  return stopping ? 130 : failed.length && failed.length === work.length ? 1 : 0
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
