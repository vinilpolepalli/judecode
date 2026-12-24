import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { commandWatch, local, type System } from "../../src/run/command-watch"

const command = { id: "sh_1", pid: 10, file: "/out" }

/** A system with one command (10) and its child (11), one look a second. */
function pretend(
  step: (second: number) => { cpu?: number; pids?: number[]; listening?: boolean; size?: number },
  lines: Record<number, string> = {},
) {
  let second = -1
  const watch = commandWatch({
    now: () => ++second * 1000,
    processes: async () => {
      const { cpu = 0, pids = [11] } = step(second)
      return [
        { pid: 1, parent: 0, group: 1, cpu: 99 },
        { pid: 10, parent: 1, group: 10, cpu },
        ...pids.map((pid) => ({ pid, parent: 10, group: 10, cpu: 0 })),
        { pid: 90, parent: 1, group: 90, cpu: second },
      ]
    },
    listening: async (pids) => pids.includes(10) && step(second).listening === true,
    line: async (pid) => lines[pid] ?? "",
    size: async () => step(second).size ?? 0,
  })
  return async (seconds: number) => {
    let last
    while (second < seconds) last = (await watch.look([command])).get(command.id)
    return last
  }
}

describe("commandWatch", () => {
  test("a listening command that uses no CPU serves, even while it logs", async () => {
    const at = pretend((second) => ({ listening: true, size: second }))
    expect(await at(9)).toBe("working")
    expect(await at(10)).toBe("serving")
  })

  test("a suite with a server of its own works for as long as it computes", async () => {
    const at = pretend((second) => ({ listening: true, cpu: Math.min(second, 100) * 0.5 }))
    expect(await at(100)).toBe("working")
    expect(await at(111)).toBe("serving")
  })

  test("a browser left open for others to drive serves, although it keeps drawing its page", async () => {
    const drawing = (second: number) => ({ listening: true, cpu: second * 3 })
    const chrome = "/usr/lib/chromium/chromium --headless --remote-debugging-port=9222 file:///game/index.html"
    const shell = `/usr/bin/bash -c sed -i s/a/b/ index.html; ${chrome}`
    expect(await pretend(drawing, { 10: shell, 11: chrome })(9)).toBe("working")
    expect(await pretend(drawing, { 10: shell, 11: chrome })(10)).toBe("serving")
    expect(await pretend(drawing, { 10: chrome, 11: "/usr/lib/chromium/chromium --type=renderer" })(10)).toBe("serving")
  })

  test("a program with such a browser is waited for", async () => {
    const both = (second: number) => ({ listening: true, cpu: second * 3, pids: [11, 12] })
    const chrome = "/usr/lib/chromium/chromium --remote-debugging-port=9222"
    expect(await pretend(both, { 10: "bash -c x", 11: chrome, 12: "node play.mjs" })(300)).toBe("working")
    const drives = (second: number) => ({ listening: true, cpu: second * 3 })
    expect(await pretend(drives, { 10: "bash -c x", 11: "node play.mjs" })(300)).toBe("working")
    expect(await pretend(drives, { 10: `bash -c ${chrome} & node play.mjs`, 11: "node play.mjs" })(300)).toBe("working")
  })

  test("a command that does nothing goes quiet after a minute", async () => {
    const at = pretend((second) => ({ cpu: second * 0.01 }))
    expect(await at(59)).toBe("working")
    expect(await at(60)).toBe("quiet")
  })

  test("a command that sleeps for a set time before its next step is waited for", async () => {
    const still = () => ({})
    expect(await pretend(still, { 10: "bash -c sleep 280; tail play.log", 11: "sleep 280" })(200)).toBe("working")
    expect(await pretend(still, { 10: "/bin/sh -c sleep 5m && ls ", 11: "/usr/bin/sleep 5m " })(200)).toBe("working")
    expect(await pretend(still, { 10: "bash -c sleep 280", 11: "sleep 280" })(200)).toBe("quiet")
    expect(await pretend(still, { 10: "bash -c sleep 280; nc host 1", 11: "nc host 1" })(200)).toBe("quiet")
  })

  test("output and new processes keep a command from going quiet", async () => {
    expect(await pretend((second) => ({ size: Math.floor(second / 50) }))(149)).toBe("working")
    expect(await pretend((second) => ({ pids: [11 + Math.floor(second / 50)] }))(149)).toBe("working")
  })

  test("two looks right after each other change nothing", async () => {
    let now = 0
    let cpu = 0
    const watch = commandWatch({
      now: () => now,
      processes: async () => [{ pid: 10, parent: 1, group: 10, cpu }],
      listening: async () => true,
      line: async () => "",
      size: async () => 0,
    })
    const look = async () => (await watch.look([command])).get(command.id)
    await look()
    // One step of the CPU clock is far less than an idle server's share of ten seconds, and all of a millisecond.
    now = 5_000
    await look()
    now = 5_001
    cpu = 0.01
    await look()
    now = 10_000
    expect(await look()).toBe("serving")
  })

  test("a command without processes here counts as working", async () => {
    const watch = commandWatch({
      now: () => 0,
      processes: async () => [],
      listening: async () => true,
      line: async () => "",
      size: async () => 0,
    })
    expect(await watch.look([command, { id: "sh_2", file: "/other" }])).toEqual(
      new Map([
        ["sh_1", "working"],
        ["sh_2", "working"],
      ]),
    )
  })
})

const groups: number[] = []
afterEach(() => {
  for (const group of groups.splice(0)) process.kill(-group, "SIGKILL")
})

describe.skipIf(process.platform === "win32")("commandWatch on this machine", () => {
  test("tells a server, a busy loop and a sleeper apart", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "command-watch-"))
    const serve = 'Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") }); console.log("up")'
    const commands = await Promise.all(
      [`'${process.execPath}' -e '${serve}' & wait`, "while :; do :; done", "sleep 600 | cat"].map(
        async (script, index) => {
          const file = path.join(directory, `${index}`)
          const out = await open(file, "w")
          const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: ["ignore", out.fd, out.fd] })
          await out.close()
          groups.push(child.pid!)
          return { id: `${index}`, pid: child.pid!, file }
        },
      ),
    )
    while ((await Bun.file(commands[0]!.file).text()) === "") await Bun.sleep(20)
    let skipped = 0
    const system: System = { ...local, now: () => Date.now() + skipped }
    const watch = commandWatch(system)
    await watch.look(commands)
    await Bun.sleep(1_500)
    // The real CPU time of 1.5 seconds, seen as if 11 had passed.
    skipped = 9_500
    expect([...(await watch.look(commands)).values()]).toEqual(["serving", "working", "working"])
    await Bun.sleep(1_500)
    skipped += 50_000
    const processes = await local.processes()
    expect(processes.filter((item) => item.group === commands[2]!.pid).length).toBeGreaterThanOrEqual(2)
    expect((await watch.look(commands)).get("2")).toBe("quiet")
    await rm(directory, { recursive: true, force: true })
  }, 20_000)
})
