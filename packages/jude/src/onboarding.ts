import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline/promises"
import { findAccess, MODELS, NAMES, useAccess, type Access } from "./access.ts"
import { capy } from "./chats/capy.ts"
import { claudeCode } from "./chats/claude-code.ts"
import { codex } from "./chats/codex.ts"
import { opencode } from "./chats/opencode.ts"
import { setSetting, setting } from "./db.ts"
import { readProgress, type Progress } from "./decisions/progress.ts"
import * as Policy from "./decisions/policy.ts"
import { ensure, selfCommand } from "./home.ts"

/**
 * First run (`judecode` with no command) and `judecode setup`: use the model access already on this computer
 * (access.ts), or else show a sign-in picker (the user's own AI only: Sign in with ChatGPT, an API key, or Jude inside
 * their own Claude Code; never a Claude.ai login). Then one line of consent for the local call log and the background
 * improver, with the off switch named, and an offer to learn from past sessions. Then everything that can be done
 * ahead of time is done, with its progress shown, and goes on in the background if the user starts working first.
 * OpenCode's own auth flows do the signing in; Jude never sees those credentials.
 */

export function needsOnboarding(argv: string[], file?: string) {
  if (process.env.JUDE_ONBOARDING === "off" || !process.stdin.isTTY || !process.stdout.isTTY) return false
  if (argv.slice(2).some((a) => !a.startsWith("-"))) return false
  try {
    return setting("onboarding", file) !== "done"
  } catch {
    return false
  }
}

export interface Choices {
  readonly signIn: "chatgpt" | "api-key" | "claude-code" | "skip"
  readonly provider?: string
  readonly consent: boolean
}

export const PICKER = [
  "Jude Code: sign in with your own AI. Jude never sees or stores your sign-in.",
  "  1) Sign in with ChatGPT",
  "  2) An API key (Anthropic, OpenAI, OpenRouter, ...)",
  "  3) Use Jude inside your own Claude Code (the add-on; Claude Code keeps its own sign-in)",
  "  s) Skip: I have signed in already",
].join("\n")

export const CONSENT =
  "Keep a local log of model calls, and let Jude train and test small decision models on it in the background, on this computer only? [Y/n] (off any time: judecode config improver off; judecode config log off)"

export function parseChoice(answer: string): Choices["signIn"] | undefined {
  const a = answer.trim().toLowerCase()
  return a === "1" ? "chatgpt" : a === "2" ? "api-key" : a === "3" ? "claude-code" : a === "s" || a === "" ? "skip" : undefined
}

export const parseConsent = (answer: string) => !/^\s*n/i.test(answer)

/** Apply the consent answer: on = call log, decision records and improver on; off = all three off. */
export function applyConsent(consent: boolean, file?: string) {
  setSetting("log.calls", consent ? "on" : "off", file)
  setSetting("log.decisions", consent ? "on" : "off", file)
  setSetting("improver", consent ? "on" : "off", file)
  setSetting("onboarding", "done", file)
}

/** Run another judecode command in this terminal, away from the project unless told otherwise. */
const run = (args: string[], options: { cwd?: string; input?: string } = {}) =>
  Bun.spawn([...selfCommand(), ...args], {
    cwd: options.cwd,
    // Signing in from here must not start setup again.
    env: { ...process.env, JUDE_ONBOARDING: "off" },
    stdin: options.input === undefined ? "inherit" : Buffer.from(options.input),
    stdout: "inherit",
    stderr: "inherit",
  }).exited

const line = (a: Access) => `${NAMES[a.provider]}, ${a.from} (${a.model})`

/** The past sessions `judecode learn` can read here. */
const history = () => [claudeCode, codex, opencode, capy].flatMap((s) => { const n = s.list(s.home()).length; return n ? [`${n.toLocaleString("en-US")} from ${s.name}`] : [] })

/** Point judecode at this access. Another agent's saved key goes into judecode's own store, over a pipe. */
async function connect(choice: Access) {
  if (choice.key) {
    const entry = { id: `cred_${crypto.randomUUID().replaceAll("-", "")}`, integrationID: choice.provider, label: choice.from, active: true, value: { type: "key", key: choice.key() } }
    if ((await run(["auth", "import"], { input: JSON.stringify([entry]) })) !== 0) throw new Error("could not save the key")
  }
  console.log(`Using ${NAMES[choice.provider]}, ${choice.from}, with ${useAccess(choice)}. Change the model any time with /models.`)
}

/** Sign in with OpenCode's own flow, and start with the same model as a key of that provider would. */
async function signInTo(provider: string) {
  if ((await run(["auth", "login", provider])) === 0) startWith(provider)
}

function startWith(provider: string) {
  if (provider !== "openai" && provider !== "anthropic") return console.log("Pick the model to use with /models.")
  try {
    console.log(`Using ${NAMES[provider]} with ${useAccess({ provider, from: "your sign-in", model: MODELS[provider] })}. Change the model any time with /models.`)
  } catch (error) {
    console.log(`Signed in to ${NAMES[provider]}, but ${error instanceof Error ? error.message : error}`)
  }
}

const STAGES = { tools: "Fetching the search tool", read: "Reading past sessions", train: "Training small models" } as const

/** A line on what is being prepared, for the terminal. */
export function describe(p: Pick<Progress, "stage" | "share" | "said"> | undefined) {
  if (!p) return "Starting"
  if (p.stage === "done") return p.said ?? "Ready."
  if (p.stage === "failed") return `This did not work: ${p.said}. It is tried again in the background.`
  return `${STAGES[p.stage]}${p.share === undefined ? "" : `  ${Math.floor(p.share * 100)}%`}`
}

/**
 * Do now what the user would otherwise wait for later: fetch the search tool, read past sessions and train the first
 * small models. It runs in a process of its own. Enter, or no terminal, leaves it to the background.
 */
export async function prepare(enter?: Promise<unknown>) {
  if (process.env.JUDE_DAEMON_AUTOSTART === "off") return
  const started = Date.now()
  const log = fs.openSync(path.join(ensure(Policy.dir()), "daemon.log"), "a")
  const child = Bun.spawn([...selfCommand(), "daemon", "prepare"], { cwd: os.tmpdir(), stdin: "ignore", stdout: log, stderr: log, detached: true })
  child.unref()
  fs.closeSync(log)
  if (!enter) return
  let left = false
  void enter.then(() => (left = true))
  const show = (text: string) => process.stdout.write(`\r\x1b[K${text}`)
  const now = () => {
    const p = readProgress()
    return p && p.pid === child.pid && p.at >= started ? p : undefined
  }
  while (!left && child.exitCode === null) {
    show(describe(now()))
    await Promise.race([Bun.sleep(150), child.exited, enter])
  }
  if (child.exitCode === null) {
    yieldTo(child.pid)
    console.log("\nThe rest goes on in the background. `judecode status` shows how far it is.")
    return
  }
  const last = now()
  show(`${describe(last?.stage === "done" || last?.stage === "failed" ? last : { stage: "failed", said: `see ${path.join(Policy.dir(), "daemon.log")}` })}\n`)
}

async function keepTraining() {
  const { start } = await import("./decisions/daemon.ts")
  await start().catch((error) => console.log(`Training could not start in the background: ${error instanceof Error ? error.message : error}`))
}

/** From now on the user works, so what still runs gives way. */
function yieldTo(pid: number) {
  const command = process.platform === "darwin" ? ["/usr/sbin/taskpolicy", "-b", "-p", String(pid)] : ["renice", "-n", "19", "-p", String(pid)]
  if (process.platform !== "win32") Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" })
}

/** `judecode setup --list` and `--yes`: no questions, for scripts and for agents that set judecode up. */
export async function setup(options: { list?: boolean; yes?: boolean; learn?: boolean } = {}) {
  const found = findAccess()
  if (!options.list && !options.yes && process.stdin.isTTY && process.stdout.isTTY) {
    await onboard()
    return 0
  }
  console.log(found.length ? `Model access found:\n${found.map((a, i) => `  ${i + 1}) ${line(a)}`).join("\n")}` : "No model access found. Set ANTHROPIC_API_KEY or OPENAI_API_KEY, set up an AWS profile with Bedrock access, or run `judecode auth login`.")
  const past = history()
  if (past.length && !options.learn) console.log(`Past sessions to learn from: ${past.join(", ")}. This leaves them alone unless you add --learn`)
  if (!options.yes) return found.length ? 0 : 1
  // Another agent's saved key is only copied when a person picks it.
  const first = found.find((a) => !a.key)
  if (!first) return 1
  await connect(first)
  console.log("It logs its model calls and tool steps in ~/.jude-code, on this computer only. See and change that with `judecode config`.")
  setSetting("onboarding", "done")
  if (options.learn) setSetting("learn", "on")
  if (Policy.improverOn() && process.env.JUDE_DAEMON_AUTOSTART !== "off") {
    await prepare()
    await keepTraining()
    console.log(options.learn ? "It now learns from your past sessions in the background (judecode status)." : "It trains small models on what it logs, in the background (judecode status).")
  }
  return 0
}

/** The questions and the preparation that follow a sign-in. */
async function finish(ask: (question: string) => Promise<string>) {
  const consent = parseConsent(await ask(`${CONSENT} `))
  const past = consent ? history() : []
  const learn = past.length > 0 && parseConsent(await ask(`Learn from your past coding-agent sessions (${past.join(", ")}), and from new ones as they come? They stay on this computer. [Y/n] (off any time: judecode config learn off) `))
  applyConsent(consent)
  setSetting("learn", learn ? "on" : "off")
  if (!consent) console.log("Off. Nothing is logged; turn it on with `judecode config improver on` and `judecode config log on`.")
  if (process.env.JUDE_DAEMON_AUTOSTART === "off") return
  console.log("\nGetting ready. Press Enter to start working now; this then goes on in the background.")
  await prepare(ask(""))
  if (!consent) return
  await keepTraining()
  console.log("Everything stays on this computer; `judecode status` shows what Jude has learned.")
}

/** `judecode auth login` as the first thing anyone does here: go on with the rest of setup. */
export async function afterSignIn(provider: string) {
  if (!needsOnboarding([])) return
  startWith(provider)
  await asking(finish)
}

async function asking(questions: (ask: (question: string) => Promise<string>) => Promise<void>) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  // Without a listener, Ctrl+C at a question is an error with a trace. What was answered so far stays, and the next start
  // asks the rest again.
  rl.once("SIGINT", () => {
    rl.close()
    process.stdout.write("\n")
    process.exit(130)
  })
  try {
    await questions(async (question) => {
      rl.resume()
      const answer = await rl.question(question)
      rl.pause()
      return answer
    })
  } finally {
    rl.close()
  }
}

export const onboard = () =>
  asking(async (ask) => {
    let found = findAccess()
    let signedIn = false
    while (found.length && !signedIn) {
      console.log(`Jude Code found model access on this computer:\n${found.map((a, i) => `  ${i + 1}) ${line(a)}`).join("\n")}\n  o) Something else`)
      const answer = (await ask("Which one should it use? [1] ")).trim().toLowerCase() || "1"
      if (answer === "o") break
      const choice = found[Number(answer) - 1]
      if (!choice) continue
      await connect(choice)
      if (parseConsent(await ask("Check it with one short request? It costs about a cent. [Y/n] ")) && (await run(["run", "--standalone", "Reply with the word ok."], { cwd: os.tmpdir() })) !== 0) {
        console.log("That did not work, so pick another one or something else.")
        found = found.filter((a) => a !== choice)
        continue
      }
      signedIn = true
    }
    if (!signedIn) {
      console.log(PICKER)
      let signIn = parseChoice(await ask("Choose [1-3, s]: "))
      while (!signIn) signIn = parseChoice(await ask("Choose 1, 2, 3 or s: "))
      if (signIn === "chatgpt") await signInTo("openai")
      if (signIn === "api-key") await signInTo((await ask("Which provider? [anthropic] ")).trim().toLowerCase() || "anthropic")
      if (signIn === "claude-code") await run(["claude-code", "install"])
    }
    await finish(ask)
  })
