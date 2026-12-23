// Jude Code keeps every global path under JUDE_CODE_HOME (default ~/.jude-code) and ignores the XDG variables the
// upstream tests isolate, so point it at a temporary directory before anything reads it. Without this, tests that
// start the background service would use the real ~/.jude-code.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

if (!process.env.JUDE_CODE_TEST_HOME) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "judecode-test-"))
  process.env.JUDE_CODE_TEST_HOME = home
  process.env.JUDE_CODE_HOME = home
}
