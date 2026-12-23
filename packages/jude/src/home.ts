import os from "node:os"
import path from "node:path"
import fs from "node:fs"

/** Root of everything Jude Code keeps: ~/.jude-code, or JUDE_CODE_HOME. */
export function root() {
  return process.env.JUDE_CODE_HOME || path.join(os.homedir(), ".jude-code")
}

export function paths() {
  const base = root()
  return {
    root: base,
    db: path.join(base, "calls.db"),
    models: path.join(base, "models"),
    registry: path.join(base, "models", "registry.json"),
    datasets: path.join(base, "datasets"),
    deploy: path.join(base, "deploy"),
    logs: path.join(base, "logs"),
  }
}

export function ensure(dir: string) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** How to start this program again: a release binary is the whole program, from source it is Bun and the entry point. */
export function selfCommand() {
  return path.basename(process.execPath).startsWith("bun") ? [process.execPath, ...process.argv.slice(1, 2)] : [process.execPath]
}

/** The repository this package lives in, for the Python factory scripts. */
export const packageDir = path.resolve(import.meta.dir, "..")

/**
 * The Python factory scripts (train.py, commits.py, ...): JUDE_FACTORY_DIR, else this package's own factory/ when
 * running from source, else <JUDE_CODE_HOME>/factory, where the installer puts them next to a compiled binary.
 */
export function factoryDir() {
  if (process.env.JUDE_FACTORY_DIR) return process.env.JUDE_FACTORY_DIR
  const source = path.join(packageDir, "factory")
  return fs.existsSync(path.join(source, "train.py")) ? source : path.join(root(), "factory")
}

/**
 * Python with mlx-lm, for training and local serving: JUDE_PYTHON, else the venv the installer makes with uv in
 * <JUDE_CODE_HOME>/venv (training is optional and needs an Apple-silicon Mac), else python3 on PATH.
 */
export function python() {
  if (process.env.JUDE_PYTHON) return process.env.JUDE_PYTHON
  const venv = path.join(root(), "venv", "bin", "python")
  return fs.existsSync(venv) ? venv : "python3"
}

/**
 * An optional memory guard for heavy jobs (training, serving). Set JUDE_MEMGUARD to a command prefix that runs the
 * rest of the line under your own limits, for example a script that waits for free memory; unset, jobs run directly.
 * Returns the prefix as argv (empty when unset).
 */
export function memguard(): string[] {
  const guard = process.env.JUDE_MEMGUARD?.trim()
  return guard ? guard.split(/\s+/) : []
}
