import { afterAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-onboarding-"))
afterAll(() => fs.rmSync(home, { recursive: true, force: true }))

test("Ctrl+C at a setup question ends without an error", async () => {
  let shown = ""
  const asked = Promise.withResolvers<void>()
  const script = `await (await import(${JSON.stringify(path.join(import.meta.dir, "../src/onboarding.ts"))})).onboard()`
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: home,
    env: { HOME: home, JUDE_CODE_HOME: path.join(home, ".jude-code"), JUDE_DAEMON_AUTOSTART: "off", PATH: process.env.PATH },
    terminal: {
      cols: 100,
      rows: 30,
      data(_, bytes) {
        shown += Buffer.from(bytes).toString()
        if (shown.includes("Choose [1-3, s]: ")) asked.resolve()
      },
    },
  })
  await Promise.race([asked.promise, child.exited])
  expect(shown).toContain("Choose [1-3, s]: ")
  child.terminal!.write("\x03")
  expect(await child.exited).toBe(130)
  expect(shown).not.toMatch(/error|abort| at /i)
})
