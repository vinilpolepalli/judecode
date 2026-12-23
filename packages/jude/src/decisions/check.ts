import { programs, runsLint, runsTests } from "../signature.ts"

/**
 * What a finished command says about the work: did it run a check (tests, a type check, a linter), and did that
 * check pass? Agents pipe checks through `tail` or `grep`, so the exit code alone is often 0 for a red run: the
 * runner's own summary decides first, the exit code only when there is no summary.
 */

/** Whether a shell command runs a check. */
export const isCheck = (command: string) => runsTests(command) || runsLint(command)

const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|scala|ex|exs|sh|sql|css|scss|html|vue|svelte)$/
/** Places outside the work, and files that only keep what a program printed. */
const ASIDE = /^(\/private)?\/(dev|tmp|var)\b|\/scratchpad\/|^\$?\{?TMP|^&|\.(log|out|tmp|diff|patch)$/
const REDIRECT = /(?:^|[^0-9&>=<-])(?:1|&)?>>?\s*(["']?)([^\s"';&|<>()]+)\1/g
const GIT_CHANGES =
  /^git\s+(?:-[Cc]\s+\S+\s+)*(?:(?:apply|am|restore|revert|cherry-pick|merge|rebase|pull|rm|mv)(?=\s|$)|stash(?!\s+(?:list|show))(?=\s|$)|reset\s+(?:\S+\s+)*--hard|checkout\s+(?:\S+\s+)*(?:--(?=\s)|\S+\.[a-z]\w*(?=\s|$)))/

/** A look at the code without the change: "git stash", some commands, "git stash pop". Undefined when it is not one. */
function putBack(command: string) {
  const run = programs(command)
  const away = run.findIndex((p) => /^git\s+stash(?:\s+(?:push|save|-\S+).*)?$/.test(p))
  const back = run.findLastIndex((p) => /^git\s+stash\s+(?:pop|apply)\b/.test(p))
  return away >= 0 && back > away ? { after: run.slice(back + 1) } : undefined
}

const SCRIPT_WRITES = /\bopen\([^)]*,\s*(?:mode\s*=\s*)?['"][wa]b?\+?['"]|\.write_(?:text|bytes)\(|writeFile(?:Sync)?\(|Bun\.write\(/
const SCRIPT_REPLACES = /\.replace\(|\.sub\(|\.splice\(|\.insert\(/

/**
 * Whether a shell command changes the work, for agents that edit through the shell: text written into a file by hand,
 * an edit in place, git moving the work tree, a script that rewrites source. Sending a program's output to a file is
 * not an edit, unless that file is source.
 */
export function writes(command: string) {
  const change = (putBack(command)?.after ?? programs(command)).some((p) => {
    const program = p.split(/\s+/)[0]!
    // Quoted text is not shell: a ">" in a search pattern sends nothing anywhere.
    const targets = [...p.replace(/(["'])(?:(?!\1)[^\n>]*>[^\n]*?)\1/g, '""').matchAll(REDIRECT)].map((m) => m[2]!).filter((f) => !ASIDE.test(f))
    if (targets.length && (/^(cat|echo|printf|tee)$/.test(program) || targets.some((f) => SOURCE.test(f)))) return true
    const files = p.replace(/<<.*/, "").split(/\s+/).slice(1).map((w) => w.replace(/^["']|["']$/g, "")).filter((w) => w && !/^[-<>]/.test(w) && !ASIDE.test(w))
    if (program === "tee") return files.some((f) => SOURCE.test(f)) || (files.length > 0 && p.includes("<<"))
    if (/^(sed|gsed|perl|ruby)$/.test(program)) return /\s-(?:-in-place|\w*i)/.test(p) && files.length > 1
    if (/^(rm|mv|cp)$/.test(program)) return SOURCE.test(files.at(-1) ?? "")
    return program === "patch" || GIT_CHANGES.test(p)
  })
  if (change) return true
  if (!SCRIPT_WRITES.test(command) || !/\b(python[\d.]*|node|bun|deno|ruby)\b/.test(command)) return false
  const named = [...command.matchAll(/['"]([^'"\s]*(?:\/|\.\w)[^'"\s]*)['"]/g)].map((m) => m[1]!)
  return named.some((f) => SOURCE.test(f) && !ASIDE.test(f)) || (SCRIPT_REPLACES.test(command) && !named.some((f) => SOURCE.test(f)))
}

const FAILED =
  /^\s*(FAILED|FAIL|---\s*FAIL)\b|^\s*(ERROR|FAIL):\s|^Traceback \(most recent call last\)|^\s*error(\[\w+\])?:|\berror TS\d+|\bno tests ran\b|command not found|No module named|^(failures|errors?|failed)[=:]\s*[1-9]/i
const PASSED = /^\s*OK\b|^ok\s+\S+|\ball checks passed\b|\bSuccess: no issues\b|\btests? passed\b/i
const COUNT = /\b(\d+) (failed|failures?|errors?|failing|fail|passed|passing|pass)\b/gi

/**
 * "pass" or "fail" for a command that ran a check, undefined when it ran none or the output does not say. One command
 * can run several checks (the old code first, then the fix; a runner that is not installed, then one that is): the
 * last one that reports counts.
 */
export function checkResult(command: string, output: string, exit?: number | null): "pass" | "fail" | undefined {
  if (!isCheck(command)) return undefined
  // Checks run on the old code say nothing about the change.
  if (putBack(command)?.after.some(isCheck) === false) return undefined
  if (exit !== undefined && exit !== null && exit !== 0) return "fail"
  let last: "pass" | "fail" | undefined
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
    const counts = [...line.matchAll(COUNT)].filter((m) => Number(m[1]) > 0)
    if (FAILED.test(line) || counts.some((m) => !/^pass/i.test(m[2]!))) last = "fail"
    else if (counts.length || PASSED.test(line)) last = "pass"
  }
  // Type checkers and linters are silent when they pass; a piped run that prints no result says nothing.
  return last ?? (exit === 0 && !/\|/.test(command) ? "pass" : undefined)
}
