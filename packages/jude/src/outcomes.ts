import fs from "node:fs"
import { db } from "./db.ts"
import { addOutcome } from "./record.ts"
import { sha } from "./signature.ts"
import { rougeL } from "./metrics.ts"

/**
 * Outcome signals that can only be read later: was an edit kept or reverted, was a commit message kept or amended,
 * was a suggested commit message used as is. `judecode stats` and the factory call `refresh` first.
 */

function git(cwd: string, args: string[]) {
  if (!fs.existsSync(cwd)) return undefined // the work tree is gone: nothing to read
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore" })
  return result.exitCode === 0 ? result.stdout.toString().trim() : undefined
}

function hash(file: string) {
  try {
    return sha(fs.readFileSync(file))
  } catch {
    return "missing"
  }
}

function text(file: string) {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

export function refresh(options: { settleMs?: number; file?: string; since?: number } = {}) {
  const settleMs = options.settleMs ?? Number(process.env.JUDE_SETTLE_MS ?? 15 * 60_000)
  const cutoff = Date.now() - settleMs
  const since = options.since ?? 0
  const handle = db(options.file)
  let settled = 0

  const edits = handle
    .query(
      `SELECT t.id, t.call_id, t.session, t.file, t.pre_sha, t.post_sha, t.added FROM tool_events t
       WHERE t.file IS NOT NULL AND t.post_sha IS NOT NULL AND t.status = 'completed' AND t.ts <= ? AND t.ts >= ?
       AND NOT EXISTS (SELECT 1 FROM outcomes o WHERE o.tool_event_id = t.id AND o.signal = 'edit_kept')`,
    )
    .all(cutoff, since) as { id: string; call_id: string | null; session: string | null; file: string; pre_sha: string; post_sha: string; added: string }[]
  for (const edit of edits) {
    const now = hash(edit.file)
    const added = JSON.parse(edit.added || "[]") as string[]
    const content = text(edit.file)
    const present = added.length === 0 ? (now === edit.post_sha ? 1 : 0) : added.filter((line) => content.includes(line)).length / added.length
    const value = now === edit.pre_sha && edit.pre_sha !== edit.post_sha ? 0 : present >= 0.5 ? 1 : 0
    const detail = now === edit.pre_sha ? "reverted" : value ? "kept" : "rewritten"
    addOutcome({ callID: edit.call_id, toolEventID: edit.id, session: edit.session, signal: "edit_kept", value, detail }, options.file)
    settled++
  }

  const commits = handle
    .query(
      `SELECT t.id, t.call_id, t.session, t.cwd, t.commit_sha, t.commit_message, t.intent, t.ts FROM tool_events t
       WHERE t.commit_sha IS NOT NULL AND t.ts <= ? AND t.ts >= ?
       AND NOT EXISTS (SELECT 1 FROM outcomes o WHERE o.tool_event_id = t.id AND o.signal = 'commit_kept')`,
    )
    .all(cutoff, since) as { id: string; call_id: string | null; session: string | null; cwd: string; commit_sha: string; commit_message: string; intent: string; ts: number }[]
  for (const commit of commits) {
    if (commit.intent === "commit-suggestion") {
      // A suggestion has no commit of its own: find the first commit made after it and compare the messages.
      const base = commit.commit_sha.startsWith("pending:") ? commit.commit_sha.slice(8) : undefined
      const after = new Date(commit.ts).toISOString()
      const log = base
        ? git(commit.cwd, ["log", "--reverse", "--format=%H%x1f%B%x1e", `${base}..HEAD`])
        : git(commit.cwd, ["log", `--since=${after}`, "--reverse", "--format=%H%x1f%B%x1e", "-20"])
      const first = log?.split("\x1e").map((entry) => entry.trim()).filter(Boolean)[0]
      if (!first) continue
      const [, message = ""] = first.split("\x1f")
      const score = rougeL(commit.commit_message.trim(), message.trim())
      addOutcome(
        { callID: commit.call_id, toolEventID: commit.id, session: commit.session, signal: "commit_kept", value: message.trim() === commit.commit_message.trim() ? 1 : 0, detail: JSON.stringify({ kept: message.trim(), rougeL: score }) },
        options.file,
      )
      settled++
      continue
    }
    if (!fs.existsSync(commit.cwd)) continue
    const ancestor = Bun.spawnSync(["git", "merge-base", "--is-ancestor", commit.commit_sha, "HEAD"], { cwd: commit.cwd }).exitCode === 0
    if (ancestor) {
      addOutcome({ callID: commit.call_id, toolEventID: commit.id, session: commit.session, signal: "commit_kept", value: 1, detail: "kept" }, options.file)
      settled++
      continue
    }
    const parent = git(commit.cwd, ["rev-parse", `${commit.commit_sha}^`])
    const log = git(commit.cwd, ["log", "-50", "--format=%H%x1f%P%x1f%B%x1e"]) ?? ""
    const replacement = log
      .split("\x1e")
      .map((entry) => entry.trim().split("\x1f"))
      .find(([, parents]) => parent && parents?.split(" ").includes(parent))
    addOutcome(
      {
        callID: commit.call_id,
        toolEventID: commit.id,
        session: commit.session,
        signal: "commit_kept",
        value: 0,
        detail: replacement ? JSON.stringify({ amendedTo: replacement[2]?.trim() }) : "dropped",
      },
      options.file,
    )
    settled++
  }
  return settled
}
