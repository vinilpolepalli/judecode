import type { Database } from "bun:sqlite"
import fs from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import * as Store from "../decisions/store.ts"
import { LABEL_VERSION, type Run } from "./label.ts"
import { projectOf } from "./place.ts"
import * as Pulls from "./pulls.ts"
import { isTestFile, likeness, sameFile } from "./tests.ts"

/**
 * What only shows once every session is read.
 *
 * stop_now: a request that ended with the work done can still have been wrong. Its "yes" becomes "no" when a later
 * request had to change the same files again within a week, when the person's next message was a correction, or when its
 * pull request failed CI, was sent back by a reviewer, or changed again after the push that carried it. A merge, or
 * nothing further, leaves it a "yes".
 *
 * tests_to_run: after a change, the test files the agent ran next. The options are the project's own test files.
 */

const WEEK = 7 * 24 * 3600_000

/** `tests_to_run` is made anew every time, and no small model learns from it, so a look in the background leaves it out. */
export function settle(db: Database, file: string, options: { tests?: boolean } = {}) {
  stops(db, file)
  if (options.tests ?? true) tests(db, file)
}

interface StopMeta {
  readonly context: string
  readonly request: number
  readonly turn: "yes" | "no"
  readonly corrected?: true
  readonly files: string[]
}

function stops(db: Database, file: string) {
  const changes = new Map<string, { ts: number; transcript: string; session: string; request: number }[]>()
  for (const c of db.query("SELECT * FROM changes WHERE file != '' ORDER BY ts").all() as { ts: number; transcript: string; session: string; request: number; project: string; file: string }[]) {
    const key = `${c.project}|${c.file}`
    changes.set(key, [...(changes.get(key) ?? []), c])
  }
  const pulls = Pulls.read()
  for (const r of Store.list({ type: "stop_now" }, file)) {
    const meta = r.meta as unknown as StopMeta
    if (meta.turn === "no") continue
    const own = `${r.session!.split(":")[0]}:${meta.context}`
    const again = meta.files
      .flatMap((f) => changes.get(f) ?? [])
      .filter((c) => c.ts > r.ts && c.ts < r.ts + WEEK && !(c.transcript === own && c.request === meta.request))
      .sort((a, b) => a.ts - b.ts)[0]
    const pull = Pulls.verdict(pulls, meta.files, r.ts)
    const no = again ? "a later request changed the same files" : meta.corrected ? "the next message was a correction" : pull?.no
    const label = no ? "no" : "yes"
    const labelSource = no ?? pull?.yes ?? "nothing further changed"
    const more = { again: again && { hours: (again.ts - r.ts) / 3600_000, session: again.session === r.session }, pull: pull && (pull.no ?? pull.yes) }
    if (r.label === label && r.label_source === labelSource && Object.entries(more).every(([key, value]) => Bun.deepEquals(r.meta[key], value))) continue
    Store.update(r.id, { label, labelSource, meta: more }, file)
  }
}

// ---- tests_to_run ----

export const OPTIONS = 20

/** What is known about one test file when the choice is made. The model weighs these, and the simple rules are one each. */
export interface Signals {
  /** How much its name and folders say it belongs to what changed. */
  readonly named: number
  /** It was itself changed. */
  readonly changed: number
  /** The last test run here named it. */
  readonly last: number
  /** The last run that named it failed. */
  readonly failing: number
  /** Times it ran after one of these files changed, and times it ran at all, counted on a log scale. */
  readonly together: number
  readonly often: number
}

interface History {
  readonly seen: Set<string>
  readonly tests: Map<string, { runs: number; failing: boolean; after: Map<string, number> }>
  last: string[]
}

function tests(db: Database, file: string) {
  db.exec("DELETE FROM decisions WHERE type = 'tests_to_run'")
  const history = new Map<string, History>()
  const rows = db.query("SELECT transcript, session, run FROM runs ORDER BY ts, rowid").all() as { transcript: string; session: string; run: string }[]
  const parsed = rows.map((r) => ({ ...r, run: JSON.parse(r.run) as Run }))
  parsed.forEach(({ transcript, session, run }, i) => {
    if (!run.project) return
    const key = nameOf(run.project)
    const h: History = history.get(key) ?? { seen: new Set(), tests: new Map(), last: [] }
    history.set(key, h)
    const all = new Set([...filesIn(run.project), ...h.tests.keys(), ...run.changed.filter(isTestFile)])
    for (const f of run.seen) if (![...h.seen].some((x) => sameFile(x, f))) h.seen.add(f)
    // The disk knows every test file. Without it, those that ran or turned up in an output have to do.
    if (!filesIn(run.project).length) for (const f of h.seen) if (![...all].some((x) => sameFile(x, f))) all.add(f)
    const find = (named: string) => [...all].find((f) => f === named) ?? [...all].find((f) => sameFile(f, named))
    const ran = [...new Set(run.ran.map((f) => find(f) ?? f))]
    if (run.changed.length && ran.length && run.state.task !== undefined) {
      const signals = new Map([...all].map((f) => [f, signalsOf(f, run.changed, h)]))
      const options = [...signals].sort(([a, x], [b, y]) => prior(y) - prior(x) || (a < b ? -1 : 1)).slice(0, OPTIONS)
      const broke = broken(parsed.slice(i).filter((p) => p.transcript === transcript && p.run.project === run.project).map((p) => p.run), run.changed)
      Store.emit(
        {
          id: `chat_${createHash("sha256").update(`${session}|${run.call}|tests_to_run`).digest("hex").slice(0, 24)}`,
          type: "tests_to_run",
          session,
          ts: run.ts,
          step: run.step,
          callID: run.call,
          kind: "rank",
          state: { ...run.state, facts: { ...run.state.facts, changed: run.changed.slice(0, 6).join(" ") } },
          options: options.map(([f]) => f),
          choice: ran,
          chooser: "agent",
          label: ran.filter((f) => options.some(([o]) => o === f)),
          labelSource: "the test files the agent ran next",
          meta: {
            context: transcript.slice(transcript.indexOf(":") + 1),
            labels: LABEL_VERSION,
            changed: run.changed,
            ran,
            unknown: ran.filter((f) => !all.has(f)).length,
            candidates: all.size,
            wide: run.wide,
            check: run.check,
            seconds: run.seconds,
            broke: broke.map((f) => find(f) ?? f),
            signals: options.map(([, s]) => s),
            onDisk: filesIn(run.project).length > 0,
          },
          tag: "chats",
        },
        file,
      )
    }
    for (const f of ran.filter(isTestFile)) {
      const t = h.tests.get(f) ?? { runs: 0, failing: false, after: new Map() }
      t.runs++
      if (run.check) t.failing = run.check === "fail" && (run.failed.some((x) => sameFile(x, f)) || !run.failed.length)
      for (const c of run.changed) t.after.set(c, (t.after.get(c) ?? 0) + 1)
      h.tests.set(f, t)
    }
    if (ran.length) h.last = ran
  })
}

/** Test files that failed here and passed after a later change to the code: the change under test broke them, or had not mended them yet. */
function broken(runs: Run[], changed: string[]) {
  const [now, ...later] = runs
  if (!now || now.check !== "fail" || changed.every(isTestFile)) return []
  return now.failed.filter((f) => {
    const next = later.find((r) => r.check && (r.ran.some((x) => sameFile(x, f)) || (r.wide && r.check === "pass")))
    return next?.check === "pass" || (next && !next.failed.some((x) => sameFile(x, f)))
  })
}

function signalsOf(test: string, changed: string[], h: History): Signals {
  const t = h.tests.get(test)
  const code = changed.filter((c) => !isTestFile(c))
  return {
    named: Math.max(0, ...(code.length ? code : changed).map((c) => likeness(test, c))),
    changed: changed.some((c) => c === test) ? 1 : 0,
    last: h.last.includes(test) ? 1 : 0,
    failing: t?.failing ? 1 : 0,
    together: Math.log1p(Math.max(0, ...changed.map((c) => t?.after.get(c) ?? 0))),
    often: Math.log1p(t?.runs ?? 0),
  }
}

/** Which files are worth offering at all, before any model. */
const prior = (s: Signals) => 3 * s.changed + 3 * s.last + 2 * s.failing + 2 * Math.min(1, s.together) + 2 * s.named + 0.3 * s.often

/** Clones of one project share what is known about its tests. */
const nameOf = (project: string) => projectOf(project)?.names[0]?.toLowerCase() ?? project

const listed = new Map<string, string[]>()
function filesIn(project: string) {
  const had = listed.get(project)
  if (had) return had
  const r = fs.existsSync(path.join(project, ".git")) ? Bun.spawnSync(["git", "-C", project, "ls-files"], { stdout: "pipe", stderr: "ignore" }) : undefined
  const files = r?.exitCode === 0 ? r.stdout.toString().split("\n").filter(isTestFile) : []
  listed.set(project, files)
  return files
}
