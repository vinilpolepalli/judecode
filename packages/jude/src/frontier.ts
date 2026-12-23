import Anthropic from "@anthropic-ai/sdk"
import fs from "node:fs"
import path from "node:path"
import { paths } from "./home.ts"

/**
 * Direct frontier calls Jude Code makes on its own behalf: the gate's comparison on the sealed holdout, cluster
 * naming, and the router's fallback when no OpenCode server is at hand. The frontier's text is only ever compared
 * against, never stored as a training label.
 *
 * Every call is priced and appended to the spend log (JUDE_SPEND_LOG, default ~/.jude-code/spend.jsonl), and calls
 * stop once the logged `jude-code-cli:` spend reaches JUDE_SPEND_CAP_USD (default 2).
 */

import { PRICES, price } from "./prices.ts"

export { price }

export const DEFAULT_MODEL = process.env.JUDE_FRONTIER_MODEL || "claude-haiku-5-5"

export function spendLog() {
  return process.env.JUDE_SPEND_LOG || path.join(paths().root, "spend.jsonl")
}

export function spent(file = spendLog()) {
  if (!fs.existsSync(file)) return 0
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const row = JSON.parse(line) as { what?: string; usd?: number }
        return row.what?.startsWith("jude-code-cli:") ? [row.usd ?? 0] : []
      } catch {
        return []
      }
    })
    .reduce((a, b) => a + b, 0)
}

export function cap() {
  return Number(process.env.JUDE_SPEND_CAP_USD ?? 2)
}

export function logSpend(what: string, model: string, input: number, output: number, usd: number) {
  const row = { t: new Date().toISOString(), what: `jude-code-cli:${what}`, model: PRICES[model]?.name ?? model, in: input, out: output, usd: Number(usd.toFixed(7)) }
  fs.mkdirSync(path.dirname(spendLog()), { recursive: true })
  fs.appendFileSync(spendLog(), JSON.stringify(row) + "\n")
}

export interface FrontierReply {
  readonly text: string
  readonly model: string
  readonly latencyMs: number
  readonly tokensIn: number
  readonly tokensOut: number
  readonly costUsd: number
}

let client: Anthropic | undefined

export function available() {
  return Boolean(process.env.ANTHROPIC_API_KEY)
}

/** One Messages API call. Throws when the spend cap is reached or no key is set. */
export async function complete(input: { system?: string; user: string; maxTokens?: number; model?: string; what: string }): Promise<FrontierReply> {
  const model = input.model ?? DEFAULT_MODEL
  if (!available()) throw new Error("no ANTHROPIC_API_KEY for a frontier call")
  const already = spent()
  if (already >= cap()) throw new Error(`spend cap reached: $${already.toFixed(4)} of $${cap()} logged in ${spendLog()}`)
  const workspace = process.env.ANTHROPIC_WORKSPACE_ID
  client ??= new Anthropic(workspace ? { defaultHeaders: { "anthropic-workspace-id": workspace } } : {})
  const started = Date.now()
  const response = await client.messages.create({
    model,
    max_tokens: input.maxTokens ?? 300,
    ...(input.system ? { system: input.system } : {}),
    messages: [{ role: "user", content: input.user }],
    output_config: { effort: "low" },
  })
  const text = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim()
  const tokensIn = (response.usage.input_tokens ?? 0) + (response.usage.cache_read_input_tokens ?? 0) + (response.usage.cache_creation_input_tokens ?? 0)
  const tokensOut = response.usage.output_tokens ?? 0
  const costUsd = price(model, tokensIn, tokensOut) ?? 0
  logSpend(input.what, model, tokensIn, tokensOut, costUsd)
  return { text, model, latencyMs: Date.now() - started, tokensIn, tokensOut, costUsd }
}
