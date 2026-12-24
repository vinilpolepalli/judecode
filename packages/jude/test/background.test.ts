import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Learning and training beside an agent at work, under a throwaway JUDE_CODE_HOME and with no Python or server.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jude-background-")))
process.env.JUDE_CODE_HOME = path.join(home, "jude")
process.env.CLAUDE_CONFIG_DIR = path.join(home, "claude")
process.env.JUDE_DECIDE_AUTOSTART = "off"
delete process.env.JUDE_DECISIONS

const Store = await import("../src/decisions/store.ts")
const Policy = await import("../src/decisions/policy.ts")
const Live = await import("../src/decisions/live.ts")
const Daemon = await import("../src/decisions/daemon.ts")
const Heads = await import("../src/decisions/heads.ts")
const Learn = await import("../src/chats/learn.ts")
const Learned = await import("../src/chats/set.ts")
const Dataset = await import("../src/decisions/dataset.ts")
const { pass } = await import("../src/decisions/pass.ts")
const { readProgress } = await import("../src/decisions/progress.ts")
const { close, db, setSetting, setting } = await import("../src/db.ts")
const { recordCall } = await import("../src/record.ts")

afterAll(() => {
  close()
  fs.rmSync(home, { recursive: true, force: true })
})
beforeEach(() => {
  Live.reset()
  close()
  close(Learned.file())
  fs.rmSync(process.env.JUDE_CODE_HOME!, { recursive: true, force: true })
  fs.rmSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true, force: true })
})

/** Labelled stop_now records of `n` sessions, whose answer follows from one fact, so the model can learn it. */
const stops = (n: number, options: { from?: number; file?: string; tag?: string } = {}) =>
  Array.from({ length: n }, (_, i) => i + (options.from ?? 0)).forEach((i) =>
    Store.emit(
      {
        id: `stop-${i}`,
        type: "stop_now",
        session: `ses-${i}`,
        step: 3,
        ts: Date.now() - 3600_000 + i,
        kind: "yesno",
        state: { step: 3, facts: { open_items: i % 2 ? 4 : 0 }, said: `step ${i}` },
        options: ["yes", "no"],
        choice: "no",
        chooser: "agent",
        label: i % 2 ? "no" : "yes",
        tag: options.tag,
      },
      options.file,
    ),
  )

const wait = async (until: () => unknown, ms = 20_000) => {
  for (const end = Date.now() + ms; !until(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("waited too long")
}

describe("no message waits", () => {
  test("for the search of a large repository for the files a task could need", async () => {
    const repo = path.join(home, "repo")
    const bin = path.join(home, "bin")
    fs.mkdirSync(repo, { recursive: true })
    fs.mkdirSync(bin, { recursive: true })
    const searched = path.join(home, "searched")
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nsleep 1\necho a.ts; echo b.ts\necho done >> ${searched}\n`, { mode: 0o755 })
    const before = process.env.PATH
    process.env.PATH = `${bin}:${before}`
    try {
      const session = "large"
      Live.onPrompt(session, "fix it", repo)
      const started = performance.now()
      await Live.onStep({ session, providerID: "none", modelID: "m", cwd: repo })
      Live.onTool({ session, tool: "read", input: { filePath: path.join(repo, "a.ts") }, status: "completed", cwd: repo })
      await Live.onIdle({ session })
      expect(performance.now() - started).toBeLessThan(500)
      expect(fs.existsSync(searched)).toBe(false)
      await wait(() => Store.list({ session, type: "files_to_read" })[0]?.choice)
      expect(Store.list({ session, type: "files_to_read" })[0]).toMatchObject({ options: ["a.ts", "b.ts"], choice: ["a.ts"] })
    } finally {
      process.env.PATH = before
    }
  })

  test("while the small models train on many past sessions", async () => {
    const chats = path.join(process.env.JUDE_CODE_HOME!, "chats", "decisions.db")
    fs.mkdirSync(path.dirname(chats), { recursive: true })
    const said = "word ".repeat(300)
    const set = Store.table(chats)
    set.transaction(() => {
      for (let i = 0; i < 6000; i++)
        Store.emit({ id: `chat-${i}`, type: "stop_now", session: `past-${i % 900}`, step: 2, ts: i, kind: "yesno", state: { step: 2, facts: { open_items: i % 3 }, said: `${said}${i % 7}` }, options: ["yes", "no"], choice: "no", chooser: "agent", label: i % 3 ? "no" : "yes", tag: "chats" }, chats)
    })()
    close(chats)
    db()
    const work = path.join(home, "work.ts")
    const src = path.join(import.meta.dir, "..", "src", "decisions")
    fs.writeFileSync(
      work,
      `const Daemon = await import(${JSON.stringify(path.join(src, "daemon.ts"))})
console.log(JSON.stringify(await Daemon.cycle({ light: true })))`,
    )
    const child = Bun.spawn([process.execPath, work], { stdout: "pipe", stderr: "inherit", env: process.env as Record<string, string> })
    const took: number[] = []
    let running = true
    void child.exited.then(() => (running = false))
    for (let i = 0; running; i++) {
      const session = `live-${i}`
      const started = performance.now()
      Live.onPrompt(session, "fix it", home)
      await Live.onStep({ session, providerID: "none", modelID: "m", cwd: home })
      const id = recordCall({ session, kind: "primary", model: "m", instruction: "fix it", prompt: "p", response: "r", toolCalls: [] })
      took.push(performance.now() - started)
      expect(id).toBeDefined()
      expect(Store.list({ session, type: "next_tool" })).toHaveLength(1)
      await Bun.sleep(2)
    }
    expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject({ name: "decide-v1" })
    // They are learned from where they are. The log the agent writes to gets no copy.
    expect(Store.list({ type: "stop_now" })).toHaveLength(0)
    expect(took.length).toBeGreaterThan(50)
    expect(Math.max(...took)).toBeLessThan(400)
  }, 120_000)
})

describe("training in the background", () => {
  test("waits for enough that is new, and tells when that is", async () => {
    stops(50)
    expect((await Daemon.cycle({ light: true })).skipped).toBe("not enough new labelled records yet")
    expect(Daemon.untilNext().stop_now).toBe(10)
    expect(fs.existsSync(Policy.paths().cycles)).toBe(false)

    stops(150, { from: 50 })
    const first = await Daemon.cycle({ light: true })
    expect(first).toMatchObject({ name: "decide-v1", promoted: true, types: { stop_now: { on: true } } })
    expect(Daemon.untilNext().stop_now).toBe(20)

    // One more session is not worth another test: a model that is no better would pass one by luck in the end.
    stops(19, { from: 200 })
    expect((await Daemon.cycle({ light: true })).skipped).toBe("not enough new labelled records yet")
    stops(1, { from: 219 })
    expect((await Daemon.cycle({ light: true })).name).toBe("decide-v2")
    const { render } = await import("../src/decisions/status.ts")
    expect(await render()).toMatch(/Last trained just now \(.+\), in \d+ s, on 220 labelled decisions: stop_now 220 \(on\)/)
  })

  test("leaves the part for the GPU alone, and keeps a few old models without the records they learned from", async () => {
    stops(200)
    const adapter = path.join(Policy.paths().models, "decide-v1", "adapter")
    fs.mkdirSync(adapter, { recursive: true })
    const old = path.join(home, "old-heads.json")
    Heads.write(old, { format: 1, created: "", types: { keep_output: Heads.train("keep_output", [{ id: "a", group: "a", state: {}, yes: true }]) } })
    Policy.write({ version: 1, champion: { name: "decide-v1", adapter, base: "base", created: "", heads: old }, types: { model_tier: { enabled: true, threshold: 0.9, temperature: 1 } } })
    for (let i = 0; i < 7; i++) expect((await Daemon.cycle({ light: true, force: true })).promoted).toBe(true)
    const policy = Policy.read()
    expect(policy.champion).toMatchObject({ name: "decide-v8", adapter, base: "base" })
    expect(policy.types.model_tier!.enabled).toBe(true)
    expect(Object.keys(Heads.read(policy.champion!.heads)!.types).sort()).toEqual(["keep_output", "stop_now"])
    const models = fs.readdirSync(Policy.paths().models).sort()
    expect(models).toEqual(["decide-v1", "decide-v4", "decide-v5", "decide-v6", "decide-v7", "decide-v8"])
    expect(models.filter((m) => fs.existsSync(path.join(Policy.paths().models, m, "dataset")))).toEqual(["decide-v8"])
  })

  test("announces a model that passed only when it changes something", async () => {
    for (let i = 0; i < 200; i++)
      Store.emit({ id: `keep-${i}`, type: "keep_output", session: `ses-${i}`, step: 3, ts: i, kind: "yesno", state: { step: 3, facts: { failed: i % 2 } }, options: ["yes", "no"], choice: "yes", chooser: "agent", label: i % 2 ? "yes" : "no" })
    const trained = async () => ((await Daemon.cycle({ light: true, force: true })), Policy.read().types.keep_output)
    // Long output is sent whole unless the user asked for Jude's opinion.
    const quiet = await trained()
    expect(quiet?.enabled).toBe(true)
    expect(quiet?.notice).toBeUndefined()
    Policy.write({ version: 1, types: {} })
    setSetting("trim", "ask")
    expect(await trained()).toMatchObject({ enabled: true, notice: "pending" })
  })

  test("a lock left by a process that is gone does not stop it", async () => {
    fs.mkdirSync(Policy.dir(), { recursive: true })
    const gone = Bun.spawnSync(["true"]).pid
    fs.writeFileSync(path.join(Policy.dir(), "cycle.lock"), String(gone))
    expect((await Daemon.cycle({ light: true })).skipped).toBe("not enough new labelled records yet")
    fs.writeFileSync(path.join(Policy.dir(), "cycle.lock"), String(process.pid))
    expect((await Daemon.cycle({ light: true })).skipped).toBe("another cycle holds the lock")
  })
})

describe("sessions of other coding agents", () => {
  const project = () => path.join(process.env.CLAUDE_CONFIG_DIR!, "projects", "demo")
  /** One finished Claude Code session: a request, an edit, a check that passed, and the closing words. */
  const session = (name: string, minutesOld: number) => {
    fs.mkdirSync(project(), { recursive: true })
    const at = (s: number) => new Date(Date.now() - minutesOld * 60_000 - 60_000 + s * 1000).toISOString()
    const base = { cwd: "/work/demo", sessionId: name }
    const step = (id: string, s: number, content: unknown[]) => ({ ...base, type: "assistant", timestamp: at(s), message: { id, model: "m", role: "assistant", content } })
    const result = (s: number, id: string, content: string) => ({ ...base, type: "user", timestamp: at(s), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } })
    const file = path.join(project(), `${name}.jsonl`)
    fs.writeFileSync(
      file,
      [
        { ...base, type: "user", timestamp: at(0), message: { role: "user", content: `Fix the total in ${name}` } },
        step(`${name}-1`, 1, [{ type: "tool_use", id: `${name}-e`, name: "Edit", input: { file_path: "/work/demo/total.ts", old_string: "a", new_string: "b" } }]),
        result(2, `${name}-e`, "The file has been updated."),
        step(`${name}-2`, 3, [{ type: "tool_use", id: `${name}-t`, name: "Bash", input: { command: "bun test" } }]),
        result(4, `${name}-t`, "3 pass\n0 fail"),
        step(`${name}-3`, 5, [{ type: "text", text: "Fixed." }]),
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    )
    const when = Date.now() / 1000 - minutesOld * 60
    fs.utimesSync(file, when, when)
  }
  const learned = () => new Set((fs.existsSync(Learned.file()) ? Store.list({}, Learned.file()) : []).map((r) => r.session))

  test("are read only once the user agreed, and only when they have been quiet for a while", async () => {
    session("one", 60)
    await pass()
    expect(learned()).toEqual(new Set())
    setSetting("learn", "on")
    session("two", 1)
    await pass()
    expect(learned()).toEqual(new Set(["claude-code:one"]))
    expect(readProgress()).toMatchObject({ stage: "done" })
    fs.utimesSync(path.join(project(), "two.jsonl"), Date.now() / 1000 - 3600, Date.now() / 1000 - 3600)
    await pass()
    expect(learned()).toEqual(new Set(["claude-code:one", "claude-code:two"]))
  })

  test("what the user left out stays out, and forgetting deletes everything made of them", async () => {
    session("one", 60)
    session("secret", 60)
    expect(await Learn.command(["--from", "claude-code", "--skip-with", "secret"])).toBe(0)
    setSetting("learn", "on")
    await pass()
    expect(learned()).toEqual(new Set(["claude-code:one"]))
    stops(200)
    expect((await Daemon.cycle({ light: true })).promoted).toBe(true)
    expect(await Learn.command(["--forget"])).toBe(0)
    expect(learned()).toEqual(new Set())
    expect(Store.list({ type: "stop_now" })).toHaveLength(200)
    expect(fs.existsSync(Policy.paths().models)).toBe(false)
    expect(Policy.read().champion).toBeUndefined()
    expect(setting("learn")).toBe("off")
    await pass()
    expect(learned()).toEqual(new Set())
  })

  test("are learned from together with judecode's own, and copies that an earlier version left in the log don't count twice", () => {
    fs.mkdirSync(Learned.dir(), { recursive: true })
    stops(300, { file: Learned.file(), tag: "chats" })
    stops(100, { tag: "chats" })
    stops(40, { from: 1000 })
    expect(Dataset.counts().find((c) => c.type === "stop_now")).toMatchObject({ records: 340, labelled: 340 })
    expect(Dataset.build(path.join(home, "all")).types.stop_now).toMatchObject({ labelled: 340 })
    // Only so many of the newest: judecode's own forty are the oldest here.
    Store.table().query("UPDATE decisions SET ts = 1 WHERE tag IS NULL").run()
    const newest = Dataset.build(path.join(home, "newest"), { newest: 300 })
    expect(newest.types.stop_now).toMatchObject({ labelled: 300 })
    expect(fs.readFileSync(path.join(newest.dir, "heads", "stop_now.jsonl"), "utf8")).not.toContain("stop-1000")
  })
})
