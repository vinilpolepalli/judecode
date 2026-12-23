import { recordCall } from "../src/record.ts"

/** Synthetic call logs: several asks a developer repeats, each phrased many ways, plus one-off noise. */

let seed = 42
export function rand() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return seed / 0x7fffffff
}
/** A made-up word, so one-off asks really are one-off. */
export const word = () => Array.from({ length: 3 + Math.floor(rand() * 5) }, () => "bcdfghjklmnprstvwz"[Math.floor(rand() * 18)]! + "aeiou"[Math.floor(rand() * 5)]!).join("")
export const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!
const path = () => `${pick(["src", "packages/core/src", "lib", "app"])}/${pick(["auth", "billing", "config", "router", "db"])}/${pick(["index", "handler", "util", "schema"])}.${pick(["ts", "py", "go"])}`

export const ASKS = {
  commit: {
    instructions: [
      () => "commit this",
      () => "commit these changes",
      () => "write a commit message and commit",
      () => "commit the staged changes",
      () => `commit the fix to ${path()}`,
    ],
    tools: () => [{ name: "shell", input: { command: `git add -A && git commit -m "fix: ${pick(["handle null", "bump", "guard"])}"` } }],
  },
  tests: {
    instructions: [
      () => `run the tests for ${path()}`,
      () => "run the tests",
      () => "which tests cover this change? run them",
      () => `run the tests that touch ${path()}`,
    ],
    tools: () => [{ name: "shell", input: { command: pick(["bun test test/auth.test.ts", "pytest tests/test_db.py -q", "go test ./router/..."]) } }],
  },
  locate: {
    instructions: [
      () => `where is ${pick(["the login handler", "config parsing", "the retry logic"])} defined`,
      () => `find where we ${pick(["parse the config", "open the db", "set the timeout"])}`,
      () => `where should I change ${pick(["the retry count", "the port", "the token expiry"])}`,
    ],
    tools: () => [{ name: "grep", input: { pattern: pick(["login", "retry", "timeout"]), path: "." } }],
  },
  multiEdit: {
    instructions: [
      () => `rename ${pick(["fooBar", "getUser", "loadConfig"])} to ${pick(["bazQux", "fetchUser", "readConfig"])} everywhere`,
      () => `replace ${pick(["oldApi", "legacyFetch"])} with the new api in every file`,
      () => `rename ${pick(["fooBar", "getUser"])} across the repo`,
    ],
    tools: () => [0, 1, 2, 3].map(() => ({ name: "edit", input: { filePath: path(), oldString: "a", newString: "b" } })),
  },
  explain: {
    instructions: [
      () => `why does this fail: "TypeError: cannot read properties of undefined (reading '${pick(["id", "map", "length"])}')"`,
      () => `explain this error "${pick(["ECONNREFUSED 127.0.0.1:5432", "ModuleNotFoundError: x"])}"`,
      () => `why do I get this error "${pick(["segfault", "OOM"])}"`,
    ],
    tools: () => [],
  },
  describe: {
    instructions: [
      () => `what does ${pick(["parseArgs", "load_config", "retryWithBackoff"])} do`,
      () => `what does the ${pick(["router", "scheduler", "cache"])} module do`,
      () => `summarise what ${pick(["parseArgs", "the auth middleware"])} does`,
    ],
    tools: () => [],
  },
} as const

export type AskName = keyof typeof ASKS

/** Writes `n` synthetic calls and returns the true ask of each call id. */
export function writeSynthetic(file: string, n = 300) {
  const truth = new Map<string, AskName | "noise" | "title">()
  const names = Object.keys(ASKS) as AskName[]
  for (let i = 0; i < n; i++) {
    const r = rand()
    const session = `ses_${Math.floor(i / 12)}`
    if (r < 0.06) {
      const id = recordCall(
        { session, kind: "title", instruction: `Generate a title for: ${pick(["fix login", "add retry", "rename api"])}`, prompt: "title prompt", response: "Fix login", toolCalls: [], latencyMs: 400, costUsd: 0.0001 },
        file,
      )!
      truth.set(id, "title")
      continue
    }
    if (r < 0.12) {
      const id = recordCall(
        { session, kind: "primary", instruction: Array.from({ length: 7 }, () => word()).join(" "), prompt: "x".repeat(2000), response: "long answer", toolCalls: [{ name: pick(["read", "todo", "webfetch"]), input: {} }], latencyMs: 9000, costUsd: 0.02 },
        file,
      )!
      truth.set(id, "noise")
      continue
    }
    const ask = pick(names)
    const spec = ASKS[ask]
    const instruction = pick(spec.instructions as readonly (() => string)[])()
    const tools = spec.tools().map((t, k) => ({ ...t, id: `tc_${i}_${k}` }))
    const id = recordCall(
      {
        session,
        kind: "primary",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        instruction,
        prompt: `system...\nuser: ${instruction}`,
        response: tools.length ? "" : "It fails because the value is undefined.",
        toolCalls: tools,
        latencyMs: 1500 + Math.floor(rand() * 4000),
        tokensIn: 20000,
        tokensOut: 200,
        costUsd: 0.004,
      },
      file,
    )!
    truth.set(id, ask)
  }
  return truth
}
