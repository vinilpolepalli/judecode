/** Cheap automatic metrics: ROUGE-L F1, a hashed bag-of-words embedding with cosine, and the commit-message format check. */

export function tokens(text: string) {
  return text.toLowerCase().match(/[a-z0-9]+|[<>]/g) ?? []
}

/** ROUGE-L F1 between a candidate and a reference, on lowercase word tokens. */
export function rougeL(candidate: string, reference: string) {
  const a = tokens(candidate)
  const b = tokens(reference)
  if (a.length === 0 || b.length === 0) return 0
  let prev = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const row = new Array<number>(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) row[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, row[j - 1]!)
    prev = row
  }
  const lcs = prev[b.length]!
  if (lcs === 0) return 0
  const p = lcs / a.length
  const r = lcs / b.length
  return (2 * p * r) / (p + r)
}

const DIM = 512

function bucket(token: string) {
  let h = 2166136261
  for (let i = 0; i < token.length; i++) h = Math.imul(h ^ token.charCodeAt(i), 16777619)
  return (h >>> 0) % DIM
}

/** Hashed unigram+bigram vector, L2-normalised. A local "embedding" that needs no model and no download. */
export function embed(weighted: ReadonlyArray<readonly [string, number]>) {
  const v = new Float64Array(DIM)
  for (const [text, weight] of weighted) {
    const t = tokens(text)
    t.forEach((tok, i) => {
      v[bucket(tok)]! += weight
      if (i > 0) v[bucket(`${t[i - 1]}_${tok}`)]! += weight * 0.5
    })
  }
  let norm = 0
  for (const x of v) norm += x * x
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < DIM; i++) v[i]! /= norm
  return v
}

export function cosine(a: Float64Array, b: Float64Array) {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!
  return s
}

/**
 * Degenerate output a small model can produce with high confidence: a word doubled or repeated three times in a row, mostly
 * repeated words, or the model talking about the task ("The user wants..."). A serving guard in the router; it is not
 * part of the v1 gate metric, so the gate's numbers stay as they were measured.
 */
export function degenerate(text: string) {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? []
  if (/\b(\w{3,})\s+\1\b/i.test(text) || /\b(\w+)\b(?:\W+\1\b){2}/i.test(text)) return true
  if (words.length >= 6 && new Set(words).size < words.length * 0.6) return true
  return /^(the user|i will|i'll|let me|okay|ok,)/i.test(text.trim())
}

/**
 * Commit-message format: a non-empty subject line of at most 72 characters with no trailing period, a blank line
 * before any body, no code fences or chat preamble ("Here is", "Sure"), no quotes wrapped round the whole thing.
 */
export function commitFormatOK(message: string) {
  const text = message.replace(/\r/g, "")
  const lines = text.split("\n")
  const subject = lines[0]?.trim() ?? ""
  if (!subject || subject.length > 72) return false
  if (/\.$/.test(subject)) return false
  if (lines.length > 1 && lines[1]!.trim() !== "") return false
  if (/```|^(here is|here's|sure|certainly|commit message:)/i.test(text.trim())) return false
  if (/^["'`].*["'`]$/s.test(text.trim())) return false
  return true
}
