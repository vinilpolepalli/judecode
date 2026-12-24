import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PagerNotice } from "../../src/acp/pager-notice"

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "pager-notice-"))

test("shows a pending message once and leaves the rest of the file alone", () => {
  const file = path.join(folder(), "policy.json")
  const policy = {
    version: 3,
    types: {
      commit: { enabled: true, notice: "pending", message: "Jude now writes commit messages.", weight: 0.4 },
      search: { enabled: false, notice: "pending", message: "Not in use." },
      title: { enabled: true, notice: "shown", message: "Old news." },
      quiet: { enabled: true },
    },
  }
  fs.writeFileSync(file, JSON.stringify(policy))
  expect(PagerNotice.take(file)).toEqual(["Jude now writes commit messages."])
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
    ...policy,
    types: { ...policy.types, commit: { ...policy.types.commit, notice: "shown" } },
  })
  expect(PagerNotice.take(file)).toEqual([])
  expect(fs.readdirSync(path.dirname(file))).toEqual(["policy.json"])
})

test("has nothing to say before anything was trained", () => {
  expect(PagerNotice.take(path.join(folder(), "policy.json"))).toEqual([])
})
