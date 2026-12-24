import { parseArgs } from "node:util"

/** `judecode status | daemon | decisions | outcome`. Imported by ../cli.ts; heavy modules load on demand. */

export const DECISION_COMMANDS = ["status", "daemon", "decisions", "outcome"] as const

export const DECISION_HELP: Record<string, string> = {
  status: `judecode status   each decision type: records, labels, ON/OFF, gate numbers, and measured savings`,
  daemon: `judecode daemon start|stop|status   the background improver (launchd agent on a Mac, a supervised loop elsewhere).
                                    It trains the small models at low priority as new sessions come in
judecode daemon cycle [--force] [--settle-ms N] [--iters N]   run one improver cycle now (mine, train, gate, promote)
judecode daemon pass                                         look once for something new to learn from (what the loop does)
judecode daemon run [--once]                                  the loop itself (what start launches)
judecode daemon serve|unserve                                 start or stop the decision server by hand`,
  decisions: `judecode decisions [--type T] [--session S] [--limit N]   the latest decision records
judecode decisions train [<decisions.db>...]                 train on the labelled records here, on what judecode learn
                                                             made of your chats, and on any files named; gate each type
                                                             on sessions held out, and switch on only what passes
judecode decisions join [--settle-ms N]                     fill in labels from outcomes now
judecode decisions import <calls.db>...                     pool other homes' call logs into this one (per-task homes
                                                             of a benchmark, before an improver cycle)`,
  outcome: `judecode outcome <session> pass|fail [--detail TEXT]   an explicit verdict for a session (labels is_done and friends)`,
}

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : text + "\n")

export async function main(command: string, args: string[]): Promise<number> {
  if (command === "status") {
    out(await (await import("./status.ts")).render())
    return 0
  }
  if (command === "outcome") {
    const [session, verdict, ...rest] = args
    const { values } = parseArgs({ args: rest, options: { detail: { type: "string" } } })
    if (!session || (verdict !== "pass" && verdict !== "fail")) {
      out(DECISION_HELP.outcome!)
      return 2
    }
    const { resolve, join } = await import("./joiner.ts")
    resolve(session, verdict === "pass", values.detail)
    const r = join({ session, settleMs: 0 })
    out(`${session}: ${verdict}; ${r.labelled} records labelled`)
    return 0
  }
  if (command === "decisions") {
    if (args[0] === "import") {
      const { importLogs } = await import("./store.ts")
      for (const file of args.slice(1)) out(`${file}: ${JSON.stringify(importLogs(file))}`)
      return 0
    }
    if (args[0] === "train") {
      const { importLogs } = await import("./store.ts")
      for (const file of args.slice(1)) out(`${file}: ${importLogs(file).decisions} new decision records`)
      const r = await (await import("./daemon.ts")).cycle({ force: true, log: out })
      for (const [type, t] of Object.entries(r.types ?? {})) out(`${type}: ${t.on ? "ON" : "off"}${t.reasons.length ? ` (${t.reasons.join("; ")})` : ""}`)
      if (r.skipped) out(r.skipped)
      return r.skipped ? 1 : 0
    }
    if (args[0] === "join") {
      const { values } = parseArgs({ args: args.slice(1), options: { "settle-ms": { type: "string" } } })
      const r = (await import("./joiner.ts")).join({ settleMs: values["settle-ms"] ? Number(values["settle-ms"]) : undefined })
      out(`${r.labelled} labelled of ${r.checked} checked`)
      return 0
    }
    const { values } = parseArgs({ args, options: { type: { type: "string" }, session: { type: "string" }, limit: { type: "string", default: "20" } } })
    const Store = await import("./store.ts")
    const rows = Store.list({ type: values.type, session: values.session }).slice(-Number(values.limit))
    for (const r of rows)
      out(
        `${new Date(r.ts).toISOString().slice(0, 19)} ${r.type.padEnd(15)} step ${String(r.step ?? "-").padStart(3)} ${r.chooser.padEnd(6)} choice=${JSON.stringify(r.choice)} label=${JSON.stringify(r.label)} ${r.proposal ? `p=${r.proposal.p.toFixed(2)}` : ""} ${r.tag ?? ""}`,
      )
    return 0
  }
  if (command === "daemon") {
    const Daemon = await import("./daemon.ts")
    const [sub, ...rest] = args
    if (sub === "start") {
      const { improverOn } = await import("./policy.ts")
      if (!improverOn()) {
        out("the improver is off (judecode config improver on)")
        return 1
      }
      out(JSON.stringify(await Daemon.start()))
      return 0
    }
    if (sub === "stop") {
      out(JSON.stringify(await Daemon.stop()))
      return 0
    }
    if (sub === "status" || sub === undefined) {
      out(JSON.stringify(await Daemon.status(), null, 2))
      return 0
    }
    if (sub === "pass" || sub === "prepare") {
      const { pass, prepare } = await import("./pass.ts")
      const log = (text: string) => out(`${new Date().toISOString()} ${text}`)
      const r = sub === "prepare" ? await prepare() : await pass({ log: rest.includes("-v") ? log : undefined })
      if (r && "types" in r && r.types) log(`${r.promoted ? `promoted ${r.name}` : `trained ${r.name}, kept what was in use`} in ${r.seconds}s`)
      return 0
    }
    if (sub === "run") {
      const { values } = parseArgs({ args: rest, options: { once: { type: "boolean", default: false } } })
      await Daemon.runLoop({ once: values.once })
      return 0
    }
    if (sub === "cycle") {
      const { values } = parseArgs({ args: rest, options: { force: { type: "boolean", default: false }, "settle-ms": { type: "string" }, iters: { type: "string" } } })
      const r = await Daemon.cycle({ force: values.force, settleMs: values["settle-ms"] ? Number(values["settle-ms"]) : undefined, iters: values.iters ? Number(values.iters) : undefined, log: (l) => out(l) })
      out(JSON.stringify(r, null, 2))
      return 0
    }
    if (sub === "serve") {
      out(JSON.stringify(await (await import("./model.ts")).startServer()))
      return 0
    }
    if (sub === "unserve") {
      out(`stopped ${(await (await import("./model.ts")).stopServer()) ?? "nothing"}`)
      return 0
    }
  }
  out(DECISION_HELP[command] ?? "")
  return 2
}
