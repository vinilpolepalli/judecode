import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { db } from "./db.ts"
import { toolAfter } from "./record.ts"
import { route, type Frontier } from "./router.ts"

/** The commit-message ask: the same system prompt and diff format the factory trains on (factory/commits.py). */
export const COMMIT_SYSTEM =
  "You write git commit messages. Given a diff, reply with the commit message only: a subject line of at most " +
  "72 characters in the repository's usual style, then optionally a blank line and a short body."
const MAX_DIFF_CHARS = 2500

export const SYSTEMS: Record<string, string> = { "commit-message": COMMIT_SYSTEM }

function git(cwd: string, args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
}

/** The staged diff in the training format: stat, blank line, patch with 2 lines of context, truncated. */
export function stagedDiff(cwd: string) {
  const stat = git(cwd, ["diff", "--cached", "--stat=100"]).out.trim()
  if (!stat) return undefined
  const patch = git(cwd, ["diff", "--cached", "-U2", "--no-color"]).out
  const text = `${stat}\n\n${patch}`
  return text.length > MAX_DIFF_CHARS ? text.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated]" : text
}

/** Draft a message through the router and remember it, so Jude can later see whether it was kept or edited. */
export async function suggest(cwd: string, frontier: Frontier, options: { session?: string; forceFrontier?: boolean; diff?: string } = {}) {
  // The staged diff in the training format wins; a diff passed in (e.g. by Claude Code over MCP) is the fallback.
  const given = options.diff?.trim()
  const diff = stagedDiff(cwd) ?? (given ? (given.length > MAX_DIFF_CHARS ? given.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated]" : given) : undefined)
  if (!diff) return undefined
  const result = await route("commit-message", { system: COMMIT_SYSTEM, user: diff, session: options.session, cwd }, frontier, { forceFrontier: options.forceFrontier })
  // Nothing to compare later when no local answer came back (the caller writes the message itself).
  if (!result.text.trim()) return result
  const id = `suggest_${result.callID ?? Date.now()}`
  toolAfter({
    id,
    session: options.session,
    tool: "jude_commit_message",
    input: { suggestion: true },
    cwd,
    status: "completed",
    exitCode: 0,
    output: result.text,
  })
  // Mark it as a suggestion so `outcomes.refresh` compares it with the commit that follows it. HEAD at suggestion time
  // is kept ("pending:<sha>"), so "the next commit" is exact rather than a timestamp guess.
  const head = git(cwd, ["rev-parse", "HEAD"])
  db()
    .query("UPDATE tool_events SET intent = 'commit-suggestion', commit_sha = ?, commit_message = ?, call_id = ? WHERE id = ?")
    .run(head.ok ? `pending:${head.out.trim()}` : "pending", result.text, result.callID ?? null, `tool_${id}`)
  return result
}

export async function command(args: string[]) {
  const { values } = parseArgs({ args, options: { apply: { type: "boolean", default: false }, "frontier-only": { type: "boolean", default: false } } })
  const cwd = process.cwd()
  const { complete, available } = await import("./frontier.ts")
  const frontier: Frontier = async (system, user) => {
    if (!available()) throw new Error("no promoted local model answered and no ANTHROPIC_API_KEY is set for the frontier fallback")
    return complete({ system, user, maxTokens: 300, what: "commit" })
  }
  const result = await suggest(cwd, frontier, { forceFrontier: values["frontier-only"] })
  if (!result) {
    console.error("nothing staged: git add the changes first")
    return 1
  }
  console.log(result.text)
  console.error(`[judecode] ${result.route} via ${result.model} (${result.reason}), ${result.latencyMs} ms`)
  if (values.apply) {
    const file = path.join(os.tmpdir(), `jude-commit-${process.pid}.txt`)
    fs.writeFileSync(file, result.text + "\n")
    const commit = git(cwd, ["commit", "-F", file])
    fs.rmSync(file, { force: true })
    process.stderr.write(commit.out + commit.err)
    return commit.ok ? 0 : 1
  }
  return 0
}

