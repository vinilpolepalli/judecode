import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { ensure, paths } from "./home.ts"

/**
 * ~/.jude-code/calls.db. One row per model call (`calls`), one per tool run (`tool_events`), one per outcome signal
 * (`outcomes`). Full prompt and response text sit in `call_text`, gzipped, unless `judecode config log off`.
 * `pending_edits` carries an edited file's pre-edit hash between processes (Claude Code runs each hook as its own
 * process), and `cc_sessions` holds what Claude Code hooks know about a session (model, latest user prompt).
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  session TEXT,
  ts INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  kind TEXT,
  agent TEXT,
  cwd TEXT,
  ask TEXT,
  intent TEXT,
  template TEXT,
  instruction TEXT,
  files TEXT,
  tool_calls TEXT,
  prompt_bytes INTEGER,
  prompt_sha TEXT,
  response_bytes INTEGER,
  response_sha TEXT,
  latency_ms INTEGER,
  first_token_ms INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  tokens_cache_read INTEGER,
  tokens_cache_write INTEGER,
  cost_usd REAL,
  error TEXT,
  route TEXT NOT NULL DEFAULT 'frontier',
  route_model TEXT,
  confidence REAL
);
CREATE INDEX IF NOT EXISTS calls_session ON calls(session, ts);
CREATE INDEX IF NOT EXISTS calls_ask ON calls(ask);
CREATE TABLE IF NOT EXISTS call_text (
  call_id TEXT PRIMARY KEY,
  prompt BLOB,
  response BLOB
);
CREATE TABLE IF NOT EXISTS tool_events (
  id TEXT PRIMARY KEY,
  call_id TEXT,
  session TEXT,
  ts INTEGER NOT NULL,
  tool TEXT,
  intent TEXT,
  input TEXT,
  status TEXT,
  exit_code INTEGER,
  output_excerpt TEXT,
  cwd TEXT,
  file TEXT,
  pre_sha TEXT,
  post_sha TEXT,
  added TEXT,
  commit_sha TEXT,
  commit_message TEXT
);
CREATE INDEX IF NOT EXISTS tool_events_session ON tool_events(session, ts);
CREATE TABLE IF NOT EXISTS outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT,
  tool_event_id TEXT,
  session TEXT,
  ts INTEGER NOT NULL,
  signal TEXT NOT NULL,
  value REAL,
  detail TEXT,
  UNIQUE(call_id, tool_event_id, signal)
);
CREATE INDEX IF NOT EXISTS outcomes_call ON outcomes(call_id);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS pending_edits (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  file TEXT,
  pre_sha TEXT,
  pre_text BLOB
);
CREATE TABLE IF NOT EXISTS cc_sessions (
  session TEXT PRIMARY KEY,
  started INTEGER,
  model TEXT,
  cwd TEXT,
  source TEXT,
  prompt TEXT,
  prompt_ts INTEGER,
  turns INTEGER NOT NULL DEFAULT 0,
  last_ts INTEGER
);
`

const open = new Map<string, Database>()

export function db(file = paths().db) {
  const cached = open.get(file)
  if (cached) return cached
  ensure(path.dirname(file))
  const handle = new Database(file, { create: true })
  handle.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA synchronous = NORMAL;")
  handle.exec(SCHEMA)
  open.set(file, handle)
  return handle
}

export function close(file = paths().db) {
  open.get(file)?.close()
  open.delete(file)
}

export function setting(key: string, file?: string) {
  const row = db(file).query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null
  return row?.value
}

export function setSetting(key: string, value: string, file?: string) {
  db(file).query("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)
}

/** `judecode config fast on`: new sessions on Claude Sonnet 5.5 start at medium effort when nobody chose one. */
export function fastMode(file = paths().db) {
  return fs.existsSync(file) && setting("fast", file) === "on"
}

/** Full prompt and response text is kept unless the user ran `judecode config log off`. */
export function logText(file?: string) {
  return setting("log.text", file) !== "off"
}

/** The call log itself, off after first-run consent was declined or `judecode config log off --all`. */
export function logCalls(file?: string) {
  return process.env.JUDE_CALL_LOG !== "off" && setting("log.calls", file) !== "off"
}
