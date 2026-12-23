import fs from "node:fs"
import path from "node:path"
import { ensure, paths } from "./home.ts"

/** ~/.jude-code/models/registry.json: every model the factory built, which one serves each ask, and where it runs. */

export type Status = "candidate" | "promoted" | "rejected" | "retired"

export interface Deployment {
  readonly target: "local" | "cloudflare" | "aws"
  readonly url?: string
  readonly port?: number
  readonly pid?: number
  readonly started?: string
  readonly dryRun?: boolean
}

export interface Entry {
  readonly name: string
  readonly ask: string
  readonly version: number
  readonly base: string
  readonly adapter: string
  readonly dataset: string
  readonly created: string
  status: Status
  /** Router threshold on the model's confidence, set from the validation set (never the holdout). */
  threshold?: number
  gate?: Record<string, unknown>
  deployments: Record<string, Deployment>
  labelSource: string
}

export interface Registry {
  models: Record<string, Entry>
  /** ask -> name of the model that serves it; history is the stack rollback pops. */
  active: Record<string, string>
  history: Record<string, string[]>
}

export function read(file = paths().registry): Registry {
  if (!fs.existsSync(file)) return { models: {}, active: {}, history: {} }
  return JSON.parse(fs.readFileSync(file, "utf8")) as Registry
}

export function write(registry: Registry, file = paths().registry) {
  ensure(path.dirname(file))
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + "\n")
  fs.renameSync(tmp, file)
}

export function nextVersion(registry: Registry, ask: string) {
  return Math.max(0, ...Object.values(registry.models).filter((m) => m.ask === ask).map((m) => m.version)) + 1
}

export function add(entry: Entry, file?: string) {
  const registry = read(file)
  registry.models[entry.name] = entry
  write(registry, file)
  return registry
}

export function promote(name: string, file?: string) {
  const registry = read(file)
  const entry = registry.models[name]
  if (!entry) throw new Error(`no model named ${name}`)
  entry.status = "promoted"
  const current = registry.active[entry.ask]
  if (current && current !== name) registry.history[entry.ask] = [...(registry.history[entry.ask] ?? []), current]
  registry.active[entry.ask] = name
  write(registry, file)
  return entry
}

/**
 * Roll back by model or by ask. The named model (or the ask's active one) is retired and the ask goes back to the
 * previous promoted model, or to the frontier when there is none.
 */
export function rollback(target: string, file?: string) {
  const registry = read(file)
  const name = registry.models[target] ? target : registry.active[target]
  if (!name) throw new Error(`nothing to roll back for ${target}`)
  const entry = registry.models[name]!
  entry.status = "retired"
  if (registry.active[entry.ask] === name) {
    const stack = (registry.history[entry.ask] ?? []).filter((n) => n !== name && registry.models[n]?.status === "promoted")
    const previous = stack.pop()
    registry.history[entry.ask] = stack
    if (previous) registry.active[entry.ask] = previous
    else delete registry.active[entry.ask]
  }
  write(registry, file)
  return { retired: name, active: registry.active[entry.ask] ?? "frontier" }
}

export function activeFor(ask: string, file?: string) {
  const registry = read(file)
  const name = registry.active[ask]
  const entry = name ? registry.models[name] : undefined
  return entry?.status === "promoted" ? entry : undefined
}

export function setDeployment(name: string, deployment: Deployment, file?: string) {
  const registry = read(file)
  const entry = registry.models[name]
  if (!entry) throw new Error(`no model named ${name}`)
  entry.deployments[deployment.target] = deployment
  write(registry, file)
}

export function clearDeployment(name: string, target: string, file?: string) {
  const registry = read(file)
  const entry = registry.models[name]
  if (entry) delete entry.deployments[target]
  write(registry, file)
}
