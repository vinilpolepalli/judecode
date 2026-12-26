import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { db } from "../db.ts"
import { waiting } from "../chats/learn.ts"
import { ensure, packageDir, paths, selfCommand } from "../home.ts"
import { PRICES } from "../prices.ts"
import * as Dataset from "./dataset.ts"
import * as Gate from "./gate.ts"
import * as Heads from "./heads.ts"
import { join } from "./joiner.ts"
import * as Model from "./model.ts"
import { readProgress } from "./progress.ts"
import * as Policy from "./policy.ts"
import { needsServer, review } from "./router.ts"
import * as Store from "./store.ts"
import { SEED, spec } from "./types.ts"

/**
 * The background improver. One cycle: mine (join outcomes into decision records), build the per-type datasets, train
 * a challenger (a head per yes/no type in this process, and one LoRA under memory limits for the others), gate it per type against the champion and against "agent decides" with the
 * rule pre-registered before the holdout is scored, promote atomically, and review shadow checks (rollback).
 *
 * `judecode daemon start` runs this in the background: a launchd user agent on a Mac where launchd works, or a
 * supervised loop with a pid file elsewhere. The heads train in seconds, so they follow new sessions as they come, also
 * while the agent works: a low-priority process of its own (pass.ts) looks every few minutes. A cycle with the LoRA
 * takes the GPU for minutes, so that one waits until the computer is idle and on AC power. `judecode daemon cycle` runs
 * one whole cycle now.
 */

export interface CycleResult {
  readonly name?: string
  readonly skipped?: string
  readonly promoted?: boolean
  readonly types?: Record<string, Gate.TypeResult & { on: boolean }>
  readonly reasons?: string[]
  readonly seconds: number
}

export function lock(name: "cycle" | "pass" = "cycle") {
  const file = path.join(Policy.dir(), `${name}.lock`)
  ensure(Policy.dir())
  try {
    const held = Number(fs.readFileSync(file, "utf8"))
    if (Date.now() - fs.statSync(file).mtimeMs < 6 * 3600_000 && alive(held)) return undefined
    fs.rmSync(file)
  } catch {}
  try {
    fs.writeFileSync(file, String(process.pid), { flag: "wx" })
    return () => fs.rmSync(file, { force: true })
  } catch {
    return undefined
  }
}

function nextName() {
  const models = Policy.paths().models
  const n = fs.existsSync(models) ? Math.max(0, ...fs.readdirSync(models).map((d) => Number(d.match(/^decide-v(\d+)$/)?.[1] ?? 0))) : 0
  return `decide-v${n + 1}`
}

export interface Cycled extends CycleResult {
  readonly t: string
  readonly labelled?: Record<string, number>
  /** It trained only the heads. */
  readonly light?: boolean
}

/** The newest cycle that matches. */
export function lastCycle(matches: (cycle: Cycled) => boolean = () => true) {
  try {
    return fs.readFileSync(Policy.paths().cycles, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Cycled).findLast(matches)
  } catch {
    return undefined
  }
}

/**
 * A type is trained and tested again once it has a tenth more labelled records than at its last test. Testing after
 * every session would let a model that is no better pass by luck sooner or later.
 */
const MORE = 0.1
const MORE_AT_LEAST = 10

/** Per head type with a dataset's worth of records: how many more it needs before the next training. */
export function untilNext(labelled = labelledCounts()) {
  const tested = lastCycle((c) => Boolean(c.name))?.labelled ?? {}
  return Object.fromEntries(
    Object.entries(labelled).flatMap(([type, n]) => {
      const min = Policy.config().minRecords[type] ?? spec(type).minRecords
      if (!spec(type).head) return []
      const next = tested[type] !== undefined && tested[type] >= min ? tested[type] + Math.max(MORE_AT_LEAST, Math.ceil(tested[type] * MORE)) : min
      return [[type, Math.max(0, next - n)]]
    }),
  )
}

/** Kept of past cycles, next to the model in use. Only the newest keeps its records: they are copies of your sessions. */
const KEEP = 5

function prune() {
  const champion = Policy.read().champion
  const models = Policy.paths().models
  const inUse = new Set([champion?.heads, champion?.adapter].flatMap((file) => (file ? [path.basename(path.dirname(file))] : [])))
  const names = fs.readdirSync(models).filter((d) => /^decide-v\d+$/.test(d)).sort((a, b) => Number(b.slice(8)) - Number(a.slice(8)))
  names.forEach((name, i) => {
    if (i >= KEEP && !inUse.has(name)) fs.rmSync(path.join(models, name), { recursive: true, force: true })
    else if (i) for (const part of ["dataset", "scores"]) fs.rmSync(path.join(models, name, part), { recursive: true, force: true })
  })
}

const rowOf = (e: Dataset.Example): Heads.Row[] => (e.state ? [{ id: e.id, group: e.group, state: e.state, yes: e.targets[0] === "yes" }] : [])

/** Add the heads' probabilities to a score file, in the form decide.py writes. Only the types the model has. */
function scoreHeads(model: Heads.Model, examples: Dataset.Example[], out: string) {
  const rows = examples.flatMap((e) => {
    const head = model.types[e.type]
    if (!head || !e.state) return []
    const p = Heads.answer(e.type, head, e.state)
    return [JSON.stringify({ id: e.id, probs: e.answers.map((a) => (a === "yes" ? p : 1 - p)) })]
  })
  if (rows.length) fs.appendFileSync(out, rows.join("\n") + "\n")
}

/** List prices of the frontier and cheap tiers the model_tier records used. */
function tierPrices() {
  const record = Store.list({ type: "model_tier" }).at(-1)
  const meta = (record?.meta ?? {}) as { frontier?: string; cheap?: string }
  const price = (m?: string) => (m && PRICES[m] ? PRICES[m]!.input : undefined)
  return { cheap: price(meta.cheap), frontier: price(meta.frontier) }
}

/** How far back a light cycle looks for sessions whose outcome shows only now. */
const RECENT_MS = 14 * 24 * 3600_000
/** A light cycle learns from this many of the latest records per type, so a long history costs no more than this. */
const NEWEST = 10_000

/** `light` trains only the heads, once there is enough that is new: seconds of one core, no GPU and no server. */
export async function cycle(options: { force?: boolean; light?: boolean; settleMs?: number; iters?: number; log?: (line: string) => void } = {}): Promise<CycleResult> {
  const say = options.log ?? (() => {})
  const started = Date.now()
  const done = (r: Omit<CycleResult, "seconds">): CycleResult => {
    const result = { ...r, seconds: Math.round((Date.now() - started) / 1000) }
    // A light cycle looks every few minutes; only those that trained are worth a line.
    if (!options.light || r.name) fs.appendFileSync(Policy.paths().cycles, JSON.stringify({ t: new Date().toISOString(), ...(options.light ? { light: true } : {}), ...result, labelled: labelledCounts() }) + "\n")
    return result
  }
  const release = lock()
  if (!release) return { skipped: "another cycle holds the lock", seconds: 0 }
  try {
    // 1. mine
    const joined = join({ settleMs: options.settleMs, since: options.light ? Date.now() - RECENT_MS : undefined })
    say(`mine: ${joined.labelled} records labelled from outcomes (${joined.checked} checked)`)
    // Rollback review runs every cycle, whether or not a challenger trains.
    for (const [type, t] of Object.entries(Policy.read().types)) if (t.enabled) review(type)

    const now = labelledCounts()
    if (!options.force) {
      const before = lastCycle((c) => !c.light)?.labelled
      if (options.light ? !Object.values(untilNext(now)).some((n) => n === 0) : before && JSON.stringify(before) === JSON.stringify(now))
        return done({ skipped: options.light ? "not enough new labelled records yet" : "no new labelled records since the last cycle" })
    }

    // 2. datasets
    const name = nextName()
    const dir = ensure(path.join(Policy.paths().models, name))
    const built = Dataset.build(path.join(dir, "dataset"), { newest: options.light ? NEWEST : undefined })
    const enough = Object.entries(built.types).filter(([, t]) => t.eligible).map(([type]) => type)
    const heads = enough.filter((t) => spec(t).head)
    // The LoRA takes minutes of GPU time: only when a type it serves can change what the agent does.
    const others = options.light ? [] : enough.filter((t) => !spec(t).head)
    const adapted = others.some((t) => !SEED[t] || SEED[t]!.lever) ? others : []
    const eligible = [...heads, ...adapted]
    say(`dataset: ${Object.entries(built.types).map(([t, s]) => `${t} ${s.labelled}/${s.min}${s.eligible ? "" : " (not enough)"}`).join(", ")}`)
    if (!eligible.length) {
      fs.rmSync(dir, { recursive: true, force: true })
      return done({ skipped: "no type has enough labelled records yet" })
    }
    // 3. the rule, before anything reads the holdout
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "dataset", "sealed", "MANIFEST.json"), "utf8"))
    Gate.preregister(dir, manifest)

    const policy = Policy.read()
    const serving = adapted.length ? await Model.health() : undefined
    if (serving) await Model.stopServer()
    const log = path.join(dir, "cycle.log")
    try {
      // 4. train the challenger
      const adapter = path.join(dir, "adapter")
      const headFile = path.join(dir, "heads.json")
      const model: Heads.Model = {
        format: 1,
        created: new Date().toISOString(),
        types: Object.fromEntries(heads.map((t) => [t, Heads.train(t, Gate.readExamples(path.join(dir, "dataset", "heads", `${t}.jsonl`)).flatMap(rowOf))])),
      }
      const championHeads = Heads.read(policy.champion?.heads)
      // A type that is not trained this time keeps the head it has.
      Heads.write(headFile, { ...model, types: { ...championHeads?.types, ...model.types } })
      for (const [t, h] of Object.entries(model.types))
        say(`train: ${t} reads ${h.inputs === "rule" ? "nothing (a fixed rule)" : h.inputs} (${h.n} records, ${h.groups} sessions or tasks; ${Object.entries(h.tried).map(([i, r]) => `${i} ${r.loss.toFixed(3)}`).join(", ")})`)
      if (adapted.length) {
        say(`train: ${name} on ${built.trainExamples} examples (${adapted.join(", ")})`)
        Model.train({ data: path.join(dir, "dataset", "data"), adapter, iters: options.iters ?? Policy.config().iters, log })
      }

      // 5. score validation and the sealed holdout, challenger and champion
      const scores = ensure(path.join(dir, "scores"))
      const sealed = path.join(dir, "dataset", "sealed", "holdout.jsonl")
      if (createHash("sha256").update(fs.readFileSync(sealed)).digest("hex") !== manifest.sha256) throw new Error("the sealed holdout does not match its manifest")
      const jobs = (who: string) => [
        ...adapted.map((t) => ({ cases: path.join(dir, "dataset", "valid", `${t}.jsonl`), out: path.join(scores, `${who}-valid-${t}.jsonl`) })),
        { cases: path.join(dir, "dataset", "sealed", "holdout.jsonl"), out: path.join(scores, `${who}-holdout.jsonl`), manifest: path.join(dir, "dataset", "sealed", "MANIFEST.json") },
      ]
      say("score: challenger on validation and the sealed holdout")
      if (adapted.length) Model.score({ jobs: jobs("challenger"), adapter, log })
      const hasAdapter = Boolean(policy.champion && fs.existsSync(path.join(policy.champion.adapter, "adapters.safetensors")))
      const champion = policy.champion && (hasAdapter || championHeads) ? policy.champion : undefined
      if (champion) {
        say(`score: champion ${champion.name} on the same records`)
        if (hasAdapter && adapted.length) Model.score({ jobs: jobs("champion"), adapter: champion.adapter, log })
      }

      // 6. gate per type
      const holdout = Gate.readExamples(sealed)
      for (const [who, m] of [["challenger", model], ["champion", championHeads]] as const) {
        if (!m) continue
        for (const t of heads) scoreHeads(m, Gate.readExamples(path.join(dir, "dataset", "valid", `${t}.jsonl`)), path.join(scores, `${who}-valid-${t}.jsonl`))
        scoreHeads(m, holdout, path.join(scores, `${who}-holdout.jsonl`))
      }
      const prices = tierPrices()
      const results = (who: string) => {
        const out = Object.fromEntries(
          eligible.map((type) => {
            const cal = Gate.calibrate(type, Gate.readExamples(path.join(dir, "dataset", "valid", `${type}.jsonl`)), Gate.readScores(path.join(scores, `${who}-valid-${type}.jsonl`)))
            const r = Gate.evaluate(type, holdout.filter((e) => e.type === type), Gate.readScores(path.join(scores, `${who}-holdout.jsonl`)), cal, prices)
            return [type, { ...r, calibration: cal }]
          }),
        ) as Record<string, Gate.TypeResult & { calibration: Gate.Calibration; replay?: unknown }>
        if (eligible.includes("task_tier")) Object.assign(out, tierGate(who, out))
        return out
      }
      // task_tier and escalate: replay the routed policy on measured, cache-aware outcomes (Gate.TIER_RULE).
      const tierGate = (who: string, generic: Record<string, Gate.TypeResult & { calibration: Gate.Calibration }>) => {
        const valid = (t: string) => Gate.readExamples(path.join(dir, "dataset", "valid", `${t}.jsonl`))
        const validScores = (t: string) => Gate.readScores(path.join(scores, `${who}-valid-${t}.jsonl`))
        const holdScores = Gate.readScores(path.join(scores, `${who}-holdout.jsonl`))
        const esc = eligible.includes("escalate")
        const validTasks = Gate.tierTasks(valid("task_tier"), validScores("task_tier"), esc ? valid("escalate") : [], esc ? validScores("escalate") : [])
        const holdTasks = Gate.tierTasks(holdout.filter((e) => e.type === "task_tier"), holdScores, holdout.filter((e) => e.type === "escalate"), holdScores)
        const escCal = esc ? generic.escalate?.calibration : undefined
        const tierCal = Gate.calibrateTier(valid("task_tier"), validScores("task_tier"), validTasks, escCal)
        const rTier = Gate.replay(holdTasks, { tier: tierCal })
        const rFull = escCal ? Gate.replay(holdTasks, { tier: tierCal, esc: escCal }) : undefined
        const rEsc = escCal ? Gate.replay(holdTasks, { esc: escCal }) : undefined
        const escOn = Boolean((rFull?.pass && rFull.resolved >= rTier.resolved && rFull.escalated > 0) || (rEsc?.pass && rEsc.escalated > 0))
        const tierOn = rTier.pass || Boolean(rFull?.pass && escOn)
        const as = (r: Gate.Replay, cal: Gate.Calibration, pass: boolean, reasons: string[], covered: number) => ({
          n: r.n,
          covered,
          coverage: r.n ? covered / r.n : 0,
          accuracy: r.resolved,
          wilsonLow: r.dResolved.low,
          agentAccuracy: r.baseResolved,
          expectedRight: r.resolved,
          pass,
          reasons,
          calibration: cal,
          replay: { tier: rTier, full: rFull, escalateOnly: rEsc },
        })
        const shown = tierOn && !rTier.pass && rFull ? rFull : rTier
        const out: Record<string, Gate.TypeResult & { calibration: Gate.Calibration; replay?: unknown }> = {
          task_tier: as(shown, tierCal, tierOn, tierOn ? [] : rTier.reasons.map((x) => `alone: ${x}`).concat(rFull ? rFull.reasons.map((x) => `with escalate: ${x}`) : []), shown.moved),
        }
        if (escCal && rFull) {
          const r = rFull.pass ? rFull : rEsc!
          out.escalate = as(r, escCal, escOn, escOn ? [] : [...rFull.reasons.map((x) => `with task_tier: ${x}`), ...(rFull.pass && rFull.resolved < rTier.resolved ? ["resolves fewer than task_tier alone"] : []), ...(rFull.escalated === 0 ? ["no escalation on the holdout"] : [])], r.escalated)
        }
        return out
      }
      const challenger = results("challenger")
      const championResults = champion ? results("champion") : undefined
      const on = Object.entries(policy.types).filter(([type, t]) => t.enabled && (!options.light || eligible.includes(type))).map(([type]) => type)
      const comparison = Gate.compare(challenger, championResults, on)

      // 7. promote atomically: one policy write switches the champion and every type's thresholds together
      const next = Policy.read()
      const winner = comparison.promote ? challenger : championResults
      if (comparison.promote) next.champion = { name, adapter: adapted.length ? adapter : (policy.champion?.adapter ?? ""), base: adapted.length ? Policy.config().base : (policy.champion?.base ?? Policy.config().base), created: new Date().toISOString(), heads: headFile }
      if (winner)
        for (const [type, r] of Object.entries(winner)) {
          const was = next.types[type]
          // A seed type with no lever in the loop yet (next_tool, the rank types) can pass its gate but stays OFF:
          // ON would change nothing. Types from elsewhere are routed by whoever emits them, so they can switch on.
          const lever = SEED[type] ? Boolean(SEED[type]!.lever) : true
          const enabled = r.pass && lever && (!was?.reason?.startsWith("rolled back") || comparison.promote)
          next.types[type] = {
            enabled,
            threshold: r.calibration.threshold,
            temperature: r.calibration.temperature,
            gate: { model: comparison.promote ? name : champion?.name, ...strip(r) },
            since: enabled && !was?.enabled ? new Date().toISOString() : was?.since,
            reason: enabled ? undefined : r.pass ? (lever ? was?.reason : "gate passed; no lever in the loop yet") : `gate: ${r.reasons.join("; ")}`,
            notice: enabled && !was?.enabled && spec(type).notice && Policy.acts(type) ? "pending" : was?.notice,
            message: spec(type).notice ?? `Jude now decides ${type.replace(/_/g, " ")}.`,
          }
          if (enabled !== Boolean(was?.enabled)) Policy.event(enabled ? "on" : "off", { type, model: next.champion?.name, gate: strip(r) })
        }
      // Every type keeps its latest gate result, promoted or not, so `judecode status` shows why a type is OFF.
      for (const [type, r] of Object.entries(challenger))
        if (!next.types[type]?.enabled)
          next.types[type] = { ...(next.types[type] ?? { enabled: false, threshold: 1.01, temperature: 1 }), gate: { model: name, ...strip(r) }, reason: r.pass ? (next.types[type]?.reason ?? "gate passed; champion kept") : `gate: ${r.reasons.join("; ")}` }
      Policy.write(next)
      const gate = { name, eligible, inputs: Object.fromEntries(Object.entries(model.types).map(([t, h]) => [t, { inputs: h.inputs, tried: h.tried }])), promoted: comparison.promote, reasons: comparison.reasons, challenger: mapStrip(challenger), champion: championResults ? mapStrip(championResults) : undefined, data: built.types, prices }
      fs.writeFileSync(path.join(dir, "gate.json"), JSON.stringify(gate, null, 2) + "\n")
      fs.writeFileSync(path.join(dir, "REPORT.md"), report(name, gate, Policy.read()))
      say(`gate: ${comparison.promote ? `PROMOTED ${name}` : `kept ${champion?.name ?? "no model"}: ${comparison.reasons.join("; ")}`}`)
      const types = Object.fromEntries(Object.entries(challenger).map(([t, r]) => [t, { ...strip(r), on: Boolean(Policy.read().types[t]?.enabled) } as Gate.TypeResult & { on: boolean }]))
      if (!comparison.promote) fs.rmSync(path.join(adapter, "data"), { recursive: true, force: true })
      prune()
      return done({ name, promoted: comparison.promote, types, reasons: comparison.reasons })
    } finally {
      // 8. serve again if anything is ON (or it was serving before)
      if (serving || (!options.light && needsServer())) await Model.startServer().catch((e) => say(`server: ${e}`))
    }
  } finally {
    release()
  }
}

const strip = (r: Gate.TypeResult & { calibration?: Gate.Calibration }) => ({ ...r })
const mapStrip = (m: Record<string, Gate.TypeResult>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, strip(v)]))

function labelledCounts() {
  return Object.fromEntries(Dataset.counts().map((c) => [c.type, c.labelled]))
}

function report(name: string, gate: Record<string, any>, policy: Policy.Policy) {
  const f = (x: number | null | undefined, d = 3) => (x === null || x === undefined ? "n/a" : x.toFixed(d))
  const row = (who: string, type: string, r: any) =>
    r ? `| ${type} | ${who} | ${r.n} | ${r.covered} | ${f(r.coverage, 2)} | ${f(r.accuracy)} | ${f(r.wilsonLow)} | ${f(r.agentAccuracy)} | ${f(r.calibration?.threshold)} | ${f(r.calibration?.temperature, 2)} | ${f(r.calibration?.ece)} | ${r.pass ? "pass" : r.reasons.join("; ")} |` : ""
  return [
    `# ${name}`,
    "",
    `Gated ${new Date().toISOString()}. ${gate.promoted ? "**Promoted.**" : `**Not promoted:** ${gate.reasons.join("; ")}`}`,
    "",
    "## Pre-registered rule (preregistration.json, written before the holdout was scored)",
    "",
    ...Gate.RULE.map((r) => `- ${r}`),
    ...Gate.TIER_RULE.map((r) => `- ${r}`),
    "",
    "## Results (sealed holdout)",
    "",
    "| type | model | n | covered | coverage | accuracy | Wilson low | agent acc. (covered) | threshold | temp. | val. ECE | gate |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...Object.keys(gate.challenger).flatMap((t) => [row("challenger", t, gate.challenger[t]), gate.champion ? row("champion", t, gate.champion[t]) : ""]).filter(Boolean),
    "",
    "## Data",
    "",
    "| type | labelled | needed | train | valid | holdout |",
    "| --- | --- | --- | --- | --- | --- |",
    ...Object.entries(gate.data as Record<string, any>).map(([t, d]) => `| ${t} | ${d.labelled} | ${d.min} | ${d.train} | ${d.valid} | ${d.holdout} |`),
    "",
    `After this cycle: ${Object.entries(policy.types).map(([t, p]) => `${t} ${p.enabled ? "ON" : "OFF"}`).join(", ") || "no types"}.`,
    "",
  ].join("\n")
}

// ---- conditions for a cycle with the LoRA: idle, on AC power, not under load ----

export function onAC() {
  if (process.platform !== "darwin") return true
  const r = Bun.spawnSync(["pmset", "-g", "batt"], { stdout: "pipe", stderr: "ignore" })
  const out = r.stdout.toString()
  return !out || out.includes("AC Power")
}

/** Seconds since the last keyboard or mouse input (macOS). A headless Mac reports the time since boot. */
export function idleSeconds() {
  if (process.platform !== "darwin") return Number.POSITIVE_INFINITY
  const r = Bun.spawnSync(["ioreg", "-c", "IOHIDSystem", "-d", "4"], { stdout: "pipe", stderr: "ignore" })
  const m = r.stdout.toString().match(/"HIDIdleTime"\s*=\s*(\d+)/)
  return m ? Number(m[1]) / 1e9 : Number.POSITIVE_INFINITY
}

/** Minutes since Jude Code last logged a model call (an agent at work counts as "not idle"). */
export function quietMinutes(file?: string) {
  try {
    const row = db(file).query("SELECT MAX(ts) AS ts FROM calls WHERE kind != 'probe'").get() as { ts: number | null }
    return row.ts ? (Date.now() - row.ts) / 60_000 : Number.POSITIVE_INFINITY
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

export function conditions() {
  const load = os.loadavg()[0]! / os.cpus().length
  const idle = idleSeconds()
  const quiet = quietMinutes()
  const ac = onAC()
  // Thresholds: 5 idle minutes, 5 minutes since the last agent call, load per core under 0.6 (JUDE_DAEMON_* override;
  // a shared build machine that is never this quiet raises JUDE_DAEMON_MAX_LOAD).
  const maxLoad = Number(process.env.JUDE_DAEMON_MAX_LOAD ?? 0.6)
  const quietFor = Number(process.env.JUDE_DAEMON_QUIET_MIN ?? 5)
  const ok = ac && idle >= 300 && quiet >= quietFor && load < maxLoad
  return { ok, ac, idleSeconds: Math.round(Math.min(idle, 1e9)), quietMinutes: Math.round(Math.min(quiet, 1e9)), load: Number(load.toFixed(2)), maxLoad }
}

// ---- start / stop / status ----

export const LABEL = "com.judecode.daemon"
const plistPath = () => path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`)

function launcher() {
  const bin = path.join(packageDir, "..", "..", "bin", "judecode")
  return fs.existsSync(bin) ? [bin] : selfCommand()
}

export function plist(command = launcher(), home = process.env.JUDE_CODE_HOME ?? path.join(os.homedir(), ".jude-code")) {
  const args = [...command, "daemon", "run"].map((a) => `    <string>${a}</string>`).join("\n")
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>JUDE_CODE_HOME</key><string>${home}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>${path.join(home, "decisions", "daemon.log")}</string>
  <key>StandardErrorPath</key><string>${path.join(home, "decisions", "daemon.log")}</string>
</dict>
</plist>
`
}

/** launchd where it works (a real user's Mac), else a supervised loop. JUDE_DAEMON_MODE=loop|launchd forces one. */
export function mode(): "launchd" | "loop" {
  const forced = process.env.JUDE_DAEMON_MODE
  if (forced === "loop" || forced === "launchd") return forced
  if (process.platform !== "darwin") return "loop"
  const uid = process.getuid?.() ?? 0
  const r = Bun.spawnSync(["launchctl", "print", `gui/${uid}`], { stdout: "ignore", stderr: "ignore" })
  return r.exitCode === 0 ? "launchd" : "loop"
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function loopPid() {
  try {
    const pid = Number(fs.readFileSync(Policy.paths().pid, "utf8"))
    return pid && alive(pid) ? pid : undefined
  } catch {
    return undefined
  }
}

export async function start() {
  ensure(Policy.dir())
  const m = mode()
  if (m === "launchd") {
    fs.mkdirSync(path.dirname(plistPath()), { recursive: true })
    fs.writeFileSync(plistPath(), plist())
    const uid = process.getuid?.() ?? 0
    Bun.spawnSync(["launchctl", "bootout", `gui/${uid}/${LABEL}`], { stdout: "ignore", stderr: "ignore" })
    // bootout returns before launchd has let go of an agent that was running, and bootstrap fails until then.
    const held = () => Bun.spawnSync(["launchctl", "print", `gui/${uid}/${LABEL}`], { stdout: "ignore", stderr: "ignore" }).exitCode === 0
    for (const until = Date.now() + 20_000; held() && Date.now() < until; ) await Bun.sleep(50)
    const r = Bun.spawnSync(["launchctl", "bootstrap", `gui/${uid}`, plistPath()], { stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr.toString().trim()}`)
    return { mode: m, plist: plistPath() }
  }
  const existing = loopPid()
  if (existing) return { mode: m, pid: existing, already: true }
  const out = fs.openSync(Policy.paths().log, "a")
  const child = Bun.spawn(lowPriority([...launcher(), "daemon", "run"]), { stdout: out, stderr: out, stdin: "ignore", env: { ...process.env, JUDE_DAEMON_CHILD: "1" } })
  child.unref()
  fs.closeSync(out)
  fs.writeFileSync(Policy.paths().pid, String(child.pid))
  return { mode: m, pid: child.pid }
}

export async function stop() {
  const m = mode()
  let stopped: unknown
  if (m === "launchd" && fs.existsSync(plistPath())) {
    const uid = process.getuid?.() ?? 0
    Bun.spawnSync(["launchctl", "bootout", `gui/${uid}/${LABEL}`], { stdout: "ignore", stderr: "ignore" })
    fs.rmSync(plistPath(), { force: true })
    stopped = "launchd agent removed"
  }
  // First the loop, which would start another pass, then a pass that setup left running.
  for (const [name, pid] of [["loop", loopPid()], ["pass", passing()]] as const) {
    if (!pid) continue
    process.kill(pid, "SIGTERM")
    for (let i = 0; i < 40 && alive(pid); i++) await Bun.sleep(250)
    stopped = `${name} pid ${pid}`
  }
  fs.rmSync(Policy.paths().pid, { force: true })
  const server = await Model.stopServer()
  return { mode: m, stopped, server }
}

export const running = (m = mode()) => (m === "launchd" ? fs.existsSync(plistPath()) : Boolean(loopPid()))

export async function status() {
  const m = mode()
  const loaded = running(m)
  const server = await Model.health()
  let last: Record<string, unknown> | undefined
  try {
    last = JSON.parse(fs.readFileSync(Policy.paths().cycles, "utf8").trim().split("\n").at(-1)!)
  } catch {}
  return { mode: m, running: loaded, pid: loopPid(), improver: Policy.improverOn(), server: server ?? null, conditions: conditions(), last }
}

/** The pid of a running pass, which writes its progress down. */
function passing() {
  const pid = readProgress()?.pid
  return pid && pid !== process.pid && alive(pid) ? pid : undefined
}

/** The same command where it can't get in the way: on a Mac the efficiency cores and slow disk access, elsewhere nice. */
export function lowPriority(command: string[]) {
  if (process.platform === "darwin" && fs.existsSync("/usr/sbin/taskpolicy")) return ["/usr/sbin/taskpolicy", "-b", ...command]
  return process.platform === "win32" ? command : ["nice", "-n", "19", ...command]
}

/** Whether a type outside this process's heads could train now: only those need the GPU, and an idle computer. */
function heavyWork() {
  return Dataset.counts().some((c) => !spec(c.type).head && (!SEED[c.type] || SEED[c.type]!.lever) && c.labelled >= (Policy.config().minRecords[c.type] ?? spec(c.type).minRecords))
}

/** When the call log or a session file last changed. */
function lastChange() {
  const log = paths().db
  const files = [log, `${log}-wal`, ...(Policy.learningOn() ? waiting().map((t) => t.path) : [])]
  return Math.max(0, ...files.map((file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0))
}

const HEAVY_EVERY_MS = 30 * 60_000
/** A pass is followed by at least this many times the processor time it took, however much there is to learn. */
const REST = 20
/** The last thing a change can lead to: whether an edit was kept is read this long after it was made. */
const SETTLED_MS = 15 * 60_000

/**
 * The daemon's loop: keep the decision server up while any type needs it, look for something new to learn from every
 * few minutes, and train the LoRA when conditions allow.
 */
export async function runLoop(options: { intervalS?: number; once?: boolean } = {}) {
  const interval = (options.intervalS ?? Number(process.env.JUDE_DAEMON_INTERVAL_S ?? 120)) * 1000
  let child: Bun.Subprocess | undefined
  let stopping = false
  const quit = async () => {
    stopping = true
    child?.kill("SIGTERM")
    await Model.stopServer().catch(() => undefined)
    fs.rmSync(Policy.paths().pid, { force: true })
    process.exit(0)
  }
  process.on("SIGTERM", quit)
  process.on("SIGINT", quit)
  let said = ""
  const line = (text: string) => {
    if (text !== said) console.log(`${new Date().toISOString()} ${text}`)
    said = text
  }
  let looked = 0
  let checked = 0
  let heavy = false
  while (!stopping) {
    let took = 0
    try {
      if (needsServer() && !(await Model.health())) await Model.startServer().then(() => line("decision server started"))
      if (!Policy.improverOn()) line("improver off (judecode config improver on)")
      else {
        const started = Date.now()
        if (looked < lastChange() + SETTLED_MS + interval) {
          child = Bun.spawn(lowPriority([...launcher(), "daemon", "pass"]), { stdin: "ignore", stdout: "inherit", stderr: "inherit" })
          await child.exited
          took = Number(child.resourceUsage()?.cpuTime.total ?? 0) / 1000
          child = undefined
          looked = started
        }
        if (Date.now() - checked >= HEAVY_EVERY_MS) {
          checked = Date.now()
          heavy = heavyWork()
        }
        if (heavy) {
          const c = conditions()
          if (!c.ok && process.env.JUDE_DAEMON_IGNORE_CONDITIONS !== "1") line("training on the GPU waits until this computer is idle and on AC power")
          else {
            heavy = false
            const r = await cycle({ log: line })
            line(`cycle: ${r.skipped ?? (r.promoted ? `promoted ${r.name}` : `kept champion (${r.reasons?.join("; ")})`)} in ${r.seconds}s`)
          }
        }
      }
    } catch (error) {
      line(`cycle failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (options.once) break
    await Bun.sleep(Math.max(interval, took * REST))
  }
}
