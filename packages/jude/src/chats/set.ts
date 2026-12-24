import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import * as Store from "../decisions/store.ts"
import { TRIM_VERSION } from "../decisions/trim.ts"
import { root } from "../home.ts"
import type { Transcript } from "./events.ts"
import { LABEL_VERSION, type Labelled, type Totals } from "./label.ts"

/**
 * The labelled set made from this computer's own chats: <JUDE_CODE_HOME>/chats/decisions.db. It has the call log's
 * tables, so `judecode decisions import` can pool it, plus one row per transcript already read. It is a file of its own
 * so it can be thrown away and made again, and only this user can open its folder.
 */
export const dir = () => path.join(root(), "chats")
export const file = () => path.join(dir(), "decisions.db")

const SCHEMA = `
CREATE TABLE IF NOT EXISTS transcripts (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  session TEXT NOT NULL,
  stamp TEXT NOT NULL,
  first INTEGER,
  last INTEGER,
  skipped TEXT,
  totals TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS changes (transcript TEXT NOT NULL, session TEXT NOT NULL, ts INTEGER, request INTEGER, project TEXT, file TEXT);
CREATE TABLE IF NOT EXISTS runs (transcript TEXT NOT NULL, session TEXT NOT NULL, ts INTEGER, project TEXT, run TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS changes_transcript ON changes (transcript);
CREATE INDEX IF NOT EXISTS runs_transcript ON runs (transcript);
`

export function open() {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 })
  const db = Store.table(file())
  db.exec(SCHEMA)
  return db
}

const key = (t: Transcript) => `${t.source}:${t.id}`
const session = (t: Transcript) => `${t.source}:${t.root}`
/** A transcript is read again when it has grown, or when the trim or the labels have changed. */
const stamp = (t: Transcript, skip: string) => `${TRIM_VERSION}.${LABEL_VERSION}:${skip}:${t.stamp}`

export function pending(transcripts: Transcript[], skip = "") {
  const seen = new Map((open().query("SELECT id, stamp FROM transcripts").all() as { id: string; stamp: string }[]).map((r) => [r.id, r.stamp]))
  return transcripts.filter((t) => seen.get(key(t)) !== stamp(t, skip))
}

/** Write one transcript's decisions, all or nothing, in place of what an earlier run made of it. */
export function save(t: Transcript, labelled: Labelled, options: { skip?: string; skipped?: string } = {}) {
  const db = open()
  db.transaction(() => {
    db.query("DELETE FROM decisions WHERE session = ? AND json_extract(meta, '$.context') = ?").run(session(t), t.id)
    for (const f of options.skipped ? [] : labelled.found) {
      const id = `chat_${createHash("sha256").update(`${session(t)}|${f.key.startsWith("request:") ? t.id : ""}|${f.key}|${f.type}`).digest("hex").slice(0, 24)}`
      // A resumed or forked session starts with a copy of the one it came from: the first copy counts.
      if (Store.get(id, file())) continue
      const written = Store.emit(
        {
          id,
          type: f.type,
          session: session(t),
          ts: f.ts,
          step: f.step,
          callID: f.call,
          kind: "yesno",
          state: f.state,
          options: ["yes", "no"],
          choice: f.choice,
          chooser: "agent",
          label: f.label,
          labelSource: f.source,
          meta: { ...f.meta, context: t.id, labels: LABEL_VERSION },
          tag: "chats",
        },
        file(),
      )
      if (!written) throw new Error(`could not write to ${file()}`)
    }
    for (const table of ["changes", "runs"]) db.query(`DELETE FROM ${table} WHERE transcript = ?`).run(key(t))
    if (!options.skipped) {
      const change = db.query("INSERT INTO changes VALUES (?, ?, ?, ?, ?, ?)")
      for (const c of labelled.changes) change.run(key(t), session(t), c.ts, c.request, c.project, c.file)
      const run = db.query("INSERT INTO runs VALUES (?, ?, ?, ?, ?)")
      for (const r of labelled.runs) run.run(key(t), session(t), r.ts, r.project, JSON.stringify(r))
    }
    db.query("INSERT OR REPLACE INTO transcripts (id, source, session, stamp, first, last, skipped, totals) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      key(t),
      t.source,
      session(t),
      stamp(t, options.skip ?? ""),
      labelled.first,
      labelled.last,
      options.skipped ?? null,
      JSON.stringify(labelled.totals),
    )
  })()
}

const HOLDOUT = 0.2
const VALID = 0.1

/**
 * Hold out the newest sessions, whole: sessions are taken from the newest back until a fifth of the records is held
 * out, then until another tenth is for validation. An older session that was still going when the held-out ones began
 * keeps only what came before ("late" records are in no split), so nothing is trained on that is newer than the test.
 */
export function split() {
  const db = open()
  const sessions = db.query("SELECT session, MIN(ts) AS first, COUNT(*) AS n FROM decisions GROUP BY session ORDER BY first DESC, session").all() as { session: string; first: number; n: number }[]
  const total = sessions.reduce((sum, s) => sum + s.n, 0)
  const taken = { holdout: 0, valid: 0, train: 0 }
  let cut = Number.MAX_SAFE_INTEGER
  const parts = sessions.map((s) => {
    const part = taken.holdout < total * HOLDOUT ? "holdout" : taken.valid < total * VALID ? "valid" : "train"
    if (part === "holdout") cut = s.first
    taken[part] += s.n
    return { session: s.session, part }
  })
  // Most sessions stay where they are, so only what moves is written.
  const set = db.query("UPDATE decisions SET meta = json_set(meta, '$.split', ?1) WHERE session = ?2 AND (ts >= ?3) = ?4 AND json_extract(meta, '$.split') IS NOT ?1")
  db.transaction(() => {
    for (const { session, part } of parts) {
      set.run(part, session, cut, 0)
      set.run(part === "holdout" ? part : "late", session, cut, 1)
    }
  })()
  return cut
}

export interface Summary {
  readonly sources: { source: string; transcripts: number; sessions: number; skipped: number; first: number; last: number }[]
  readonly totals: Omit<Totals, "usage" | "dropped">
  readonly types: { type: string; records: number; yes: number; sessions: number; train: number; valid: number; holdout: number; late: number }[]
}

export function summary(): Summary {
  const db = open()
  const totals = { steps: 0, results: 0, long: 0, alreadyCut: 0, leftWhole: 0, leftOut: 0 }
  for (const row of db.query("SELECT totals FROM transcripts WHERE skipped IS NULL").all() as { totals: string }[]) {
    const t = JSON.parse(row.totals) as Totals
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += t[k]
  }
  const part = (name: string) => `SUM(json_extract(meta, '$.split') = '${name}') AS ${name}`
  return {
    sources: db
      .query("SELECT source, COUNT(*) AS transcripts, COUNT(DISTINCT session) AS sessions, SUM(skipped IS NOT NULL) AS skipped, MIN(NULLIF(first, 0)) AS first, MAX(last) AS last FROM transcripts GROUP BY source ORDER BY source")
      .all() as Summary["sources"],
    totals,
    types: db
      .query(
        `SELECT type, COUNT(*) AS records, SUM(label = '"yes"') AS yes, COUNT(DISTINCT session) AS sessions, ${["train", "valid", "holdout", "late"].map(part).join(", ")}
         FROM decisions GROUP BY type ORDER BY records DESC`,
      )
      .all() as Summary["types"],
  }
}
