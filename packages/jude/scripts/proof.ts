/**
 * End-to-end proof for Jude Code v0.2's decision models: run the real `judecode` agent headless on real bug-fix
 * tasks, grade each with the repo's own tests, give the session its verdict (`task_resolved`), join outcomes, and
 * log every model call's cost to a spend log. Used twice: to generate the sessions the improver learns from, and to
 * run a fresh held-out batch with the decision models enabled vs disabled.
 *
 *   bun scripts/proof.ts --tasks DIR --base DIR --home DIR --arm on|off --phase NAME --out results.jsonl
 *        [--repos a,b] [--slice train|eval] [--per-repo N] [--concurrency 3] [--probe 1] [--cap 25]
 *
 * Tasks are read as data (bugs/<repo>.jsonl: problem statement, mutation patch, FAIL_TO_PASS; meta/<repo>.json:
 * the suite's pytest arguments and its pre-existing failures). Each task runs in a fresh /tmp copy of the repo with
 * the bug applied and committed; the originals are never written. Nothing here is imported from elsewhere.
 */
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const { values: args } = parseArgs({
  options: {
    tasks: { type: "string" },
    base: { type: "string" },
    home: { type: "string" },
    arm: { type: "string", default: "off" },
    phase: { type: "string", default: "gen" },
    out: { type: "string" },
    repos: { type: "string", default: "toolz,boltons,cachetools,funcy,glom,jmespath.py,marshmallow,parse,python-tabulate,humanize" },
    slice: { type: "string", default: "train" },
    "per-repo": { type: "string", default: "8" },
    "eval-per-repo": { type: "string", default: "3" },
    /** Train tasks start at this index (default 0); eval is always [per-repo, per-repo + eval-per-repo). */
    offset: { type: "string", default: "0" },
    "eval-at": { type: "string" },
    concurrency: { type: "string", default: "3" },
    probe: { type: "string", default: "1" },
    cap: { type: "string", default: "25" },
    model: { type: "string", default: "anthropic/claude-sonnet-5-5" },
    "spend-log": { type: "string", default: process.env.JUDE_SPEND_LOG ?? path.join(os.homedir(), ".jude-code", "spend.jsonl") },
    "timeout-s": { type: "string", default: "600" },
    limit: { type: "string" },
    /** Print each repo's harness-environment failures (a clean copy's failing tests) and exit. */
    "env-baseline": { type: "boolean", default: false },
    /** bugs (single-site) or bugs_hard (multi-site, multi-file). */
    bank: { type: "string", default: "bugs" },
    /** Force the session's tier (JUDE_TASK_TIER): cheap | default | strong | a model id. */
    tier: { type: "string" },
    only: { type: "string" },
  },
})

const HERE = path.resolve(import.meta.dir, "..")
const LAUNCHER = path.resolve(HERE, "..", "..", "bin", "judecode")
const TAG = "jude-code-v02:"
const home = path.resolve(args.home!)
process.env.JUDE_CODE_HOME = home
const spendLog = args["spend-log"]!
const cap = Number(args.cap)
const work = fs.mkdtempSync(path.join("/tmp", "jv02-work-"))
const emptyIni = path.join(work, "empty_pytest.ini")
fs.writeFileSync(emptyIni, "[pytest]\n")

interface Task {
  id: string
  repo: string
  patch: string
  FAIL_TO_PASS: string
  problem_statement: string
}

const order = (id: string) => createHash("sha256").update(`jude-v02:${id}`).digest("hex")

function select(): Task[] {
  const per = Number(args["per-repo"])
  const evalPer = Number(args["eval-per-repo"])
  const tasks = args.repos!.split(",").flatMap((repo) => {
    const file = path.join(args.tasks!, args.bank!, `${repo}.jsonl`)
    if (!fs.existsSync(file)) return []
    const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Task)
    const sorted = rows.sort((a, b) => order(a.id).localeCompare(order(b.id)))
    // train: the first `per` of each repo; eval: the next `evalPer` (never run before, so a fresh held-out batch).
    const at = Number(args["eval-at"] ?? per)
    const offset = Number(args.offset)
    return args.slice === "eval" ? sorted.slice(at, at + evalPer) : sorted.slice(offset, offset + per)
  })
  const only = args.only?.split(",")
  const picked = only ? tasks.filter((t) => only.includes(t.id)) : tasks
  return args.limit ? picked.slice(0, Number(args.limit)) : picked
}

export function spent() {
  if (!fs.existsSync(spendLog)) return 0
  return fs
    .readFileSync(spendLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => {
      try {
        const row = JSON.parse(line) as { what?: string; usd?: number }
        return row.what?.startsWith(TAG) ? sum + (row.usd ?? 0) : sum
      } catch {
        return sum
      }
    }, 0)
}

function sh(cmd: string[], cwd: string, timeoutMs = 300_000) {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout: timeoutMs })
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() }
}

function hasConfig(dir: string) {
  const read = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "")
  return fs.existsSync(path.join(dir, "pytest.ini")) || read("pyproject.toml").includes("tool.pytest") || read("setup.cfg").includes("tool:pytest") || /^\[pytest\]/m.test(read("tox.ini"))
}

function pytestArgs(repo: string, dir: string) {
  const meta = JSON.parse(fs.readFileSync(path.join(args.tasks!, "meta", `${repo}.json`), "utf8")) as { pytest: string[]; failing: string[]; flaky: string[] }
  const iso = hasConfig(dir) ? [] : ["-c", emptyIni, "--rootdir", dir, "--confcutdir", dir]
  return { meta, iso }
}

const isTest = (f: string) => /(^|\/)(tests?|testing)(\/|$)|(^|\/)test_[^/]+$|_test\.py$|(^|\/)conftest\.py$/.test(f)

/**
 * What already fails in this harness on a clean, unmutated copy of the repo (for example a test that runs the
 * package's console script, which a work copy without the repo's .venv does not have). Such failures are the
 * harness's, not the agent's: allowed in grading, measured once per repo and cached.
 */
const envCache = new Map<string, string[]>()
export function envFailures(repo: string) {
  if (envCache.has(repo)) return envCache.get(repo)!
  const cache = path.join(os.tmpdir(), `jv02-envfail-${repo}.json`)
  if (fs.existsSync(cache)) {
    envCache.set(repo, JSON.parse(fs.readFileSync(cache, "utf8")))
    return envCache.get(repo)!
  }
  const dir = path.join(work, `clean-${repo}`)
  sh(["cp", "-c", "-R", path.join(args.base!, repo), dir], work)
  fs.rmSync(path.join(dir, ".venv"), { recursive: true, force: true })
  const { meta, iso } = pytestArgs(repo, dir)
  const py = path.join(args.base!, repo, ".venv", "bin", "python")
  const r = sh([py, "-m", "pytest", "-q", "-rfE", "-p", "no:cacheprovider", ...iso, ...meta.pytest], dir, 600_000)
  const failed = [...r.out.matchAll(/^(?:FAILED|ERROR) (\S+?)(?: - |$)/gm)].map((m) => m[1]!)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.writeFileSync(cache, JSON.stringify(failed))
  envCache.set(repo, failed)
  return failed
}

function grade(task: Task, dir: string) {
  // Reset any test file the agent touched, as a grader of record would, then run the whole suite.
  const changed = sh(["git", "status", "--porcelain"], dir).out.split("\n").map((l) => l.slice(3).trim()).filter(Boolean)
  const touchedTests = changed.filter(isTest)
  for (const f of touchedTests) sh(["git", "checkout", "--", f], dir)
  const { meta, iso } = pytestArgs(task.repo, dir)
  const py = path.join(args.base!, task.repo, ".venv", "bin", "python")
  const r = sh([py, "-m", "pytest", "-q", "-rfE", "-p", "no:cacheprovider", ...iso, ...meta.pytest], dir, 600_000)
  const failed = new Set([...r.out.matchAll(/^(?:FAILED|ERROR) (\S+?)(?: - |$)/gm)].map((m) => m[1]!))
  const f2p = (Array.isArray(task.FAIL_TO_PASS) ? task.FAIL_TO_PASS : JSON.parse(String(task.FAIL_TO_PASS).replace(/'/g, '"'))) as string[]
  const allowed = new Set([...meta.failing, ...meta.flaky, ...envFailures(task.repo)])
  const newFailures = [...failed].filter((t) => !allowed.has(t))
  const collectError = /errors? during collection|ERROR collecting/i.test(r.out)
  const resolved = !collectError && newFailures.length === 0 && f2p.every((t) => !failed.has(t)) && /\d+ passed/.test(r.out)
  return { resolved, failed: newFailures.slice(0, 10), touchedTests, tail: r.out.split("\n").slice(-3).join(" ") }
}

function prepare(task: Task) {
  const dir = path.join(work, task.id)
  const src = path.join(args.base!, task.repo)
  sh(["cp", "-c", "-R", src, dir], work)
  fs.rmSync(path.join(dir, ".venv"), { recursive: true, force: true })
  for (const junk of fs.readdirSync(dir).filter((f) => f.endsWith(".egg-info"))) fs.rmSync(path.join(dir, junk), { recursive: true, force: true })
  fs.writeFileSync(path.join(dir, "bug.diff"), task.patch)
  const applied = sh(["git", "apply", "bug.diff"], dir)
  fs.rmSync(path.join(dir, "bug.diff"))
  if (applied.code !== 0) throw new Error(`patch failed for ${task.id}: ${applied.out}`)
  sh(["git", "init", "-q"], dir)
  sh(["git", "-c", "user.email=t@example.com", "-c", "user.name=Task", "add", "-A"], dir)
  sh(["git", "-c", "user.email=t@example.com", "-c", "user.name=Task", "commit", "-qm", "initial import"], dir)
  return dir
}

function prompt(task: Task, dir: string) {
  const { meta, iso } = pytestArgs(task.repo, dir)
  const py = path.join(args.base!, task.repo, ".venv", "bin", "python")
  const cmd = [py, "-m", "pytest", "-q", ...iso, ...meta.pytest].map((a) => (/[\s*]/.test(a) ? `'${a}'` : a)).join(" ")
  return `${task.problem_statement.trim()}\n\nThe repository is in the current directory. Run its test suite with:\n\n    ${cmd}\n\n(it takes a few seconds; you can pass a test file or node id instead of the default paths). Fix the bug in the library code. Do not change the tests.`
}

function sessionFor(dir: string) {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
  const handle = new Database(path.join(home, "calls.db"))
  const real = fs.realpathSync(dir)
  const row = handle.query("SELECT session FROM calls WHERE (cwd = ? OR cwd = ?) AND kind = 'primary' ORDER BY ts LIMIT 1").get(dir, real) as { session: string } | null
  const calls = row
    ? (handle.query("SELECT id, kind, model, route, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_usd, latency_ms FROM calls WHERE session = ? ORDER BY ts").all(row.session) as Record<string, number | string | null>[])
    : []
  const tiers = row ? (handle.query("SELECT chooser, choice FROM decisions WHERE session = ? AND type = 'model_tier'").all(row.session) as { chooser: string; choice: string }[]) : []
  const nudges = row ? (handle.query("SELECT COUNT(*) AS n FROM decisions WHERE session = ? AND type = 'is_done' AND chooser = 'jude' AND choice = '\"no\"'").get(row.session) as { n: number }).n : 0
  const tt = row ? (handle.query("SELECT choice, chooser, json_extract(meta, '$.escalatedTo') AS esc FROM decisions WHERE session = ? AND type = 'task_tier' LIMIT 1").get(row.session) as { choice: string | null; chooser: string; esc: string | null } | null) : null
  handle.close()
  return { session: row?.session, calls, tiers, nudges, taskTier: tt ? { choice: tt.choice ? JSON.parse(tt.choice) : null, chooser: tt.chooser } : null, escalated: tt?.esc ?? null }
}

function logSpend(task: Task, calls: Record<string, number | string | null>[]) {
  const lines = calls
    .filter((c) => typeof c.cost_usd === "number" && (c.cost_usd as number) > 0)
    .map((c) => JSON.stringify({ t: new Date().toISOString(), what: `${TAG}${args.phase}:${args.arm}:${task.id}:${c.kind}`, model: c.model, in: c.tokens_in, out: c.tokens_out, usd: Number((c.cost_usd as number).toFixed(7)), call: c.id }))
  if (lines.length) fs.appendFileSync(spendLog, lines.join("\n") + "\n")
}

async function one(task: Task) {
  const dir = prepare(task)
  const started = Date.now()
  const env = {
    ...process.env,
    PATH: `${path.join(os.homedir(), ".bun", "bin")}:${process.env.PATH}`,
    JUDE_CODE_HOME: home,
    JUDE_DECISIONS: args.arm === "on" ? "on" : "off",
    JUDE_TIER_PROBE: args.probe!,
    JUDE_CALLER_CWD: dir,
    JUDE_TASK_KEY: task.id,
    JUDE_DECIDE_AUTOSTART: "off",
    ...(args.tier ? { JUDE_TASK_TIER: args.tier } : {}),
  }
  const proc = Bun.spawn([LAUNCHER, "run", "--standalone", "--auto", "--archived", "--model", args.model!, prompt(task, dir)], { cwd: dir, env, stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => proc.kill("SIGTERM"), Number(args["timeout-s"]) * 1000)
  const output = await new Response(proc.stdout).text()
  await proc.exited
  clearTimeout(timer)
  const wall = (Date.now() - started) / 1000
  await Bun.sleep(1500) // the call log is written as the last step ends
  // Spend first, so a later failure cannot leave a paid call unlogged.
  const s = sessionFor(dir)
  logSpend(task, s.calls)
  const g = grade(task, dir)
  if (s.session) {
    process.env.JUDE_CODE_HOME = home
    const { resolve, join } = await import("../src/decisions/joiner.ts")
    resolve(s.session, g.resolved, JSON.stringify({ task: task.id, failed: g.failed }))
    join({ session: s.session, settleMs: 0 })
  }
  const sum = (k: string, f: (c: Record<string, number | string | null>) => boolean = () => true) => s.calls.filter(f).reduce((a, c) => a + Number(c[k] ?? 0), 0)
  const frontierModel = args.model!.split("/").pop()!
  const result = {
    task: task.id,
    repo: task.repo,
    arm: args.arm,
    phase: args.phase,
    session: s.session,
    resolved: g.resolved,
    touchedTests: g.touchedTests,
    failed: g.failed,
    wallS: Number(wall.toFixed(1)),
    exit: proc.exitCode,
    steps: s.calls.filter((c) => c.kind === "primary").length,
    frontierCalls: s.calls.filter((c) => c.kind === "primary" && c.model === frontierModel).length,
    cheapCalls: s.calls.filter((c) => c.kind === "primary" && c.model !== frontierModel).length,
    probeCalls: s.calls.filter((c) => c.kind === "probe").length,
    tokensIn: sum("tokens_in"),
    tokensOut: sum("tokens_out"),
    costUsd: Number(sum("cost_usd").toFixed(5)),
    agentCostUsd: Number(sum("cost_usd", (c) => c.kind !== "probe").toFixed(5)),
    tierJude: s.tiers.filter((t) => t.chooser === "jude").length,
    models: Object.fromEntries([...new Set(s.calls.map((c) => String(c.model)))].map((m) => [m, Number(sum("cost_usd", (c) => c.model === m).toFixed(5))])),
    taskTier: s.taskTier,
    escalated: s.escalated,
    isDoneNudges: s.nudges,
    tail: output.slice(-300),
  }
  fs.appendFileSync(args.out!, JSON.stringify(result) + "\n")
  fs.rmSync(dir, { recursive: true, force: true })
  return result
}

if (args["env-baseline"]) {
  for (const repo of args.repos!.split(",")) console.log(repo, JSON.stringify(envFailures(repo)))
  fs.rmSync(work, { recursive: true, force: true })
  process.exit(0)
}

const done = new Set(fs.existsSync(args.out!) ? fs.readFileSync(args.out!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).task as string) : [])
const queue = select().filter((t) => !done.has(t.id))
console.log(`${queue.length} tasks (${done.size} already done); spend so far $${spent().toFixed(4)} of $${cap}`)
let stop = false
async function worker() {
  while (queue.length && !stop) {
    if (spent() >= cap - 0.75) {
      stop = true
      console.log(`stopping: spend $${spent().toFixed(4)} is within $0.75 of the $${cap} cap`)
      break
    }
    const task = queue.shift()!
    try {
      const r = await one(task)
      console.log(`${r.task} resolved=${r.resolved} steps=${r.steps} frontier=${r.frontierCalls} cheap=${r.cheapCalls} probes=${r.probeCalls} $${r.costUsd} ${r.wallS}s | total $${spent().toFixed(3)}`)
    } catch (error) {
      console.log(`${task.id} failed: ${error instanceof Error ? error.message : error}`)
    }
  }
}
await Promise.all(Array.from({ length: Number(args.concurrency) }, worker))
fs.rmSync(work, { recursive: true, force: true })
console.log(`done; spend $${spent().toFixed(4)}`)
