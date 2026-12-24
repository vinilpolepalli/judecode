import { existsSync } from "node:fs"
import path from "node:path"
import { setting } from "@opencode/jude/db"
import { factoryDir, selfCommand } from "@opencode/jude/home"
import { OPENCODE_VERSION } from "./version"

/**
 * The terminal UI in packages/pager is a program of its own, `judecode-tui`, that starts `judecode acp --pager`. In a
 * release it lies in the factory folder: that is the folder which every install script so far replaces and removes whole.
 */
export const program = () => process.env.JUDECODE_TUI || path.join(factoryDir(), "judecode-tui")

export interface Options {
  readonly continue?: boolean
  readonly session?: string
  readonly prompt?: string
  readonly auto?: boolean
  readonly inline?: boolean
}

export const wanted = () => setting("ui") !== "classic"

/** Why this program can't be used here, or nothing. A release that lacks it, as one built from source does, says nothing. */
export function problem(file: string, version = OPENCODE_VERSION) {
  try {
    // The first start of a new program can take half a minute on a Mac, which checks it then.
    const { exitCode, stdout } = Bun.spawnSync([file, "--version"], {
      stdin: "ignore",
      stderr: "ignore",
      timeout: 60_000,
    })
    if (exitCode !== 0) return "it does not start on this computer"
    const found = stdout.toString().trim().split(" ").at(-1)
    return found === version ? undefined : `it is version ${found}, and judecode is ${version}`
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export const quote = (words: readonly string[]) => words.map((word) => `'${word.replaceAll("'", `'"'"'`)}'`).join(" ")

export const args = (options: Options) => [
  ...(options.continue ? ["--continue"] : []),
  ...(options.session === undefined ? [] : [`--session=${options.session}`]),
  ...(options.auto ? ["--auto"] : []),
  ...(options.inline ? ["--inline"] : []),
  ...(options.prompt ? ["--", options.prompt] : []),
]

/** Turns this process into the new UI. Returns only when that is not possible, and the classic UI has to do. */
export function open(options: Options) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !wanted()) return
  const file = program()
  if (!existsSync(file)) return
  const reason = problem(file)
  if (reason) return void process.stderr.write(`This is the classic UI, because the new one can't be used: ${reason}\n`)
  process.execve!(file, [file, ...args(options)], {
    ...process.env,
    JUDECODE_AGENT_COMMAND: quote([...selfCommand(), "acp", "--pager"]),
  })
}
