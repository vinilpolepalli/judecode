import { randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import { db } from "../db.ts"
import type { Chooser, DecisionRecord, DecisionState, Proposal, QuestionKind } from "./types.ts"

/**
 * Decision records live in calls.db next to the calls they came from. One row per choice point: the state, the
 * options, the choice and who made it, the decision model's proposal, shadow checks, and the label the joiner fills in
 * later from real outcomes.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  session TEXT,
  ts INTEGER NOT NULL,
  step INTEGER,
  call_id TEXT,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  options TEXT NOT NULL,
  choice TEXT,
  chooser TEXT NOT NULL,
  proposal TEXT,
  shadow INTEGER NOT NULL DEFAULT 0,
  agent_choice TEXT,
  meta TEXT NOT NULL DEFAULT '{}',
  label TEXT,
  label_value REAL,
  label_source TEXT,
  labeled_ts INTEGER,
  tag TEXT
);
CREATE INDEX IF NOT EXISTS decisions_type ON decisions(type, ts);
CREATE INDEX IF NOT EXISTS decisions_session ON decisions(session, ts);
`

const ready = new WeakSet<Database>()

export function table(file?: string) {
  const handle = db(file)
  if (!ready.has(handle)) {
    handle.exec(SCHEMA)
    ready.add(handle)
  }
  return handle
}

export interface Emit {
  readonly id?: string
  readonly type: string
  readonly session?: string | null
  readonly ts?: number
  readonly step?: number
  readonly callID?: string
  readonly kind: QuestionKind
  readonly state: DecisionState
  readonly options: ReadonlyArray<string>
  readonly choice?: string | ReadonlyArray<string>
  readonly chooser: Chooser
  readonly proposal?: Proposal
  readonly shadow?: boolean
  readonly meta?: Record<string, unknown>
  /** An emitter that already knows the right answer (e.g. a type labelled at the source) can pass it. */
  readonly label?: string | ReadonlyArray<string>
  readonly labelSource?: string
  readonly tag?: string
}

const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v))

/** Write one decision record. Never throws: recording must not break the agent. */
export function emit(input: Emit, file?: string) {
  try {
    const id = input.id ?? `dec_${randomUUID()}`
    table(file)
      .query(
        `INSERT OR REPLACE INTO decisions (id, type, session, ts, step, call_id, kind, state, options, choice, chooser,
          proposal, shadow, meta, label, label_source, labeled_ts, tag) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.type,
        input.session ?? null,
        input.ts ?? Date.now(),
        input.step ?? null,
        input.callID ?? null,
        input.kind,
        JSON.stringify(input.state),
        JSON.stringify(input.options),
        json(input.choice),
        input.chooser,
        json(input.proposal),
        input.shadow ? 1 : 0,
        JSON.stringify(input.meta ?? {}),
        json(input.label),
        input.label === undefined ? null : (input.labelSource ?? "emitter"),
        input.label === undefined ? null : Date.now(),
        input.tag ?? null,
      )
    return id
  } catch (error) {
    if (process.env.JUDE_DEBUG) console.error("jude: decision emit failed", error)
    return undefined
  }
}

export interface Patch {
  readonly choice?: string | ReadonlyArray<string>
  readonly chooser?: Chooser
  readonly callID?: string
  readonly agentChoice?: string | ReadonlyArray<string>
  readonly meta?: Record<string, unknown>
  readonly label?: string | ReadonlyArray<string> | null
  readonly labelValue?: number | null
  readonly labelSource?: string
  readonly tag?: string
}

/** Update a record. `meta` is merged into the stored meta. */
export function update(id: string, patch: Patch, file?: string) {
  try {
    const handle = table(file)
    const row = handle.query("SELECT meta FROM decisions WHERE id = ?").get(id) as { meta: string } | null
    if (!row) return false
    const sets: string[] = []
    const values: (string | number | null)[] = []
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`)
      values.push(value)
    }
    if (patch.choice !== undefined) set("choice", json(patch.choice))
    if (patch.chooser !== undefined) set("chooser", patch.chooser)
    if (patch.callID !== undefined) set("call_id", patch.callID)
    if (patch.agentChoice !== undefined) set("agent_choice", json(patch.agentChoice))
    if (patch.meta !== undefined) set("meta", JSON.stringify({ ...JSON.parse(row.meta || "{}"), ...patch.meta }))
    if (patch.label !== undefined) {
      set("label", json(patch.label))
      set("labeled_ts", Date.now())
      set("label_source", patch.labelSource ?? null)
    }
    if (patch.labelValue !== undefined) set("label_value", patch.labelValue)
    if (patch.tag !== undefined) set("tag", patch.tag)
    if (!sets.length) return true
    handle.query(`UPDATE decisions SET ${sets.join(", ")} WHERE id = ?`).run(...values, id)
    return true
  } catch (error) {
    if (process.env.JUDE_DEBUG) console.error("jude: decision update failed", error)
    return false
  }
}

interface Row {
  id: string
  type: string
  session: string | null
  ts: number
  step: number | null
  call_id: string | null
  kind: string
  state: string
  options: string
  choice: string | null
  chooser: string
  proposal: string | null
  shadow: number
  agent_choice: string | null
  meta: string
  label: string | null
  label_value: number | null
  label_source: string | null
  tag: string | null
}

const parse = (v: string | null) => (v === null ? null : JSON.parse(v))

export function decode(row: Row): DecisionRecord {
  return {
    ...row,
    kind: row.kind as DecisionRecord["kind"],
    chooser: row.chooser as Chooser,
    state: JSON.parse(row.state),
    options: JSON.parse(row.options),
    choice: parse(row.choice),
    proposal: parse(row.proposal),
    shadow: row.shadow === 1,
    agent_choice: parse(row.agent_choice),
    meta: JSON.parse(row.meta || "{}"),
    label: parse(row.label),
  }
}

export function get(id: string, file?: string) {
  const row = table(file).query("SELECT * FROM decisions WHERE id = ?").get(id) as Row | null
  return row ? decode(row) : undefined
}

/** `open`: what an outcome can still label. `own`: without records of past sessions, which come with their labels. */
export function list(filter: { type?: string; session?: string; labelled?: boolean; since?: number; open?: boolean; own?: boolean; newest?: number } = {}, file?: string) {
  const where: string[] = []
  const values: (string | number)[] = []
  if (filter.type) where.push("type = ?") && values.push(filter.type)
  if (filter.session) where.push("session = ?") && values.push(filter.session)
  if (filter.labelled) where.push("label IS NOT NULL")
  if (filter.since !== undefined) where.push("ts >= ?") && values.push(filter.since)
  if (filter.open) where.push("(label_value IS NULL OR label_source LIKE 'heuristic%' OR type IN ('task_tier', 'escalate'))")
  if (filter.own || filter.open) where.push("tag IS NOT 'chats'")
  const matching = `FROM decisions ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`
  const rows = table(file)
    .query(`SELECT * ${filter.newest ? `FROM decisions WHERE rowid IN (SELECT rowid ${matching} ORDER BY ts DESC, rowid DESC LIMIT ${filter.newest})` : matching} ORDER BY ts, rowid`)
    .iterate(...values) as IterableIterator<Row>
  return Array.from(rows, decode)
}

/** The latest record of a type in a session at or before `ts`. */
export function latest(session: string, type: string, before = Number.MAX_SAFE_INTEGER, file?: string) {
  const row = table(file)
    .query("SELECT * FROM decisions WHERE session = ? AND type = ? AND ts <= ? ORDER BY ts DESC LIMIT 1")
    .get(session, type, before) as Row | null
  return row ? decode(row) : undefined
}

/** Per type: records, labelled records, Jude-decided records, shadow checks. */
export function counts(file?: string, options: { own?: boolean } = {}) {
  return table(file)
    .query(
      `SELECT type, COUNT(*) AS records, SUM(label IS NOT NULL) AS labelled, SUM(chooser = 'jude') AS jude,
        SUM(shadow = 1 AND agent_choice IS NOT NULL) AS shadows FROM decisions ${options.own ? "WHERE tag IS NOT 'chats'" : ""} GROUP BY type ORDER BY type`,
    )
    .all() as { type: string; records: number; labelled: number; jude: number; shadows: number }[]
}

/**
 * Pool another home's call log into this one: calls, tool runs, outcomes and decision records (rows already here are
 * kept). A benchmark runs each task in its own JUDE_CODE_HOME; the improver learns from all of them at once.
 */
export function importLogs(source: string, file?: string) {
  const handle = table(file)
  handle.query("ATTACH DATABASE ? AS src").run(source)
  try {
    const has = (name: string) => Boolean(handle.query("SELECT 1 FROM src.sqlite_master WHERE type = 'table' AND name = ?").get(name))
    const copy = (name: string, columns: string) =>
      has(name) ? handle.query(`INSERT OR IGNORE INTO main.${name} (${columns}) SELECT ${columns} FROM src.${name}`).run().changes : 0
    const cols = (name: string) => (handle.query(`PRAGMA main.table_info(${name})`).all() as { name: string }[]).map((c) => c.name).filter((c) => c !== "id" || name !== "outcomes")
    return {
      calls: copy("calls", cols("calls").join(", ")),
      tool_events: copy("tool_events", cols("tool_events").join(", ")),
      outcomes: copy("outcomes", cols("outcomes").join(", ")),
      decisions: copy("decisions", cols("decisions").join(", ")),
    }
  } finally {
    handle.query("DETACH DATABASE src").run()
  }
}

/** Take out the records of past sessions that earlier versions copied into the call log (judecode learn --forget). */
export const forgetChats = (file?: string) => table(file).query("DELETE FROM decisions WHERE tag = 'chats'").run().changes
