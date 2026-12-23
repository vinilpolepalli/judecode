import type { AnyNode } from "acorn"
import { parseProgram } from "psychoscript/effect"
import { memberName, visitChildren } from "./scan.js"

/** For each tool, the parameters whose text something other than JavaScript reads, such as a shell. */
export type TextParameters = Readonly<Record<string, ReadonlyArray<string>>>

export type Kept = {
  /** The program, with every backslash doubled that it surely meant to hand over. */
  readonly code: string
  /** What did not arrive as written because it could be meant either way; absent when there is nothing to say. */
  readonly warning?: string
}

/**
 * JavaScript changes a single backslash in a string without an error: "\|" is "|" and "\b" is a backspace, so
 * a shell gets grep 'a|b' for grep 'a\|b' and finds nothing. The text a program writes out for a tool parameter in
 * `parameters` arrives as written instead. Where the backslash may have been meant for JavaScript, or where keeping it
 * could change a command that works, the program runs as it is and the warning says what was lost.
 */
export function keepBackslashes(code: string, parameters: TextParameters): Kept {
  if (!code.includes("\\")) return { code }
  const parsed = parseProgram(code)
  if (!parsed.ok) return { code }
  // Each literal part of a text for a tool, with what the text has before it.
  const handed = new Map<AnyNode, string>()
  const raw = new Set<AnyNode>()
  const keep: Array<number> = []
  const lost = new Map<string, { readonly escape: string; readonly at: number }>()

  const read = (part: AnyNode) => {
    const text = code.slice(part.start, part.end)
    const quote = part.type === "TemplateElement" ? "`" : text[0]
    const paths = [...text.matchAll(WINDOWS_PATH)].filter((path) => /\\[^nrt]|^.:\\t[^\\]/.test(path[0]))
    for (const escape of text.matchAll(/\\([^])/g)) {
      const path = paths.find((path) => path.index < escape.index && escape.index < path.index + path[0].length)
      const before = handed.get(part)
      const verdict = judge(escape[1]!, {
        quote,
        previous: text[escape.index - 1],
        next: text[escape.index + 2],
        path: path?.[0],
        before:
          before === undefined
            ? undefined
            : (before + text.slice(Math.max(0, escape.index - LOOK_BACK), escape.index)).slice(-LOOK_BACK),
      })
      if (verdict === "keep") keep.push(part.start + escape.index)
      if (verdict !== "lost") continue
      const shown = path?.[0].slice(0, 60) ?? around(text, escape.index)
      if (!lost.has(shown)) lost.set(shown, { escape: escape[0], at: part.start + escape.index })
    }
  }
  const visit = (node: AnyNode | null | undefined): undefined => {
    if (!node) return
    if (node.type === "TaggedTemplateExpression") node.quasi.quasis.forEach((part) => raw.add(part))
    for (const value of handedOver(node, parameters))
      textParts(value).reduce((before, part) => {
        handed.set(part, before)
        return (before + code.slice(part.start, part.end)).slice(-LOOK_BACK)
      }, "")
    if ((node.type === "TemplateElement" && !raw.has(node)) || isString(node)) read(node)
    visitChildren(node, visit)
  }
  visit(parsed.program)

  const cuts = keep.sort((a, b) => a - b)
  const kept = [...cuts, code.length].map((end, index) => code.slice(cuts[index - 1] ?? 0, end)).join("\\")
  if (lost.size === 0) return { code: kept }
  const named = [...lost].slice(0, SHOWN).map(([shown, { escape, at }]) => {
    const line = code.slice(0, at).split("\n").length
    return `${escape} in ${shown} (line ${line})`
  })
  const more = lost.size > SHOWN ? ` and ${lost.size - SHOWN} more` : ""
  return {
    code: kept,
    warning: `JavaScript dropped or changed single backslashes in this program's strings: ${named.join(", ")}${more}. Where the text needs a backslash, write \\\\.`,
  }
}

const SHOWN = 3

/** How much of a text before a backslash is read for the command it belongs to. */
const LOOK_BACK = 1000

// Spaces belong to a path, so that a quoted one is judged whole. In "C:\Users\name" the \n is a line break.
const WINDOWS_PATH = /(?<=^|\W|\\[nrt])[A-Za-z]:(?:\\[^"'`\\;|&<>]+)+/g

// These read \| as a plain |, unlike grep and sed without the option, so losing the backslash can be what made it work.
const PLAIN_PIPE =
  /\b(?:rg|egrep)\s|\bgrep\s.*(?<=\s)-(?:\w*[EP]\w*|-(?:extended|perl)-regexp)\s|\bsed\s.*(?<=\s)-(?:\w*[Er]\w*|-regexp-extended)\s/s

/** The command a text ends in: what follows the last line break, ; & or |. */
function lastCommand(text: string) {
  const ends = [...text.matchAll(/\\([^])|[;&|\n]/g)].filter((end) => end[1] === undefined || end[1] === "n")
  const last = ends.at(-1)
  return last === undefined ? text : text.slice(last.index + last[0].length)
}

function judge(
  char: string,
  at: {
    readonly quote: string | undefined
    readonly previous: string | undefined
    readonly next: string | undefined
    /** The Windows path it is in. */
    readonly path: string | undefined
    /** The text before it, when that goes to a tool. */
    readonly before: string | undefined
  },
): "keep" | "lost" | undefined {
  if (at.path !== undefined && /\\[nrt]/.test(at.path)) return "lost"
  // What JavaScript has a use for: \" between double quotes, and in a template \${ or $\{.
  if (/[nrtxu\\\r\n\u2028\u2029]/.test(char) || char === at.quote) return
  if (at.quote === "`" && ((char === "$" && at.next === "{") || (char === "{" && at.previous === "$"))) return
  // Also written out of habit where nothing needs them: "echo \$f" can mean $f or the text "$f".
  if (/['"`$!]/.test(char)) return at.before === undefined ? undefined : "lost"
  if (at.path !== undefined) return "keep"
  if (at.before === undefined) return /[/0-]/.test(char) ? undefined : "lost"
  // How JavaScript in a page writes </script>.
  if (at.previous === "<" && char === "/") return "lost"
  return char === "|" && PLAIN_PIPE.test(lastCommand(at.before)) ? "lost" : "keep"
}

/** The values a call such as `tools.shell({ command: ... })` gives to the parameters. */
function handedOver(node: AnyNode, parameters: TextParameters): ReadonlyArray<AnyNode> {
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return []
  if (node.callee.object.type !== "Identifier" || node.callee.object.name !== "tools") return []
  const names = parameters[memberName(node.callee) ?? ""]
  const input = node.arguments[0]
  if (names === undefined || input?.type !== "ObjectExpression") return []
  return input.properties.flatMap((property) =>
    property.type === "Property" && property.key.type === "Identifier" && names.includes(property.key.name)
      ? [property.value]
      : [],
  )
}

/** The literals that make up a text: itself, or the parts of a template, of a sum or of a choice. */
function textParts(node: AnyNode): ReadonlyArray<AnyNode> {
  if (isString(node)) return [node]
  if (node.type === "TemplateLiteral") return node.quasis
  if (node.type === "BinaryExpression" && node.operator === "+") return [node.left, node.right].flatMap(textParts)
  if (node.type === "ConditionalExpression") return [node.consequent, node.alternate].flatMap(textParts)
  return []
}

const isString = (node: AnyNode) => node.type === "Literal" && typeof node.value === "string"

/** The word around a place in a text, short enough for a warning. */
function around(text: string, index: number) {
  const before = /[^\s"'`]*$/.exec(text.slice(Math.max(0, index - 20), index))?.[0] ?? ""
  const after = /^[^\s"'`]*/.exec(text.slice(index + 2, index + 22))?.[0] ?? ""
  return before + text.slice(index, index + 2) + after
}
