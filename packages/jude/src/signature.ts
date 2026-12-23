import { createHash } from "node:crypto"

/**
 * The ask signature: what the agent was doing at this step, in a form that repeats across sessions. It is built from
 * three things that do not depend on a fixed list of asks: the intent of the step (what the model did with its tools,
 * or what kind of request it was), the instruction template (the user's ask with paths, numbers, strings and ids
 * replaced by placeholders), and the kinds of file involved. `judecode stats` clusters on these.
 */

export interface ToolCallShape {
  readonly name: string
  readonly input: unknown
}

export interface CallShape {
  readonly kind: string
  readonly instruction: string
  readonly toolCalls: ReadonlyArray<ToolCallShape>
  readonly text: string
  /** Tool the previous step ran, when this step continues after a tool result. */
  readonly after?: string
}

export interface Signature {
  readonly intent: string
  readonly template: string
  readonly files: string[]
  /** Stable hash of intent and template: identical asks share it exactly. Clustering merges near-identical ones. */
  readonly ask: string
}

/** What can stand before the program a command really runs: shell words, settings, wrappers, "python -m", a folder. */
const BEFORE =
  /^(?:[({!]\s*|(?:do|then|else|if|elif|while|until|exec|nohup|sudo|time|env|command|npx|bunx|uvx|xargs|caffeinate)(?:\s+-\S+)*\s+|\w+=(?:"[^"]*"|'[^']*'|\S*)\s+|timeout(?:\s+-\S+(?:\s+\d+\w?(?=\s+\d))?)*\s+\d\S*\s+|nice(?:\s+-n)?(?:\s+-?\d+)?\s+|stdbuf(?:\s+-\S+)+\s+|(?:bun|pnpm|yarn|npm)\s+(?:x|exec|dlx)\s+(?:--\s+)?|(?:uv|poetry|pdm|hatch|pipenv|conda|micromamba|rye|coverage)\s+run\s+(?:(?:--(?:with|python|extra|group|project|directory|name|from|package|env-file|source|rcfile)|-[pnem])(?:=|\s+)\S+\s+|-\S+\s+)*|python[\d.]*\s+(?:-[WX]\s*\S+\s+|-(?!m\b|c\b)\w+\s+)*-m\s+|(?!(?:\.\/)?bin\/test\b)(?:\.{0,2}|~|[\w.@$-]+)?\/(?:[\w.@$-]+\/)*(?=[\w.@-]))/
const PART = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[<>]&|&>|[^;&|\n])+/g

/** A shell command without the text it feeds in, so what a script or a file says is not read as the shell's own. */
export function withoutHeredocs(command: string) {
  return command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s*(?:\n|$|[)"';&|]))/g, "<<$2$3\n")
}

/**
 * The programs a shell command starts, each with its arguments: "cd x && CI=1 npx jest -t a | tail" starts
 * "jest -t a" and "tail". What a command does is judged by these, because a folder, a pattern or a message can hold
 * the name of any program.
 */
export function programs(command: string): string[] {
  return (withoutHeredocs(command).match(PART) ?? []).flatMap((part) => {
    let rest = part.trim()
    for (let next = rest.replace(BEFORE, ""); next !== rest; next = rest.replace(BEFORE, "")) rest = next
    const inner = /^(?:ba|z|da)?sh\s+(?:-\w+\s+)*-\w*c\s+(?:'([^']*)'|"((?:\\[\s\S]|[^"\\])*)")/.exec(rest)
    if (inner) return programs(inner[1] ?? inner[2]!)
    return rest && !/^cd\b/.test(rest) ? [rest] : []
  })
}

const SCRIPT = String.raw`(?:npm|pnpm|yarn|bun|deno)\s+(?:-\S+\s+(?:(?!run\b|test\b)[^\s-]\S*\s+)?)*(?:(?:run|task)\s+)?(?:-\S+\s+)*`
const TESTS = new RegExp(
  String.raw`^(?:(?:pytest|py\.test|unittest|nose2?|nosetests|tox|nox|trial|jest|vitest|mocha|ava|rspec|phpunit|ctest|(?:\w+\.)?runtests(?:\.py)?|(?:run[-_]?)?tests?\.sh|(?:\.\/)?bin\/test|playwright test|(?:manage|setup)\.py test|python[\d.]*\s+(?:-\w+\s+)*\S*(?:runtests\.py|bin\/test|manage\.py test|setup\.py test)|(?:ba|z)?sh\s+\S*tests?\.sh|django(?:-admin)? test|node\s+(?:-\S+\s+)*--test|(?:go|cargo|mix|dotnet|swift|rails|zig build)\s+test|cargo nextest|gradlew?\s+(?:\S+\s+)*?(?:\S*:)?(?:test|check)|mvnw?\s+(?:\S+\s+)*?(?:test|verify)|(?:make|just)\s+(?:-\S+\s+)*(?:test|check)\S*)(?=[\s:]|$)|${SCRIPT}tests?[\w:-]*(?=\s|$))`,
)
const LINTS = new RegExp(
  String.raw`^(?:(?:tsc|tsgo|vue-tsc|eslint|oxlint|biome (?:check|lint|ci)|ruff(?:@\S+)?\s+check|mypy|pyright|pyre|pylint|flake8|golangci-lint|shellcheck|cargo\s+(?:check|clippy)|go\s+vet|(?:make|just)\s+(?:-\S+\s+)*(?:lint|typecheck))(?=[\s:]|$)|${SCRIPT}(?:check|typecheck|type-check|lint|verify)[\w:-]*(?=\s|$))`,
)
const BUILDS = new RegExp(String.raw`^(?:make|cmake|ninja|webpack|(?:cargo|go|swift|dotnet|vite|next|zig|docker)\s+build|gradlew?|mvnw?|${SCRIPT}build)(?=[\s:]|$)`)
const LOOKS = /^\S+(?:\s+-\S+)*\s+(?:--version|--help|-h|-V|--collect-only|--co)(?=\s|$)/

export const runsTests = (command: string) => programs(command).some((p) => TESTS.test(p) && !LOOKS.test(p))
/** A type check, a linter, or a compiler run. */
export const runsLint = (command: string) => programs(command).some((p) => LINTS.test(p) && !LOOKS.test(p))

/** The command a shell call runs, without leading `cd x &&`, env assignments and sudo. */
export function commandOf(input: unknown) {
  const raw = typeof input === "string" ? input : typeof input === "object" && input && "command" in input ? String((input as { command: unknown }).command) : ""
  return raw
    .split(/&&|;|\|\|/)
    .map((part) => part.trim())
    .filter((part) => part && !/^cd\s/.test(part))
    .map((part) => part.replace(/^(\w+=\S*\s+)+/, "").replace(/^sudo\s+/, ""))
    .join(" && ")
}

const GIT = String.raw`^git\s+(?:-[Cc]\s+\S+\s+|--\S+\s+)*`
const COMMIT = new RegExp(`${GIT}commit\\b`)
const INSPECT = new RegExp(`${GIT}(?:diff|status|log|show|blame)\\b`)

export function shellIntent(command: string) {
  const run = programs(command)
  const commit = run.find((p) => COMMIT.test(p))
  if (commit) return /\s--amend\b/.test(commit) ? "commit-amend" : "commit-message"
  if (run.some((p) => /^gh pr (create|edit)\b/.test(p))) return "pr-message"
  if (runsTests(command)) return "run-tests"
  if (run.some((p) => INSPECT.test(p))) return "git-inspect"
  const first = run[0] ?? ""
  if (/^(rg|grep|ag|find|fd|ls|tree|cat|head|tail|sed -n|wc)\b/.test(first)) return "locate"
  if (runsLint(command)) return "lint"
  if (run.some((p) => BUILDS.test(p))) return "build"
  if (run.some((p) => /^(npm|pnpm|yarn|bun|pip3?|uv( pip)?|cargo|brew|apt(-get)?) (install|add|i)\b/.test(p))) return "install"
  return first ? `shell:${first.split(/\s+/)[0]!.replace(/[^a-z0-9._-]/gi, "").slice(0, 24)}` : "shell"
}

// OpenCode's tool names and Claude Code's (Edit, Write, MultiEdit, NotebookEdit, Grep, Glob, LS, Agent, ...), lowercased.
const EDIT_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch", "str_replace", "notebookedit"])
const LOCATE_TOOLS = new Set(["grep", "glob", "list", "ls", "codesearch", "search", "session_search"])

/**
 * Code mode: the model writes one `execute` script that calls `tools.<name>({...})`. Recover those inner calls (name,
 * and the command or path they pass) so intents and files come from what the script does.
 */
export function innerCalls(call: ToolCallShape): ToolCallShape[] {
  if (call.name !== "execute") return [call]
  const code = typeof call.input === "object" && call.input && "code" in call.input ? String((call.input as { code: unknown }).code) : ""
  const inner = [...code.matchAll(/tools\.(\w+)\(\s*\{([\s\S]*?)\}\s*\)/g)].map((m) => {
    const args = m[2] ?? ""
    const field = (key: string) => args.match(new RegExp(`\\b${key}\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)'|\`([^\`]*)\`)`))?.slice(1).find((v) => v !== undefined)
    const input: Record<string, string> = {}
    for (const key of ["command", "path", "filePath", "pattern"]) {
      const value = field(key)
      if (value !== undefined) input[key] = value
    }
    return { name: m[1]!, input }
  })
  return inner.length ? inner : [call]
}

export function toolIntent(call: ToolCallShape): string {
  if (call.name === "execute") {
    const inner = innerCalls(call)
    if (inner[0] !== call) return PRIORITY.find((p) => inner.map(toolIntent).includes(p)) ?? toolIntent(inner[0]!)
  }
  const name = call.name.toLowerCase().replace(/^mcp__\w+__/, "")
  if (name === "shell" || name === "bash" || name === "terminal") return shellIntent(commandOf(call.input))
  if (EDIT_TOOLS.has(name)) return "edit"
  if (LOCATE_TOOLS.has(name)) return "locate"
  if (name === "read") return "read"
  if (name === "todo" || name === "todowrite" || name === "taskcreate" || name === "taskupdate") return "plan"
  if (name === "subagent" || name === "task" || name === "agent") return "delegate"
  if (name === "question" || name === "askuserquestion") return "ask-user"
  if (name === "webfetch" || name === "websearch") return "web"
  if (name.startsWith("jude_")) return name.slice(5).replace(/_/g, "-")
  return `tool:${name}`
}

/** Paths a tool call names, wherever they are in its input. */
export function filesOf(call: ToolCallShape): string[] {
  if (call.name === "execute" && innerCalls(call)[0] !== call) return innerCalls(call).flatMap(filesOf)
  const input = call.input
  if (!input || typeof input !== "object") return []
  const found = new Set<string>()
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string" && /path|file/i.test(key)) found.add(value)
    if (Array.isArray(value) && /paths|files/i.test(key)) value.forEach((v) => typeof v === "string" && found.add(v))
  }
  if (call.name === "patch" || call.name === "apply_patch") {
    const text = JSON.stringify(input)
    for (const match of text.matchAll(/\*\*\* (?:Update|Add|Delete) File: ([^\\\n"]+)/g)) found.add(match[1]!.trim())
  }
  return [...found]
}

// Order matters: the most specific, most model-able intent names the step.
const PRIORITY = ["commit-amend", "commit-message", "pr-message", "multi-edit", "run-tests", "edit", "lint", "build", "locate", "read", "git-inspect"]

export function stepIntent(shape: CallShape) {
  if (shape.kind !== "primary" && shape.kind !== "unknown") return shape.kind
  if (shape.toolCalls.length === 0) return shape.text.trim() ? "answer" : "empty"
  const calls = shape.toolCalls.flatMap(innerCalls)
  const intents = calls.map(toolIntent)
  const edited = new Set(calls.filter((c) => toolIntent(c) === "edit").flatMap(filesOf))
  if (edited.size >= 3) intents.push("multi-edit")
  return PRIORITY.find((p) => intents.includes(p)) ?? intents.sort()[0]!
}

/** Replace the parts of an ask that change every time with placeholders, keep the parts that repeat. */
export function template(text: string, words = 24) {
  return text
    .replace(/\b[a-z]+(?:[A-Z][a-z0-9]+)+\b|\b\w+_\w+\b/g, " <id> ")
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, " <code> ")
    .replace(/https?:\/\/\S+/g, " <url> ")
    .replace(/"[^"\n]{1,200}"|'[^'\n]{1,200}'|`[^`\n]{1,200}`/g, " <str> ")
    .replace(/(?:[\w.-]*\/)+[\w.-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|rb|java|kt|swift|md|json|yaml|yml|toml|css|html|sql|sh)\b/g, " <path> ")
    .replace(/\b[0-9a-f]{7,40}\b/g, " <sha> ")
    .replace(/\b\d+(?:\.\d+)*\b/g, " <n> ")
    .replace(/[^a-z<>\s?-]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, words)
    .join(" ")
}

export function extension(file: string) {
  const base = file.split("/").pop() ?? file
  const dot = base.lastIndexOf(".")
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : base.toLowerCase()
}

export function signature(shape: CallShape): Signature {
  const intent = stepIntent(shape)
  const tmpl = template(shape.instruction)
  const files = [...new Set(shape.toolCalls.flatMap(filesOf))]
  const ask = createHash("sha1").update(`${intent}|${tmpl}`).digest("hex").slice(0, 12)
  return { intent, template: tmpl, files, ask }
}

export function sha(text: string | Uint8Array) {
  return createHash("sha256").update(text).digest("hex")
}
