import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ensure, factoryDir, memguard, python, root } from "../home.ts"
import * as Policy from "./policy.ts"

/**
 * The decision model: one small open base (MLX, 4-bit) with one LoRA for every decision type. It answers typed
 * questions by scoring each option's answer token in one forward pass (factory/decide.py). Here: the client the
 * router uses, and the jobs the improver runs (train, score, serve), each under the memory guard when it is present.
 */

export const DEFAULT_PORT = Number(process.env.JUDE_DECIDE_PORT ?? 8472)

export function url() {
  return process.env.JUDE_DECIDE_URL ?? `http://127.0.0.1:${DEFAULT_PORT}`
}

export { python }

export const script = (name: string) => path.join(factoryDir(), name)

export function resolveBase(base = Policy.config().base) {
  if (fs.existsSync(base)) return base
  const hub = process.env.HF_HUB_CACHE ?? path.join(os.homedir(), ".cache", "huggingface", "hub")
  const dir = path.join(hub, `models--${base.replace("/", "--")}`, "snapshots")
  const snapshot = fs.existsSync(dir)
    ? fs.readdirSync(dir).map((s) => path.join(dir, s)).find((s) => fs.existsSync(path.join(s, "config.json")))
    : undefined
  if (!snapshot) throw new Error(`decision base ${base} is not on disk (download: ${python()} -c "from huggingface_hub import snapshot_download as d; d('${base}')")`)
  return snapshot
}

/** A heavy command under JUDE_MEMGUARD (a command prefix, see home.ts) when it is set; otherwise as is. */
export function guarded(cmd: string[], _budgetGB?: number) {
  return [...memguard(), ...cmd]
}

export function run(cmd: string[], log: string, budgetGB: number) {
  const full = guarded(cmd, budgetGB)
  ensure(path.dirname(log))
  fs.appendFileSync(log, `\n$ ${full.join(" ")}\n`)
  const out = fs.openSync(log, "a")
  const result = Bun.spawnSync(full, { stdout: out, stderr: out, cwd: os.tmpdir() })
  fs.closeSync(out)
  if (result.exitCode !== 0) throw new Error(`step failed (exit ${result.exitCode}): ${cmd.slice(0, 3).join(" ")} ... see ${log}`)
}

export function train(input: { data: string; adapter: string; iters: number; log: string; base?: string }) {
  run([python(), "-I", script("decide.py"), "train", "--model", resolveBase(input.base), "--data", input.data, "--adapter", input.adapter, "--iters", String(input.iters)], input.log, 6)
}

/** Score question files: each input jsonl {id, prompt, answers} -> output jsonl {id, probs}. One model load for all. */
export function score(input: { jobs: { cases: string; out: string; manifest?: string }[]; adapter?: string; log: string; base?: string }) {
  const args = input.jobs.flatMap((j) => ["--job", `${j.cases}::${j.out}::${j.manifest ?? ""}`])
  run([python(), "-I", script("decide.py"), "score", "--model", resolveBase(input.base), ...(input.adapter ? ["--adapter", input.adapter] : []), ...args], input.log, 3)
}

// ---- live client ----

let down: { until: number } | undefined

export interface Answer {
  readonly probs: number[]
  readonly ms: number
  readonly model: string
}

/**
 * Ask the decision server. Undefined when it is not running or too slow, and then not asked again for a while (20 s, or
 * 5 s after a slow answer), so a missing or busy server costs the agent nothing.
 */
export async function ask(prompt: string, answers: string[], timeoutMs = 1500, adapter?: string): Promise<Answer | undefined> {
  if (down && down.until > Date.now()) return undefined
  try {
    const response = await fetch(`${url()}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, answers, adapter }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`decide answered ${response.status}`)
    down = undefined
    return (await response.json()) as Answer
  } catch (error) {
    down = { until: Date.now() + (error instanceof Error && error.name === "TimeoutError" ? 5_000 : 20_000) }
    return undefined
  }
}

export function resetHealth() {
  down = undefined
}

export async function health(timeoutMs = 800) {
  try {
    const response = await fetch(`${url()}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return response.ok ? ((await response.json()) as { adapter: string | null; base: string; pid: number }) : undefined
  } catch {
    return undefined
  }
}

/** Start the decision server (it reloads the champion adapter whenever policy.json changes). */
export async function startServer(options: { port?: number; base?: string; idleExitS?: number } = {}) {
  const port = options.port ?? DEFAULT_PORT
  const existing = await health()
  if (existing) return { pid: existing.pid, started: false }
  const log = path.join(ensure(path.join(root(), "logs")), "decide-server.log")
  const cmd = guarded([python(), "-I", script("decide.py"), "serve", "--model", resolveBase(options.base), "--policy", Policy.paths().policy, "--port", String(port), "--idle-exit", String(options.idleExitS ?? 0)], 2)
  const fd = fs.openSync(log, "a")
  // Its own process group: a harness that stops the agent's group after each task (the benchmark) leaves it running; it
  // exits by itself after --idle-exit seconds without a decision.
  const child = Bun.spawn(cmd, { stdout: fd, stderr: fd, stdin: "ignore", detached: true })
  child.unref()
  fs.closeSync(fd)
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (await health(1000)) {
      ensure(Policy.dir())
      fs.writeFileSync(Policy.paths().serverPid, String(child.pid))
      resetHealth()
      return { pid: child.pid, started: true }
    }
    if (child.exitCode !== null) break
    await Bun.sleep(500)
  }
  try {
    process.kill(child.pid, "SIGTERM")
  } catch {}
  throw new Error(`the decision server did not come up; see ${log}`)
}

/** Stop the server this machine's Jude started (only that pid is ever signalled). */
export async function stopServer() {
  const file = Policy.paths().serverPid
  if (!fs.existsSync(file)) return undefined
  const pid = Number(fs.readFileSync(file, "utf8"))
  try {
    process.kill(pid, "SIGTERM")
  } catch {}
  fs.rmSync(file, { force: true })
  for (let i = 0; i < 40 && (await health(300)); i++) await Bun.sleep(250)
  resetHealth()
  return pid
}
