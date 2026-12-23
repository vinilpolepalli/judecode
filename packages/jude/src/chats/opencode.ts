import { constants, Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse, textOf, time, type Event, type Json, type Source, type ToolCall, type Transcript, type Usage } from "./events.ts"

/**
 * OpenCode keeps every session in one SQLite file, <data>/opencode/opencode*.db: version 2 in session_v2,
 * session_message and session_part, version 1 in session, message and part. A session in both is read from version 2.
 *
 * Written from OpenCode's own schema (packages/core/src/session, database/v1-migration) and tested on fixtures and on
 * a handful of judecode's own sessions, not on real OpenCode history.
 */
export const opencode: Source = {
  name: "opencode",
  home: () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode"),
  list,
  read,
}

/** Reads without writing. A database OpenCode has closed has no -wal file beside it, and SQLite will not open it read-only unless told that nothing else is using it. */
function open(file: string) {
  if (!fs.existsSync(`${file}-wal`)) return new Database(`${Bun.pathToFileURL(file).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
  const db = new Database(file, { readonly: true })
  // Another process may be opening it at the same moment.
  db.exec("PRAGMA busy_timeout = 5000")
  return db
}

const has = (db: Database, table: string) => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))

function list(dir: string): Transcript[] {
  if (!fs.existsSync(dir)) return []
  const files = fs.statSync(dir).isFile() ? [dir] : fs.readdirSync(dir).filter((f) => /^opencode.*\.db$/.test(f)).sort().map((f) => path.join(dir, f))
  return files.flatMap((file) => {
    const db = open(file)
    try {
      const rows = new Map<string, { parent: string | null; updated: number; bytes: number; n: number }>()
      for (const [session, message, part, parent] of [
        ["session_v2", "session_message", "session_part", "COALESCE(parent_id, fork_session_id)"],
        ["session", "message", "part", "parent_id"],
      ] as const) {
        if (!has(db, session) || !has(db, message)) continue
        const size = has(db, part) ? `COALESCE((SELECT SUM(LENGTH(data)) FROM ${part} p WHERE p.session_id = s.id), 0)` : "0"
        for (const r of db
          .query(
            `SELECT s.id, ${parent} AS parent, s.time_updated AS updated, (SELECT COUNT(*) FROM ${message} m WHERE m.session_id = s.id) AS n,
              ${size} + COALESCE((SELECT SUM(LENGTH(data)) FROM ${message} m WHERE m.session_id = s.id), 0) AS bytes FROM ${session} s ORDER BY s.time_created`,
          )
          .all() as { id: string; parent: string | null; updated: number; n: number; bytes: number }[])
          if (r.n && !rows.has(r.id)) rows.set(r.id, r)
      }
      const rootOf = (id: string, depth = 0): string => {
        const parent = rows.get(id)?.parent
        return parent && depth < 50 ? rootOf(parent, depth + 1) : id
      }
      return [...rows].map(([id, r]) => ({ source: "opencode" as const, id, root: rootOf(id), path: file, bytes: r.bytes, stamp: `${r.updated}:${r.n}:${r.bytes}` }))
    } finally {
      db.close()
    }
  })
}

async function* read(transcript: Transcript): AsyncIterable<Event> {
  const db = open(transcript.path)
  try {
    const v2 = has(db, "session_v2") && db.query("SELECT directory, parent_id FROM session_v2 WHERE id = ?").get(transcript.id)
    const session = (v2 || db.query("SELECT directory, parent_id FROM session WHERE id = ?").get(transcript.id)) as { directory: string; parent_id: string | null }
    const by = session.parent_id ? "agent" : "user"
    yield* v2 ? version2(db, transcript.id, session.directory, by) : version1(db, transcript.id, session.directory, by)
  } finally {
    db.close()
  }
}

type By = "user" | "agent"

function* version2(db: Database, session: string, cwd: string, by: By): Iterable<Event> {
  const parts = has(db, "session_part") ? db.query("SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal") : undefined
  for (const row of db.query("SELECT id, type, time_created AS ts, data FROM session_message WHERE session_id = ? ORDER BY seq").iterate(session) as Iterable<{ id: string; type: string; ts: number; data: string }>) {
    const data = parse(row.data)
    if (!data) continue
    if (row.type === "user") {
      const files = (Array.isArray(data.files) ? data.files : []).flatMap((f: Json) => (typeof f?.text === "string" ? [f.text] : typeof f?.content === "string" ? [f.content] : []))
      if (files.length) yield { type: "context", text: files.join("\n") }
      yield { type: "prompt", ts: row.ts, text: String(data.text ?? ""), by, cwd }
    }
    if (row.type === "synthetic" || row.type === "system" || row.type === "skill") yield { type: "context", text: String(data.text ?? "") }
    if (row.type === "shell") yield { type: "context", text: `${data.command ?? ""}\n${textOf(data.output?.content ?? data.output?.text ?? data.output)}` }
    if (row.type === "compaction" && data.status === "completed") {
      yield { type: "compact", ts: row.ts }
      yield { type: "context", text: String(data.summary ?? "") }
    }
    if (row.type !== "assistant") continue
    const stored = (parts?.all(row.id) ?? []) as { data: string }[]
    const content = stored.length ? stored.flatMap((p) => parse(p.data) ?? []) : Array.isArray(data.content) ? (data.content as Json[]) : []
    yield* step(
      row.ts,
      cwd,
      data.model?.id,
      usage(data.tokens),
      content.flatMap((c) => (c.type === "text" ? [String(c.text ?? "")] : [])),
      content.flatMap((c) => (c.type === "tool" ? [{ id: String(c.id), name: String(c.name), state: (c.state ?? {}) as Json, ts: time(c.time?.completed ?? row.ts) }] : [])),
    )
  }
}

function* version1(db: Database, session: string, cwd: string, by: By): Iterable<Event> {
  const parts = db.query("SELECT data FROM part WHERE message_id = ? ORDER BY id")
  for (const row of db.query("SELECT id, time_created AS ts, data FROM message WHERE session_id = ? ORDER BY time_created, id").iterate(session) as Iterable<{ id: string; ts: number; data: string }>) {
    const data = parse(row.data)
    if (!data) continue
    const content = (parts.all(row.id) as { data: string }[]).flatMap((p) => parse(p.data) ?? [])
    if (data.role === "user") {
      if (content.some((c) => c.type === "compaction")) yield { type: "compact", ts: row.ts }
      const text = (synthetic: boolean) => content.flatMap((c) => (c.type === "text" && Boolean(c.synthetic) === synthetic ? [String(c.text ?? "")] : [])).join("\n")
      if (text(true)) yield { type: "context", text: text(true) }
      if (text(false).trim()) yield { type: "prompt", ts: row.ts, text: text(false), by, cwd }
      continue
    }
    if (data.role !== "assistant") continue
    yield* step(
      row.ts,
      data.path?.cwd ?? cwd,
      data.modelID,
      usage(data.tokens),
      content.flatMap((c) => (c.type === "text" ? [String(c.text ?? "")] : [])),
      content.flatMap((c) => (c.type === "tool" ? [{ id: String(c.callID), name: String(c.tool), state: (c.state ?? {}) as Json, ts: time(c.state?.time?.end ?? row.ts) }] : [])),
    )
  }
}

/** One assistant message is one model call, with the results of its tools in the same rows. */
function* step(ts: number, cwd: string, model: string | undefined, used: Usage | undefined, text: string[], tools: (Pick<ToolCall, "id" | "name"> & { state: Json; ts: number })[]): Iterable<Event> {
  yield { type: "step", ts, model, text: text.join("\n"), calls: tools.map((t) => ({ id: t.id, name: t.name, input: t.state.input })), usage: used, cwd }
  for (const t of tools) {
    if (t.state.status !== "completed" && t.state.status !== "error") continue
    const failed = t.state.status === "error"
    const error = typeof t.state.error === "string" ? t.state.error : t.state.error?.message
    const code = t.state.metadata?.exit
    yield {
      type: "result",
      ts: t.ts,
      call: t.id,
      output: textOf(t.state.content ?? t.state.output) || (failed ? String(error ?? "") : ""),
      ok: !failed && !(Number.isInteger(code) && code !== 0),
      exit: Number.isInteger(code) ? code : null,
      saved: t.state.metadata?.truncated && typeof t.state.metadata.outputPath === "string" ? t.state.metadata.outputPath : undefined,
    }
  }
}

function usage(tokens: Json | undefined): Usage | undefined {
  if (!tokens) return undefined
  return { input: Number(tokens.input) || 0, cacheRead: Number(tokens.cache?.read) || 0, cacheWrite: Number(tokens.cache?.write) || 0, output: (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0) }
}
