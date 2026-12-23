import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { filesOf, innerCalls } from "../signature.ts"
import { withoutHeredocs } from "./actions.ts"
import type { ToolCall } from "./events.ts"

/** Where a call did its work: the project folders it touched, and the names their remotes give them. */

export interface Project {
  readonly root: string
  /** "owner/name" for every remote, and for a clone folder called owner__name. */
  readonly names: ReadonlyArray<string>
}

const HOME = os.homedir()
export const expand = (file: string) => file.replace(/^~(?=\/|$)/, HOME).replace(/^\$\{?HOME\}?(?=\/|$)/, HOME)

const known = new Map<string, Project | undefined>()

/** The git project a path is in: from the disk, or from its clone folder's name when the clone is gone. */
export function projectOf(file: string): Project | undefined {
  let dir = path.normalize(expand(file))
  if (!path.isAbsolute(dir)) return undefined
  const passed: string[] = []
  let found: Project | undefined
  for (; ; dir = path.dirname(dir)) {
    if (known.has(dir)) {
      found = known.get(dir)
      break
    }
    passed.push(dir)
    if (dir === HOME || dir === "/" || path.dirname(dir) === dir) break
    const clone = named(path.basename(dir))
    if (fs.existsSync(path.join(dir, ".git")) || clone) {
      found = { root: dir, names: [...new Set([...remotes(dir), ...(clone ? [clone] : [])])] }
      break
    }
  }
  for (const p of passed) if (!found || p.startsWith(found.root)) known.set(p, found)
  return found
}

const named = (folder: string) => {
  const m = /^([A-Za-z\d][\w.-]*?)__([\w.-]+)$/.exec(folder)
  return m ? `${m[1]}/${m[2]}` : undefined
}

function remotes(dir: string) {
  const r = Bun.spawnSync(["git", "-C", dir, "remote", "-v"], { stdout: "pipe", stderr: "ignore" })
  return r.exitCode === 0 ? [...r.stdout.toString().matchAll(/[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/)?\s/g)].map((m) => `${m[1]}/${m[2]}`) : []
}

const INNER = /^(tests?|src|lib|docs?|packages|scripts|examples?)$/

/** The project a file belongs to. When its folder is gone from the disk, the folders the session worked in say. */
export class Places {
  readonly #entered = new Set<string>()

  enter(dir: string) {
    if (!projectOf(dir) && dir.startsWith(`${HOME}/`) && !INNER.test(path.basename(dir)) && !fs.existsSync(dir)) this.#entered.add(dir)
  }

  of(file: string) {
    return projectOf(file)?.root ?? [...this.#entered].filter((dir) => file === dir || file.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0]
  }
}

/** The folders a call works in: the files it names, the folders its command enters, or else where the session is. */
export function placesOf(call: ToolCall, cwd: string | undefined): string[] {
  return innerCalls(call).flatMap((inner) => {
    const files = filesOf(inner)
    const command = (inner.input as { command?: unknown } | undefined)?.command
    if (typeof command !== "string") return files.length ? files.map((f) => path.resolve(cwd ?? "/", expand(f))) : cwd ? [cwd] : []
    const shell = withoutHeredocs(command)
    // "D=~/project; cd $D" enters ~/project.
    const set = new Map([...shell.matchAll(/(?:^|[\s;&])(\w+)=["']?([~/$][^\s"';&|]*)/g)].map((m) => [m[1]!, m[2]!]))
    const real = (p: string) => p.replace(/^\$\{?(\w+)\}?/, (all, name) => set.get(name) ?? all)
    const entered = [...shell.matchAll(/(?:(?:^|[\s;&|(])(?:cd|pushd)\s+|\s-C\s+)(["']?)([^\s"';&|)]+)\1/g)].map((m) => path.resolve(cwd ?? "/", expand(real(m[2]!))))
    return entered.length ? entered : cwd ? [cwd] : []
  })
}

/** Lines of owner/name, owner/*, a folder, or a bare word that names a project wherever a request or an answer uses it. "#" starts a comment. */
export function parseList(text: string) {
  return text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)
}

/**
 * Leaves projects out of the labelled set. A project is recognised by its folder, its remotes and its owner/name in
 * text. A bare word does that only when the list says so, and never in a command: "black" is also a tool other
 * projects run.
 */
export class LeftOut {
  readonly #owners = new Set<string>()
  readonly #names = new Set<string>()
  readonly #projects = new Set<string>()
  readonly #folders: string[] = []
  readonly #address: RegExp | undefined
  readonly #word: RegExp | undefined

  constructor(list: ReadonlyArray<string>) {
    const text: string[] = []
    const bare: string[] = []
    const safe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    for (const entry of list) {
      if (/^[~/]/.test(entry)) {
        this.#folders.push(expand(entry))
        text.push(safe(entry.replace(/^~\//, "").replace(/\*$/, "")))
        continue
      }
      if (!entry.includes("/")) {
        bare.push(`\\b${safe(entry)}\\b`)
        continue
      }
      const [owner, name] = entry.toLowerCase().split("/") as [string, string]
      if (name === "*") {
        this.#owners.add(owner)
        text.push(`\\b${safe(owner)}(?:/|__)\\w`)
        continue
      }
      this.#projects.add(`${owner}/${name}`)
      this.#names.add(name)
      // owner/name, owner__name, name#123, and a clone or fork called name.
      text.push(`\\b${safe(owner)}(?:/|__)${safe(name)}\\b`, `\\b${safe(name)}#\\d`, `\\bgithub\\.com[/:][\\w.-]+/${safe(name)}\\b`)
    }
    this.#address = text.length ? new RegExp(text.join("|"), "i") : undefined
    this.#word = bare.length ? new RegExp(bare.join("|"), "i") : undefined
  }

  /** Is this text about one of them? */
  names(text: string) {
    return Boolean(this.#address?.test(text) || this.#word?.test(text))
  }

  place(file: string) {
    const at = path.normalize(expand(file))
    if (this.#folders.some((f) => (f.endsWith("*") ? at.startsWith(f.slice(0, -1)) : at === f || at.startsWith(`${f}/`)))) return true
    const project = projectOf(at)
    const names = project?.names ?? []
    if (names.some((n) => this.#listed(n))) return true
    const folder = project && path.basename(project.root).toLowerCase()
    return Boolean(folder && [...this.#names].some((n) => folder === n || (folder.startsWith(`${n}-`) && names.every((x) => x.toLowerCase().endsWith(`/${n}`)))))
  }

  #listed(name: string) {
    const [owner, repo] = name.toLowerCase().split("/") as [string, string]
    if (this.#owners.has(owner)) return true
    // A clone folder adds a suffix for each new attempt, and a fork keeps the name under another owner.
    return this.#projects.has(`${owner}/${repo}`) || [...this.#projects].some((p) => `${owner}/${repo}`.startsWith(`${p}-`)) || this.#names.has(repo)
  }

  call(call: ToolCall, cwd: string | undefined, text: string) {
    return Boolean(this.#address?.test(text)) || placesOf(call, cwd).some((p) => this.place(p))
  }
}
