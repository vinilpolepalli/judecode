#!/usr/bin/env bun
/**
 * Jude's Claude Code hook. Claude Code runs it as a separate process for each hook event and pipes the event's JSON
 * on stdin (https://code.claude.com/docs/en/hooks). It writes into the same ~/.jude-code/calls.db that the Jude Code
 * agent uses, so `judecode stats` mines Claude Code sessions too.
 *
 * Rules it keeps: it never writes to stdout (UserPromptSubmit stdout would enter Claude's context), always exits 0,
 * never blocks a tool, never reads the transcript, Claude Code's credentials or its environment, and redacts secrets
 * before anything is stored. Set JUDE_CC_HOOKS=off to make it a no-op.
 *
 * What a hook can see: the user's prompt (UserPromptSubmit), each tool call's name, input and result (Pre/PostToolUse,
 * PostToolUseFailure), the final assistant text of a turn (Stop) and the session's model (SessionStart). What it
 * cannot see: the model's prompt, its raw responses and reasoning between tools, token counts and cost. So each tool
 * step becomes one `calls` row whose signature comes from the tool intent, the user's prompt template and the files,
 * and each turn's final answer becomes one more row.
 */
import fs from "node:fs"
import path from "node:path"
import { db, logText } from "../db.ts"
import { paths } from "../home.ts"
import { recordCall, toolAfter, toolBefore } from "../record.ts"
import { template } from "../signature.ts"
import { redact, redactValue, sensitiveCommand, sensitivePath } from "./redact.ts"

export interface HookInput {
  readonly hook_event_name: string
  readonly session_id?: string
  readonly cwd?: string
  readonly permission_mode?: string
  readonly agent_type?: string
  readonly model?: string
  readonly source?: string
  readonly prompt?: string
  readonly tool_name?: string
  readonly tool_input?: Record<string, unknown>
  readonly tool_response?: unknown
  readonly tool_use_id?: string
  readonly error?: string
  readonly is_interrupt?: boolean
  readonly duration_ms?: number
  readonly last_assistant_message?: string
  readonly stop_hook_active?: boolean
}

const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/
/** Our own MCP tools: the MCP server logs those calls itself (as router calls); the hook only links them to the session. */
// mcp__judecode__* (and mcp__jude__* from installs made before the server was renamed)
const OWN_TOOL = /^mcp__jude(code)?__/
const MAX_PRE_TEXT = 500_000

function fileOf(input: Record<string, unknown> | undefined) {
  const value = input?.file_path ?? input?.notebook_path ?? input?.path
  return typeof value === "string" ? value : undefined
}

/** The tool input as we store it: redacted, and reduced to its shape when it touches credentials. */
export function safeInput(tool: string, input: Record<string, unknown> | undefined): { input: Record<string, unknown>; sensitive: boolean } {
  const raw = input ?? {}
  if (tool === "Bash") {
    const command = String(raw.command ?? "")
    if (sensitiveCommand(command)) return { input: { command: redact(command).slice(0, 200) }, sensitive: true }
    return { input: { command: redact(command), ...(raw.description ? { description: redact(String(raw.description)) } : {}) }, sensitive: false }
  }
  const file = fileOf(raw)
  if (file && sensitivePath(file)) return { input: { file_path: file }, sensitive: true }
  if (EDIT_TOOLS.test(tool)) {
    // Keep the path and the size of the change; the content itself lives in the file (and in git), not in the log.
    const sizes = Object.fromEntries(
      Object.entries(raw).flatMap(([k, v]) => (typeof v === "string" && k !== "file_path" && k !== "notebook_path" ? [[`${k}_chars`, v.length]] : [])),
    )
    return { input: { ...(file ? { file_path: file } : {}), ...sizes }, sensitive: false }
  }
  return { input: redactValue(raw), sensitive: false }
}

/** Bash output, for the tool event's excerpt. Other tools' results (file contents, search hits) are not stored. */
function bashOutput(input: HookInput) {
  if (input.hook_event_name === "PostToolUseFailure") return input.error ?? ""
  const r = input.tool_response
  if (r && typeof r === "object") {
    const o = r as { stdout?: unknown; stderr?: unknown }
    return `${o.stdout ?? ""}${o.stderr ? `\n${o.stderr}` : ""}`
  }
  return typeof r === "string" ? r : ""
}

function exitOf(input: HookInput): { status: "completed" | "error"; exitCode: number | null } {
  if (input.hook_event_name === "PostToolUseFailure") {
    if (input.is_interrupt) return { status: "error", exitCode: null }
    const code = input.error?.match(/^Exit code (\d+)/)?.[1]
    return { status: "error", exitCode: code !== undefined ? Number(code) : input.tool_name === "Bash" ? 1 : null }
  }
  const interrupted = Boolean(input.tool_response && typeof input.tool_response === "object" && (input.tool_response as { interrupted?: boolean }).interrupted)
  return interrupted ? { status: "error", exitCode: null } : { status: "completed", exitCode: input.tool_name === "Bash" ? 0 : null }
}

interface SessionRow {
  model: string | null
  prompt: string | null
  turns: number
  last_ts: number | null
}

function session(id: string, file?: string) {
  return db(file).query("SELECT model, prompt, turns, last_ts FROM cc_sessions WHERE session = ?").get(id) as SessionRow | null
}

function touch(id: string, cwd: string | undefined, file?: string) {
  db(file)
    .query("INSERT INTO cc_sessions (session, started, cwd, last_ts) VALUES (?, ?, ?, ?) ON CONFLICT(session) DO UPDATE SET last_ts = excluded.last_ts")
    .run(id, Date.now(), cwd ?? null, Date.now())
}

export function handle(input: HookInput, file?: string) {
  const sid = input.session_id ?? "unknown"
  const handle = db(file)
  const now = Date.now()
  switch (input.hook_event_name) {
    case "SessionStart": {
      handle
        .query(
          `INSERT INTO cc_sessions (session, started, model, cwd, source, last_ts) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(session) DO UPDATE SET model = COALESCE(excluded.model, model), source = excluded.source, last_ts = excluded.last_ts`,
        )
        .run(sid, now, input.model ?? null, input.cwd ?? null, input.source ?? null, now)
      return "session"
    }
    case "UserPromptSubmit": {
      const text = redact(input.prompt ?? "")
      // With `judecode config log off`, keep only the template (paths, ids, numbers and strings already replaced).
      const kept = logText(file) ? text.slice(0, 2000) : template(text, 40)
      handle
        .query(
          `INSERT INTO cc_sessions (session, started, cwd, prompt, prompt_ts, turns, last_ts) VALUES (?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(session) DO UPDATE SET prompt = excluded.prompt, prompt_ts = excluded.prompt_ts, turns = turns + 1, last_ts = excluded.last_ts`,
        )
        .run(sid, now, input.cwd ?? null, kept, now, now)
      return "prompt"
    }
    case "PreToolUse": {
      const tool = input.tool_name ?? ""
      const target = fileOf(input.tool_input)
      if (!EDIT_TOOLS.test(tool) || !target || sensitivePath(target) || !input.tool_use_id) return "skip"
      toolBefore({ id: input.tool_use_id, session: sid, tool, input: { file_path: target }, cwd: input.cwd }, { persist: true, file, maxText: MAX_PRE_TEXT })
      return "stashed"
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      const tool = input.tool_name ?? "unknown"
      if (OWN_TOOL.test(tool)) {
        // The MCP server does not know Claude Code's session id; tie its routed calls to this session now.
        const since = now - (input.duration_ms ?? 0) - 10_000
        handle.query("UPDATE calls SET session = ?, agent = 'claude-code' WHERE kind = 'router' AND session IS NULL AND ts >= ?").run(sid, since)
        handle.query("UPDATE tool_events SET session = ? WHERE intent = 'commit-suggestion' AND session IS NULL AND ts >= ?").run(sid, since)
        touch(sid, input.cwd, file)
        return "linked"
      }
      const toolUseID = input.tool_use_id ?? `${sid}_${now}`
      const { input: stored, sensitive } = safeInput(tool, input.tool_input)
      const row = session(sid, file)
      const { status, exitCode } = exitOf(input)
      // Hooks never see the model's own timing; the gap before this tool started is the closest proxy for it.
      const started = now - (input.duration_ms ?? 0)
      const latency = row?.last_ts ? Math.max(0, started - row.last_ts) : undefined
      const call = { name: tool, input: stored }
      recordCall(
        {
          id: `cc_${toolUseID}`,
          session: sid,
          ts: started,
          provider: "claude-code",
          model: row?.model ?? undefined,
          kind: "primary",
          agent: input.agent_type ?? "claude-code",
          cwd: input.cwd,
          instruction: row?.prompt ?? "",
          prompt: "",
          response: JSON.stringify({ text: "", toolCalls: [call] }),
          toolCalls: [{ id: toolUseID, ...call }],
          latencyMs: latency,
        },
        file,
      )
      // Pre-edit state comes from PreToolUse through pending_edits; sensitive files never had any stashed.
      toolAfter(
        {
          id: toolUseID,
          session: sid,
          tool,
          input: EDIT_TOOLS.test(tool) && !sensitive ? { file_path: fileOf(input.tool_input), ...stored } : stored,
          cwd: input.cwd,
          status,
          exitCode,
          output: tool === "Bash" && !sensitive ? redact(bashOutput(input)) : undefined,
        },
        file,
      )
      touch(sid, input.cwd, file)
      return "tool"
    }
    case "Stop": {
      if (input.stop_hook_active) return "skip"
      const row = session(sid, file)
      const text = redact(input.last_assistant_message ?? "")
      recordCall(
        {
          id: `cc_stop_${sid}_${row?.turns ?? 0}`,
          session: sid,
          provider: "claude-code",
          model: row?.model ?? undefined,
          kind: "primary",
          agent: input.agent_type ?? "claude-code",
          cwd: input.cwd,
          instruction: row?.prompt ?? "",
          prompt: "",
          response: text,
          toolCalls: [],
          latencyMs: row?.last_ts ? Math.max(0, now - row.last_ts) : undefined,
        },
        file,
      )
      touch(sid, input.cwd, file)
      return "turn"
    }
  }
  return "ignored"
}

function debug(message: string) {
  if (!process.env.JUDE_DEBUG) return
  try {
    fs.mkdirSync(paths().logs, { recursive: true })
    fs.appendFileSync(path.join(paths().logs, "claude-code-hook.log"), `${new Date().toISOString()} ${message}\n`)
  } catch {}
}

/** One hook event from stdin. Whatever happens, finish quickly and with exit 0: a hook must never stall or fail the user's session. */
export async function runHook(): Promise<never> {
  const guard = setTimeout(() => process.exit(0), 3000)
  try {
    if (process.env.JUDE_CC_HOOKS !== "off") {
      const started = performance.now()
      const raw = await Bun.stdin.text()
      const input = JSON.parse(raw) as HookInput
      const result = handle(input)
      // performance.now() counts from process start, so the second number is the hook's whole life inside Bun.
      debug(`${input.hook_event_name} ${input.tool_name ?? ""} -> ${result} in ${(performance.now() - started).toFixed(1)} ms (${performance.now().toFixed(1)} ms since start)`)
    }
  } catch (error) {
    debug(`error: ${error instanceof Error ? error.message : String(error)}`)
  }
  clearTimeout(guard)
  process.exit(0)
}

if (import.meta.main) await runHook()
