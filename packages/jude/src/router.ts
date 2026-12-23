import fs from "node:fs"
import { db } from "./db.ts"
import { commitFormatOK, degenerate } from "./metrics.ts"
import { recordCall } from "./record.ts"
import * as Registry from "./registry.ts"
import type { FrontierReply } from "./frontier.ts"

/**
 * The router. For an ask with a promoted Jude model that is deployed and healthy, the local model answers when its
 * confidence (exp of the mean token log-probability) clears the threshold the gate set on the validation set.
 * Otherwise the frontier answers. Every routed call is logged with route = local | local-fallback | frontier.
 */

export interface AskInput {
  readonly system?: string
  readonly user: string
  readonly session?: string
  readonly cwd?: string
  readonly maxTokens?: number
}

export interface Routed {
  readonly text: string
  readonly route: "local" | "local-fallback" | "frontier"
  readonly model: string
  readonly confidence?: number
  readonly latencyMs: number
  readonly localLatencyMs?: number
  readonly callID?: string
  readonly reason: string
}

export type Frontier = (system: string | undefined, user: string) => Promise<FrontierReply>

/** The ask's own output check (the gate's format metric). A local answer that fails it goes to the frontier. */
export const VALIDATORS: Record<string, (text: string) => boolean> = {
  "commit-message": (text) => commitFormatOK(text) && !degenerate(text),
}

export async function healthy(url: string, timeoutMs = 800) {
  try {
    const response = await fetch(`${url}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) })
    return response.ok
  } catch {
    return false
  }
}

export async function local(url: string, input: AskInput) {
  const started = Date.now()
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "default_model",
      messages: [...(input.system ? [{ role: "system", content: input.system }] : []), { role: "user", content: input.user }],
      max_tokens: input.maxTokens ?? 96,
      temperature: 0,
      logprobs: true,
      // Thinking off, as in training and scoring.
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`local model answered ${response.status}`)
  const body = (await response.json()) as {
    choices: { message: { content: string }; logprobs?: { content: { logprob: number }[] } }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const choice = body.choices[0]!
  const logprobs = choice.logprobs?.content.map((c) => c.logprob) ?? []
  const confidence = logprobs.length ? Math.exp(logprobs.reduce((a, b) => a + b, 0) / logprobs.length) : 0
  return {
    text: choice.message.content.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*?<\/think>/, "").trim(),
    confidence,
    latencyMs: Date.now() - started,
    tokensIn: body.usage?.prompt_tokens,
    tokensOut: body.usage?.completion_tokens,
  }
}

export async function route(ask: string, input: AskInput, frontier: Frontier, options: { forceFrontier?: boolean; file?: string; registry?: string } = {}): Promise<Routed> {
  const entry = Registry.activeFor(ask, options.registry)
  const deployment = entry?.deployments.local
  const log = (r: Routed, extra: { tokensIn?: number; tokensOut?: number; costUsd?: number; provider: string }) =>
    recordCall(
      {
        session: input.session,
        kind: "router",
        intent: ask,
        provider: extra.provider,
        model: r.model,
        cwd: input.cwd,
        instruction: `${ask}: ${input.user.slice(0, 300)}`,
        prompt: `${input.system ?? ""}\n${input.user}`,
        response: r.text,
        toolCalls: [],
        latencyMs: r.latencyMs,
        tokensIn: extra.tokensIn,
        tokensOut: extra.tokensOut,
        costUsd: extra.costUsd,
        route: r.route,
        routeModel: entry?.name,
        confidence: r.confidence,
      },
      options.file,
    )

  let reason = !entry ? "no promoted model for this ask" : !deployment?.url ? "model not deployed" : "forced to frontier"
  let tried: Awaited<ReturnType<typeof local>> | undefined
  if (entry && deployment?.url && !options.forceFrontier) {
    if (await healthy(deployment.url)) {
      tried = await local(deployment.url, input).catch(() => undefined)
      const threshold = entry.threshold ?? 1.01
      const valid = tried ? (VALIDATORS[ask]?.(tried.text) ?? tried.text.length > 0) : false
      if (tried && tried.confidence >= threshold && valid) {
        const r: Routed = { text: tried.text, route: "local", model: entry.name, confidence: tried.confidence, latencyMs: tried.latencyMs, reason: `confidence ${tried.confidence.toFixed(3)} >= ${threshold.toFixed(3)}` }
        return { ...r, callID: log(r, { tokensIn: tried.tokensIn, tokensOut: tried.tokensOut, costUsd: 0, provider: "jude-local" }) }
      }
      reason = !tried ? "local model errored" : !valid ? "local answer failed the format check" : `confidence ${tried.confidence.toFixed(3)} < ${threshold.toFixed(3)}`
    } else reason = "local model not reachable"
  }
  const started = Date.now()
  const reply = await frontier(input.system, input.user)
  markInner(started, input.system, options.file)
  const r: Routed = {
    text: reply.text,
    route: tried ? "local-fallback" : "frontier",
    model: reply.model,
    confidence: tried?.confidence,
    latencyMs: Date.now() - started + (tried?.latencyMs ?? 0),
    localLatencyMs: tried?.latencyMs,
    reason,
  }
  return { ...r, callID: log(r, { tokensIn: reply.tokensIn, tokensOut: reply.tokensOut, costUsd: reply.costUsd, provider: "frontier" }) }
}

/** The frontier fallback's own model call is logged by the tap too; tag it so `judecode stats` counts the ask once. */
function markInner(since: number, system: string | undefined, file?: string) {
  if (!system) return
  try {
    db(file)
      .query("UPDATE calls SET route = 'router-inner' WHERE kind = 'generate' AND ts >= ? AND instruction LIKE ?")
      .run(since - 50, `${system.slice(0, 40).replace(/[%_]/g, "")}%`)
  } catch {}
}

export async function status(registryFile?: string) {
  const registry = Registry.read(registryFile)
  const lines: string[] = []
  const asks = new Set([...Object.keys(registry.active), ...Object.values(registry.models).map((m) => m.ask)])
  for (const ask of asks) {
    const entry = Registry.activeFor(ask, registryFile)
    const url = entry?.deployments.local?.url
    const up = url ? await healthy(url) : false
    lines.push(
      `${ask.padEnd(16)} -> ${entry ? `${entry.name} (threshold ${entry.threshold?.toFixed(3) ?? "n/a"}) ${url ? `${url} ${up ? "up" : "DOWN"}` : "not deployed"}` : "frontier (no promoted model)"}`,
    )
  }
  return lines.length ? lines.join("\n") : "No asks have a model yet; everything goes to the frontier."
}

export async function command(args: string[]) {
  const [sub, ask, file] = args
  if (!sub) {
    console.log(await status())
    return 0
  }
  if (sub === "ask" && ask && file) {
    const user = file === "-" ? await Bun.stdin.text() : fs.readFileSync(file, "utf8")
    const { complete } = await import("./frontier.ts")
    const { SYSTEMS } = await import("./commit.ts")
    const system = SYSTEMS[ask]
    const result = await route(ask, { system, user, cwd: process.cwd() }, (s, u) => complete({ system: s, user: u, maxTokens: 300, what: `router:${ask}` }))
    console.log(result.text)
    console.error(`[judecode router] ${result.route} via ${result.model}: ${result.reason}; ${result.latencyMs} ms`)
    return 0
  }
  console.log("usage: judecode router | judecode router ask <ask> <file|->")
  return 2
}
