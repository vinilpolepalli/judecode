import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { canTrain, installInfo } from "../src/install-info.ts"

test("reads what the installer wrote, and is undefined without an installer run", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-install-info-"))
  expect(installInfo(home)).toBeUndefined()
  fs.writeFileSync(path.join(home, "install.json"), JSON.stringify({ version: "judecode v0.1.0", target: "linux-x64", mlx_supported: false, training: "off", installed_by: "install script" }))
  const info = installInfo(home)
  expect(info?.training).toBe("off")
  expect(canTrain(info)).toBe(false)
  fs.rmSync(home, { recursive: true, force: true })
})
