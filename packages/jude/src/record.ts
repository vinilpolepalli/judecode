import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { db, logCalls, logText } from "./db.ts"
import { price } from "./prices.ts"
import { commandOf, sha, signature, toolIntent, type ToolCallShape } from "./signature.ts"

export interface CallRecord {
  readonly id?: string
  readonly session?: string
  readonly ts?: number
  readonly provider?: string
  readonly model?: string
  readonly kind?: string
  readonly agent?: string
  readonly cwd?: string
  /** The user's ask for this turn, or the request text for one-off generations. */
  readonly instruction: string
  readonly prompt: string
  readonly response: string
  readonly toolCalls: ReadonlyArray<ToolCallShape & { readonly id?: string }>
  readonly latencyMs?: number
  readonly firstTokenMs?: number
  readonly tokensIn?: number
  readonly tokensOut?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly costUsd?: number
  readonly error?: string
  readonly route?: "frontier" | "local" | "local-fallback"
  readonly routeModel?: string
  readonly confidence?: number
  /** Override the computed ask (the router knows exactly which ask it served). */
  readonly intent?: string
}

/** Writes one model call. Never throws: logging must not break the agent. */
export function recordCall(input: CallRecord, file?: string) {
  try {
    if (!logCalls(file)) return undefined
    const id = input.id ?? `call_${randomUUID()}`
    const sig = signature({
      kind: input.kind ?? "unknown",
      instruction: input.instruction,
      toolCalls: input.toolCalls,
      text: input.response,
    })
    const intent = input.intent ?? sig.intent
    const ask = input.intent ? sha(`${intent}|${sig.template}`).slice(0, 12) : sig.ask
    const handle = db(file)
    handle
      .query(
        `INSERT OR REPLACE INTO calls (id, session, ts, provider, model, kind, agent, cwd, ask, intent, template, instruction,
          files, tool_calls, prompt_bytes, prompt_sha, response_bytes, response_sha, latency_ms, first_token_ms, tokens_in,
          tokens_out, tokens_cache_read, tokens_cache_write, cost_usd, error, route, route_model, confidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.session ?? null,
        input.ts ?? Date.now(),
        input.provider ?? null,
        input.model ?? null,
        input.kind ?? "unknown",
        input.agent ?? null,
        input.cwd ?? null,
        ask,
        intent,
        sig.template,
        logText(file) ? input.instruction.slice(0, 2000) : null,
        JSON.stringify(sig.files),
        JSON.stringify(input.toolCalls.map((c) => ({ id: c.id, name: c.name, intent: toolIntent(c) }))),
        Buffer.byteLength(input.prompt),
        sha(input.prompt),
        Buffer.byteLength(input.response),
        sha(input.response),
        input.latencyMs ?? null,
        input.firstTokenMs ?? null,
        input.tokensIn ?? null,
        input.tokensOut ?? null,
        input.cacheRead ?? null,
        input.cacheWrite ?? null,
        input.costUsd ?? price(input.model, input.tokensIn ?? 0, input.tokensOut ?? 0) ?? null,
        input.error ?? null,
        input.route ?? "frontier",
        input.routeModel ?? null,
        input.confidence ?? null,
      )
    if (logText(file))
      handle
        .query("INSERT OR REPLACE INTO call_text (call_id, prompt, response) VALUES (?, ?, ?)")
        .run(id, Bun.gzipSync(new TextEncoder().encode(input.prompt)), Bun.gzipSync(new TextEncoder().encode(input.response)))
    return id
  } catch (error) {
    if (process.env.JUDE_DEBUG) console.error("jude: recordCall failed", error)
    return undefined
  }
}

/** The provider and model a session's agent steps use, from its latest logged step. */
export function sessionModel(session: string, file?: string) {
  try {
    return db(file)
      .query("SELECT provider, model FROM calls WHERE session = ? AND kind = 'primary' AND provider IS NOT NULL ORDER BY ts DESC LIMIT 1")
      .get(session) as { provider: string; model: string } | null
  } catch {
    return null
  }
}

/**
 * Recompute every call's signature from its stored text, so a better signature applies to old calls too.
 * Calls logged with `judecode config log off` have no text and keep the signature they were logged with.
 */
export function reindex(file?: string) {
  const handle = db(file)
  const rows = handle.query("SELECT c.id, c.kind, c.intent, c.route, t.prompt, t.response FROM calls c JOIN call_text t ON t.call_id = c.id").all() as {
    id: string
    kind: string
    intent: string
    route: string
    prompt: Uint8Array
    response: Uint8Array
  }[]
  let changed = 0
  for (const row of rows) {
    if (row.kind === "router") continue
    const response = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(row.response)))
    let parsed: { text?: string; toolCalls?: ToolCallShape[] }
    try {
      parsed = JSON.parse(response)
    } catch {
      continue
    }
    const instruction = (handle.query("SELECT instruction FROM calls WHERE id = ?").get(row.id) as { instruction: string | null }).instruction ?? ""
    const sig = signature({ kind: row.kind, instruction, toolCalls: parsed.toolCalls ?? [], text: parsed.text ?? "" })
    if (sig.intent === row.intent) continue
    handle.query("UPDATE calls SET intent = ?, ask = ?, template = ?, files = ? WHERE id = ?").run(sig.intent, sig.ask, sig.template, JSON.stringify(sig.files), row.id)
    changed++
  }
  return changed
}

/** Later cost information for a call that is already logged (the step knows the catalog price). */
export function setCost(callID: string, costUsd: number, file?: string) {
  try {
    db(file).query("UPDATE calls SET cost_usd = ? WHERE id = ? AND cost_usd IS NULL").run(costUsd, callID)
  } catch {}
}

export function callText(callID: string, file?: string) {
  const row = db(file).query("SELECT prompt, response FROM call_text WHERE call_id = ?").get(callID) as
    | { prompt: Uint8Array; response: Uint8Array }
    | null
  if (!row) return undefined
  return {
    prompt: new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(row.prompt))),
    response: new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(row.response))),
  }
}

export interface ToolBefore {
  readonly id: string
  readonly session?: string
  readonly tool: string
  readonly input: unknown
  readonly cwd?: string
}

export interface ToolAfter extends ToolBefore {
  readonly status: "completed" | "error"
  readonly exitCode?: number | null
  readonly output?: string
}

const pending = new Map<string, { pre?: string; file?: string; preText?: string }>()

function fileHash(file: string) {
  try {
    return sha(fs.readFileSync(file))
  } catch {
    return "missing"
  }
}

function absolute(file: string, cwd?: string) {
  return path.isAbsolute(file) ? file : path.resolve(cwd ?? process.cwd(), file)
}

function editedFile(tool: string, input: unknown) {
  if (!input || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  const value = record.filePath ?? record.file_path ?? record.notebook_path ?? record.path ?? record.file
  return typeof value === "string" && /edit|write|multiedit|str_replace/i.test(tool) ? value : undefined
}

/**
 * Before a tool runs: remember the edited file's content hash, so we can tell later if the edit was kept. With
 * `persist`, the state goes to `pending_edits` too, for callers whose before and after run in different processes
 * (Claude Code hooks).
 */
export function toolBefore(input: ToolBefore, options: { persist?: boolean; file?: string; maxText?: number } = {}) {
  try {
    const file = editedFile(input.tool, input.input)
    if (!file) return
    const abs = absolute(file, input.cwd)
    const state = { pre: fileHash(abs), file: abs, preText: safeRead(abs, options.maxText) }
    pending.set(input.id, state)
    if (options.persist)
      db(options.file)
        .query("INSERT OR REPLACE INTO pending_edits (id, ts, file, pre_sha, pre_text) VALUES (?, ?, ?, ?, ?)")
        .run(input.id, Date.now(), abs, state.pre, state.preText === undefined ? null : Bun.gzipSync(new TextEncoder().encode(state.preText)))
  } catch {}
}

function takePersisted(id: string, file?: string) {
  const handle = db(file)
  const row = handle.query("SELECT file, pre_sha, pre_text FROM pending_edits WHERE id = ?").get(id) as
    | { file: string; pre_sha: string; pre_text: Uint8Array | null }
    | null
  if (!row) return undefined
  handle.query("DELETE FROM pending_edits WHERE id = ? OR ts < ?").run(id, Date.now() - 86_400_000)
  return { file: row.file, pre: row.pre_sha, preText: row.pre_text ? new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(row.pre_text))) : undefined }
}

function safeRead(file: string, max = 2_000_000) {
  try {
    const stat = fs.statSync(file)
    return stat.size < max ? fs.readFileSync(file, "utf8") : undefined
  } catch {
    return undefined
  }
}

function git(cwd: string, args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore" })
  return result.exitCode === 0 ? result.stdout.toString().trim() : undefined
}

/** Lines the edit added, so a later check can tell a kept edit from a reverted one. */
function addedLines(before: string | undefined, after: string | undefined) {
  if (after === undefined) return []
  const old = new Set((before ?? "").split("\n"))
  return after
    .split("\n")
    .filter((line) => line.trim().length > 3 && !old.has(line))
    .slice(0, 20)
}

/** After a tool runs: log it, link it to the model call that asked for it, and record outcome signals it settles. */
export function toolAfter(input: ToolAfter, file?: string) {
  try {
    if (!logCalls(file)) return undefined
    const handle = db(file)
    const intent = toolIntent({ name: input.tool, input: input.input })
    // The model call that asked for this tool: by tool-call id, or, for a tool a code-mode script ran (it has its own
    // id), the session's latest agent step.
    const call = (handle
      .query("SELECT id FROM calls WHERE session IS ? AND tool_calls LIKE ? ORDER BY ts DESC LIMIT 1")
      .get(input.session ?? null, `%"${input.id}"%`) ??
      handle
        .query("SELECT id FROM calls WHERE session IS ? AND kind = 'primary' ORDER BY ts DESC LIMIT 1")
        .get(input.session ?? null)) as { id: string } | null
    const persisted = takePersisted(input.id, file)
    const before = pending.get(input.id) ?? persisted
    pending.delete(input.id)
    const cwd = input.cwd ?? process.cwd()
    const post = before?.file ? fileHash(before.file) : null
    const added = before?.file ? addedLines(before.preText, safeRead(before.file)) : []
    let commitSha: string | undefined
    let commitMessage: string | undefined
    if ((intent === "commit-message" || intent === "commit-amend") && input.status === "completed" && input.exitCode === 0) {
      commitSha = git(cwd, ["rev-parse", "HEAD"])
      commitMessage = git(cwd, ["log", "-1", "--format=%B"])
    }
    const id = `tool_${input.id}`
    handle
      .query(
        `INSERT OR REPLACE INTO tool_events (id, call_id, session, ts, tool, intent, input, status, exit_code, output_excerpt,
          cwd, file, pre_sha, post_sha, added, commit_sha, commit_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        call?.id ?? null,
        input.session ?? null,
        Date.now(),
        input.tool,
        intent,
        logText(file) ? JSON.stringify(input.input ?? null).slice(0, 4000) : commandOf(input.input).slice(0, 200),
        input.status,
        input.exitCode ?? null,
        logText(file) ? (input.output ?? "").slice(-2000) : null,
        cwd,
        before?.file ?? null,
        before?.pre ?? null,
        post,
        JSON.stringify(added),
        commitSha ?? null,
        commitMessage ?? null,
      )
    if (intent === "run-tests" && input.exitCode !== undefined && input.exitCode !== null)
      settleTests(input.session, id, input.exitCode === 0, file)
    if (intent === "commit-amend" && input.exitCode === 0) markAmended(input.session, cwd, file)
    return id
  } catch (error) {
    if (process.env.JUDE_DEBUG) console.error("jude: toolAfter failed", error)
    return undefined
  }
}

export function addOutcome(
  row: { callID?: string | null; toolEventID?: string | null; session?: string | null; signal: string; value: number; detail?: string },
  file?: string,
) {
  db(file)
    .query(
      `INSERT INTO outcomes (call_id, tool_event_id, session, ts, signal, value, detail) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(call_id, tool_event_id, signal) DO UPDATE SET value = excluded.value, detail = excluded.detail, ts = excluded.ts`,
    )
    .run(row.callID ?? null, row.toolEventID ?? null, row.session ?? null, Date.now(), row.signal, row.value, row.detail ?? null)
}

/**
 * "Did the tests run after this call pass": a test run settles every call in the session since the previous test run,
 * and the call that ran the tests itself (its pick of tests ran and passed or failed).
 */
function settleTests(session: string | undefined, toolEventID: string, passed: boolean, file?: string) {
  const handle = db(file)
  const previous = handle
    .query("SELECT MAX(ts) AS ts FROM tool_events WHERE session IS ? AND intent = 'run-tests' AND id != ?")
    .get(session ?? null, toolEventID) as { ts: number | null }
  const calls = handle
    .query("SELECT id FROM calls WHERE session IS ? AND ts > ? AND kind = 'primary'")
    .all(session ?? null, previous.ts ?? 0) as { id: string }[]
  for (const call of calls)
    addOutcome({ callID: call.id, toolEventID, session, signal: "tests_after", value: passed ? 1 : 0 }, file)
}

function markAmended(session: string | undefined, cwd: string, file?: string) {
  const handle = db(file)
  const last = handle
    .query("SELECT id, call_id, commit_sha FROM tool_events WHERE session IS ? AND intent = 'commit-message' AND commit_sha IS NOT NULL ORDER BY ts DESC LIMIT 1")
    .get(session ?? null) as { id: string; call_id: string | null; commit_sha: string } | null
  if (!last) return
  addOutcome({ callID: last.call_id, toolEventID: last.id, session, signal: "commit_kept", value: 0, detail: `amended in session (${cwd})` }, file)
}
