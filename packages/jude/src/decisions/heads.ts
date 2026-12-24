import fs from "node:fs"
import path from "node:path"
import { ensure } from "../home.ts"
import { spec, type DecisionState } from "./types.ts"

/**
 * The part of the decision model that decides yes/no types: per type, one small logistic regression over what the state
 * says. It is trained and run in this process, so it needs no GPU, no Python and no server, an answer takes well under
 * a millisecond, and it works on any computer judecode runs on.
 *
 * What a head reads is chosen by cross-validation over whole sessions, from the simplest up: nothing but the type's
 * base rate (a fixed rule: always the same answer), the state's facts, its words, or both. A richer input has to beat
 * a simpler one by more than the noise between sessions, so a type with little signal gets the plain rule.
 *
 * The model file holds words from the user's own sessions. It stays on this computer.
 */

export const INPUTS = ["rule", "facts", "words", "facts+words"] as const
export type Inputs = (typeof INPUTS)[number]

export interface Row {
  readonly id: string
  /** Records that must not be split between training and checking: a task, or a session. */
  readonly group: string
  readonly state: DecisionState
  readonly yes: boolean
}

export interface Head {
  readonly inputs: Inputs
  readonly bias: number
  /** Per fact: the training mean, one over its spread, and the weight. */
  readonly facts: Record<string, [mean: number, scale: number, weight: number]>
  /** Per word: its weight, with how rare it is already multiplied in. */
  readonly words: Record<string, number>
  readonly n: number
  readonly yes: number
  readonly groups: number
  /** Cross-validated log loss and AUC of every input tried, on the training records only. */
  readonly tried: Record<string, Tried>
}

export interface Tried {
  readonly loss: number
  readonly auc: number
  readonly strength: number
}

export interface Model {
  readonly format: 1
  readonly created: string
  readonly types: Record<string, Head>
}

const FOLDS = 5
/** Regularisation strengths tried, weakest effect first. */
const STRENGTHS = [0.03, 0.3, 3]
const MIN_ROWS_PER_WORD = 3
const MAX_WORDS = 20_000
const FACT_LIMIT = 4
/** A session's facts and its words share one penalty; this is what a standardised fact weighs against a unit of text. */
const FACT_SCALE = 0.3

// ---- features ----

export function facts(state: DecisionState): Map<string, number> {
  const out = new Map<string, number>()
  if (state.step !== undefined) out.set("step", Math.log1p(state.step))
  for (const [key, value] of Object.entries(state.facts ?? {})) {
    if (typeof value === "boolean") out.set(key, value ? 1 : 0)
    // Counts are read on a log scale: one failed check against none matters more than eleven against ten.
    else if (typeof value === "number") out.set(key, Math.sign(value) * Math.log1p(Math.abs(value)))
    else out.set(`${key}=${value}`, 1)
  }
  return out
}

/** How often every word and word pair is in each part of the state. */
function times(state: DecisionState, omitTask = false): Map<string, number> {
  const counts = new Map<string, number>()
  const add = (part: string, text: string | undefined, max: number) => {
    let before = ""
    for (const [word] of (text ?? "").slice(0, max).toLowerCase().matchAll(/\w{2,}/g)) {
      const one = `${part}:${word}`
      counts.set(one, (counts.get(one) ?? 0) + 1)
      if (before) counts.set(`${one}<${before}`, (counts.get(`${one}<${before}`) ?? 0) + 1)
      before = word
    }
  }
  if (!omitTask) add("task", state.task, 700)
  for (const line of state.recent?.slice(-5) ?? []) add("recent", line, 220)
  add("said", state.said, 500)
  add("diff", state.diff, 1_900)
  return counts
}

const weigh = (times: number) => 1 + Math.log(times)

/** The same, each counted on a log scale. */
export function words(state: DecisionState, omitTask = false): Map<string, number> {
  const counts = times(state, omitTask)
  for (const [word, n] of counts) counts.set(word, weigh(n))
  return counts
}

// ---- training ----

interface Sparse {
  readonly at: Uint32Array
  readonly value: Float64Array
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))
const logloss = (score: number, yes: boolean) => Math.log1p(Math.exp(yes ? -score : score))

/** L2-regularised logistic regression by L-BFGS. The last weight is the bias, which is not penalised. */
export function regression(rows: ReadonlyArray<Sparse>, yes: ReadonlyArray<boolean>, size: number, strength: number, iterations = 80) {
  const w = new Float64Array(size + 1)
  const penalty = 1 / strength
  const rate = yes.filter(Boolean).length
  w[size] = Math.log((rate + 0.5) / (yes.length - rate + 0.5))
  const evaluate = (at: Float64Array, gradient: Float64Array) => {
    gradient.fill(0)
    let loss = 0
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      let score = at[size]!
      for (let k = 0; k < row.at.length; k++) score += at[row.at[k]!]! * row.value[k]!
      loss += logloss(score, yes[i]!)
      const error = sigmoid(score) - (yes[i] ? 1 : 0)
      for (let k = 0; k < row.at.length; k++) gradient[row.at[k]!]! += error * row.value[k]!
      gradient[size]! += error
    }
    for (let j = 0; j < size; j++) {
      loss += 0.5 * penalty * at[j]! * at[j]!
      gradient[j]! += penalty * at[j]!
    }
    return loss
  }
  const dot = (a: Float64Array, b: Float64Array) => {
    let sum = 0
    for (let j = 0; j < a.length; j++) sum += a[j]! * b[j]!
    return sum
  }
  let gradient = new Float64Array(size + 1)
  let loss = evaluate(w, gradient)
  const memory: { s: Float64Array; y: Float64Array; rho: number }[] = []
  for (let it = 0; it < iterations && Math.sqrt(dot(gradient, gradient)) > 1e-4 * rows.length ** 0.5; it++) {
    const direction = gradient.map((g) => -g)
    const alphas: number[] = []
    for (const m of memory.toReversed()) {
      const a = m.rho * dot(m.s, direction)
      alphas.push(a)
      for (let j = 0; j < direction.length; j++) direction[j]! -= a * m.y[j]!
    }
    const latest = memory.at(-1)
    const scale = latest ? 1 / (latest.rho * dot(latest.y, latest.y)) : 1 / Math.max(1, Math.sqrt(dot(gradient, gradient)))
    for (let j = 0; j < direction.length; j++) direction[j]! *= scale
    for (const m of memory) {
      const a = alphas.pop()! - m.rho * dot(m.y, direction)
      for (let j = 0; j < direction.length; j++) direction[j]! += a * m.s[j]!
    }
    const slope = dot(gradient, direction)
    const next = new Float64Array(size + 1)
    const nextGradient = new Float64Array(size + 1)
    let step = 1
    let nextLoss = Number.POSITIVE_INFINITY
    for (let tries = 0; tries < 30; tries++, step /= 2) {
      for (let j = 0; j < next.length; j++) next[j] = w[j]! + step * direction[j]!
      nextLoss = evaluate(next, nextGradient)
      if (nextLoss <= loss + 1e-4 * step * slope) break
    }
    if (!(nextLoss < loss)) break
    const s = next.map((x, j) => x - w[j]!)
    const y = nextGradient.map((x, j) => x - gradient[j]!)
    const curvature = dot(s, y)
    if (curvature > 1e-12) memory.push({ s, y, rho: 1 / curvature })
    if (memory.length > 8) memory.shift()
    w.set(next)
    gradient = nextGradient
    const gain = loss - nextLoss
    loss = nextLoss
    if (gain < 1e-7 * rows.length) break
  }
  return w
}

/** A training record. Its words are numbers into one list, because the words of all records together take gigabytes. */
interface Seen {
  readonly yes: boolean
  readonly group: string
  readonly facts: Map<string, number>
  readonly at: Uint32Array
  readonly times: Uint16Array
  /** `shrink` of all its words, also those too rare for the list. */
  readonly by: number
}

interface Weights extends Pick<Head, "bias" | "facts"> {
  /** By number in the list of words. */
  readonly words: Float64Array
}

const BUCKETS = 1 << 24

/** The words of every record, without those in too few records to ever be used. */
function index(rows: ReadonlyArray<Row>, omitTask?: boolean) {
  // Counted by hash first, so that the words that go never take up memory. Words that share a bucket stay.
  const inRows = new Uint8Array(BUCKETS)
  const bucket = (word: string) => Bun.hash.xxHash32(word) & (BUCKETS - 1)
  for (const r of rows)
    for (const word of words(r.state, omitTask).keys()) {
      const b = bucket(word)
      if (inRows[b]! < MIN_ROWS_PER_WORD) inRows[b]!++
    }
  const numbers = new Map<string, number>()
  const seen = rows.map((r): Seen => {
    const counts = times(r.state, omitTask)
    const kept = [...counts].filter(([word]) => inRows[bucket(word)]! >= MIN_ROWS_PER_WORD)
    return {
      yes: r.yes,
      group: r.group,
      facts: facts(r.state),
      at: Uint32Array.from(kept, ([word]) => {
        const known = numbers.get(word)
        if (known !== undefined) return known
        numbers.set(word, numbers.size)
        return numbers.size - 1
      }),
      times: Uint16Array.from(kept, ([, n]) => n),
      by: shrink(words(r.state, omitTask)),
    }
  })
  return { seen, list: [...numbers.keys()] }
}

function fitOn(rows: ReadonlyArray<Seen>, list: ReadonlyArray<string>, inputs: Inputs, strength: number): Weights {
  const yes = rows.map((r) => r.yes)
  const rate = yes.filter(Boolean).length
  const words = new Float64Array(list.length)
  if (inputs === "rule") return { bias: Math.log((rate + 0.5) / (rows.length - rate + 0.5)), facts: {}, words }
  const spread = new Map<string, { mean: number; scale: number }>()
  if (inputs !== "words")
    for (const name of new Set(rows.flatMap((r) => [...r.facts.keys()]))) {
      const values = rows.map((r) => r.facts.get(name) ?? 0)
      const mean = values.reduce((a, b) => a + b, 0) / values.length
      const deviation = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length)
      if (deviation > 1e-9) spread.set(name, { mean, scale: 1 / deviation })
    }
  /** The words that take part, and per word its place among the inputs (0: none) and how rare it is. */
  const kept: number[] = []
  const place = new Uint32Array(list.length)
  const rarity = new Float64Array(list.length)
  if (inputs !== "facts") {
    const inRows = new Uint32Array(list.length)
    for (const r of rows) for (const word of r.at) inRows[word]!++
    inRows.forEach((n, word) => n >= MIN_ROWS_PER_WORD && kept.push(word))
    kept.sort((a, b) => inRows[b]! - inRows[a]! || (list[a]! < list[b]! ? -1 : 1))
    kept.splice(MAX_WORDS)
    kept.forEach((word, i) => {
      place[word] = spread.size + i + 1
      rarity[word] = Math.log((1 + rows.length) / (1 + inRows[word]!)) + 1
    })
  }
  const used = rows.map((r) => r.at.reduce((n, word) => n + (place[word] ? 1 : 0), spread.size))
  const total = used.reduce((a, b) => a + b, 0)
  const at = new Uint32Array(total)
  const value = new Float64Array(total)
  let end = 0
  const sparse = rows.map((r, i) => {
    const start = end
    let input = 0
    for (const [name, s] of spread) {
      at[end] = input++
      value[end++] = standard(r.facts.get(name) ?? 0, s.mean, s.scale)
    }
    r.at.forEach((word, k) => {
      if (!place[word]) return
      at[end] = place[word]! - 1
      value[end++] = weigh(r.times[k]!) * rarity[word]! * r.by
    })
    return { at: at.subarray(start, start + used[i]!), value: value.subarray(start, start + used[i]!) }
  })
  const size = spread.size + kept.length
  const w = regression(sparse, yes, size, strength)
  for (const word of kept) {
    const weight = w[place[word]! - 1]!
    if (Math.abs(weight) > 1e-4) words[word] = weight * rarity[word]!
  }
  return {
    bias: w[size]!,
    facts: Object.fromEntries([...spread].map(([name, s], i) => [name, [s.mean, s.scale, w[i]!]])),
    words,
  }
}

const standard = (x: number, mean: number, scale: number) => FACT_SCALE * Math.max(-FACT_LIMIT, Math.min(FACT_LIMIT, (x - mean) * scale))

/** One over the length of a state's word counts, so a long state does not weigh more than a short one. */
function shrink(counts: Map<string, number>) {
  let length = 0
  for (const n of counts.values()) length += n * n
  return 1 / Math.sqrt(length || 1)
}

/** What the bias and the facts say. The words add to it. */
function base(head: Pick<Head, "bias" | "facts">, facts: Map<string, number>) {
  let sum = head.bias
  for (const name in head.facts) {
    const [mean, scale, weight] = head.facts[name]!
    sum += weight * standard(facts.get(name) ?? 0, mean, scale)
  }
  return sum
}

function score(head: Weights, row: Seen) {
  let sum = base(head, row.facts)
  for (let k = 0; k < row.at.length; k++) sum += head.words[row.at[k]!]! * weigh(row.times[k]!) * row.by
  return sum
}

export function auc(scores: ReadonlyArray<number>, yes: ReadonlyArray<boolean>) {
  const order = scores.map((s, i) => [s, yes[i]!] as const).sort((a, b) => a[0] - b[0])
  let positives = 0
  let ranks = 0
  for (let i = 0; i < order.length; ) {
    let j = i
    while (j < order.length && order[j]![0] === order[i]![0]) j++
    for (let k = i; k < j; k++)
      if (order[k]![1]) {
        positives++
        ranks += (i + j + 1) / 2
      }
    i = j
  }
  const negatives = order.length - positives
  return positives && negatives ? (ranks - (positives * (positives + 1)) / 2) / (positives * negatives) : 0.5
}

/** Whole groups per fold, the largest first into the emptiest fold, so one long session cannot fill several. */
function folds(rows: ReadonlyArray<Seen>) {
  const sizes = new Map<string, number>()
  for (const r of rows) sizes.set(r.group, (sizes.get(r.group) ?? 0) + 1)
  const load = new Array<number>(FOLDS).fill(0)
  const of = new Map<string, number>()
  for (const [group, n] of [...sizes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const to = load.indexOf(Math.min(...load))
    of.set(group, to)
    load[to]! += n
  }
  return rows.map((r) => of.get(r.group)!)
}

/** Scores for every row from a head trained without that row's fold. */
function crossed(rows: ReadonlyArray<Seen>, list: ReadonlyArray<string>, fold: ReadonlyArray<number>, inputs: Inputs, strength: number) {
  const out = new Array<number>(rows.length).fill(0)
  for (let f = 0; f < FOLDS; f++) {
    const rest = rows.filter((_, i) => fold[i] !== f)
    if (rest.length === rows.length || !rest.length) continue
    const head = fitOn(rest, list, inputs, strength)
    rows.forEach((r, i) => fold[i] === f && (out[i] = score(head, r)))
  }
  return out
}

/** Mean loss per group: one long session counts once. */
function groupLoss(rows: ReadonlyArray<Seen>, scores: ReadonlyArray<number>) {
  const by = Map.groupBy(rows.keys(), (i) => rows[i]!.group)
  return new Map([...by].map(([group, all]) => [group, all.reduce((sum, i) => sum + logloss(scores[i]!, rows[i]!.yes), 0) / all.length]))
}

const average = (xs: ReadonlyArray<number>) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)

export function train(type: string, rows: ReadonlyArray<Row>): Head {
  const { seen, list } = index(rows, spec(type).omitTask)
  const fold = folds(seen)
  const yes = seen.map((r) => r.yes)
  const tried: Record<string, Tried> = {}
  let best: { inputs: Inputs; strength: number; losses: Map<string, number> } | undefined
  for (const inputs of INPUTS) {
    let mine: { strength: number; losses: Map<string, number>; loss: number; auc: number } | undefined
    for (const strength of inputs === "rule" ? [1] : STRENGTHS) {
      const scores = crossed(seen, list, fold, inputs, strength)
      const losses = groupLoss(seen, scores)
      const loss = average([...losses.values()])
      if (!mine || loss < mine.loss) mine = { strength, losses, loss, auc: auc(scores, yes) }
    }
    tried[inputs] = { loss: mine!.loss, auc: mine!.auc, strength: mine!.strength }
    if (!best) {
      best = { inputs, ...mine! }
      continue
    }
    const gains = [...mine!.losses].map(([group, loss]) => best!.losses.get(group)! - loss)
    const gain = average(gains)
    const noise = Math.sqrt(average(gains.map((g) => (g - gain) ** 2)) / Math.max(1, gains.length - 1))
    if (gain > 1.64 * noise) best = { inputs, ...mine! }
  }
  const fitted = fitOn(seen, list, best!.inputs, best!.strength)
  return {
    inputs: best!.inputs,
    bias: fitted.bias,
    facts: fitted.facts,
    words: Object.fromEntries(list.flatMap((word, i) => (fitted.words[i] ? [[word, fitted.words[i]]] : []))),
    n: rows.length,
    yes: yes.filter(Boolean).length,
    groups: new Set(rows.map((r) => r.group)).size,
    tried,
  }
}

/** The probability of "yes". */
export function answer(type: string, head: Head, state: DecisionState) {
  let sum = base(head, facts(state))
  if (head.inputs === "words" || head.inputs === "facts+words") {
    const said = words(state, spec(type).omitTask)
    const by = shrink(said)
    for (const [word, n] of said) sum += (head.words[word] ?? 0) * n * by
  }
  return sigmoid(sum)
}

// ---- the model file ----

export function write(file: string, model: Model) {
  ensure(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(model) + "\n", { mode: 0o600 })
}

let loaded: { file: string; changed: number; model: Model } | undefined

/** The model at `file`, kept in memory until the file changes. Undefined when there is none, or it cannot be read. */
export function read(file: string | undefined): Model | undefined {
  if (!file) return undefined
  try {
    const changed = fs.statSync(file).mtimeMs
    if (loaded?.file === file && loaded.changed === changed) return loaded.model
    const model = JSON.parse(fs.readFileSync(file, "utf8")) as Model
    if (model.format !== 1) return undefined
    loaded = { file, changed, model }
    return model
  } catch {
    return undefined
  }
}
