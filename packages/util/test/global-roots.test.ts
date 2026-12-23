import { describe, expect, test } from "bun:test"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"

const module = pathToFileURL(path.join(import.meta.dir, "../src/global-roots.ts")).href

// Jude Code roots every global path under ~/.jude-code (or JUDE_CODE_HOME) and ignores the XDG variables, so it never
// shares state with an installed OpenCode.
describe("global roots", () => {
  test("ignores XDG overrides", () => {
    const root = path.join(os.tmpdir(), "opencode-xdg-overrides")
    const home = path.join(os.tmpdir(), "jude-home")
    const result = run({
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_STATE_HOME: path.join(root, "state"),
      JUDE_CODE_HOME: "",
      ...(process.platform === "win32" ? { USERPROFILE: home } : { HOME: home }),
    })
    expect(result).toEqual({
      data: path.join(home, ".jude-code", "data"),
      cache: path.join(home, ".jude-code", "cache"),
      config: path.join(home, ".jude-code", "config"),
      state: path.join(home, ".jude-code", "state"),
      tmp: path.join(os.tmpdir(), "jude-code"),
    })
  })

  test("JUDE_CODE_HOME moves everything", () => {
    const base = path.join(os.tmpdir(), "jude-code-home")
    expect(run({ JUDE_CODE_HOME: base })).toEqual({
      data: path.join(base, "data"),
      cache: path.join(base, "cache"),
      config: path.join(base, "config"),
      state: path.join(base, "state"),
      tmp: path.join(os.tmpdir(), "jude-code"),
    })
  })
})

function run(env: Record<string, string>) {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `const { roots } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(roots("opencode")))`,
    ],
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })

  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return JSON.parse(result.stdout.toString())
}
