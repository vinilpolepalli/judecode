#!/usr/bin/env bun
/**
 * The `judecode` MCP server for Claude Code (stdio, newline-delimited JSON-RPC 2.0; https://modelcontextprotocol.io).
 *
 * It exposes one tool per ask that has a promoted Jude model with a local deployment (today `jude_commit_message`),
 * plus `jude_models`, which lists the models and the asks Jude has mined. A tool answers through the existing router:
 * the local model answers when it is confident and its answer passes the ask's format check. Otherwise the tool says
 * so and Claude writes the answer itself. In this add-on the frontier IS the caller (the user's own Claude Code), so
 * the server never calls any model API and never sees a credential. Each routed call is logged (route = local,
 * local-fallback or frontier) in calls.db.
 */
import { SYSTEMS, suggest } from "../commit.ts"
import { cluster, load } from "../mine.ts"
import * as Registry from "../registry.ts"
import { healthy, route, type Frontier } from "../router.ts"

export const SERVER = { name: "judecode", version: "0.1.0" }

export const INSTRUCTIONS =
  "Jude runs small models the user trained on their own work, locally on this machine. When one fits the task, call " +
  "its tool before writing the answer yourself: for a commit message, stage the changes (git add) and call " +
  "jude_commit_message, then use the message it returns as is with `git commit -F` or `-m`. If a tool replies that " +
  "it is not confident, write the answer yourself as usual. jude_models lists the models and the asks Jude has seen."

interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly ask?: string
}

const toolName = (ask: string) => `jude_${ask.replace(/[^a-z0-9]+/gi, "_")}`

/** The frontier side of the router, inside Claude Code: hand the ask back to the caller. No model API call. */
export const CALLER: Frontier = async () => ({ text: "", model: "claude-code", latencyMs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 })

/** Asks with a promoted model that has a local deployment, as tools. */
export function tools(registryFile?: string): Tool[] {
  const registry = Registry.read(registryFile)
  const list: Tool[] = [
    {
      name: "jude_models",
      description: "List the user's Jude models (which ask each serves, its gate result, whether its local server is up) and the repeated asks Jude has mined from their sessions.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ]
  for (const ask of Object.keys(registry.active)) {
    const entry = Registry.activeFor(ask, registryFile)
    if (!entry?.deployments.local?.url) continue
    if (ask === "commit-message")
      list.push({
        ask,
        name: toolName(ask),
        description:
          `Draft a git commit message with the user's own local model (${entry.name}, trained on commit messages they kept). ` +
          "Stage the changes first; the tool reads `git diff --cached` in cwd itself. Pass `diff` only when nothing can be staged. " +
          "Returns the message when the model is confident, or tells you to write it yourself.",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string", description: "Repository directory (default: the project directory)." },
            diff: { type: "string", description: "Optional diff, used only when nothing is staged." },
          },
          additionalProperties: false,
        },
      })
    else
      list.push({
        ask,
        name: toolName(ask),
        description: `Answer the "${ask}" ask with the user's own local Jude model (${entry.name}). Returns its answer when confident, or tells you to answer yourself.`,
        inputSchema: { type: "object", properties: { input: { type: "string", description: "The ask's input." } }, required: ["input"], additionalProperties: false },
      })
  }
  return list
}

type Content = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }

const text = (body: string, structured?: Record<string, unknown>, isError = false): Content => ({
  content: [{ type: "text", text: body }],
  ...(structured ? { structuredContent: structured } : {}),
  ...(isError ? { isError } : {}),
})

export async function models(options: { registryFile?: string; file?: string } = {}) {
  const registry = Registry.read(options.registryFile)
  const lines: string[] = []
  const entries = Object.values(registry.models)
  const out: Record<string, unknown>[] = []
  for (const m of entries) {
    const url = m.deployments.local?.url
    const up = url ? await healthy(url, 500) : false
    const g = m.gate as { local?: { rougeL?: number }; frontier?: { rougeL?: number } } | undefined
    const active = registry.active[m.ask] === m.name
    out.push({ name: m.name, ask: m.ask, status: m.status, active, localUrl: url ?? null, up, threshold: m.threshold ?? null, holdout: { local: g?.local?.rougeL ?? null, frontier: g?.frontier?.rougeL ?? null }, tool: active && url ? toolName(m.ask) : null })
    lines.push(
      `- ${m.name}: ask ${m.ask}, ${m.status}${active ? " (active)" : ""}, ${url ? `local ${up ? "up" : "DOWN"} at ${url}` : "not deployed"}, ` +
        `holdout ROUGE-L ${g?.local?.rougeL ?? "-"} vs frontier ${g?.frontier?.rougeL ?? "-"}${active && url ? `; tool ${toolName(m.ask)}` : ""}`,
    )
  }
  let asks: { ask: string; calls: number; share: number; signal: string }[] = []
  try {
    asks = cluster(load({ file: options.file, sinceDays: 30 }), { file: options.file })
      .filter((c) => c.calls.length >= 2)
      .slice(0, 10)
      .map((c) => ({ ask: c.label, calls: c.calls.length, share: Number(c.share.toFixed(3)), signal: c.labelSource }))
  } catch {}
  const body = [
    entries.length ? "Jude models:" : "No Jude models yet.",
    ...lines,
    "",
    asks.length ? "Most repeated asks in the last 30 days:" : "No repeated asks mined yet.",
    ...asks.map((a) => `- ${a.ask}: ${a.calls} calls (${(a.share * 100).toFixed(1)}%); labels from ${a.signal}`),
  ].join("\n")
  return text(body, { models: out, asks })
}

export async function call(name: string, args: Record<string, unknown>, options: { registryFile?: string; file?: string; cwd?: string } = {}): Promise<Content> {
  if (name === "jude_models") return models(options)
  const tool = tools(options.registryFile).find((t) => t.name === name)
  if (!tool?.ask) return text(`Unknown tool ${name}. Call jude_models to see what is available.`, undefined, true)
  const cwd = typeof args.cwd === "string" && args.cwd ? args.cwd : options.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd()
  if (tool.ask === "commit-message") {
    const result = await suggest(cwd, CALLER, { diff: typeof args.diff === "string" ? args.diff : undefined })
    if (!result) return text("Nothing is staged in " + cwd + " and no diff was passed. Stage the changes (git add) and call again.", { route: "none" }, true)
    return answer(result)
  }
  const input = String(args.input ?? "")
  const result = await route(tool.ask, { system: SYSTEMS[tool.ask], user: input, cwd }, CALLER, { file: options.file, registry: options.registryFile })
  return answer(result)
}

function answer(result: Awaited<ReturnType<typeof route>>) {
  const meta = { route: result.route, model: result.model, confidence: result.confidence ?? null, latencyMs: result.latencyMs, reason: result.reason, callID: result.callID ?? null }
  if (result.route === "local")
    return text(`${result.text}\n\n[jude: answered locally by ${result.model}, confidence ${result.confidence?.toFixed(2)}, ${result.latencyMs} ms]`, { ...meta, text: result.text })
  return text(`Jude's local model is not confident here (${result.reason}). Write it yourself.`, meta)
}

interface Message {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: Record<string, unknown>
}

export async function respond(message: Message, options: { registryFile?: string; file?: string; cwd?: string } = {}) {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result })
  const fail = (code: number, msg: string) => ({ jsonrpc: "2.0", id: message.id ?? null, error: { code, message: msg } })
  const isRequest = message.id !== undefined && message.id !== null
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      })
    case "ping":
      return reply({})
    case "tools/list":
      return reply({ tools: tools(options.registryFile).map(({ ask: _, ...t }) => t) })
    case "tools/call": {
      const name = String(message.params?.name ?? "")
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>
      try {
        return reply(await call(name, args, options))
      } catch (error) {
        // A failing tool is a tool result, not a protocol error, so Claude can fall back to writing it itself.
        return reply(text(`Jude could not answer (${error instanceof Error ? error.message : String(error)}). Write it yourself.`, undefined, true))
      }
    }
    case "resources/list":
      return reply({ resources: [] })
    case "prompts/list":
      return reply({ prompts: [] })
  }
  if (!isRequest) return undefined // notifications (initialized, cancelled, ...)
  return fail(-32601, `method not found: ${message.method}`)
}

export async function serve(input: ReadableStream<Uint8Array> = Bun.stdin.stream(), write: (line: string) => void = (l) => process.stdout.write(l)) {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of input) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline: number
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message: Message
      try {
        message = JSON.parse(line)
      } catch {
        write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n")
        continue
      }
      const out = await respond(message)
      if (out) write(JSON.stringify(out) + "\n")
    }
  }
}

/** Serve MCP on stdin and stdout until stdin closes. stdout is the protocol channel; anything else goes to stderr. */
export async function runServer() {
  console.log = (...args: unknown[]) => console.error(...args)
  await serve()
  return 0
}

if (import.meta.main) await runServer()

