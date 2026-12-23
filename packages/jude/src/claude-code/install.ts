/// <reference path="../markdown.d.ts" />
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import SKILL_FILE from "../../../../skills/judecode/SKILL.md" with { type: "text" }
import { db } from "../db.ts"
import { paths, root, selfCommand } from "../home.ts"
import * as Registry from "../registry.ts"
import { healthy } from "../router.ts"

/**
 * `judecode claude-code install|uninstall|status`: add Jude to a Claude Code settings scope using only Claude Code's
 * documented extension points: an MCP server named `judecode` and command hooks (plus a small skill). It edits JSON
 * settings files only, prints every change, and never touches Claude Code's credentials, ~/.claude.json, or the binary.
 *
 * Scopes:
 *   project (default)  <dir>/.claude/settings.json (hooks, MCP approval, tool permission), <dir>/.mcp.json (server),
 *                      <dir>/.claude/skills/judecode/SKILL.md
 *   user               $HOME/.claude/settings.json and $HOME/.claude/skills/judecode; the user-scope MCP entry lives in
 *                      ~/.claude.json, which Jude never edits, so the `claude mcp add` command is printed instead.
 *                      Refused for the real home directory unless --yes.
 */

export const MARKER = "jude-claude-code"
export const PERMISSION = "mcp__judecode"
export const SERVER = "judecode"
/** Names an older install used (server `jude`, tools `mcp__jude__*`, skill in skills/jude). Install migrates them. */
const LEGACY_PERMISSION = "mcp__jude"
const LEGACY_SERVER = "jude"
const SKILL_DIR = "judecode"
const LEGACY_SKILL_DIR = "jude"

export { SKILL_FILE }

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** A release binary is the whole program; from source the launcher needs Bun. */
const released = () => selfCommand().length === 1

/** Settings the hooks and the MCP server are started with. */
const environment = (home: string): { JUDE_CODE_HOME: string; JUDE_BUN?: string } => ({ JUDE_CODE_HOME: home, ...(released() ? {} : { JUDE_BUN: process.env.JUDE_BUN || process.execPath }) })

/**
 * The `judecode` the hooks and the MCP server run: JUDE_LAUNCHER, else <JUDE_CODE_HOME>/bin/judecode when it is
 * installed there, else this release binary (npm, bun), else the fork's own bin/judecode. That launcher sends
 * `claude-code hook` and `claude-code mcp` straight to hook.ts and mcp.ts with an empty bunfig, so a project's own
 * bunfig.toml (preloads, plugins) never runs inside them and they start in milliseconds.
 */
export function launcher(home = root()) {
  if (process.env.JUDE_LAUNCHER) return process.env.JUDE_LAUNCHER
  const installed = path.join(home, "bin", "judecode")
  if (fs.existsSync(installed)) return installed
  return released() ? process.execPath : path.resolve(import.meta.dir, "..", "..", "..", "..", "bin", "judecode")
}

export function hookCommand(home = root()) {
  return `${Object.entries(environment(home)).map(([k, v]) => `${k}=${q(v)}`).join(" ")} ${q(launcher(home))} claude-code hook # ${MARKER}`
}

export function mcpServer(home = root()) {
  return { type: "stdio", command: launcher(home), args: ["claude-code", "mcp"], env: environment(home) }
}

type HookHandler = { type: string; command?: string; timeout?: number; [k: string]: unknown }
type HookGroup = { matcher?: string; hooks: HookHandler[] }
type Settings = { hooks?: Record<string, HookGroup[]>; permissions?: { allow?: string[]; [k: string]: unknown }; enabledMcpjsonServers?: string[]; [k: string]: unknown }

/** The hook events Jude listens to, and which tools each one matches. */
export function hookGroups(home?: string): Record<string, HookGroup> {
  const handler = { type: "command", command: hookCommand(home), timeout: 5 }
  return {
    SessionStart: { hooks: [handler] },
    UserPromptSubmit: { hooks: [handler] },
    PreToolUse: { matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [handler] },
    PostToolUse: { matcher: "*", hooks: [handler] },
    PostToolUseFailure: { matcher: "*", hooks: [handler] },
    Stop: { hooks: [handler] },
  }
}

// Ours: the marker, or an older install's command (bun on .../claude-code/hook.ts, from before `judecode`), so a new
// install replaces old entries instead of adding a second set.
const ours = (h: HookHandler) =>
  typeof h.command === "string" && (h.command.includes(MARKER) || h.command.includes("/claude-code/hook.ts") || h.command.includes("judecode claude-code hook"))

/** An MCP server entry this add-on wrote: it runs `judecode claude-code mcp`, or (older installs) mcp.ts directly. */
export function ourServer(entry: unknown) {
  if (!entry || typeof entry !== "object") return false
  const e = entry as { command?: unknown; args?: unknown }
  const parts = [e.command, ...(Array.isArray(e.args) ? e.args : [])].filter((x): x is string => typeof x === "string").join(" ")
  const launcher = typeof e.command === "string" && /(^|\/)jude(code)?$/.test(e.command)
  return (launcher && parts.includes("claude-code mcp")) || parts.includes("/claude-code/mcp.ts")
}

/**
 * `legacy`: also take out the names an older install used (`mcp__jude`, server `jude`). Only pass it when the old
 * entries are known to be Jude Code's own, so an unrelated server that happens to be called `jude` is left alone.
 */
export function withoutJude(settings: Settings, options: { legacy?: boolean } = {}): Settings {
  const next: Settings = structuredClone(settings)
  const drop = (name: string, current: string, legacy: string) => name === current || (options.legacy === true && name === legacy)
  if (next.hooks) {
    for (const [event, groups] of Object.entries(next.hooks)) {
      const kept = groups.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !ours(h)) })).filter((g) => g.hooks.length > 0)
      if (kept.length) next.hooks[event] = kept
      else delete next.hooks[event]
    }
    if (!Object.keys(next.hooks).length) delete next.hooks
  }
  if (next.permissions?.allow) {
    next.permissions.allow = next.permissions.allow.filter((p) => !drop(p, PERMISSION, LEGACY_PERMISSION))
    if (!next.permissions.allow.length) delete next.permissions.allow
    if (!Object.keys(next.permissions).length) delete next.permissions
  }
  if (next.enabledMcpjsonServers) {
    next.enabledMcpjsonServers = next.enabledMcpjsonServers.filter((s) => !drop(s, SERVER, LEGACY_SERVER))
    if (!next.enabledMcpjsonServers.length) delete next.enabledMcpjsonServers
  }
  return next
}

export function withJude(settings: Settings, options: { home?: string; approveMcp: boolean; legacy?: boolean }): Settings {
  const next = withoutJude(settings, { legacy: options.legacy })
  next.hooks ??= {}
  for (const [event, group] of Object.entries(hookGroups(options.home))) next.hooks[event] = [...(next.hooks[event] ?? []), group]
  next.permissions ??= {}
  next.permissions.allow = [...(next.permissions.allow ?? []), PERMISSION]
  if (options.approveMcp) next.enabledMcpjsonServers = [...(next.enabledMcpjsonServers ?? []), SERVER]
  return next
}

/** The skill as install writes it: marked, so that uninstall only removes one that install put there. */
export const SKILL = `${SKILL_FILE}
<!-- ${MARKER}: written by \`judecode claude-code install\`; removed by \`judecode claude-code uninstall\` -->
`

/** Every place the add-on was installed, so `uninstall --all` (and `judecode uninstall`) can find them again. */
const placesFile = () => path.join(root(), "claude-code.json")
interface Place {
  readonly scope: "project" | "user"
  readonly dir: string
}
export function places(): Place[] {
  return fs.existsSync(placesFile()) ? JSON.parse(fs.readFileSync(placesFile(), "utf8")) : []
}
export function remember(place: Place, installed: boolean) {
  const same = (p: Place) => p.scope === place.scope && (p.scope === "user" || p.dir === place.dir)
  const next = [...places().filter((p) => !same(p)), ...(installed ? [place] : [])]
  if (!next.length) return fs.rmSync(placesFile(), { force: true })
  fs.mkdirSync(root(), { recursive: true })
  fs.writeFileSync(placesFile(), JSON.stringify(next, null, 2) + "\n")
}

interface Change {
  readonly file: string
  readonly action: "create" | "update" | "remove" | "unchanged" | "delete"
  readonly before?: string
  readonly after?: string
  readonly note?: string
}

function readJSON(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {}
  const text = fs.readFileSync(file, "utf8").trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${file} is not valid JSON; fix it first (Jude will not overwrite it)`)
  }
}

const pretty = (v: unknown) => JSON.stringify(v, null, 2) + "\n"

function plan(file: string, next: Record<string, unknown>): Change {
  const exists = fs.existsSync(file)
  const before = exists ? pretty(readJSON(file)) : undefined
  if (!Object.keys(next).length) return exists ? { file, action: "delete", before } : { file, action: "unchanged" }
  const after = pretty(next)
  if (before === after) return { file, action: "unchanged" }
  return { file, action: exists ? "update" : "create", before, after }
}

export interface Target {
  readonly scope: "project" | "user"
  readonly settings: string
  readonly mcp?: string
  readonly skill: string
  /** Where an older install put the skill (skills/jude); removed on install and uninstall when it is ours. */
  readonly legacySkill: string
}

export function target(scope: string, dir: string, home = process.env.HOME || os.homedir()): Target {
  const skills = (base: string) => ({ skill: path.join(base, ".claude", "skills", SKILL_DIR, "SKILL.md"), legacySkill: path.join(base, ".claude", "skills", LEGACY_SKILL_DIR, "SKILL.md") })
  if (scope === "user") return { scope, settings: path.join(home, ".claude", "settings.json"), ...skills(home) }
  if (scope !== "project") throw new Error(`unknown scope ${scope} (project or user)`)
  return { scope, settings: path.join(dir, ".claude", "settings.json"), mcp: path.join(dir, ".mcp.json"), ...skills(dir) }
}

/** The real account home, whatever HOME says. Jude refuses to edit Claude Code's user settings there without --yes. */
const realHome = () => os.userInfo().homedir

export function guard(t: Target, yes: boolean) {
  const real = path.resolve(realHome())
  const touchesReal = path.resolve(t.settings).startsWith(path.join(real, ".claude") + path.sep)
  if (touchesReal && !yes)
    throw new Error(
      `refusing to edit ${t.settings}: that is your real Claude Code user settings file. ` +
        `Use the default project scope in a project directory, or pass --yes if you mean it.`,
    )
}

/**
 * Whether the scope holds an older install under the old names: its `.mcp.json` has a `jude` server that runs Jude
 * Code, or (no `jude` server there, or user scope) its settings carry Jude's own hooks.
 */
export function legacyInstall(t: Target) {
  const settings = readJSON(t.settings) as Settings
  const hooks = Object.values(settings.hooks ?? {}).some((groups) => groups.some((g) => g.hooks?.some(ours)))
  if (!t.mcp) return hooks
  const old = (readJSON(t.mcp) as { mcpServers?: Record<string, unknown> }).mcpServers?.[LEGACY_SERVER]
  return old === undefined ? hooks : ourServer(old)
}

function withoutLegacyServer(mcp: { mcpServers?: Record<string, unknown> }) {
  const servers = { ...(mcp.mcpServers ?? {}) }
  if (ourServer(servers[LEGACY_SERVER])) delete servers[LEGACY_SERVER]
  return servers
}

function legacySkillChange(t: Target): Change[] {
  return fs.existsSync(t.legacySkill) && fs.readFileSync(t.legacySkill, "utf8").includes(MARKER) ? [{ file: t.legacySkill, action: "delete", note: "older install" }] : []
}

export function planInstall(t: Target, options: { home?: string; skill?: boolean } = {}): Change[] {
  const changes: Change[] = []
  const settings = readJSON(t.settings) as Settings
  const legacy = legacyInstall(t)
  changes.push(plan(t.settings, withJude(settings, { home: options.home, approveMcp: t.scope === "project", legacy })))
  if (t.mcp) {
    const mcp = readJSON(t.mcp) as { mcpServers?: Record<string, unknown> }
    changes.push(plan(t.mcp, { ...mcp, mcpServers: { ...withoutLegacyServer(mcp), [SERVER]: mcpServer(options.home) } }))
  }
  changes.push(...legacySkillChange(t))
  if (options.skill !== false) {
    const exists = fs.existsSync(t.skill)
    const same = exists && fs.readFileSync(t.skill, "utf8") === SKILL
    changes.push({ file: t.skill, action: same ? "unchanged" : exists ? "update" : "create", after: SKILL })
  }
  return changes
}

export function planUninstall(t: Target): Change[] {
  const changes: Change[] = []
  const legacy = legacyInstall(t)
  if (fs.existsSync(t.settings)) changes.push(plan(t.settings, withoutJude(readJSON(t.settings) as Settings, { legacy })))
  if (t.mcp && fs.existsSync(t.mcp)) {
    const mcp = readJSON(t.mcp) as { mcpServers?: Record<string, unknown> }
    const servers = withoutLegacyServer(mcp)
    delete servers[SERVER]
    const next: Record<string, unknown> = { ...mcp, mcpServers: servers }
    if (!Object.keys(servers).length) delete next.mcpServers
    changes.push(plan(t.mcp, next))
  }
  if (fs.existsSync(t.skill) && fs.readFileSync(t.skill, "utf8").includes(MARKER)) changes.push({ file: t.skill, action: "delete" })
  changes.push(...legacySkillChange(t))
  return changes
}

export function apply(changes: Change[]) {
  for (const c of changes) {
    if (c.action === "unchanged") continue
    if (c.action === "delete") {
      fs.rmSync(c.file, { force: true })
      // Remove the directories we created, only if they are now empty.
      for (let dir = path.dirname(c.file); /\/\.claude(\/skills(\/(jude|judecode))?)?$/.test(dir); dir = path.dirname(dir)) {
        try {
          fs.rmdirSync(dir)
        } catch {
          break
        }
      }
      continue
    }
    fs.mkdirSync(path.dirname(c.file), { recursive: true })
    const tmp = `${c.file}.jude-tmp`
    fs.writeFileSync(tmp, c.after!)
    fs.renameSync(tmp, c.file)
  }
}

/** A readable description of the changes: what is added to or removed from each file. */
export function describe(changes: Change[]) {
  const lines: string[] = []
  for (const c of changes) {
    lines.push(`${c.action.toUpperCase().padEnd(9)} ${c.file}`)
    if (c.action === "unchanged" || c.action === "delete") continue
    const before = c.before ? c.before.split("\n") : []
    const after = (c.after ?? "").split("\n")
    const old = new Set(before)
    const neu = new Set(after)
    for (const l of before) if (!neu.has(l) && l.trim()) lines.push(`  - ${l}`)
    for (const l of after) if (!old.has(l) && l.trim()) lines.push(`  + ${l}`)
  }
  return lines.join("\n")
}

function mcpAddCommand(home?: string) {
  const s = mcpServer(home)
  return `claude mcp add --scope user ${SERVER} -e JUDE_CODE_HOME=${q(s.env.JUDE_CODE_HOME)} -- ${q(s.command)} ${s.args.map(q).join(" ")}`
}

function has(file: string, test: (s: Settings) => boolean) {
  try {
    return fs.existsSync(file) && test(readJSON(file) as Settings)
  } catch {
    return false
  }
}

export async function status(dir: string, home = process.env.HOME || os.homedir()) {
  const lines: string[] = []
  for (const scope of ["project", "user"] as const) {
    const t = target(scope, dir, home)
    const hooks = has(t.settings, (s) => Object.values(s.hooks ?? {}).some((groups) => groups.some((g) => g.hooks?.some(ours))))
    const events = hooks ? Object.entries((readJSON(t.settings) as Settings).hooks ?? {}).filter(([, gs]) => gs.some((g) => g.hooks?.some(ours))).map(([e]) => e) : []
    const server = t.mcp ? has(t.mcp, (s) => Boolean((s as { mcpServers?: Record<string, unknown> }).mcpServers?.[SERVER])) : undefined
    lines.push(
      `${scope.padEnd(8)} hooks: ${hooks ? events.join(", ") : "none"} (${t.settings})` +
        (t.mcp ? `\n         mcp server "${SERVER}": ${server ? "yes" : "no"} (${t.mcp})` : `\n         mcp server "${SERVER}": user scope lives in ~/.claude.json (check with \`claude mcp list\`)`),
    )
  }
  const handle = db()
  const row = handle.query("SELECT COUNT(*) AS n, COUNT(DISTINCT session) AS s, MAX(ts) AS last FROM calls WHERE provider = 'claude-code'").get() as { n: number; s: number; last: number | null }
  const routed = handle.query("SELECT route, COUNT(*) AS n FROM calls WHERE kind = 'router' AND agent = 'claude-code' GROUP BY route").all() as { route: string; n: number }[]
  lines.push(`call log: ${paths().db}`)
  lines.push(`  Claude Code steps logged: ${row.n} in ${row.s} sessions${row.last ? `, last ${new Date(row.last).toISOString()}` : ""}`)
  lines.push(`  routed through the ${SERVER} MCP tools: ${routed.length ? routed.map((r) => `${r.route} ${r.n}`).join(", ") : "none yet"}`)
  const registry = Registry.read()
  const active = Object.entries(registry.active)
  lines.push(active.length ? "models:" : "models: none promoted yet (everything stays with Claude)")
  for (const [ask, name] of active) {
    const url = registry.models[name]?.deployments.local?.url
    lines.push(`  ${ask} -> ${name}: ${url ? `${url} ${(await healthy(url, 500)) ? "up" : "DOWN"}` : "not deployed (judecode deploy " + name + " --target local)"}`)
  }
  return lines.join("\n")
}

export const HELP = `judecode claude-code install   [--dir D] [--scope project|user] [--dry-run] [--no-skill] [--yes]
judecode claude-code uninstall [--dir D] [--scope project|user] [--dry-run] [--yes] | --all   (--all: everywhere it was installed)
judecode claude-code status    [--dir D]
judecode claude-code hook | mcp   what Claude Code runs (the hook process and the MCP server); not for typing
  Add Jude to your own, unmodified Claude Code: an MCP server "judecode" (tools for your promoted, deployed models)
  and hooks that log each step into ${"~/.jude-code/calls.db"} so \`judecode stats\` mines Claude Code sessions too.
  Default scope is the project in --dir (default: the current directory). Every change is printed first.
  Re-running install replaces Jude's own entries, including ones an older install wrote.
  An older install (server "jude", tools mcp__jude__*) is migrated to the new names.
  Jude never reads, copies or proxies Claude Code's credentials or its API traffic. See packages/jude/CLAUDE_CODE.md.`

export async function command(args: string[]) {
  const [sub, ...rest] = args
  // What Claude Code runs. The source launcher (bin/judecode) sends these straight to hook.ts and mcp.ts; a compiled
  // judecode binary reaches them here.
  if (sub === "hook") return (await import("./hook.ts")).runHook()
  if (sub === "mcp") return (await import("./mcp.ts")).runServer()
  const { values } = parseArgs({
    args: rest,
    options: {
      dir: { type: "string" },
      scope: { type: "string", default: "project" },
      "dry-run": { type: "boolean", default: false },
      "no-skill": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
    },
  })
  if (sub === "uninstall" && values.all) {
    for (const place of places()) {
      const changes = fs.existsSync(place.dir) ? planUninstall(target(place.scope, place.dir)) : []
      if (!values["dry-run"]) {
        apply(changes)
        remember(place, false)
      }
      console.log(`${place.scope === "user" ? "user scope" : place.dir}\n${describe(changes) || "nothing to change"}`)
    }
    return 0
  }
  const dir = path.resolve(values.dir ?? process.cwd())
  if (sub === "status") {
    console.log(await status(dir))
    return 0
  }
  if (sub !== "install" && sub !== "uninstall") {
    console.log(HELP)
    return 2
  }
  try {
    const t = target(values.scope!, dir)
    if (t.scope === "project" && path.resolve(dir) === path.resolve(realHome()) && !values.yes)
      throw new Error("refusing: --dir is your home directory, whose .claude/settings.json is your user settings. Pick a project directory.")
    guard(t, values.yes!)
    const changes = sub === "install" ? planInstall(t, { skill: !values["no-skill"] }) : planUninstall(t)
    const verb = values["dry-run"] ? "would change (dry run, nothing written)" : sub === "install" ? "installing Jude for Claude Code" : "removing Jude from Claude Code"
    console.log(`${verb}; scope ${t.scope}${t.scope === "project" ? ` in ${dir}` : ""}`)
    console.log(describe(changes) || "nothing to change")
    if (!values["dry-run"]) {
      apply(changes)
      remember({ scope: t.scope, dir }, sub === "install")
    }
    if (sub === "install") {
      if (t.scope === "user") console.log(`\nThe user-scope MCP entry lives in ~/.claude.json, which Jude does not edit. Add it yourself with:\n  ${mcpAddCommand()}`)
      console.log(
        `\nHooks log into ${paths().db}. Interactive Claude Code asks once to approve the "${SERVER}" server from .mcp.json ` +
          `(enabledMcpjsonServers approves it once the folder is trusted); \`claude -p\` loads it without asking. ` +
          `Check with \`judecode claude-code status\`; undo with \`judecode claude-code uninstall\`.`,
      )
      if (t.scope === "project") console.log("These files hold paths on this computer, so keep them out of git.")
    } else if (t.scope === "user") console.log(`\nIf you added the MCP server with \`claude mcp add\`, remove it with: claude mcp remove --scope user ${SERVER}`)
    return 0
  } catch (error) {
    console.error(`judecode claude-code: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
