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

/** Words and word pairs per part of the state, each counted on a log scale. */
export function words(state: DecisionState, omitTask = false): Map<string, number> {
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
  for (const [word, n] of counts) counts.set(word, 1 + Math.log(n))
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

interface Seen {
  readonly yes: boolean
  readonly group: string
  readonly facts: Map<string, number>
  readonly words: Map<string, number>
}

type Weights = Pick<Head, "bias" | "facts" | "words">

function fitOn(rows: ReadonlyArray<Seen>, inputs: Inputs, strength: number): Weights {
  const yes = rows.map((r) => r.yes)
  const rate = yes.filter(Boolean).length
  if (inputs === "rule") return { bias: Math.log((rate + 0.5) / (rows.length - rate + 0.5)), facts: {}, words: {} }
  const spread = new Map<string, { mean: number; scale: number }>()
  if (inputs !== "words")
    for (const name of new Set(rows.flatMap((r) => [...r.facts.keys()]))) {
      const values = rows.map((r) => r.facts.get(name) ?? 0)
      const mean = values.reduce((a, b) => a + b, 0) / values.length
      const deviation = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length)
      if (deviation > 1e-9) spread.set(name, { mean, scale: 1 / deviation })
    }
  const rarity = new Map<string, number>()
  if (inputs !== "facts") {
    const inRows = new Map<string, number>()
    for (const r of rows) for (const word of r.words.keys()) inRows.set(word, (inRows.get(word) ?? 0) + 1)
    const kept = [...inRows].filter(([, n]) => n >= MIN_ROWS_PER_WORD).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_WORDS)
    for (const [word, n] of kept) rarity.set(word, Math.log((1 + rows.length) / (1 + n)) + 1)
  }
  const index = new Map([...spread.keys(), ...rarity.keys()].map((name, i) => [name, i]))
  // A word can share its name with no fact: words carry their part of the state in front.
  const sparse = rows.map((r) => {
    const at: number[] = []
    const value: number[] = []
    for (const [name, s] of spread) {
      at.push(index.get(name)!)
      value.push(standard(r.facts.get(name) ?? 0, s.mean, s.scale))
    }
    const by = shrink(r.words)
    for (const [word, n] of r.words) {
      const i = index.get(word)
      if (i === undefined) continue
      at.push(i)
      value.push(n * rarity.get(word)! * by)
    }
    return { at: Uint32Array.from(at), value: Float64Array.from(value) }
  })
  const w = regression(sparse, yes, index.size, strength)
  return {
    bias: w[index.size]!,
    facts: Object.fromEntries([...spread].map(([name, s]) => [name, [s.mean, s.scale, w[index.get(name)!]!]])),
    words: Object.fromEntries([...rarity].flatMap(([word, r]) => (Math.abs(w[index.get(word)!]!) > 1e-4 ? [[word, w[index.get(word)!]! * r]] : []))),
  }
}

const standard = (x: number, mean: number, scale: number) => FACT_SCALE * Math.max(-FACT_LIMIT, Math.min(FACT_LIMIT, (x - mean) * scale))

/** One over the length of a state's word counts, so a long state does not weigh more than a short one. */
function shrink(counts: Map<string, number>) {
  let length = 0
  for (const n of counts.values()) length += n * n
  return 1 / Math.sqrt(length || 1)
}

function score(head: Weights, row: Pick<Seen, "facts" | "words">) {
  let sum = head.bias
  for (const name in head.facts) {
    const [mean, scale, weight] = head.facts[name]!
    sum += weight * standard(row.facts.get(name) ?? 0, mean, scale)
  }
  const by = shrink(row.words)
  for (const [word, n] of row.words) sum += (head.words[word] ?? 0) * n * by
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
function crossed(rows: ReadonlyArray<Seen>, fold: ReadonlyArray<number>, inputs: Inputs, strength: number) {
  const out = new Array<number>(rows.length).fill(0)
  for (let f = 0; f < FOLDS; f++) {
    const rest = rows.filter((_, i) => fold[i] !== f)
    if (rest.length === rows.length || !rest.length) continue
    const head = fitOn(rest, inputs, strength)
    rows.forEach((r, i) => fold[i] === f && (out[i] = score(head, r)))
  }
  return out
}

/** Mean loss per group: one long session counts once. */
function groupLoss(rows: ReadonlyArray<Seen>, scores: ReadonlyArray<number>) {
  const by = new Map<string, number[]>()
  rows.forEach((r, i) => by.set(r.group, [...(by.get(r.group) ?? []), logloss(scores[i]!, r.yes)]))
  return new Map([...by].map(([group, xs]) => [group, xs.reduce((a, b) => a + b, 0) / xs.length]))
}

const average = (xs: ReadonlyArray<number>) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)

export function train(type: string, rows: ReadonlyArray<Row>): Head {
  const omitTask = spec(type).omitTask
  const seen = rows.map((r) => ({ yes: r.yes, group: r.group, facts: facts(r.state), words: words(r.state, omitTask) }))
  const fold = folds(seen)
  const yes = seen.map((r) => r.yes)
  const tried: Record<string, Tried> = {}
  let best: { inputs: Inputs; strength: number; losses: Map<string, number> } | undefined
  for (const inputs of INPUTS) {
    let mine: { strength: number; losses: Map<string, number>; loss: number; auc: number } | undefined
    for (const strength of inputs === "rule" ? [1] : STRENGTHS) {
      const scores = crossed(seen, fold, inputs, strength)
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
  return {
    inputs: best!.inputs,
    ...fitOn(seen, best!.inputs, best!.strength),
    n: rows.length,
    yes: yes.filter(Boolean).length,
    groups: new Set(rows.map((r) => r.group)).size,
    tried,
  }
}

/** The probability of "yes". */
export function answer(type: string, head: Head, state: DecisionState) {
  return sigmoid(score(head, { facts: facts(state), words: head.inputs === "rule" || head.inputs === "facts" ? new Map() : words(state, spec(type).omitTask) }))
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
