import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { db, fastMode, logText, setSetting, setting } from "./db.ts"
import { root } from "./home.ts"
import { cluster, load, nameClusters, table } from "./mine.ts"
import { refresh } from "./outcomes.ts"
import * as Registry from "./registry.ts"
import { DECISION_COMMANDS, DECISION_HELP } from "./decisions/cli.ts"

/** Jude Code's own commands. packages/cli/src/index.ts hands these argv over before OpenCode's parser runs. */
export const COMMANDS = new Set(["stats", "models", "deploy", "router", "commit", "calls", "config", "claude-code", "learn", "setup", "skill", "update", "upgrade", "uninstall", ...DECISION_COMMANDS])

const UPDATE_HELP = `judecode update [VERSION] [--check]   install the latest release, or VERSION; --check only says whether there is one
  Your settings, call log and models stay. The new binary is checked before it replaces the old one.`

const HELP: Record<string, string> = {
  setup: `judecode setup          find the model access you already have, pick one, and choose what judecode may keep
judecode setup --list   only show what is there: API keys in the environment, AWS profiles, past sessions
judecode setup --yes    take the first one found, with no questions
judecode setup --yes --learn   the same, and learn from the past and new sessions of the coding agents found here`,
  skill: `judecode skill   print the judecode skill (SKILL.md) for Claude Code or Codex
  Claude Code: mkdir -p ~/.claude/skills/judecode && judecode skill > ~/.claude/skills/judecode/SKILL.md
  Codex:       mkdir -p ~/.agents/skills/judecode && judecode skill > ~/.agents/skills/judecode/SKILL.md`,
  update: UPDATE_HELP,
  upgrade: UPDATE_HELP,
  uninstall: `judecode uninstall [--purge]
  Remove judecode: the background processes, the Claude Code add-on in every project it was added to, the PATH line and
  the program. Your data in ~/.jude-code stays unless you add --purge.`,
  stats: `judecode stats [--days N] [--limit N] [--min N] [--threshold T] [--name] [--json] [--reindex]
  Group logged model calls into repeated asks (any kind of ask) and show calls, share, average wait, cost, how many
  were answered locally, and which outcome signal can label each. --name asks one cheap model call to name them.`,
  models: `judecode models                          list built models and which one serves each ask
judecode models build <ask> [--repo PATH[@REF]]... [--labels any|human] [--iters N] [--frontier-limit N] [--resume NAME]
                      [--holdout N] [--valid N] [--extra-train PATH[@REF]]... [--extra-max N] [--primary-repeat N]
                                      mine labels, train a LoRA, gate it on the sealed holdout, promote if it ties or wins
                                      --labels any (default): every commit you kept, AI-drafted ones included;
                                      human: only messages with no AI co-author and not from an agent session.
                                      Jude's own suggestions are never labels. --extra-train adds another repo's
                                      history to training only, when yours is small.
judecode models report <name>            the gate's numbers for a model
judecode models rollback <name|ask>      retire a model; the ask goes back to the previous one, or to the frontier
judecode models promote <name>           re-promote a model whose gate passed (after a rollback)`,
  deploy: `judecode deploy <model> --target local [--port P]     serve it (mlx_lm.server, OpenAI-compatible) and route to it
judecode deploy <model> --target cloudflare|aws       dry run: print the exact steps, run nothing
judecode deploy stop <model>                          stop the local server`,
  router: `judecode router                    which asks route where, with thresholds and health
judecode router ask <ask> <file|->  answer one ask through the router (local when promoted and confident, else frontier)`,
  commit: `judecode commit [--apply] [--frontier-only]
  Draft a commit message for the staged diff through the router. --apply runs git commit with it; later, Jude
  checks whether you kept or edited it (the commit_kept outcome).`,
  calls: `judecode calls [--limit N] [--session ID] [--ask ASK]   the latest logged calls`,
  "claude-code": `judecode claude-code install|uninstall|status [--dir D] [--scope project|user] [--dry-run]
  Add Jude to your own Claude Code (MCP server + hooks); see packages/jude/CLAUDE_CODE.md.`,
  config: `judecode config log on|off         keep (on, default) or drop (off) full prompt and response text in calls.db
judecode config decisions on|off   let gated decision models decide (on, default) or let the agent decide everything
judecode config improver on|off    train small models in the background (on, default) or not
judecode config learn on|off       also from new sessions of your other coding agents, as they come (off until you say so)
judecode config fast on|off        new sessions on Claude Sonnet 5.5 start in fast mode: medium effort, which is faster and
                                   cheaper and solves somewhat fewer tasks (off, default)
judecode config trim off|all|ask   long tool output: sent whole (default), trimmed, or trimmed when Jude says so
judecode config ui new|classic     the terminal UI that judecode opens (new, default); judecode --classic opens the classic one once
judecode config show`,
  learn: `judecode learn [--from claude-code|codex|opencode|capy]... [--dir D] [--skip-with REGEX] [--skip-in FOLDER]...
               [--without FILE] [--types T,T] [--pulls DATE]
  Turn the coding-agent sessions already on this computer into labelled decisions for the local model. Reads them where
  each agent keeps them (all by default; --dir reads one agent's files from somewhere else), removes secrets, and writes
  only to ~/.jude-code/chats. Nothing is sent anywhere. Ctrl-C stops it; the next run goes on from there and reads only
  what is new. --skip-with leaves out every session with text that matches, --skip-in every session run in that folder,
  and --without the projects listed in a file. --pulls also asks GitHub, through gh, about your own pull requests since
  that date.
judecode learn --capy-export       Capy keeps its threads in the cloud: this prints a program that saves yours here. Give
                                   it to a Capy thread on this computer to run, then run judecode learn
judecode learn --status            what has been learned so far
judecode learn --forget            delete all of it`,
  ...DECISION_HELP,
}

function out(text: string) {
  process.stdout.write(text.endsWith("\n") ? text : text + "\n")
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  if (!command || !COMMANDS.has(command)) return 2
  if (process.env.JUDE_CALLER_CWD) process.chdir(process.env.JUDE_CALLER_CWD)
  if (rest.includes("--help") || rest.includes("-h")) {
    out(HELP[command] ?? "")
    return 0
  }
  switch (command) {
    case "stats":
      return stats(rest)
    case "calls":
      return calls(rest)
    case "config":
      return config(rest)
    case "models":
      return models(rest)
    case "deploy":
      return (await import("./deploy.ts")).command(rest)
    case "router":
      return (await import("./router.ts")).command(rest)
    case "commit":
      return (await import("./commit.ts")).command(rest)
    case "status":
    case "daemon":
    case "decisions":
    case "outcome":
      return (await import("./decisions/cli.ts")).main(command, rest)
    case "claude-code":
      return (await import("./claude-code/install.ts")).command(rest)
    case "learn":
      return (await import("./chats/learn.ts")).command(rest)
    case "setup": {
      const { values } = parseArgs({ args: rest, options: { list: { type: "boolean" }, yes: { type: "boolean", short: "y" }, learn: { type: "boolean" } } })
      return (await import("./onboarding.ts")).setup(values)
    }
    case "skill":
      out((await import("./claude-code/install.ts")).SKILL_FILE)
      return 0
    case "update":
    case "upgrade":
      return installer(["--update", ...rest.flatMap((arg) => (arg.startsWith("-") ? [arg] : ["--version", arg]))])
    case "uninstall":
      return installer(["--uninstall", ...rest])
  }
  return 2
}

/** Updating and removing are the install script's work: it left a copy of itself next to what it installed. */
function installer(args: string[]) {
  const script = path.join(root(), "install.sh")
  if (fs.existsSync(script)) return Bun.spawn(["sh", script, ...args], { stdio: ["inherit", "inherit", "inherit"] }).exited
  out("This copy was not put here by the install script. Installed with npm or bun: npm install -g judecode@latest, or npm uninstall -g judecode. From source: git pull, or delete the checkout.")
  return 2
}

async function stats(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      days: { type: "string" },
      limit: { type: "string", default: "20" },
      min: { type: "string", default: "2" },
      threshold: { type: "string" },
      name: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      reindex: { type: "boolean", default: false },
    },
  })
  if (values.reindex) out(`re-signed ${(await import("./record.ts")).reindex()} calls from their stored text`)
  refresh()
  const calls = load({ sinceDays: values.days ? Number(values.days) : undefined })
  if (calls.length === 0) {
    out("No calls logged yet. Use `judecode` or `judecode run` and every model call lands in ~/.jude-code/calls.db.")
    return 0
  }
  const clusters = cluster(calls, { threshold: values.threshold ? Number(values.threshold) : undefined })
  if (values.name) {
    const { complete, available } = await import("./frontier.ts")
    if (!available()) out("(--name needs ANTHROPIC_API_KEY; showing generated labels)")
    else await nameClusters(clusters, (prompt) => complete({ user: prompt, maxTokens: 400, what: "stats-name" }).then((r) => r.text))
  }
  if (values.json) {
    out(JSON.stringify(clusters.map(({ calls, ...c }) => ({ ...c, calls: calls.length })), null, 2))
    return 0
  }
  const total = calls.reduce((s, c) => s + (c.cost_usd ?? 0), 0)
  out(`${calls.length} calls in ${new Set(calls.map((c) => c.session)).size} sessions, $${total.toFixed(4)}, ${clusters.length} asks`)
  out(table(clusters, { limit: Number(values.limit), min: Number(values.min) }))
  const active = Registry.read().active
  if (Object.keys(active).length) out(`\nlocal models serving: ${Object.entries(active).map(([a, m]) => `${a} -> ${m}`).join(", ")}`)
  return 0
}

function calls(args: string[]) {
  const { values } = parseArgs({ args, options: { limit: { type: "string", default: "20" }, session: { type: "string" }, ask: { type: "string" } } })
  const rows = db()
    .query(
      `SELECT ts, session, kind, intent, provider, model, route, latency_ms, tokens_in, tokens_out, cost_usd, confidence, substr(template, 1, 50) AS template
       FROM calls WHERE (?1 IS NULL OR session = ?1) AND (?2 IS NULL OR intent = ?2 OR ask = ?2) ORDER BY ts DESC LIMIT ?3`,
    )
    .all(values.session ?? null, values.ask ?? null, Number(values.limit)) as Record<string, unknown>[]
  for (const r of rows.reverse())
    out(
      `${new Date(Number(r.ts)).toISOString().slice(0, 19)}  ${String(r.kind).padEnd(9)} ${String(r.intent).padEnd(16)} ${String(r.route).padEnd(8)} ${`${r.provider}/${r.model}`.padEnd(32)} ${String(r.latency_ms ?? "-").padStart(6)}ms  in ${r.tokens_in ?? "-"} out ${r.tokens_out ?? "-"}  $${Number(r.cost_usd ?? 0).toFixed(5)}${r.confidence !== null ? `  conf ${Number(r.confidence).toFixed(2)}` : ""}  ${r.template}`,
    )
  return 0
}

/** The terminal UI remembers the last effort picked for each model. The setting just changed, so it goes first again. */
function forgetEffort() {
  const file = path.join(root(), "state", "model.json")
  if (!fs.existsSync(file)) return
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { variant?: Record<string, string> }
  const variant = Object.fromEntries(Object.entries(saved.variant ?? {}).filter(([model]) => !/claude-sonnet-5[.-]5(?!\d)/.test(model)))
  const next = `${file}.${process.pid}.tmp`
  fs.writeFileSync(next, JSON.stringify({ ...saved, variant }, null, 2))
  fs.renameSync(next, file)
}

async function config(args: string[]) {
  const [key, value] = args
  if (key === "log" && (value === "on" || value === "off")) {
    setSetting("log.text", value)
    out(value === "off" ? "Call log keeps sizes and hashes only; full prompt and response text is no longer stored." : "Call log keeps full prompt and response text locally.")
    return 0
  }
  if ((key === "decisions" || key === "improver" || key === "learn") && (value === "on" || value === "off")) {
    setSetting(key, value)
    out(`${key} ${value}`)
    return 0
  }
  if (key === "fast" && (value === "on" || value === "off")) {
    setSetting(key, value)
    forgetEffort()
    out(
      value === "on"
        ? "fast on: new sessions on Claude Sonnet 5.5 start at medium effort. That is faster and cheaper, and it solves somewhat fewer tasks."
        : "fast off",
    )
    return 0
  }
  if (key === "trim" && (value === "off" || value === "all" || value === "ask")) {
    setSetting(key, value)
    out(`trim ${value}`)
    return 0
  }
  if (key === "stop" && (value === "ask" || value === "always")) {
    setSetting(key, value)
    out(`stop ${value}`)
    return 0
  }
  if (key === "ui" && (value === "new" || value === "classic")) {
    setSetting(key, value)
    out(`ui ${value}`)
    return 0
  }
  if (key === "show" || key === undefined) {
    const { decisionsOn, improverOn, learningOn, stopMode, trimMode } = await import("./decisions/policy.ts")
    out(`log text: ${logText() ? "on" : "off"}\nfast: ${fastMode() ? "on" : "off"}\ndecisions: ${decisionsOn() ? "on" : "off"}\nimprover: ${improverOn() ? "on" : "off"}\nlearn: ${learningOn() ? "on" : "off"}\ntrim: ${trimMode()}\nstop: ${stopMode()}\nui: ${setting("ui") ?? "new"}`)
    return 0
  }
  out(HELP.config!)
  return 2
}

async function models(args: string[]) {
  const [sub, target, ...rest] = args
  if (!sub) {
    const registry = Registry.read()
    const entries = Object.values(registry.models)
    if (!entries.length) {
      out("No models yet. Try `judecode stats` to see repeated asks, then `judecode models build commit-message`.")
      return 0
    }
    for (const m of entries) {
      const g = m.gate as { local?: { rougeL: number }; frontier?: { rougeL: number } } | undefined
      out(
        `${m.name.padEnd(22)} ${m.status.padEnd(9)} ${registry.active[m.ask] === m.name ? "ACTIVE " : "       "} ask=${m.ask} base=${m.base} ` +
          `holdout ROUGE-L ${g?.local?.rougeL ?? "-"} vs frontier ${g?.frontier?.rougeL ?? "-"}` +
          `${Object.keys(m.deployments).length ? `  deployed: ${Object.entries(m.deployments).map(([t, d]) => (d.dryRun ? `${t} (dry run only)` : t)).join(", ")}` : ""}`,
      )
    }
    return 0
  }
  if (sub === "build") {
    if (!target) {
      out(HELP.models!)
      return 2
    }
    const { values } = parseArgs({
      args: rest,
      options: {
        repo: { type: "string", multiple: true },
        "extra-train": { type: "string", multiple: true },
        "extra-max": { type: "string" },
        "primary-repeat": { type: "string" },
        holdout: { type: "string" },
        valid: { type: "string" },
        labels: { type: "string", default: "any" },
        iters: { type: "string" },
        base: { type: "string" },
        "frontier-model": { type: "string" },
        "frontier-limit": { type: "string" },
        resume: { type: "string" },
      },
    })
    if (values.labels !== "any" && values.labels !== "human") {
      out(`--labels must be any (default: kept commits, AI-drafted ones included) or human`)
      return 2
    }
    const num = (v: string | undefined) => (v === undefined ? undefined : Number(v))
    const { build } = await import("./factory.ts")
    const name = await build(target, {
      repos: values.repo,
      extraTrain: values["extra-train"],
      extraMax: num(values["extra-max"]),
      primaryRepeat: num(values["primary-repeat"]),
      holdout: num(values.holdout),
      valid: num(values.valid),
      labels: values.labels,
      iters: values.iters ? Number(values.iters) : undefined,
      base: values.base,
      frontierModel: values["frontier-model"],
      frontierLimit: values["frontier-limit"] ? Number(values["frontier-limit"]) : undefined,
      resume: values.resume,
    })
    return name ? 0 : 1
  }
  if (sub === "regate" && target) {
    out((await import("./factory.ts")).regate(target))
    return 0
  }
  if (sub === "report" && target) {
    out((await import("./factory.ts")).report(target))
    return 0
  }
  if (sub === "promote" && target) {
    // Only a model whose gate passed can be promoted again (after a rollback); the gate is never skipped.
    const entry = Registry.read().models[target]
    const gate = entry?.gate as { decision?: { promote?: boolean } } | undefined
    if (!entry || !gate?.decision?.promote) {
      out(`${target} did not pass its gate, so it cannot be promoted`)
      return 1
    }
    Registry.promote(target)
    out(`${target} serves ${entry.ask} again`)
    return 0
  }
  if (sub === "rollback" && target) {
    const result = Registry.rollback(target)
    const entry = Registry.read().models[result.retired]
    if (entry?.deployments.local) await (await import("./deploy.ts")).stopLocal(result.retired)
    out(`retired ${result.retired}; ${entry?.ask ?? target} now routes to ${result.active}`)
    return 0
  }
  out(HELP.models!)
  return 2
}
