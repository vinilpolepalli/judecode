import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Everything under a throwaway JUDE_CODE_HOME and a throwaway HOME; set before the modules read them.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-cc-"))
process.env.JUDE_CODE_HOME = path.join(home, "jude-code")
process.env.HOME = path.join(home, "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

const { db } = await import("../src/db.ts")
const { refresh } = await import("../src/outcomes.ts")
const { cluster, load } = await import("../src/mine.ts")
const Registry = await import("../src/registry.ts")
const { handle, safeInput } = await import("../src/claude-code/hook.ts")
const { redact, sensitivePath, sensitiveCommand } = await import("../src/claude-code/redact.ts")
const MCP = await import("../src/claude-code/mcp.ts")
const Install = await import("../src/claude-code/install.ts")
const { agentCommits } = await import("../src/factory.ts")
const { python } = await import("../src/home.ts")

const repo = path.join(home, "repo")
const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim()
const SID = "11111111-2222-3333-4444-555555555555"
// A real step takes far longer than a millisecond; keep the synthetic events' timestamps apart the same way.
const ev = (e: Record<string, unknown>) => (Bun.sleepSync(2), handle({ session_id: SID, cwd: repo, ...e } as never))
const pkg = path.resolve(import.meta.dir, "..")

beforeAll(() => {
  fs.mkdirSync(repo)
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "Test")
  fs.writeFileSync(path.join(repo, "math.ts"), "export const add = (a: number, b: number) => a + b\n")
  git("add", "-A")
  git("commit", "-qm", "init")
})
afterAll(() => fs.rmSync(home, { recursive: true, force: true }))

describe("redaction", () => {
  test("removes keys, tokens and passwords, keeps ordinary prose", () => {
    const text = redact(
      "use sk-ant-api03-abcdefghijklmnop and ghp_abcdefghijklmnopqrstuvwxyz0123 with AKIAABCDEFGHIJKLMNOP; " +
        "ANTHROPIC_API_KEY=sk-live-0123456789abcdefghijkl password: hunter2hunter curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz' " +
        "https://bob:s3cretpass@example.com --token abcdef123456",
    )
    for (const secret of ["sk-ant-api03", "ghp_abc", "AKIAABCD", "sk-live", "hunter2", "abcdefghijklmnopqrstuvwxyz'", "s3cretpass", "abcdef123456"])
      expect(text).not.toContain(secret)
    expect(text).toContain("ANTHROPIC_API_KEY=[redacted")
    expect(redact("fix the auth module so the token refresh test passes")).toBe("fix the auth module so the token refresh test passes")
  })

  test("credential files and env dumps are sensitive", () => {
    expect(sensitivePath("/Users/x/.claude/.credentials.json")).toBe(true)
    expect(sensitivePath("/Users/x/.claude.json")).toBe(true)
    expect(sensitivePath("/repo/.env.local")).toBe(true)
    expect(sensitivePath("/repo/src/env.ts")).toBe(false)
    expect(sensitiveCommand("cat ~/.claude/.credentials.json")).toBe(true)
    expect(sensitiveCommand("env")).toBe(true)
    expect(sensitiveCommand("security find-generic-password -s 'Claude Code-credentials' -w")).toBe(true)
    expect(sensitiveCommand("bun test math.test.ts")).toBe(false)
    expect(safeInput("Read", { file_path: "/repo/.env" })).toEqual({ input: { file_path: "/repo/.env" }, sensitive: true })
    // Edit content is never stored, only its size.
    expect(safeInput("Edit", { file_path: "/r/a.ts", old_string: "abc", new_string: "abcdef" }).input).toEqual({ file_path: "/r/a.ts", old_string_chars: 3, new_string_chars: 6 })
  })
})

describe("hooks", () => {
  test("a session: prompt, edit, failing then passing tests, commit, final answer", () => {
    const file = path.join(repo, "math.ts")
    expect(ev({ hook_event_name: "SessionStart", source: "startup", model: "claude-haiku-5-5" })).toBe("session")
    expect(ev({ hook_event_name: "UserPromptSubmit", prompt: "Add a sub function to math.ts with key sk-ant-api03-secretsecretsecret" })).toBe("prompt")

    expect(ev({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_use_id: "toolu_e1", tool_input: { file_path: file, old_string: "x", new_string: "y" } })).toBe("stashed")
    fs.appendFileSync(file, "export const sub = (a: number, b: number) => a - b\n")
    ev({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "toolu_e1", tool_input: { file_path: file, old_string: "x", new_string: "y" }, tool_response: { filePath: file }, duration_ms: 5 })

    ev({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "toolu_t1", tool_input: { command: "bun test math.test.ts" }, error: "Exit code 1\n1 fail" })
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_t2", tool_input: { command: "bun test math.test.ts" }, tool_response: { stdout: "1 pass", stderr: "", interrupted: false } })

    git("add", "-A")
    git("commit", "-qm", "feat: add sub")
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_c1", tool_input: { command: 'git commit -m "feat: add sub"' }, tool_response: { stdout: "[main] feat: add sub" } })
    expect(ev({ hook_event_name: "Stop", last_assistant_message: "Added sub and committed." })).toBe("turn")

    const rows = db().query("SELECT id, intent, provider, model, instruction, files, latency_ms FROM calls WHERE session = ? ORDER BY rowid").all(SID) as Record<string, unknown>[]
    expect(rows.map((r) => r.intent)).toEqual(["edit", "run-tests", "run-tests", "commit-message", "answer"])
    expect(rows.every((r) => r.provider === "claude-code" && r.model === "claude-haiku-5-5")).toBe(true)
    expect(String(rows[0]!.instruction)).toContain("Add a sub function")
    expect(String(rows[0]!.instruction)).not.toContain("secretsecret")
    expect(JSON.parse(String(rows[0]!.files))).toEqual([file])

    const signal = (callID: string, name: string) => db().query("SELECT value, detail FROM outcomes WHERE call_id = ? AND signal = ?").get(callID, name) as { value: number; detail: string } | null
    // The first test run after a step settles it (as in the Jude Code agent): the edit was followed by a failing run.
    expect(signal("cc_toolu_e1", "tests_after")?.value).toBe(0)
    expect(signal("cc_toolu_t1", "tests_after")?.value).toBe(0)
    expect(signal("cc_toolu_t2", "tests_after")?.value).toBe(1)
    const commit = db().query("SELECT commit_sha, commit_message FROM tool_events WHERE id = 'tool_toolu_c1'").get() as { commit_sha: string; commit_message: string }
    expect(commit.commit_message).toBe("feat: add sub")
    expect(commit.commit_sha).toBe(git("rev-parse", "HEAD"))

    refresh({ settleMs: 0 })
    expect(signal("cc_toolu_e1", "edit_kept")).toEqual({ value: 1, detail: "kept" })
    expect(signal("cc_toolu_c1", "commit_kept")?.value).toBe(1)
    // The pre-edit state crossed processes through pending_edits and was consumed.
    expect((db().query("SELECT COUNT(*) AS n FROM pending_edits").get() as { n: number }).n).toBe(0)
  })

  test("a reverted edit and an amended commit are seen", () => {
    const file = path.join(repo, "math.ts")
    const before = fs.readFileSync(file, "utf8")
    ev({ hook_event_name: "PreToolUse", tool_name: "Write", tool_use_id: "toolu_w1", tool_input: { file_path: file, content: "broken" } })
    fs.writeFileSync(file, "export const broken = true // risky\n")
    ev({ hook_event_name: "PostToolUse", tool_name: "Write", tool_use_id: "toolu_w1", tool_input: { file_path: file, content: "broken" } })
    fs.writeFileSync(file, before) // the user reverts it
    git("add", "-A")
    fs.writeFileSync(path.join(repo, "b.ts"), "export const b = 1\n")
    git("add", "-A")
    git("commit", "-qm", "wip")
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_c2", tool_input: { command: "git commit -m wip" } })
    git("commit", "-q", "--amend", "-m", "feat: add b")
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_c3", tool_input: { command: 'git commit --amend -m "feat: add b"' } })
    refresh({ settleMs: 0 })
    const value = (id: string, s: string) => (db().query("SELECT value, detail FROM outcomes WHERE call_id = ? AND signal = ?").get(id, s) as { value: number; detail: string }) ?? null
    expect(value("cc_toolu_w1", "edit_kept")).toEqual({ value: 0, detail: "reverted" })
    expect(value("cc_toolu_c2", "commit_kept").value).toBe(0)
  })

  test("credentials are never stored: sensitive reads keep only the path, env dumps keep no output", () => {
    ev({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "toolu_s1", tool_input: { file_path: "/Users/x/.claude/.credentials.json" }, tool_response: { file: { content: '{"accessToken":"sk-ant-oat01-SECRETSECRET"}' } } })
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_s2", tool_input: { command: "env" }, tool_response: { stdout: "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-SECRETSECRET" } })
    const dump = JSON.stringify([
      db().query("SELECT * FROM tool_events WHERE id IN ('tool_toolu_s1', 'tool_toolu_s2')").all(),
      db().query("SELECT * FROM calls WHERE id IN ('cc_toolu_s1', 'cc_toolu_s2')").all(),
    ])
    expect(dump).not.toContain("SECRET")
    const all = db().query("SELECT GROUP_CONCAT(output_excerpt) AS o, GROUP_CONCAT(input) AS i FROM tool_events").get() as { o: string; i: string }
    expect(`${all.o}${all.i}`).not.toContain("SECRET")
  })

  test("Claude Code steps are mined by `judecode stats` like any other calls", () => {
    for (let i = 0; i < 3; i++) {
      ev({ hook_event_name: "UserPromptSubmit", prompt: `run the tests for file${i}.ts` })
      ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: `toolu_m${i}`, tool_input: { command: `bun test file${i}.test.ts` }, tool_response: { stdout: "ok" } })
    }
    const clusters = cluster(load())
    const tests = clusters.find((c) => c.intent === "run-tests" && c.templates.some((t) => t.startsWith("run the tests")))
    expect(tests?.calls.length).toBeGreaterThanOrEqual(3)
    expect(tests?.labelSource).toContain("tests_after")
  })

  test("the hook process: fast, silent on stdout, exit 0 even on garbage", async () => {
    const script = path.join(pkg, "src", "claude-code", "hook.ts")
    const bunfig = path.join(pkg, "src", "claude-code", "bunfig.toml")
    const run = (stdin: string) => {
      const started = performance.now()
      const r = Bun.spawnSync([process.execPath, `--config=${bunfig}`, script], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe", env: { ...process.env } })
      return { ms: performance.now() - started, code: r.exitCode, out: r.stdout.toString() }
    }
    const event = JSON.stringify({ hook_event_name: "PostToolUse", session_id: "proc", cwd: repo, tool_name: "Bash", tool_use_id: "toolu_p1", tool_input: { command: "bun test" }, tool_response: { stdout: "ok" } })
    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      const r = run(event.replace("toolu_p1", `toolu_p${i}`))
      expect(r.code).toBe(0)
      expect(r.out).toBe("")
      times.push(r.ms)
    }
    expect(run("not json").code).toBe(0)
    expect(run("").code).toBe(0)
    times.sort((a, b) => a - b)
    console.log(`hook process wall time: median ${times[2]!.toFixed(1)} ms, max ${times[4]!.toFixed(1)} ms`)
    expect(times[2]!).toBeLessThan(250)
    expect((db().query("SELECT COUNT(*) AS n FROM calls WHERE session = 'proc'").get() as { n: number }).n).toBe(5)
  })
})

describe("MCP server", () => {
  let server: ReturnType<typeof Bun.serve>
  let reply = { content: "feat: add the mul helper", logprob: -0.2 }
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/v1/models") return Response.json({ data: [] })
        return Response.json({
          choices: [{ message: { content: reply.content }, logprobs: { content: reply.content.split(" ").map(() => ({ logprob: reply.logprob })) } }],
          usage: { prompt_tokens: 50, completion_tokens: 6 },
        })
      },
    })
  })
  afterAll(() => server.stop(true))

  test("initialize gives instructions; with no deployed model only jude_models is listed", async () => {
    const init = (await MCP.respond({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as { result: { protocolVersion: string; instructions: string; serverInfo: { name: string } } }
    expect(init.result.serverInfo.name).toBe("judecode")
    expect(init.result.protocolVersion).toBe("2025-06-18")
    expect(init.result.instructions).toContain("jude_commit_message")
    expect(await MCP.respond({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined()
    const list = (await MCP.respond({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map((t) => t.name)).toEqual(["jude_models"])
    const unknown = (await MCP.respond({ jsonrpc: "2.0", id: 3, method: "nope" })) as { error: { code: number } }
    expect(unknown.error.code).toBe(-32601)
  })

  test("a promoted, deployed model becomes a tool; a confident answer is local and logged", async () => {
    Registry.add({ name: "commit-message-v1", ask: "commit-message", version: 1, base: "b", adapter: "/a", dataset: "/d", created: "now", status: "candidate", threshold: 0.5, deployments: { local: { target: "local", url: `http://127.0.0.1:${server.port}` } }, labelSource: "git", gate: { local: { rougeL: 0.31 }, frontier: { rougeL: 0.3 } } })
    Registry.promote("commit-message-v1")
    const list = (await MCP.respond({ jsonrpc: "2.0", id: 4, method: "tools/list" })) as { result: { tools: { name: string; inputSchema: unknown }[] } }
    expect(list.result.tools.map((t) => t.name)).toEqual(["jude_models", "jude_commit_message"])

    fs.writeFileSync(path.join(repo, "mul.ts"), "export const mul = (a: number, b: number) => a * b\n")
    git("add", "-A")
    const res = (await MCP.respond({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "jude_commit_message", arguments: { cwd: repo } } })) as {
      result: { content: { text: string }[]; structuredContent: { route: string; text: string; callID: string } }
    }
    expect(res.result.structuredContent.route).toBe("local")
    expect(res.result.structuredContent.text).toBe("feat: add the mul helper")
    expect(res.result.content[0]!.text).toContain("answered locally by commit-message-v1")
    const row = db().query("SELECT kind, route, intent, session FROM calls WHERE id = ?").get(res.result.structuredContent.callID) as Record<string, unknown>
    expect(row).toMatchObject({ kind: "router", route: "local", intent: "commit-message", session: null })

    // Claude Code's PostToolUse for our own tool links the routed call to the session, and logs no extra step.
    const before = (db().query("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n
    expect(ev({ hook_event_name: "PostToolUse", tool_name: "mcp__judecode__jude_commit_message", tool_use_id: "toolu_j1", tool_input: { cwd: repo }, duration_ms: 200 })).toBe("linked")
    expect((db().query("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n).toBe(before)
    expect((db().query("SELECT session, agent FROM calls WHERE id = ?").get(res.result.structuredContent.callID) as Record<string, unknown>)).toEqual({ session: SID, agent: "claude-code" })

    // Claude commits with the suggested message: the suggestion is settled as kept.
    git("commit", "-qm", "feat: add the mul helper")
    refresh({ settleMs: 0 })
    const kept = db().query("SELECT o.value FROM outcomes o JOIN tool_events t ON t.id = o.tool_event_id WHERE t.intent = 'commit-suggestion' AND o.signal = 'commit_kept' ORDER BY o.ts DESC").get() as { value: number }
    expect(kept.value).toBe(1)
  })

  test("low confidence or a bad format: 'write it yourself', logged as local-fallback, no model API call", async () => {
    fs.writeFileSync(path.join(repo, "div.ts"), "export const div = (a: number, b: number) => a / b\n")
    git("add", "-A")
    for (const r of [{ content: "feat: add div", logprob: -3 }, { content: "Here is the commit message: add div.", logprob: -0.01 }]) {
      reply = r
      const res = (await MCP.respond({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "jude_commit_message", arguments: { cwd: repo } } })) as { result: { content: { text: string }[]; structuredContent: { route: string; model: string } } }
      expect(res.result.structuredContent.route).toBe("local-fallback")
      expect(res.result.structuredContent.model).toBe("claude-code")
      expect(res.result.content[0]!.text).toContain("Write it yourself")
    }
    git("reset", "-q")
  })

  test("nothing staged is a clear tool error; jude_models lists models and mined asks", async () => {
    const res = (await MCP.respond({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "jude_commit_message", arguments: { cwd: repo } } })) as { result: { isError: boolean; content: { text: string }[] } }
    expect(res.result.isError).toBe(true)
    expect(res.result.content[0]!.text).toContain("Nothing is staged")
    const models = (await MCP.respond({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "jude_models", arguments: {} } })) as { result: { content: { text: string }[]; structuredContent: { models: { name: string; up: boolean; tool: string }[]; asks: unknown[] } } }
    expect(models.result.structuredContent.models[0]).toMatchObject({ name: "commit-message-v1", up: true, tool: "jude_commit_message" })
    expect(models.result.structuredContent.asks.length).toBeGreaterThan(0)
    expect(models.result.content[0]!.text).toContain("Most repeated asks")
  })

  test("the real server process speaks newline-delimited JSON-RPC over stdio", async () => {
    const child = Bun.spawn([process.execPath, `--config=${path.join(pkg, "src", "claude-code", "bunfig.toml")}`, path.join(pkg, "src", "claude-code", "mcp.ts")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env } })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + "\n")
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n")
    child.stdin.end()
    const out = await new Response(child.stdout).text()
    await child.exited
    const lines = out.trim().split("\n").map((l) => JSON.parse(l))
    expect(lines.map((l) => l.id)).toEqual([1, 2])
    expect(lines[1].result.tools.map((t: { name: string }) => t.name)).toContain("jude_commit_message")
  })
})

describe("labels: kept commits, AI-drafted included; Jude's own suggestions never", () => {
  const mineLabels = (labels: "any" | "human" | undefined) => {
    const { shas, messages } = agentCommits()
    const out = path.join(home, `labels-${labels ?? "default"}`)
    fs.writeFileSync(path.join(home, "exclude.json"), JSON.stringify({ shas, messages }))
    const py = python()
    const r = Bun.spawnSync(
      [fs.existsSync(py) ? py : "python3", "-I", path.join(pkg, "factory", "commits.py"), "--repo", repo, "--out", out, "--holdout", "1", "--valid", "1", "--exclude", path.join(home, "exclude.json"), ...(labels ? ["--labels", labels] : [])],
      { stdout: "pipe", stderr: "pipe" },
    )
    // Too few commits for a dataset is fine here; the stats line still says what was included and excluded.
    const report = JSON.parse(r.stdout.toString().trim().split("\n").pop()!)
    return (report.stats ?? report.repos)[repo]
  }

  test("agent-session commits and Jude's suggestions are both known from the call log", () => {
    const { shas, messages } = agentCommits()
    const all = git("log", "--format=%H %s").split("\n")
    const subject = (s: string) => all.find((l) => l.startsWith(s))?.slice(41)
    // Claude Code's commits from the hook tests, and the commit that used Jude's suggestion.
    expect(shas.map(subject)).toContain("feat: add sub")
    expect(messages).toContain("feat: add the mul helper")
  })

  test("default (any): kept agent-session commits count as labels, Jude's suggestion does not", () => {
    const stats = mineLabels(undefined)
    expect(stats.kept_agent_session).toBeGreaterThanOrEqual(1)
    expect(stats.agent_session_excluded).toBe(0)
    expect(stats.jude_suggestion_excluded).toBeGreaterThanOrEqual(1)
  })

  test("--labels human also leaves out agent-session and AI-co-authored commits", () => {
    const stats = mineLabels("human")
    expect(stats.agent_session_excluded).toBeGreaterThanOrEqual(1)
    expect(stats.kept_agent_session).toBe(0)
    expect(stats.jude_suggestion_excluded).toBeGreaterThanOrEqual(1)
  })
})

describe("install", () => {
  const project = path.join(home, "project")
  beforeAll(() => fs.mkdirSync(path.join(project, ".claude"), { recursive: true }))

  test("project scope: adds hooks, MCP server, permission and skill, keeps the user's own settings, and is idempotent", () => {
    const own = { model: "haiku", hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "prettier --write" }] }] }, permissions: { allow: ["Bash(ls:*)"] } }
    fs.writeFileSync(path.join(project, ".claude", "settings.json"), JSON.stringify(own))
    fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }))
    const t = Install.target("project", project)
    const changes = Install.planInstall(t)
    expect(changes.map((c) => c.action)).toEqual(["update", "update", "create"])
    expect(Install.describe(changes)).toContain("+ ")
    Install.apply(changes)

    const settings = JSON.parse(fs.readFileSync(t.settings, "utf8"))
    expect(Object.keys(settings.hooks).sort()).toEqual(["PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"])
    expect(settings.hooks.PostToolUse).toHaveLength(2)
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toBe("prettier --write")
    expect(settings.hooks.PostToolUse[1].hooks[0].command).toContain(Install.MARKER)
    expect(settings.hooks.PostToolUse[1].hooks[0].timeout).toBe(5)
    expect(settings.permissions.allow).toEqual(["Bash(ls:*)", "mcp__judecode"])
    expect(settings.enabledMcpjsonServers).toEqual(["judecode"])
    expect(settings.model).toBe("haiku")
    const mcp = JSON.parse(fs.readFileSync(t.mcp!, "utf8"))
    expect(Object.keys(mcp.mcpServers)).toEqual(["other", "judecode"])
    expect(mcp.mcpServers.judecode.command).toEndWith("/bin/judecode")
    expect(mcp.mcpServers.judecode.args).toEqual(["claude-code", "mcp"])
    expect(mcp.mcpServers.judecode.env.JUDE_CODE_HOME).toBe(process.env.JUDE_CODE_HOME)
    expect(t.skill).toEndWith(path.join(".claude", "skills", "judecode", "SKILL.md"))
    expect(fs.readFileSync(t.skill, "utf8")).toContain("jude_commit_message")
    expect(fs.readFileSync(t.skill, "utf8")).toContain("name: judecode")
    // Nothing about credentials or Claude Code's own state anywhere in what we write.
    expect(JSON.stringify([settings, mcp])).not.toMatch(/credential|oauth|token|\.claude\.json/i)

    expect(Install.planInstall(t).every((c) => c.action === "unchanged")).toBe(true)

    Install.apply(Install.planUninstall(t))
    expect(JSON.parse(fs.readFileSync(t.settings, "utf8"))).toEqual(own)
    expect(JSON.parse(fs.readFileSync(t.mcp!, "utf8"))).toEqual({ mcpServers: { other: { command: "x" } } })
    expect(fs.existsSync(t.skill)).toBe(false)
  })

  test("install replaces an older install's entries (bun on hook.ts, before `judecode`) instead of adding a second set", () => {
    const old = path.join(home, "old-install")
    fs.mkdirSync(path.join(old, ".claude"), { recursive: true })
    const oldHook = { type: "command", command: `JUDE_CODE_HOME='/x' '/usr/bin/bun' --config='/y/bunfig.toml' '/y/claude-code/hook.ts' # ${Install.MARKER}`, timeout: 5 }
    const unmarked = { type: "command", command: "'/usr/bin/bun' '/y/packages/jude/src/claude-code/hook.ts'" }
    fs.writeFileSync(
      path.join(old, ".claude", "settings.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [oldHook] }], PostToolUse: [{ matcher: "*", hooks: [unmarked] }, { matcher: "Write", hooks: [{ type: "command", command: "prettier --write" }] }] }, permissions: { allow: ["mcp__jude"] }, enabledMcpjsonServers: ["jude"] }),
    )
    fs.writeFileSync(path.join(old, ".mcp.json"), JSON.stringify({ mcpServers: { jude: { type: "stdio", command: "/usr/bin/bun", args: ["--config=/y/bunfig.toml", "/y/claude-code/mcp.ts"] } } }))
    const t = Install.target("project", old)
    fs.mkdirSync(path.dirname(t.legacySkill), { recursive: true })
    fs.writeFileSync(t.legacySkill, `old skill <!-- ${Install.MARKER} -->`)
    const changes = Install.planInstall(t)
    expect(Install.describe(changes)).toContain("judecode")
    Install.apply(changes)
    const settings = JSON.parse(fs.readFileSync(t.settings, "utf8"))
    const commands = Object.values(settings.hooks as Record<string, { hooks: { command: string }[] }[]>).flatMap((gs) => gs.flatMap((g) => g.hooks.map((h) => h.command)))
    expect(commands.filter((c) => c.includes("hook.ts"))).toEqual([])
    expect(commands.filter((c) => c.includes("judecode' claude-code hook"))).toHaveLength(6)
    expect(commands).toContain("prettier --write")
    // The old names (server `jude`, tools mcp__jude__*) are migrated to `judecode`.
    expect(settings.permissions.allow).toEqual(["mcp__judecode"])
    expect(settings.enabledMcpjsonServers).toEqual(["judecode"])
    const servers = JSON.parse(fs.readFileSync(t.mcp!, "utf8")).mcpServers
    expect(Object.keys(servers)).toEqual(["judecode"])
    expect(servers.judecode.args).toEqual(["claude-code", "mcp"])
    expect(fs.existsSync(t.legacySkill)).toBe(false)
    expect(fs.existsSync(t.skill)).toBe(true)
    expect(Install.planInstall(t).every((c) => c.action === "unchanged")).toBe(true)
  })

  test("install migrates a `jude` server that ran the judecode launcher, and uninstall removes old names too", () => {
    const dir = path.join(home, "launcher-install")
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true })
    const hook = { type: "command", command: `JUDE_CODE_HOME='/x' '/h/.jude-code/bin/judecode' claude-code hook # ${Install.MARKER}`, timeout: 5 }
    fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] }, permissions: { allow: ["mcp__jude", "Bash(ls:*)"] }, enabledMcpjsonServers: ["jude"] }))
    fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { jude: { type: "stdio", command: "/h/.jude-code/bin/judecode", args: ["claude-code", "mcp"] }, other: { command: "x" } } }))
    const t = Install.target("project", dir)
    // Uninstall straight from the old install: nothing of Jude's is left, the user's own entries are.
    Install.apply(Install.planUninstall(t))
    expect(JSON.parse(fs.readFileSync(t.settings, "utf8"))).toEqual({ permissions: { allow: ["Bash(ls:*)"] } })
    expect(JSON.parse(fs.readFileSync(t.mcp!, "utf8"))).toEqual({ mcpServers: { other: { command: "x" } } })
  })

  test("an unrelated MCP server that happens to be called `jude` is left alone", () => {
    const dir = path.join(home, "other-jude")
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["mcp__jude"] }, enabledMcpjsonServers: ["jude"] }))
    fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { jude: { type: "stdio", command: "jude", args: ["mcp", "serve"] } } }))
    const t = Install.target("project", dir)
    Install.apply(Install.planInstall(t))
    const settings = JSON.parse(fs.readFileSync(t.settings, "utf8"))
    expect(settings.permissions.allow).toEqual(["mcp__jude", "mcp__judecode"])
    expect(settings.enabledMcpjsonServers).toEqual(["jude", "judecode"])
    expect(Object.keys(JSON.parse(fs.readFileSync(t.mcp!, "utf8")).mcpServers)).toEqual(["jude", "judecode"])
    Install.apply(Install.planUninstall(t))
    expect(JSON.parse(fs.readFileSync(t.settings, "utf8"))).toEqual({ permissions: { allow: ["mcp__jude"] }, enabledMcpjsonServers: ["jude"] })
    expect(Object.keys(JSON.parse(fs.readFileSync(t.mcp!, "utf8")).mcpServers)).toEqual(["jude"])
  })

  test("the launcher's shortcut serves MCP over stdio through `judecode claude-code mcp`", async () => {
    const server = Install.mcpServer(process.env.JUDE_CODE_HOME)
    const child = Bun.spawn([server.command, ...server.args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...server.env } })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + "\n")
    child.stdin.end()
    const out = await new Response(child.stdout).text()
    await child.exited
    expect(JSON.parse(out.trim().split("\n")[0]!).result.serverInfo.name).toBe("judecode")
  })

  test("uninstall of a fresh install deletes the files it created", () => {
    const fresh = path.join(home, "fresh")
    fs.mkdirSync(fresh)
    const t = Install.target("project", fresh)
    Install.apply(Install.planInstall(t))
    expect(fs.existsSync(t.settings) && fs.existsSync(t.mcp!)).toBe(true)
    Install.apply(Install.planUninstall(t))
    expect(fs.readdirSync(fresh)).toEqual([])
  })

  test("uninstall --all finds every project it was installed in, and forgets them", async () => {
    const dirs = ["one", "two"].map((name) => path.join(home, name))
    for (const dir of dirs) {
      fs.mkdirSync(dir)
      expect(await Install.command(["install", "--dir", dir])).toBe(0)
    }
    expect(Install.places().map((p) => p.dir)).toEqual(dirs)
    fs.rmSync(dirs[1]!, { recursive: true })
    expect(await Install.command(["uninstall", "--all"])).toBe(0)
    expect(fs.readdirSync(dirs[0]!)).toEqual([])
    expect(Install.places()).toEqual([])
  })

  test("user scope writes only under $HOME (a temp HOME here) and refuses the real home without --yes", () => {
    const t = Install.target("user", project)
    expect(t.settings).toBe(path.join(process.env.HOME!, ".claude", "settings.json"))
    expect(t.mcp).toBeUndefined()
    Install.guard(t, false)
    Install.apply(Install.planInstall(t))
    expect(fs.existsSync(t.settings)).toBe(true)
    const real = Install.target("user", project, os.userInfo().homedir)
    expect(() => Install.guard(real, false)).toThrow(/refusing/)
  })

  test("the hook command runs `judecode claude-code hook` with the configured JUDE_CODE_HOME", () => {
    const cmd = Install.hookCommand("/tmp/x y")
    expect(cmd).toContain("JUDE_CODE_HOME='/tmp/x y'")
    expect(cmd).toContain("/bin/judecode' claude-code hook")
    expect(cmd).toEndWith(`# ${Install.MARKER}`)
    const r = Bun.spawnSync(["sh", "-c", Install.hookCommand(process.env.JUDE_CODE_HOME)], { stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "SessionStart", session_id: "sh-test", cwd: repo, model: "m" })), stdout: "pipe" })
    expect(r.exitCode).toBe(0)
    expect((db().query("SELECT model FROM cc_sessions WHERE session = 'sh-test'").get() as { model: string }).model).toBe("m")
  })
})
