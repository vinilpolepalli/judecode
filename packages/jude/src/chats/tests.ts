import path from "node:path"
import { programs, runsTests } from "../signature.ts"
import { expand } from "./place.ts"

/** Which tests a command ran and which of them failed, read from the command and what it printed. */

const EXTENSION = /\.(?:py|[cm]?[jt]sx?|go|rs|rb|java|kt|php|exs?|swift|cs|scala|c|cc|cpp)$/
/** Flags whose next word is a value, not a test. */
const VALUED = /^(?:-[kmpnocWtx]|--(?:maxfail|tb|timeout|rootdir|confcutdir|deselect|ignore|ignore-glob|project|config|testNamePattern|testPathIgnorePatterns|reporter|settings|parallel|override-ini|durations|cov|cov-report|junitxml|with|python|basetemp|import-mode|dist|numprocesses|seed|preload))$/

export const isTestFile = (file: string) =>
  EXTENSION.test(file) && (/(^|\/)(tests?|__tests__|spec|testing)\//.test(file) || /(^|\/)test_[^/]+$|_test\.\w+$|\.(test|spec)\.\w+$|(^|\/)tests?\.\w+$/.test(file)) && !/(^|\/)(conftest|__init__)\.py$/.test(file)

export interface TestRun {
  /** The test files the command named. */
  readonly files: string[]
  /** It named a folder, a filter or nothing: more than those files may have run. */
  readonly wide: boolean
  /** Files with a failing test, as far as the output names them. */
  readonly failed: string[]
}

/** `$PY -m pytest` is how agents call a project's own Python: the variable hides the program from the readers of commands. */
export const plain = (command: string) => command.replace(/(^|[\s;&|(])["']?\$\{?\w+\}?["']?(?=\s+(?:-[A-Za-z]\s+)*-m\s)/g, "$1python").replace(/(^|[\s;&|(])["']?\$\{?\w+\}?\/(?=(?:[\w.-]+\/)*(?:python[\d.]*|pytest|tox|nox|jest|vitest)\b)/g, "$1./")

/** Runners that count the other way round ("ℹ pass 12") or end in a face, put the way the check reader knows. */
export const counted = (output: string) =>
  output
    .replace(/^(\s*[ℹ#] )(pass|fail) (\d+)$/gm, "$1$3 $2")
    .replace(/^(\s*congratulations :\).*)$/gm, "$1 1 passed")
    .replace(/^(\s*evaluation failed :\(.*)$/gm, "$1 1 failed")

const words = (program: string) => (program.match(/"(?:\\.|[^"\\])*"|'[^']*'|[^\s"']+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""))

export function testRun(command: string, output: string, failing: boolean): TestRun | undefined {
  const runs = programs(command).filter((p) => runsTests(p))
  if (!runs.length) return undefined
  const files = new Set<string>()
  let wide = false
  for (const run of runs) {
    let named = false
    let filtered = false
    const rest = words(run.replace(/\s\d?>.*$/, "")).slice(1)
    rest.forEach((word, i) => {
      if (word.startsWith("-") || (i && VALUED.test(rest[i - 1]!))) {
        filtered ||= /^(-k|-t|-m|--testNamePattern)$/.test(word)
        return
      }
      const file = word.replace(/::.*$/, "").replace(/\[.*$/, "")
      const module = /unittest/.test(run) || /runtests|manage\.py/.test(run) ? dotted(word) : undefined
      if (EXTENSION.test(file) && !/runtests\.py$|manage\.py$|setup\.py$/.test(file)) {
        files.add(clip(file))
        named = true
      } else if (module) {
        files.add(module)
        named = true
      }
    })
    wide ||= !named || (filtered && !named)
  }
  const failed = failing ? failures(output) : new Set<string>()
  // One file ran and something failed: it was that one, whether or not the output says so.
  if (failing && !failed.size && files.size === 1 && !wide) failed.add([...files][0]!)
  return { files: [...files], wide, failed: [...failed] }
}

/** "tests.unit.test_a.TestB.test_c" is tests/unit/test_a.py. */
function dotted(word: string) {
  if (!/^[A-Za-z_][\w.]*$/.test(word)) return undefined
  const parts = word.split(".")
  const at = parts.findIndex((p) => /^tests?_|_tests?$/.test(p))
  return at >= 0 ? `${parts.slice(0, at + 1).join("/")}.py` : undefined
}

function failures(output: string) {
  const found = new Set<string>()
  const text = output.replace(/\x1b\[[0-9;]*m/g, "")
  for (const m of text.matchAll(/^(?:FAILED|ERROR|FAIL|\s*[❯×✗]|\s*●)\s+(\S+)/gm)) {
    const file = m[1]!.replace(/::.*$/, "").replace(/[:,]$/, "")
    if (EXTENSION.test(file)) found.add(clip(file))
  }
  // unittest: "FAIL: test_x (tests.test_a.TestB.test_x)"
  for (const m of text.matchAll(/^(?:FAIL|ERROR): \S+ \(([\w.]+)\)/gm)) {
    const file = dotted(m[1]!)
    if (file) found.add(file)
  }
  // pytest -v and bun test name the file first.
  for (const m of text.matchAll(/^(\S+?\.\w+)::\S+\s+(?:FAILED|ERROR)\b/gm)) found.add(clip(m[1]!))
  return found
}

/** The project's test files an output names, as paths from the project's root. */
export function testFilesIn(output: string, project: string, from: string) {
  const found = new Set<string>()
  for (const [name] of output.slice(0, 40_000).matchAll(/[\w.@~/-]+\.(?:py|[cm]?[jt]sx?|go|rs|rb|java|php)\b/g)) {
    if (!isTestFile(name)) continue
    const file = path.relative(project, path.resolve(from, expand(name)))
    if (!file.startsWith("..") && !/(^|\/)(node_modules|site-packages|\.venv|\.tox)\//.test(file)) found.add(file)
  }
  return [...found]
}

/** A path as the last three folders name it: the same file from the root of the project and from a folder in it. */
export const clip = (file: string) => file.replace(/^\.\//, "").split("/").filter(Boolean).slice(-4).join("/")

/** Two names for one file: one path ends with the other. */
export const sameFile = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)

const stem = (file: string) => path.basename(file).replace(EXTENSION, "").replace(/\.(test|spec)$/, "")
const pieces = (name: string) => name.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z\d]+/).filter((p) => p && !/^(tests?|spec|init|index|main|src|lib)$/.test(p))

/**
 * How much a test file's name says it belongs to a changed file, from 0 to 1: test_parser.py to parser.py is 1, and
 * folders in common decide between two of the same name.
 */
export function likeness(test: string, changed: string) {
  if (sameFile(test, changed)) return 1
  const a = new Set(pieces(stem(test)))
  const b = new Set(pieces(stem(changed)))
  if (!b.size) for (const p of pieces(path.basename(path.dirname(changed)))) b.add(p)
  const shared = [...a].filter((p) => b.has(p)).length
  const name = shared ? shared / (a.size + b.size - shared) : 0
  const folders = (f: string) => new Set(pieces(path.dirname(f).split("/").join("_")))
  const [x, y] = [folders(test), folders(changed)]
  const near = [...x].filter((p) => y.has(p)).length / Math.max(1, new Set([...x, ...y]).size)
  // The changed file's folder can name the test: tests/test_parser.py for parser/core.py.
  const folder = [...a].some((p) => y.has(p)) ? 0.3 : 0
  return Math.min(0.99, Math.max(name, folder) * 0.85 + near * 0.14)
}
