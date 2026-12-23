import { db } from "./db.ts"
import { cosine, embed } from "./metrics.ts"
import { extension } from "./signature.ts"

/**
 * Ask mining for any kind of ask. Calls with the same signature (intent + instruction template) form exact groups;
 * groups whose local embeddings are close merge into one cluster. Nothing here knows a fixed list of asks.
 */

export interface MinedCall {
  readonly id: string
  readonly session: string | null
  readonly ts: number
  readonly kind: string
  readonly intent: string
  readonly template: string
  readonly ask: string
  readonly files: string
  readonly latency_ms: number | null
  readonly cost_usd: number | null
  readonly tokens_in: number | null
  readonly tokens_out: number | null
  readonly route: string
}

export interface Cluster {
  readonly id: string
  readonly label: string
  readonly intent: string
  readonly templates: string[]
  readonly calls: MinedCall[]
  readonly share: number
  readonly avgLatencyMs: number
  readonly costUsd: number
  readonly signals: Record<string, { readonly n: number; readonly mean: number }>
  readonly labelSource: string
  readonly routed: number
  name?: string
}

/** Where training labels for an ask can come from. Never frontier text: only what the user kept or what ran. */
export function labelSource(intent: string, signals: Cluster["signals"]) {
  if (intent === "commit-message" || intent === "commit-amend" || intent === "commit-suggestion")
    return "git history: the messages you kept (commit_kept)"
  if (intent === "pr-message") return "git history: PR titles you merged"
  if (intent === "run-tests") return "test runs: which tests ran and passed or failed (tests_after)"
  if (intent === "multi-edit" || intent === "edit") return "edits you kept, then green tests (edit_kept, tests_after)"
  if (intent === "locate" || intent === "read") return "files the kept edit touched next in the session (edit_kept)"
  const available = Object.keys(signals)
  return available.length ? `outcome signals: ${available.join(", ")}` : "none yet (no outcome signal seen)"
}

function vector(call: MinedCall) {
  const exts = (JSON.parse(call.files || "[]") as string[]).map(extension).join(" ")
  // Clusters are already split by intent, so the vector only has to tell instruction templates apart.
  return embed([
    [call.template.replace(/[<>]/g, ""), 1],
    [exts, 0.3],
  ])
}

export function load(options: { file?: string; sinceDays?: number; includeRouted?: boolean } = {}) {
  const since = options.sinceDays ? Date.now() - options.sinceDays * 86_400_000 : 0
  return db(options.file)
    .query(
      `SELECT id, session, ts, kind, intent, template, ask, files, latency_ms, cost_usd, tokens_in, tokens_out, route
       FROM calls WHERE ts >= ? AND route != 'router-inner' ORDER BY ts`,
    )
    .all(since) as MinedCall[]
}

export function cluster(calls: ReadonlyArray<MinedCall>, options: { threshold?: number; file?: string } = {}): Cluster[] {
  const threshold = options.threshold ?? 0.3
  const groups = new Map<string, MinedCall[]>()
  for (const call of calls) groups.set(call.ask, [...(groups.get(call.ask) ?? []), call])

  const clusters: { centroid: Float64Array; intent: string; members: MinedCall[][] }[] = []
  for (const group of [...groups.values()].sort((a, b) => b.length - a.length)) {
    const v = vector(group[0]!)
    // Different intents never merge: "run the tests" and "commit this" are different asks however alike the words.
    const home = clusters
      .filter((c) => c.intent === group[0]!.intent)
      .map((c) => ({ c, s: cosine(c.centroid, v) }))
      .sort((a, b) => b.s - a.s)[0]
    if (home && home.s >= threshold) {
      const n = home.c.members.reduce((sum, m) => sum + m.length, 0)
      const merged = home.c.centroid.map((x, i) => (x * n + v[i]! * group.length) / (n + group.length))
      const norm = Math.sqrt(merged.reduce((s, x) => s + x * x, 0)) || 1
      home.c.centroid = merged.map((x) => x / norm)
      home.c.members.push(group)
    } else clusters.push({ centroid: v, intent: group[0]!.intent, members: [group] })
  }

  const total = calls.length || 1
  const handle = db(options.file)
  return clusters
    .map((c) => {
      const members = c.members.flat()
      const ids = members.map((m) => m.id)
      const signals: Record<string, { n: number; mean: number }> = {}
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500)
        const rows = handle
          .query(`SELECT signal, COUNT(*) AS n, AVG(value) AS mean FROM outcomes WHERE call_id IN (${chunk.map(() => "?").join(",")}) GROUP BY signal`)
          .all(...chunk) as { signal: string; n: number; mean: number }[]
        for (const row of rows) {
          const prev = signals[row.signal]
          signals[row.signal] = prev
            ? { n: prev.n + row.n, mean: (prev.mean * prev.n + row.mean * row.n) / (prev.n + row.n) }
            : { n: row.n, mean: row.mean }
        }
      }
      const templates = c.members.map((m) => m[0]!.template).filter(Boolean)
      const latencies = members.flatMap((m) => (m.latency_ms === null ? [] : [m.latency_ms]))
      const top = templates[0] ?? ""
      return {
        id: members[0]!.ask,
        label: top ? `${c.intent}: ${top.split(" ").slice(0, 8).join(" ")}` : c.intent,
        intent: c.intent,
        templates,
        calls: members,
        share: members.length / total,
        avgLatencyMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0,
        costUsd: members.reduce((s, m) => s + (m.cost_usd ?? 0), 0),
        signals,
        labelSource: labelSource(c.intent, signals),
        routed: members.filter((m) => m.route === "local").length,
      }
    })
    .sort((a, b) => b.calls.length - a.calls.length)
}

/** Optional: name clusters with one cheap model call. `generate` is injected so tests and offline use need no key. */
export async function nameClusters(clusters: Cluster[], generate: (prompt: string) => Promise<string>) {
  const listing = clusters
    .slice(0, 30)
    .map((c, i) => `${i + 1}. intent=${c.intent}; examples: ${c.templates.slice(0, 3).join(" | ")}`)
    .join("\n")
  const reply = await generate(
    `Name each repeated developer ask below in 2 to 5 plain words (for example "commit message", "pick tests to run"). ` +
      `Reply with one line per item as "<number>. <name>" and nothing else.\n\n${listing}`,
  )
  for (const line of reply.split("\n")) {
    const match = line.match(/^(\d+)\.\s*(.+)$/)
    if (match) {
      const target = clusters[Number(match[1]) - 1]
      if (target) target.name = match[2]!.trim()
    }
  }
  return clusters
}

export function table(clusters: Cluster[], options: { limit?: number; min?: number } = {}) {
  const rows = clusters.filter((c) => c.calls.length >= (options.min ?? 1)).slice(0, options.limit ?? 20)
  const head = ["#", "ask", "calls", "share", "avg wait", "cost", "local", "outcome signal (label source)"]
  const body = rows.map((c, i) => [
    String(i + 1),
    (c.name ?? c.label).slice(0, 48),
    String(c.calls.length),
    `${(c.share * 100).toFixed(1)}%`,
    c.avgLatencyMs ? `${(c.avgLatencyMs / 1000).toFixed(2)}s` : "-",
    `$${c.costUsd.toFixed(4)}`,
    String(c.routed),
    [
      Object.entries(c.signals)
        .map(([k, v]) => `${k} ${v.n}x avg ${v.mean.toFixed(2)}`)
        .join(", "),
      c.labelSource,
    ]
      .filter(Boolean)
      .join("; ")
      .slice(0, 90),
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)))
  const fmt = (r: string[]) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ")
  return [fmt(head), fmt(widths.map((w) => "-".repeat(w))), ...body.map(fmt)].join("\n")
}
