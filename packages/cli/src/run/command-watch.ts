import { execFile } from "node:child_process"
import { readdir, readFile, readlink, stat } from "node:fs/promises"

/** A shell command that is still running. `pid` leads its process group. */
export type Command = { readonly id: string; readonly pid?: number; readonly file: string }

/**
 * What a running command is doing, as far as its processes show:
 *
 * - `working`: it uses the CPU, starts processes or prints, sleeps for a set time before its next step, or
 *   nothing can be seen of it.
 * - `serving`: it listens on a port and does nothing else, as a server does. A browser opened for other programs to drive
 *   counts too, although it draws its page for as long as it is open.
 * - `quiet`: nothing at all for a while, as a file watcher, a hung command or one that waits for another machine.
 */
export type Activity = "working" | "serving" | "quiet"

type Process = { readonly pid: number; readonly parent: number; readonly group: number; readonly cpu: number }

/** What the watch reads from the system. Replaced in tests. */
export type System = {
  readonly processes: () => Promise<readonly Process[]>
  readonly listening: (pids: readonly number[]) => Promise<boolean>
  /** The command line of a process, or an empty text once it is gone. */
  readonly line: (pid: number) => Promise<string>
  readonly size: (file: string) => Promise<number>
  readonly now: () => number
}

type Seen = { at: number; cpu: number; pids: string; size: number; computed: number; moved: number }

/** Less than this share of one core is what an idle server or watcher uses. */
const IDLE_CPU = 0.05
/** Looks closer together than this say nothing new, because CPU time is counted in steps of 10 ms. */
const STEP = 1_000
const SERVING_AFTER = 10_000
export const QUIET_AFTER = 60_000

/** Follows running commands from one look to the next. The more often it looks, the better it can tell. */
export function commandWatch(system: System = local) {
  const seen = new Map<string, Seen>()
  return {
    async look(commands: readonly Command[]): Promise<Map<string, Activity>> {
      const now = system.now()
      const processes = await system.processes()
      const result = new Map<string, Activity>()
      for (const command of commands) {
        const tree = command.pid === undefined ? [] : family(processes, command.pid)
        const before = seen.get(command.id)
        const again = before !== undefined && now - before.at < STEP
        const next = {
          at: now,
          cpu: tree.reduce((sum, item) => sum + item.cpu, 0),
          pids: tree
            .map((item) => item.pid)
            .sort((a, b) => a - b)
            .join(),
          size: await system.size(command.file),
        }
        const busy =
          before &&
          next.cpu - before.cpu > ((now - before.at) / 1000) * IDLE_CPU &&
          !(await driven(tree, command.pid, system))
        const moving = busy || !before || next.pids !== before.pids || next.size !== before.size
        const computed = again ? before.computed : busy || !before ? now : before.computed
        const moved = again ? before.moved : moving ? now : before.moved
        if (!again) seen.set(command.id, { ...next, computed, moved })
        // On another machine, or gone already.
        if (tree.length === 0) result.set(command.id, "working")
        else if (now - computed >= SERVING_AFTER && (await system.listening(tree.map((item) => item.pid))))
          result.set(command.id, "serving")
        else result.set(command.id, now - moved >= QUIET_AFTER && !(await timed(tree, system)) ? "quiet" : "working")
      }
      for (const id of seen.keys()) if (!result.has(id)) seen.delete(id)
      return result
    },
  }
}

/** The command's process, everything in its group, and everything those started. */
function family(processes: readonly Process[], leader: number) {
  const found = new Set(
    processes.filter((item) => item.pid === leader || item.group === leader).map((item) => item.pid),
  )
  for (let size = -1; size !== found.size; ) {
    size = found.size
    for (const item of processes) if (found.has(item.parent)) found.add(item.pid)
  }
  return processes.filter((item) => found.has(item.pid))
}

/** Whether a shell in it sleeps for a set time before it does something else, such as a look at another program's log. */
async function timed(tree: readonly Process[], system: System) {
  const lines = await Promise.all(tree.map((item) => system.line(item.pid)))
  return (
    lines.some((line) => /^(\S*\/)?sleep(\s+[\d.]+[smhd]?)+\s*$/.test(line)) &&
    lines.some((line) => /^\S*sh\s.*\bsleep\s+[\d.]+[smhd]?\s*(;|&&|\n)\s*\S/s.test(line))
  )
}

/** Whether a browser with a port for other programs to drive it is all there is, but for the shell that started it. */
async function driven(tree: readonly Process[], leader: number | undefined, system: System) {
  const browser = async (pid: number) => {
    const line = await system.line(pid)
    // A shell's own line holds the whole script, and so the browser's flags too.
    return /\s--remote-debugging-port\b/.test(line) && !/^\S*sh\s/.test(line)
  }
  const pids = new Set(tree.map((item) => item.pid))
  const started = tree.filter((item) => item.pid !== leader && (item.parent === leader || !pids.has(item.parent)))
  if (leader !== undefined && pids.has(leader) && (await browser(leader))) return true
  return started.length > 0 && (await Promise.all(started.map((item) => browser(item.pid)))).every(Boolean)
}

const numbers = async (directory: string) =>
  (await readdir(directory).catch(() => [])).filter((name) => /^\d+$/.test(name)).map(Number)

const linux: Pick<System, "processes" | "listening" | "line"> = {
  line: (pid) =>
    readFile(`/proc/${pid}/cmdline`, "utf8").then(
      (text) => text.replaceAll("\0", " "),
      () => "",
    ),
  processes: async () => {
    const found = await Promise.all(
      (await numbers("/proc")).map(async (pid): Promise<Process | undefined> => {
        const text = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined)
        if (text === undefined) return
        // The name comes second, in parentheses, and may hold any character. A process that ended adds its time to its
        // parent's `cutime` and `cstime`, so short-lived ones are counted too.
        const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
        const cpu = fields.slice(11, 15).reduce((sum, value) => sum + Number(value), 0) / 100
        return { pid, parent: Number(fields[1]), group: Number(fields[2]), cpu }
      }),
    )
    return found.filter((item) => item !== undefined)
  },
  listening: async (pids) => {
    const tables = await Promise.all(
      ["tcp", "tcp6", "unix"].map((name) => readFile(`/proc/net/${name}`, "utf8").catch(() => "")),
    )
    const sockets = new Set(
      tables.flatMap((table, index) =>
        table.split("\n").flatMap((line) => {
          const fields = line.trim().split(/\s+/)
          // State 0A is a listening TCP socket; flag 0x10000 marks a listening one in the table of Unix sockets.
          const listens = index < 2 ? fields[3] === "0A" : (Number.parseInt(fields[3] ?? "", 16) & 0x10000) !== 0
          return listens ? [`socket:[${fields[index < 2 ? 9 : 6]}]`] : []
        }),
      ),
    )
    for (const pid of pids)
      for (const fd of await numbers(`/proc/${pid}/fd`))
        if (sockets.has(await readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""))) return true
    return false
  },
}

const run = (command: string, args: readonly string[]) =>
  new Promise<string>((resolve) =>
    execFile(command, args, { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 }, (_, stdout) => resolve(stdout)),
  )

const mac: Pick<System, "processes" | "listening" | "line"> = {
  line: (pid) => run("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)]),
  processes: async () =>
    (await run("/bin/ps", ["-axo", "pid=,ppid=,pgid=,time="])).split("\n").flatMap((line) => {
      const [pid, parent, group, time] = line.trim().split(/\s+/)
      if (!time) return []
      const cpu = time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0)
      return [{ pid: Number(pid), parent: Number(parent), group: Number(group), cpu }]
    }),
  listening: async (pids) =>
    /^p\d/m.test(await run("/usr/sbin/lsof", ["-nP", "-a", "-p", pids.join(), "-iTCP", "-sTCP:LISTEN", "-Fp"])),
}

/** Exported for tests. */
export const local: System = {
  ...(process.platform === "linux"
    ? linux
    : process.platform === "darwin"
      ? mac
      : { processes: async () => [], listening: async () => false, line: async () => "" }),
  size: (file) =>
    stat(file).then(
      (info) => info.size,
      () => 0,
    ),
  now: () => Date.now(),
}
