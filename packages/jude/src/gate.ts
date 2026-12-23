import fs from "node:fs"
import { complete } from "./frontier.ts"
import { commitFormatOK, degenerate, rougeL } from "./metrics.ts"

/**
 * The gate. A model is promoted only if, on the sealed holdout, it ties or beats the frontier model it would replace:
 * the 95% paired-bootstrap interval of (local - frontier) ROUGE-L must have its lower bound above -MARGIN, and its
 * format pass rate must be within FORMAT_SLACK of the frontier's. Both constants are fixed here, before any run.
 * The router threshold is calibrated on the validation set, never on the holdout.
 */
export const MARGIN = 0.02
export const FORMAT_SLACK = 0.05
export const MIN_COVERAGE = 0.2
const RESAMPLES = 2000

/**
 * The meaning gate (added for commit-message-v2, 26 Nov 2026). ROUGE-L mostly rewards the reference's style (a
 * `type(scope):` prefix), and Claude judged the v1 messages poor in real use. So the gate also asks a blind pairwise
 * question on MEANING_SAMPLE holdout cases: given the diff, which message describes the change more accurately?
 * Each pair is judged twice, once in each order, so position bias cancels; a case scores 1 (local preferred both
 * times), 0.5 (split or tie) or 0. The local model ties or wins when the 95% bootstrap lower bound of
 * (preference - 0.5) is above -MEANING_MARGIN. The judge is the frontier model the local model would replace, so any
 * self-preference counts against the local model, not for it.
 */
export const MEANING_SAMPLE = 50
export const MEANING_MARGIN = 0.15
/** Degenerate answers (empty, repeated words, talking about the task): local may exceed the frontier's rate by this. */
export const DEGENERATE_SLACK = 0.02

export const JUDGE_SYSTEM =
  "You compare two git commit messages written for the same diff. Judge meaning only: which message tells a reader " +
  "more accurately and specifically what the change does (and why, if the diff shows it)? Ignore formatting and " +
  "conventions: a type(scope): prefix, capitalisation, length, or a body or its absence. A message that is wrong " +
  "about the change, or too vague to be useful, loses. Reply with exactly one token: 1, 2 or tie."

export const isDegenerate = (text: string) => !text.trim() || degenerate(text)

export interface Scored {
  readonly id: string
  readonly prediction: string
  readonly reference: string
  readonly rouge_l: number
  readonly format_ok: boolean
  readonly confidence?: number
  readonly latency_ms: number
}

export const readJsonl = <T>(file: string) =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T)

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

export function bootstrap(diffs: number[], seed = 7) {
  const r = rng(seed)
  const means = Array.from({ length: RESAMPLES }, () => mean(diffs.map(() => diffs[Math.floor(r() * diffs.length)]!))).sort((a, b) => a - b)
  return { mean: mean(diffs), low: means[Math.floor(RESAMPLES * 0.025)]!, high: means[Math.floor(RESAMPLES * 0.975)]! }
}

export function summary(rows: Scored[]) {
  const lat = rows.map((r) => r.latency_ms).sort((a, b) => a - b)
  return {
    n: rows.length,
    rougeL: Number(mean(rows.map((r) => r.rouge_l)).toFixed(4)),
    formatOK: Number(mean(rows.map((r) => (r.format_ok ? 1 : 0))).toFixed(4)),
    degenerate: Number(mean(rows.map((r) => (isDegenerate(r.prediction) ? 1 : 0))).toFixed(4)),
    latencyP50Ms: lat[Math.floor(lat.length / 2)] ?? 0,
    latencyP90Ms: lat[Math.floor(lat.length * 0.9)] ?? 0,
  }
}

/** Pair two scored runs on case id. */
export function pair(a: Scored[], b: Scored[]) {
  const byID = new Map(b.map((r) => [r.id, r]))
  return a.flatMap((x) => (byID.has(x.id) ? [[x, byID.get(x.id)!] as const] : []))
}

export interface Judged {
  readonly id: string
  /** 1 local preferred in both orders, 0.5 split or tie, 0 frontier preferred in both. */
  readonly score: number
  readonly votes: readonly string[]
}

export function decide(local: Scored[], frontier: Scored[], meaning?: Judged[]) {
  const pairs = pair(local, frontier)
  const ci = bootstrap(pairs.map(([l, f]) => l.rouge_l - f.rouge_l))
  const localFormat = mean(pairs.map(([l]) => (l.format_ok ? 1 : 0)))
  const frontierFormat = mean(pairs.map(([, f]) => (f.format_ok ? 1 : 0)))
  const localDegenerate = mean(pairs.map(([l]) => (isDegenerate(l.prediction) ? 1 : 0)))
  const frontierDegenerate = mean(pairs.map(([, f]) => (isDegenerate(f.prediction) ? 1 : 0)))
  const ties = ci.low > -MARGIN
  const formatHolds = localFormat >= frontierFormat - FORMAT_SLACK
  const meaningCI = meaning?.length ? bootstrap(meaning.map((m) => m.score - 0.5)) : undefined
  const meaningHolds = meaningCI === undefined || meaningCI.low > -MEANING_MARGIN
  // The meaning and degenerate checks are the v2 rule: they apply when a meaning judgment is given. Models gated
  // before it (commit-message-v1) keep the rule they were pre-registered under.
  const degenerateHolds = meaning === undefined || localDegenerate <= frontierDegenerate + DEGENERATE_SLACK
  return {
    n: pairs.length,
    delta: ci,
    localFormat,
    frontierFormat,
    localDegenerate,
    frontierDegenerate,
    meaning: meaningCI && { n: meaning!.length, preference: meaningCI.mean + 0.5, low: meaningCI.low + 0.5, high: meaningCI.high + 0.5 },
    promote: pairs.length >= 30 && ties && formatHolds && meaningHolds && degenerateHolds,
    reasons: [
      ...(pairs.length < 30 ? [`only ${pairs.length} paired cases (need 30)`] : []),
      ...(ties ? [] : [`ROUGE-L lower bound ${ci.low.toFixed(3)} <= -${MARGIN}`]),
      ...(formatHolds ? [] : [`format pass ${localFormat.toFixed(2)} < frontier ${frontierFormat.toFixed(2)} - ${FORMAT_SLACK}`]),
      ...(meaningHolds ? [] : [`meaning preference lower bound ${(meaningCI!.low + 0.5).toFixed(3)} <= ${(0.5 - MEANING_MARGIN).toFixed(2)}`]),
      ...(degenerateHolds ? [] : [`degenerate rate ${localDegenerate.toFixed(3)} > frontier ${frontierDegenerate.toFixed(3)} + ${DEGENERATE_SLACK}`]),
    ],
  }
}

/** The pre-registered gate rule, in words, as written to a model's report before its holdout is opened. */
export const RULE = [
  `ROUGE-L: the 95% paired-bootstrap lower bound of (local - frontier) ROUGE-L on the sealed holdout is above -${MARGIN}.`,
  `Format: the local format pass rate (subject <= 72 chars, no trailing period, blank line before a body, no preamble, fences or wrapping quotes) is at least the frontier's minus ${FORMAT_SLACK}.`,
  `Meaning: on ${MEANING_SAMPLE} holdout cases (a seed-7 sample of the case ids), the frontier model judges each pair blind, in both orders, from the diff alone; the 95% bootstrap lower bound of the local model's preference (1 win, 0.5 split or tie, 0 loss; an unparseable vote counts as a tie) is above ${(0.5 - MEANING_MARGIN).toFixed(2)}.`,
  `Degenerate answers (empty, repeated words, talking about the task): the local rate is at most the frontier's plus ${DEGENERATE_SLACK}.`,
  `At least 30 paired cases. Promote only if all of these hold. The router threshold is calibrated on the validation set only.`,
]

/** A fixed sample of case ids for the meaning judgment: seeded, from the sorted ids alone, never from model output. */
export function sampleIDs(ids: string[], n = MEANING_SAMPLE, seed = 7) {
  const r = rng(seed)
  const pool = [...ids].sort()
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1))
    ;[pool[i], pool[j]] = [pool[j]!, pool[i]!]
  }
  return pool.slice(0, n)
}

/** Parse a judge's reply: "1", "2" or "tie"; anything else is "invalid" (scored as a tie). */
export function vote(text: string) {
  const m = text.trim().toLowerCase().match(/^\W*(1|2|tie)\b/)
  return m ? m[1]! : "invalid"
}

/**
 * Blind pairwise meaning judgment of `local` against `other` on the sampled cases, both orders, cached in `out`.
 * The judge's text is a vote, never a label.
 */
export async function judge(input: { cases: string; local: Scored[]; other: Scored[]; ids: string[]; out: string; model?: string; what: string }) {
  const done = new Map(fs.existsSync(input.out) ? readJsonl<Judged>(input.out).map((r) => [r.id, r]) : [])
  const diffs = new Map(
    readJsonl<{ id?: string; messages: { role: string; content: string }[] }>(input.cases).map((c, i) => [c.id ?? String(i), c.messages.find((m) => m.role === "user")!.content]),
  )
  const byLocal = new Map(input.local.map((r) => [r.id, r]))
  const byOther = new Map(input.other.map((r) => [r.id, r]))
  for (const id of input.ids) {
    if (done.has(id)) continue
    const l = byLocal.get(id)
    const o = byOther.get(id)
    const diff = diffs.get(id)
    if (!l || !o || diff === undefined) continue
    const ask = (first: string, second: string, order: string) =>
      complete({
        system: JUDGE_SYSTEM,
        user: `Diff:\n${diff}\n\nMessage 1:\n${first.trim() || "(empty)"}\n\nMessage 2:\n${second.trim() || "(empty)"}\n\nWhich message describes the change better: 1, 2 or tie?`,
        maxTokens: 16,
        model: input.model,
        what: `${input.what}:${id}:${order}`,
      }).then((r) => vote(r.text))
    const ab = await ask(l.prediction, o.prediction, "ab")
    const ba = await ask(o.prediction, l.prediction, "ba")
    const point = (v: string, localIs: string) => (v === localIs ? 1 : v === "tie" || v === "invalid" ? 0.5 : 0)
    const row: Judged = { id, score: (point(ab, "1") + point(ba, "2")) / 2, votes: [ab, ba] }
    fs.appendFileSync(input.out, JSON.stringify(row) + "\n")
    done.set(id, row)
  }
  return input.ids.flatMap((id) => (done.has(id) ? [done.get(id)!] : []))
}

/**
 * Router threshold: the lowest confidence t such that, on validation cases with confidence >= t, the local model's
 * ROUGE-L is at least the frontier's minus MARGIN and its format pass rate is at least the frontier's minus
 * FORMAT_SLACK on those same cases (the gate's own rule), covering >= MIN_COVERAGE. With a meaning judgment of the
 * validation cases, the local model's mean preference on those cases must also be at least 0.5 - MEANING_MARGIN.
 * Validation only, never holdout.
 * (v1 of this rule asked for an absolute format pass rate; it never fired, as even the frontier did not reach it.)
 */
export function calibrate(local: Scored[], frontier: Scored[], meaning?: Judged[]) {
  const judged = meaning ? new Map(meaning.map((m) => [m.id, m.score])) : undefined
  const pairs = pair(local, frontier)
    .filter(([l]) => !judged || judged.has(l.id))
    .sort((a, b) => (b[0].confidence ?? 0) - (a[0].confidence ?? 0))
  let best: { threshold: number; coverage: number; local: number; frontier: number; meaning?: number } | undefined
  for (let k = Math.ceil(pairs.length * MIN_COVERAGE); k <= pairs.length; k++) {
    const top = pairs.slice(0, k)
    const l = mean(top.map(([x]) => x.rouge_l))
    const f = mean(top.map(([, y]) => y.rouge_l))
    const fmt = mean(top.map(([x]) => (x.format_ok ? 1 : 0)))
    const ffmt = mean(top.map(([, y]) => (y.format_ok ? 1 : 0)))
    const pref = judged ? mean(top.map(([x]) => judged.get(x.id)!)) : undefined
    const meaningOK = pref === undefined || pref >= 0.5 - MEANING_MARGIN
    if (l >= f - MARGIN && fmt >= ffmt - FORMAT_SLACK && meaningOK)
      best = { threshold: top[k - 1]![0].confidence ?? 1, coverage: k / pairs.length, local: l, frontier: f, ...(pref !== undefined ? { meaning: pref } : {}) }
  }
  return best ?? { threshold: 1.01, coverage: 0, local: 0, frontier: 0 }
}

/** What the router does on scored cases: local when confident and well-formed, frontier otherwise. */
export function routed(local: Scored[], frontier: Scored[], threshold: number) {
  const pairs = pair(local, frontier)
  const usesLocal = ([l]: readonly [Scored, Scored]) => (l.confidence ?? 0) >= threshold && l.format_ok
  const chosen = pairs.map((p) => (usesLocal(p) ? p[0] : p[1]))
  return { coverage: mean(pairs.map((p) => (usesLocal(p) ? 1 : 0))), rougeL: mean(chosen.map((r) => r.rouge_l)), formatOK: mean(chosen.map((r) => (r.format_ok ? 1 : 0))) }
}

/** Score the frontier on the same cases with the same prompt. Its text is compared against, never trained on. */
export async function scoreFrontier(input: { cases: string; out: string; limit?: number; model?: string; what: string }) {
  const done = new Set(fs.existsSync(input.out) ? readJsonl<Scored>(input.out).map((r) => r.id) : [])
  const cases = readJsonl<{ id?: string; messages: { role: string; content: string }[]; reference?: string }>(input.cases).slice(0, input.limit || undefined)
  for (const [i, c] of cases.entries()) {
    const id = c.id ?? String(i)
    if (done.has(id)) continue
    const messages = c.messages.at(-1)?.role === "assistant" ? c.messages.slice(0, -1) : c.messages
    const reference = c.reference ?? c.messages.at(-1)!.content
    const reply = await complete({
      system: messages.find((m) => m.role === "system")?.content,
      user: messages.find((m) => m.role === "user")!.content,
      maxTokens: 300,
      model: input.model,
      what: `${input.what}:${id}`,
    })
    const row: Scored & { cost_usd: number } = {
      id,
      prediction: reply.text,
      reference,
      rouge_l: Number(rougeL(reply.text, reference).toFixed(4)),
      format_ok: commitFormatOK(reply.text),
      latency_ms: reply.latencyMs,
      cost_usd: reply.costUsd,
    }
    fs.appendFileSync(input.out, JSON.stringify(row) + "\n")
  }
  return readJsonl<Scored>(input.out)
}
