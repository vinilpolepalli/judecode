/**
 * The strings in a text that can be traced from a tool result to a later step: paths, identifiers, numbers and whole
 * lines. Plain words are reported too, as "word", because they turn up by chance and must not decide a label. Only
 * hashes are kept, so a long session needs little memory and no chat text outlives its line.
 */

export type Kind = "path" | "name" | "number" | "line" | "word"
export const KINDS: ReadonlyArray<Kind> = ["path", "name", "number", "line", "word"]

const FILE = "ts|tsx|js|jsx|mjs|cjs|py|ipynb|json|jsonl|md|mdx|txt|ya?ml|toml|html|css|scss|sh|sql|go|rs|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|lock|log|csv|tsv|db|sqlite|png|jpe?g|svg|pdf|xml|ini|cfg|conf"
const TOKEN = new RegExp(String.raw`(?:[\w.@~$-]*/)+[\w.@$-]+|[\w$-]+(?:\.[\w-]+)*\.(?:${FILE})\b|\d{1,3}(?:,\d{3})+(?:\.\d+)?|[\w$]+(?:\.\d+)?`, "g")
/** camelCase, snake_case, or letters mixed with digits: a name somebody chose, not a word. */
const NAME = /[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]|[A-Za-z0-9]_[A-Za-z0-9]/
/** The line number a file read puts before each line, and the place a search puts before each match. */
const NUMBERED = /^ *\d+[\t→]/gm
const PLACE = /^[^\s:]*[./][^\s:]*:\d+[:-]/

export function scan(text: string, visit: (hash: number, kind: Kind) => void) {
  const body = text.replace(NUMBERED, "")
  for (const [token] of body.matchAll(TOKEN)) {
    if (token.includes("/")) {
      const parts = token.replace(/[.-]+$/, "").split("/").filter(Boolean)
      const base = parts.at(-1)
      if (!base) continue
      if (parts.length > 1) visit(hash(parts.slice(-2).join("/")), "path")
      file(base, visit)
    } else file(token, visit)
  }
  for (let start = 0; start < body.length; ) {
    const next = body.indexOf("\n", start)
    const end = next < 0 ? body.length : next
    if (end - start >= 20) {
      const line = body.slice(start, end).replace(PLACE, "").trim()
      if (line.length >= 20 && /[a-z]{2}/i.test(line)) visit(hash(line), "line")
    }
    start = end + 1
  }
}

/** A file name also shows the name before its extension, which is often what the file defines. */
function file(token: string, visit: (hash: number, kind: Kind) => void) {
  if (!/\.[a-z]/i.test(token)) return word(token, visit)
  visit(hash(token), "path")
  word(token.slice(0, token.indexOf(".", 1)), visit)
}

function word(token: string, visit: (hash: number, kind: Kind) => void) {
  if (/^[\d.,]+$/.test(token)) {
    const value = token.replaceAll(",", "")
    if (telling(value)) visit(hash(value), "number")
  } else if (token.length >= 4) visit(hash(token), NAME.test(token) ? "name" : "word")
}

/** Short and round numbers turn up in unrelated sessions about as often as in the agent's own next steps. */
function telling(value: string) {
  if (value.includes(".")) return value.replace(".", "").replace(/^0+/, "").length >= 3
  return value.length >= 4 && !value.endsWith("00") && !/^20[12]\d$/.test(value)
}

/** Every string and number inside a tool call's input, joined, for scanning. */
export function leaves(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number") return String(value)
  if (Array.isArray(value)) return value.map(leaves).filter(Boolean).join("\n")
  if (value && typeof value === "object") return Object.values(value).map(leaves).filter(Boolean).join("\n")
  return ""
}

/** 53-bit string hash (cyrb53): two different strings of one session meeting by accident is about one in a billion. */
export function hash(text: string) {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return 4294967296 * (2097151 & b) + (a >>> 0)
}
