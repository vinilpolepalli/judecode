import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { close } from "../src/db.ts"
import { cluster, load, table } from "../src/mine.ts"
import { shellIntent, signature, template } from "../src/signature.ts"
import { writeSynthetic } from "./synthetic.ts"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jude-mine-"))
const file = path.join(dir, "calls.db")
afterAll(() => {
  close(file)
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("signature", () => {
  test("shell intents", () => {
    expect(shellIntent('git commit -m "x"')).toBe("commit-message")
    expect(shellIntent("git commit --amend -m x")).toBe("commit-amend")
    expect(shellIntent("bun test test/a.test.ts")).toBe("run-tests")
    expect(shellIntent("pytest -q")).toBe("run-tests")
    expect(shellIntent("rg foo src")).toBe("locate")
    expect(shellIntent("docker compose up")).toBe("shell:docker")
    expect(shellIntent("cd app && npm run build")).toBe("build")
    expect(shellIntent("python3 ~/demo-build/make.py")).toBe("shell:python3")
    expect(shellIntent("node /w/build/pytest/x.js | head")).toBe("shell:node")
    expect(shellIntent("CI=1 npx tsc --noEmit")).toBe("lint")
  })

  test("template keeps the words that repeat and drops what changes", () => {
    expect(template('rename fooBar in src/auth/index.ts to "bazQux" 3 times')).toBe("rename <id> in <path> to <str> <n> times")
  })

  test("multi-file edits are their own intent", () => {
    const sig = signature({
      kind: "primary",
      instruction: "rename x everywhere",
      text: "",
      toolCalls: ["a.ts", "b.ts", "c.ts"].map((filePath) => ({ name: "edit", input: { filePath } })),
    })
    expect(sig.intent).toBe("multi-edit")
    expect(sig.files).toEqual(["a.ts", "b.ts", "c.ts"])
  })
})

describe("mining on synthetic logs", () => {
  const truth = writeSynthetic(file, 400)
  const clusters = cluster(load({ file }), { file })

  test("every cluster is pure: one true ask makes up at least 90% of it", () => {
    for (const c of clusters.filter((c) => c.calls.length >= 5)) {
      const counts = new Map<string, number>()
      for (const call of c.calls) counts.set(truth.get(call.id)!, (counts.get(truth.get(call.id)!) ?? 0) + 1)
      const top = Math.max(...counts.values())
      expect(top / c.calls.length).toBeGreaterThanOrEqual(0.9)
    }
  })

  test("each repeated ask is found: clusters it leads cover 90% of its calls, in at most 4 sub-asks", () => {
    for (const ask of ["commit", "tests", "locate", "multiEdit", "explain", "describe", "title"]) {
      const ids = new Set([...truth].filter(([, a]) => a === ask).map(([id]) => id))
      const led = clusters.filter((c) => c.calls.filter((call) => ids.has(call.id)).length > c.calls.length / 2)
      const covered = led.reduce((n, c) => n + c.calls.filter((call) => ids.has(call.id)).length, 0)
      expect(covered / ids.size).toBeGreaterThanOrEqual(0.9)
      expect(led.length).toBeLessThanOrEqual(4)
    }
  })

  test("two asks with the same intent (plain answers) stay apart", () => {
    const of = (ask: string) => new Set([...truth].filter(([, a]) => a === ask).map(([id]) => id))
    const explain = of("explain")
    const describe = of("describe")
    for (const c of clusters) {
      const e = c.calls.filter((call) => explain.has(call.id)).length
      const d = c.calls.filter((call) => describe.has(call.id)).length
      expect(Math.min(e, d)).toBe(0)
    }
  })

  test("one-off asks do not form big clusters", () => {
    const noise = new Set([...truth].filter(([, a]) => a === "noise").map(([id]) => id))
    for (const c of clusters) expect(c.calls.filter((call) => noise.has(call.id)).length).toBeLessThan(8)
  })

  test("the table shows calls, share, wait and the label source", () => {
    const text = table(clusters, { limit: 6 })
    expect(text).toContain("commit-message")
    expect(text).toContain("git history")
    expect(text).toMatch(/\d+\.\d%/)
  })
})
