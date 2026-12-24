import fs from "node:fs"
import path from "node:path"
import { db } from "../db.ts"
import * as Learned from "../chats/set.ts"
import { price } from "../prices.ts"
import * as Dataset from "./dataset.ts"
import { lastCycle, running, untilNext } from "./daemon.ts"
import * as Model from "./model.ts"
import * as Policy from "./policy.ts"
import { SEED, spec } from "./types.ts"

/**
 * `judecode status`: each decision type's records, labels, ON/OFF state, gate numbers, and what Jude-decided steps
 * measurably cost. Savings are shown as measured on the calls Jude routed: their logged cost, and the same logged
 * tokens priced at the frontier model's list price (an estimate of what those steps would have cost, labelled as such).
 */

export function savings(file?: string) {
  const rows = db(file)
    .query(
      `SELECT d.meta, c.tokens_in, c.tokens_out, c.tokens_cache_read, c.cost_usd, c.latency_ms FROM decisions d JOIN calls c ON c.id = d.call_id
       WHERE d.type = 'model_tier' AND d.chooser = 'jude'`,
    )
    .all() as { meta: string; tokens_in: number | null; tokens_out: number | null; tokens_cache_read: number | null; cost_usd: number | null; latency_ms: number | null }[]
  let actual = 0
  let atFrontier = 0
  for (const r of rows) {
    const meta = JSON.parse(r.meta) as { frontier?: string }
    actual += r.cost_usd ?? 0
    const read = r.tokens_cache_read ?? 0
    // Cache reads at the frontier's own cache-read price, as the frontier would have read them.
    atFrontier += price(meta.frontier, (r.tokens_in ?? 0) - read, r.tokens_out ?? 0, read) ?? 0
  }
  return { steps: rows.length, actualUsd: actual, frontierPriceUsd: atFrontier }
}

/** The newest cycle's gate results per type, for types the policy has no numbers for (older cycles). */
function lastGates() {
  const dir = Policy.paths().models
  if (!fs.existsSync(dir)) return {}
  const newest = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, "gate.json"))).sort((a, b) => Number(b.split("-v")[1]) - Number(a.split("-v")[1]))[0]
  if (!newest) return {}
  const gate = JSON.parse(fs.readFileSync(path.join(dir, newest, "gate.json"), "utf8")) as { challenger: Record<string, Record<string, unknown> & { reasons: string[] }> }
  return Object.fromEntries(Object.entries(gate.challenger).map(([t, r]) => [t, { ...r, model: newest }]))
}

const count = (n: number, what: string) => `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : "s"}`

function ago(t: string) {
  const minutes = Math.round((Date.now() - Date.parse(t)) / 60_000)
  return minutes < 1 ? "just now" : minutes < 90 ? `${count(minutes, "minute")} ago` : minutes < 36 * 60 ? `${count(Math.round(minutes / 60), "hour")} ago` : `${count(Math.round(minutes / 1440), "day")} ago`
}

/** When the small models last trained and on how much, and what the next training waits for. */
function training() {
  const last = lastCycle((c) => Boolean(c.name))
  const next = Object.entries(untilNext()).filter(([type]) => spec(type).lever)
  const learned = fs.existsSync(Learned.file()) ? Learned.summary() : undefined
  const on = Policy.improverOn()
  return [
    last
      ? `Last trained ${ago(last.t)} (${new Date(last.t).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}), in ${last.seconds} s, on ${count(Object.keys(last.types ?? {}).reduce((sum, type) => sum + (last.labelled?.[type] ?? 0), 0), "labelled decision")}: ${Object.entries(last.types ?? {}).map(([type, t]) => `${type} ${(last.labelled?.[type] ?? 0).toLocaleString("en-US")} (${t.on ? (Policy.acts(type) ? "on" : "passed") : "off"})`).join(", ")}`
      : "Not trained yet",
    !on
      ? "Training is off (judecode config improver on)"
      : !running()
        ? "Training is not running (judecode daemon start)"
        : next.some(([, n]) => n === 0)
          ? "Training goes on in the background; the next one is due"
          : next.length
          ? `Training goes on in the background; next after ${next.map(([type, n]) => `${n.toLocaleString("en-US")} more ${type}`).join(" or ")}`
          : "Training goes on in the background, once there is something to learn from",
    ...(learned?.sources.length ? [`Past sessions read: ${learned.sources.map((s) => `${s.sessions.toLocaleString("en-US")} from ${s.source}`).join(", ")}; new ones are ${Policy.learningOn() ? "read as they come" : "not read (judecode config learn on)"}`] : []),
  ]
}

export async function render(file?: string) {
  const policy = Policy.read()
  const fallback = lastGates() as Record<string, Record<string, unknown> & { reasons: string[] }>
  const counts = new Map(Dataset.counts(file).map((c) => [c.type, c]))
  const types = [...new Set([...Object.keys(SEED), ...counts.keys(), ...Object.keys(policy.types)])]
  const server = await Model.health()
  const f = (x: unknown, d = 2) => (typeof x === "number" ? x.toFixed(d) : "-")
  const lines = [
    `Jude Code decisions: ${Policy.decisionsOn() ? "on" : "OFF (agent decides everything)"}; improver ${Policy.improverOn() ? "on" : "off"}; champion ${policy.champion?.name ?? "none"}; decision server ${server ? `up (pid ${server.pid})` : "not running"}`,
    ...training(),
    "",
    `${"type".padEnd(16)} ${"records".padStart(7)} ${"labels".padStart(6)} ${"jude".padStart(5)} ${"state".padEnd(5)} ${"thresh".padStart(6)} ${"cover".padStart(5)} ${"acc".padStart(5)} ${"low".padStart(5)} ${"agent".padStart(5)}  lever / why`,
  ]
  for (const type of types) {
    const c = counts.get(type)
    const p = policy.types[type]
    const g = (p?.gate ?? fallback[type] ?? {}) as Record<string, number | null | string[]>
    const s = spec(type)
    const min = Policy.config().minRecords[type] ?? s.minRecords
    const why = p?.enabled
      ? Policy.acts(type)
        ? (s.lever ?? "on (no lever in the loop yet)")
        : "passed, and changes nothing: long output is sent whole (judecode config trim ask)"
      : (p?.reason ?? (fallback[type] ? `gate (${fallback[type]!.model}): ${fallback[type]!.reasons.join("; ")}` : (c?.labelled ?? 0) < min ? `needs ${min} labels` : "not gated yet"))
    lines.push(
      `${type.padEnd(16)} ${String(c?.records ?? 0).padStart(7)} ${String(c?.labelled ?? 0).padStart(6)} ${String(c?.jude ?? 0).padStart(5)} ${(p?.enabled ? "ON" : "OFF").padEnd(5)} ${f(p?.enabled ? p.threshold : undefined, 3).padStart(6)} ${f(g.coverage).padStart(5)} ${f(g.accuracy).padStart(5)} ${f(g.wilsonLow).padStart(5)} ${f(g.agentAccuracy).padStart(5)}  ${String(why).slice(0, 90)}`,
    )
  }
  const sv = savings(file)
  lines.push(
    "",
    sv.steps
      ? `model_tier: ${sv.steps} steps ran on the cheap tier, logged cost $${sv.actualUsd.toFixed(4)}; the same tokens at the frontier's list price $${sv.frontierPriceUsd.toFixed(4)} (estimate: saved $${(sv.frontierPriceUsd - sv.actualUsd).toFixed(4)})`
      : "model_tier: no steps have run on the cheap tier yet",
    tierLine(policy, file),
    "gate numbers are on the sealed holdout: cover = share of records Jude acts on, acc = accuracy there, low = its Wilson 95% lower bound, agent = the agent's own accuracy on the same records",
  )
  return lines.join("\n")
}

/** Pending "type switched on" notices, marked shown once returned. */
export function takeNotices() {
  const policy = Policy.read()
  const pending = Object.entries(policy.types).filter(([type, t]) => t.enabled && t.notice === "pending" && spec(type).notice)
  if (!pending.length) return []
  for (const [type] of pending) policy.types[type]!.notice = "shown"
  Policy.write(policy)
  return pending.map(([type]) => spec(type).notice!)
}

/** task_tier and escalate: what the gate replayed, and what Jude-routed sessions measurably cost. */
function tierLine(policy: Policy.Policy, file?: string) {
  const g = policy.types.task_tier?.gate as { replay?: { tier?: { n: number; usd: number; baseUsd: number; resolved: number; baseResolved: number; moved: number } } } | undefined
  const r = g?.replay?.tier
  const rows = db(file)
    .query(
      `SELECT json_extract(d.choice, '$') AS model, (SELECT COALESCE(SUM(cost_usd), 0) FROM calls c WHERE c.session = d.session AND c.kind != 'probe') AS usd
       FROM decisions d WHERE d.type = 'task_tier' AND d.chooser = 'jude'`,
    )
    .all() as { model: string; usd: number }[]
  const gate = r ? `gate replay on ${r.n} holdout tasks: resolved ${r.resolved.toFixed(2)} vs ${r.baseResolved.toFixed(2)}, $/task ${r.usd.toFixed(4)} vs ${r.baseUsd.toFixed(4)} (${r.moved} moved). ` : ""
  return `task_tier: ${gate}${rows.length} sessions Jude put on another tier, logged cost $${rows.reduce((a, x) => a + x.usd, 0).toFixed(4)} (for task_tier and escalate, acc = resolved rate, low = lower bound of the resolved difference, agent = the baseline's resolved rate)`
}
