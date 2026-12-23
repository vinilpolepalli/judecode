import path from "node:path"
import { commandOf, extension, filesOf, innerCalls, toolIntent } from "../signature.ts"
import type { ToolCall } from "./events.ts"

/** What a tool call did, read from the call and its output alone: a saved session has no work tree to look at. */

const CODE = /^(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|scala|ex|exs|sh|sql|css|scss|html|vue|svelte)$/

export type OutputClass = "code" | "text" | "search" | "test" | "check" | "git" | "script" | "web" | "report" | "other"

/** The sort of output a call returns: reading code is not like reading a log. */
export function outputClass(call: ToolCall): OutputClass {
  const intent = toolIntent(call)
  if (intent === "web") return "web"
  if (intent === "delegate") return "report"
  const command = commandOf(call.input)
  if (runsCheck(command)) return /test|jest|mocha|rspec|phpunit|tox|nox/.test(command) ? "test" : "check"
  const reads = readsOf(call)
  if (reads.length) return reads.some((r) => CODE.test(extension(r.file))) ? "code" : "text"
  if (intent === "locate" || /^(rg|grep|ag|find|fd|ls|tree|wc)\b/.test(command)) return "search"
  if (/\bgit (-C \S+ )?(diff|status|log|show|blame)\b/.test(command)) return "git"
  return command ? "script" : "other"
}

export interface FileRead {
  readonly file: string
  readonly from: number
  readonly to: number
}

/** The files a call prints, with the lines it asks for: the read tools, and cat, head and sed -n in a shell. */
export function readsOf(call: ToolCall): FileRead[] {
  return innerCalls(call).flatMap((inner) => {
    const input = (inner.input ?? {}) as Record<string, unknown>
    if (toolIntent(inner) === "read") {
      const from = Number(input.offset) || 1
      return filesOf(inner).map((file) => ({ file, from, to: from + (Number(input.limit) || 2000) - 1 }))
    }
    if (typeof input.command !== "string") return []
    return withoutHeredocs(input.command)
      .split(/&&|\|\||;|\n/)
      .flatMap((part) => {
        const first = part.split("|")[0]!.trim()
        const m = /^(cat|nl|bat|head|sed)\b(.*)$/.exec(first)
        if (!m || />/.test(m[2]!.replace(/2>\S+/g, ""))) return []
        const words = m[2]!.replace(/2>\S+/g, "").split(/\s+/).filter(Boolean).map((w) => w.replace(/^['"]|['"]$/g, ""))
        const files = words.filter((w) => !w.startsWith("-") && /[/.]/.test(w) && !/^[\d,$p]+$/.test(w))
        const range = /(\d+),(\d+|\$)p/.exec(m[2]!)
        if (m[1] === "sed" && (!range || !/\s-n\b/.test(m[2]!))) return []
        const count = m[1] === "head" ? Number(/-n?\s*(\d+)/.exec(m[2]!)?.[1] ?? 10) : Infinity
        const from = m[1] === "sed" ? Number(range![1]) : 1
        const to = m[1] === "sed" ? (range![2] === "$" ? Infinity : Number(range![2])) : count
        return files.map((file) => ({ file, from, to }))
      })
  })
}

/** The later read asks again for what the earlier one showed: at least half of its lines are the same ones. */
export function overlaps(earlier: FileRead, later: FileRead) {
  const shared = Math.min(earlier.to, later.to) - Math.max(earlier.from, later.from) + 1
  return shared > 0 && (shared === Infinity || shared >= (Math.min(later.to, earlier.to) - later.from + 1) / 2)
}

const TEMP = /^(\/private)?\/(tmp|var)\/|^\/dev\/|\/scratchpad\/|^\$?\{?TMP/
const QUOTED = /['"]([^'"\n]*[/.][^'"\n]*)['"]/g

/**
 * The files a call changes, leaving out temporary ones: the edit tools, and the shell commands that write source by
 * hand (a heredoc into a file, sed -i, a script that replaces text, git commands that move the work tree). Output sent
 * to a file is not a change to the work.
 */
export function changesOf(call: ToolCall): string[] {
  const found = innerCalls(call).flatMap((inner) => {
    if (toolIntent(inner) === "edit") return filesOf(inner)
    const command = (inner.input as { command?: unknown } | undefined)?.command
    return typeof command === "string" ? shellChanges(command) : []
  })
  return [...new Set(found.filter((f) => !TEMP.test(f)))]
}

function shellChanges(command: string): string[] {
  const out: string[] = []
  const shell = withoutHeredocs(command)
  for (const m of shell.matchAll(/(?:^|[;&|(\n]\s*)(?:cat|echo|printf|tee)\b[^|;&\n]*?(?:>{1,2}|\btee\s+(?:-a\s+)?)\s*(["']?)([^\s"';&|<>()]+)\1/g)) out.push(m[2]!)
  for (const m of shell.matchAll(/\|\s*tee\s+(?:-a\s+)?(["']?)([^\s"';&|<>()]+)\1/g)) if (CODE.test(extension(m[2]!))) out.push(m[2]!)
  for (const m of shell.matchAll(/\b(?:sed\s+(?:-E\s+)?-i|perl\s+-p?i)\b([^;&|\n]*)/g)) out.push(m[1]!.trim().split(/\s+/).at(-1)!.replace(/^['"]|['"]$/g, "") || "work tree")
  if (/\bgit\s+(-C\s+\S+\s+)?(apply|am|restore|revert|cherry-pick|merge|rebase|pull|stash|checkout\s+(\S+\s+)?--|reset\s+--hard)(?![\w-])/.test(shell) || /\bpatch\s+-p\d/.test(shell)) out.push("work tree")
  for (const m of shell.matchAll(/(?:^|[;&|\n]\s*)(?:git\s+)?(?:rm|mv|cp)\s+([^;&|\n]+)/g)) {
    const target = m[1]!.split(/\s+/).filter((w) => w && !w.startsWith("-")).at(-1)
    if (target && CODE.test(extension(target))) out.push(target)
  }
  // A script that reads a file, replaces text and writes it back is an edit; one that only writes is producing output.
  if (/\b(python3?|node|bun)\b/.test(shell) && /write_text\(|writeFileSync\(|open\([^)]*['"][wa]\+?['"]/.test(command) && /\.replace\(|re\.sub\(|\.splice\(/.test(command))
    out.push(...[...command.matchAll(QUOTED)].map((m) => m[1]!).filter((f) => CODE.test(extension(f)) && !/\s/.test(f)).slice(0, 5))
  return out
}

/** A shell command without the text it feeds in, so a script's own ">" is not read as the shell's. */
export function withoutHeredocs(command: string) {
  return command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2\b/g, "<<$2$3\n")
}

const RUNNERS =
  /^(?:(?:bun|npm|pnpm|yarn|deno|go|cargo|swift|dotnet|mix|gradle|\.\/gradlew|mvn|make|just)\s+(?:run\s+)?(?:-\S+\s+)*(?:test|check|build|lint|typecheck|vet|clippy|verify)|pytest|py\.test|unittest|jest|vitest|mocha|playwright\s+test|rspec|phpunit|tox|nox|node\s+--test|tsc|tsgo|eslint|oxlint|biome|ruff(?:@\S+)?\s+check|mypy|pyright|golangci-lint|make$)(?=[\s:]|$)/
/** What can stand before the program a command really runs. */
const WRAPPERS = /^(?:\w+=\S*|sudo|time|env|command|timeout\s+\S+|npx|bunx|bun\s+x|uvx|pnpm\s+exec|(?:\S*\/)?python[\d.]*\s+(?:-[A-Za-z]\s+)*-m|(?:uv|poetry|pdm|hatch|pipenv)\s+run|--?[\w-]+(?:=\S+|\s+(?!-)\S+(?=\s+(?:-|python|pytest|py\.test|tox|nox|mypy|ruff)))?|\S+\/(?=(?:pytest|tsc|jest|vitest|eslint|ruff|mypy|tox)\b))\s*/

/** Does the command run the project's tests, type checker, linter or build? Judged by the programs it starts, not by words in its paths. */
export function runsCheck(command: string) {
  return withoutHeredocs(command)
    .split(/&&|\|\|?|;|\n/)
    .some((part) => {
      let rest = part.trim().replace(/^[({]\s*/, "")
      for (let next = rest.replace(WRAPPERS, ""); next !== rest; next = rest.replace(WRAPPERS, "")) rest = next
      return RUNNERS.test(rest)
    })
}

/** One name per tool across agents, the one judecode itself uses. */
export function toolName(name: string) {
  const short = name.toLowerCase()
  if (/^(bash|shell|terminal|exec_command|shell_command|local_shell|container\.exec)$/.test(short)) return "shell"
  if (short === "agent" || short === "task") return "subagent"
  if (short === "ls") return "list"
  return short
}

export const relative = (cwd: string | undefined, file: string) => {
  const rel = cwd && path.isAbsolute(file) ? path.relative(cwd, file) : file
  return rel.startsWith("..") ? file : rel.replace(/^\.\//, "")
}
