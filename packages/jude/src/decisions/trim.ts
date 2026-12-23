/**
 * The trimmed view of a long tool result, for the `keep_output` decision. Pure and deterministic: the harness trims
 * live output with it and the chat importer labels old sessions with it, so both see the same split.
 *
 * What stays, in this order until the budget is full: the end (test summaries, exit messages), the start (what the
 * output is), lines that report a problem, then an outline (definitions, and the first match in each file of a search).
 * A line that repeats an earlier one apart from its numbers is only kept at the ends.
 */

/** Results up to this length are never trimmed and never asked about. */
export const MIN_CHARS = 2_000
/** Bumped whenever the split changes, so a label can name the trim it was made with. */
export const TRIM_VERSION = 1

export interface TrimMeta {
  readonly tool?: string
  readonly command?: string
  readonly exitCode?: number | null
  /** Where the full output is saved. Named in the view so the agent can read it back. */
  readonly path?: string
}

export interface Trimmed {
  /** What the agent sees instead of the output. */
  readonly view: string
  /**
   * Everything the view leaves out, in order; "" when nothing was cut. A string is lost to the agent only when it is
   * in `removed` and not in `view`.
   */
  readonly removed: string
}

const PIECE = 240
const PROBLEM =
  /\b(error|errors|exception|traceback|fail|fails|failed|failure|failures|fatal|panic|assert\w*|cannot|denied|undefined|unexpected|not found|no such|missing|warning)\b|^\s*[E>]\s{2,}|[✗✘×]|\b[A-Z]\w+(Error|Exception|Warning)\b/i
const DEFINITION =
  /^\s*(\d+[:-]\s?|\d+\s*[|→]\s?)?\s*(export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|abstract\s+|pub(\([^)]*\))?\s+)*(def|class|function|func|fn|interface|struct|enum|trait|impl|module|namespace|type)\s+[A-Za-z_(]/
const MATCH = /^([^\s:]*[./][^\s:]*):\d+[:-]/

interface Piece {
  readonly text: string
  /** Starts a line of the output (a long line is split into several pieces). */
  readonly start: boolean
}

function pieces(output: string) {
  const out: Piece[] = []
  for (const line of output.replace(/\n$/, "").split("\n")) {
    if (line.length <= PIECE * 2) {
      out.push({ text: line, start: true })
      continue
    }
    for (let at = 0; at < line.length; ) {
      // Never cut between the two halves of a surrogate pair.
      const code = line.charCodeAt(at + PIECE - 1)
      const end = at + PIECE + (code >= 0xd800 && code <= 0xdbff ? 1 : 0)
      out.push({ text: line.slice(at, end), start: at === 0 })
      at = end
    }
  }
  return out
}

const join = (list: ReadonlyArray<Piece>) => list.map((p, i) => (i > 0 && p.start ? "\n" : "") + p.text).join("")

/** Characters the view aims for: 30% of the output, between 1,000 and 3,000. */
export function budget(chars: number) {
  return Math.round(Math.min(3_000, Math.max(1_000, chars * 0.3)))
}

export function trim(output: string, meta: TrimMeta = {}): Trimmed {
  if (output.length <= MIN_CHARS) return { view: output, removed: "" }
  const all = pieces(output)
  const limit = budget(output.length)
  const keep = new Set<number>()
  let used = 0
  const add = (index: number, max: number) => {
    if (keep.has(index)) return true
    const size = all[index]!.text.length + 1
    if (used + size > max) return false
    keep.add(index)
    used += size
    return true
  }

  for (let i = all.length - 1; i >= 0 && add(i, limit * 0.35); i--);
  for (let i = 0; i < all.length && add(i, limit * 0.6); i++);

  const seen = new Set([...keep].map((i) => shape(all[i]!.text)))
  const pick = (indexes: Iterable<number>, max: number) => {
    for (const i of indexes) {
      const key = shape(all[i]!.text)
      if (seen.has(key)) continue
      if (add(i, max)) seen.add(key)
    }
  }
  const where = (test: (text: string) => boolean) => all.flatMap((p, i) => (test(p.text) ? [i] : []))
  pick(where((text) => PROBLEM.test(text)), limit * 0.9)
  const files = new Set<string>()
  const outline = where((text) => {
    const file = MATCH.exec(text)?.[1]
    if (file === undefined) return DEFINITION.test(text)
    if (files.has(file)) return false
    files.add(file)
    return true
  })
  pick(outline, limit)

  const view: string[] = []
  const removed: string[] = []
  for (let i = 0; i < all.length; ) {
    let end = i
    while (end < all.length && keep.has(end) === keep.has(i)) end++
    const run = all.slice(i, end)
    if (keep.has(i)) view.push(join(run))
    else {
      const text = join(run)
      const lines = run.filter((p) => p.start).length
      removed.push(text)
      view.push(`[... ${lines > 1 ? `${lines} lines` : `${text.length} characters`} left out ...]`)
    }
    i = end
  }
  if (!removed.length) return { view: output, removed: "" }
  const gone = removed.reduce((sum, text) => sum + text.length, 0)
  view.push(
    `[trimmed: ${gone} of ${output.length} characters left out${meta.path ? `; the full output is in ${meta.path}, read or grep it if you need more` : ""}]`,
  )
  const text = view.join("\n")
  // Many short gaps can make the markers cost more than they save.
  return text.length < output.length * 0.8 ? { view: text, removed: removed.join("\n") } : { view: output, removed: "" }
}

/** A line without its numbers and spacing, to tell repeats (progress lines, passing tests) apart from news. */
function shape(text: string) {
  return text.replace(/[0-9]+/g, "0").replace(/\s+/g, " ").trim()
}
