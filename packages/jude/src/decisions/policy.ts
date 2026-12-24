import fs from "node:fs"
import path from "node:path"
import { ensure, root } from "../home.ts"
import { setting } from "../db.ts"

/**
 * The decision policy: which model is the champion and, per type, whether Jude decides (ON), its calibrated
 * temperature and threshold (set on validation only), the gate numbers that switched it on, and why it was switched
 * off. The router reads it on every decision; the improver replaces it atomically (write, then rename).
 */

export interface TypePolicy {
  enabled: boolean
  threshold: number
  temperature: number
  gate?: Record<string, unknown>
  since?: string
  reason?: string
  /** "pending" until the TUI has shown the one-line notice for this type. */
  notice?: "pending" | "shown"
  /** The notice's text, so the TUI can show it without knowing the type. */
  message?: string
}

export interface Policy {
  version: number
  /** `heads` is the file with the types that run in this process (heads.ts), `adapter` the LoRA for the others. */
  champion?: { name: string; adapter: string; base: string; created: string; heads?: string }
  types: Record<string, TypePolicy>
  updated?: string
}

export function dir() {
  return path.join(root(), "decisions")
}

export function paths() {
  const base = dir()
  return {
    dir: base,
    policy: path.join(base, "policy.json"),
    config: path.join(base, "config.json"),
    models: path.join(base, "models"),
    datasets: path.join(base, "datasets"),
    cycles: path.join(base, "cycles.jsonl"),
    events: path.join(base, "events.jsonl"),
    pid: path.join(base, "daemon.pid"),
    serverPid: path.join(base, "server.pid"),
    log: path.join(base, "daemon.log"),
    progress: path.join(base, "progress.json"),
  }
}

export function read(file = paths().policy): Policy {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Policy
  } catch {
    return { version: 0, types: {} }
  }
}

/** Atomic replace: a reader sees the old policy or the new one, never half of one. */
export function write(policy: Policy, file = paths().policy) {
  ensure(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ ...policy, updated: new Date().toISOString() }, null, 2) + "\n")
  fs.renameSync(tmp, file)
}

export function setType(type: string, patch: Partial<TypePolicy>, file?: string) {
  const policy = read(file)
  const current = policy.types[type] ?? { enabled: false, threshold: 1.01, temperature: 1 }
  policy.types[type] = { ...current, ...patch }
  write(policy, file)
  return policy.types[type]!
}

export function event(kind: string, fields: Record<string, unknown>) {
  try {
    ensure(dir())
    fs.appendFileSync(paths().events, JSON.stringify({ t: new Date().toISOString(), event: kind, ...fields }) + "\n")
  } catch {}
}

export interface Config {
  /** Labelled records a type needs before it gets a dataset. */
  minRecords: Record<string, number>
  iters: number
  /** Share of frontier steps on which the cheap tier also proposes (the model_tier counterfactual label). */
  probeRate: number
  /** The longest the agent waits for one decision. After that it carries on as if there were no decision model. */
  timeoutMs: number
  /** One in this many Jude decisions per type is shadow-checked against the agent's own choice. */
  shadowEvery: number
  /** The cheap tier per provider (model_tier). */
  cheap: Record<string, string>
  /** task_tier and escalate: the provider's models from cheapest to strongest. */
  tiers: Record<string, string[]>
  base: string
  /** Validation share and sealed holdout share of sessions (by a stable hash of the session id). */
  validShare: number
  holdoutShare: number
}

export const DEFAULT_BASE = "mlx-community/Qwen3-0.6B-4bit"

export const DEFAULTS: Config = {
  minRecords: {},
  iters: 300,
  probeRate: 0,
  timeoutMs: 500,
  shadowEvery: 20,
  cheap: { anthropic: "claude-haiku-5-5", openai: "gpt-5.5-mini" },
  tiers: { anthropic: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"] },
  base: DEFAULT_BASE,
  validShare: 0.2,
  holdoutShare: 0.25,
}

export function config(): Config {
  let file: Partial<Config> = {}
  try {
    file = JSON.parse(fs.readFileSync(paths().config, "utf8"))
  } catch {}
  const merged = { ...DEFAULTS, ...file, cheap: { ...DEFAULTS.cheap, ...(file.cheap ?? {}) }, tiers: { ...DEFAULTS.tiers, ...(file.tiers ?? {}) }, minRecords: { ...DEFAULTS.minRecords, ...(file.minRecords ?? {}) } }
  if (process.env.JUDE_TIER_PROBE !== undefined) merged.probeRate = Number(process.env.JUDE_TIER_PROBE)
  if (process.env.JUDE_DECISION_BASE) merged.base = process.env.JUDE_DECISION_BASE
  return merged
}

export function writeConfig(patch: Partial<Config>) {
  const current = (() => {
    try {
      return JSON.parse(fs.readFileSync(paths().config, "utf8"))
    } catch {
      return {}
    }
  })()
  ensure(dir())
  fs.writeFileSync(paths().config, JSON.stringify({ ...current, ...patch }, null, 2) + "\n")
}

/**
 * Off switches. `JUDE_DECISIONS=off` (or `judecode config decisions off`): the agent decides everything, records are
 * still written. `JUDE_DECISIONS=record-off`: no records either. The benchmark's frontier-only arm uses the first.
 */
export function decisionsOn() {
  const env = process.env.JUDE_DECISIONS
  if (env === "off" || env === "record-off") return false
  return safeSetting("decisions") !== "off"
}

/**
 * Long tool results: sent whole ("off", the default), all trimmed ("all"), or trimmed when the decision model says the
 * agent needs no more ("ask"). JUDE_TRIM, or `judecode config trim off|all|ask`.
 */
export function trimMode(): "off" | "all" | "ask" {
  const mode = process.env.JUDE_TRIM ?? safeSetting("trim")
  return mode === "all" || mode === "ask" ? mode : "off"
}

/** Whether a type that is on changes anything here. Long output is sent whole unless the user asked for Jude's opinion. */
export const acts = (type: string) => type !== "keep_output" || trimMode() === "ask"

/**
 * Once the work changed and its check passed: ask the decision model whether to end the turn ("ask", the default, which
 * does nothing until stop_now passes its gate), or always end it when tests passed ("always", a rule with no model). JUDE_STOP,
 * or `judecode config stop ask|always`.
 */
export function stopMode(): "ask" | "always" {
  return (process.env.JUDE_STOP ?? safeSetting("stop")) === "always" ? "always" : "ask"
}

export function recordingOn() {
  if (process.env.JUDE_DECISIONS === "record-off" || process.env.JUDE_CALL_LOG === "off") return false
  return safeSetting("log.decisions") !== "off" && safeSetting("log.calls") !== "off"
}

/** Delete every small model trained here, with the records it was trained on, and switch their decisions off. */
export function forgetModels() {
  const { models, policy, cycles } = paths()
  const n = fs.existsSync(models) ? fs.readdirSync(models).length : 0
  for (const file of [models, policy, cycles]) fs.rmSync(file, { recursive: true, force: true })
  return n
}

/** Whether new sessions of other coding agents here are read as they come, which setup asks about. */
export function learningOn() {
  return improverOn() && safeSetting("learn") === "on"
}

export function improverOn() {
  if (process.env.JUDE_IMPROVER === "off") return false
  return safeSetting("improver") !== "off"
}

function safeSetting(key: string) {
  try {
    return setting(key)
  } catch {
    return undefined
  }
}
