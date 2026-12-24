import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { args, problem, quote } from "../src/new-ui"

const dir = mkdtempSync(path.join(tmpdir(), "new-ui-"))
afterEach(() => rmSync(path.join(dir, "ui"), { force: true }))

function fake(text: string) {
  const file = path.join(dir, "ui")
  writeFileSync(file, text)
  chmodSync(file, 0o755)
  return file
}

test("only a program of the same version is used", () => {
  const file = fake('#!/bin/sh\n[ "$1" = --version ] && echo judecode 1.2.3\n')
  expect(problem(file, "1.2.3")).toBeUndefined()
  expect(problem(file, "1.2.4")).toBe("it is version 1.2.3, and judecode is 1.2.4")
})

test("a program that can't start here is not used", () => {
  expect(problem(fake("#!/bin/sh\nexit 1\n"), "1.2.3")).toBe("it does not start on this computer")
  expect(problem(fake("no program"), "1.2.3")).toBeString()
  expect(problem(path.join(dir, "missing"), "1.2.3")).toBeString()
})

test("start options are passed on, and a prompt that looks like one stays a prompt", () => {
  expect(args({})).toEqual([])
  expect(args({ continue: true, auto: true })).toEqual(["--continue", "--auto"])
  expect(args({ session: "ses_1", prompt: "--auto it" })).toEqual(["--session=ses_1", "--", "--auto it"])
})

test("the engine's command survives spaces and quotes in its path", () => {
  const words = ["/Users/a b/it's/judecode", "acp", "--pager"]
  const { stdout } = Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${quote(words)}`])
  expect(stdout.toString().trim().split("\n")).toEqual(words)
})
