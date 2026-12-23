import os from "node:os"
import readline from "node:readline/promises"
import { findAccess, NAMES, useAccess, type Access } from "./access.ts"
import { capy } from "./chats/capy.ts"
import { claudeCode } from "./chats/claude-code.ts"
import { codex } from "./chats/codex.ts"
import { opencode } from "./chats/opencode.ts"
import { setSetting, setting } from "./db.ts"
import { selfCommand } from "./home.ts"

/**
 * First run (`judecode` with no command) and `judecode setup`: use the model access already on this computer
 * (access.ts), or else show a sign-in picker (the user's own AI only: Sign in with ChatGPT, an API key, or Jude inside
 * their own Claude Code; never a Claude.ai login). Then one line of consent for the local call log and the background
 * improver, with the off switch named, and an offer to learn from past sessions. OpenCode's own auth flows do the
 * signing in; Jude never sees those credentials.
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
  Bun.spawn([...selfCommand(), ...args], { cwd: options.cwd, stdin: options.input === undefined ? "inherit" : Buffer.from(options.input), stdout: "inherit", stderr: "inherit" }).exited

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

/** `judecode setup --list` and `--yes`: no questions, for scripts and for agents that set judecode up. */
export async function setup(options: { list?: boolean; yes?: boolean } = {}) {
  const found = findAccess()
  if (!options.list && !options.yes && process.stdin.isTTY && process.stdout.isTTY) {
    await onboard()
    return 0
  }
  console.log(found.length ? `Model access found:\n${found.map((a, i) => `  ${i + 1}) ${line(a)}`).join("\n")}` : "No model access found. Set ANTHROPIC_API_KEY or OPENAI_API_KEY, set up an AWS profile with Bedrock access, or run `judecode auth login`.")
  const past = history()
  if (past.length) console.log(`Past sessions to learn from: ${past.join(", ")} (judecode learn)`)
  if (!options.yes) return found.length ? 0 : 1
  // Another agent's saved key is only copied when a person picks it.
  const first = found.find((a) => !a.key)
  if (!first) return 1
  await connect(first)
  console.log("It logs its model calls and tool steps in ~/.jude-code, on this computer only. See and change that with `judecode config`.")
  setSetting("onboarding", "done")
  return 0
}

export async function onboard() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const ask = async (question: string) => {
    rl.resume()
    const answer = await rl.question(question)
    rl.pause()
    return answer
  }
  try {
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
      if (signIn === "chatgpt") await run(["auth", "login", "openai"])
      if (signIn === "api-key") await run(["auth", "login", (await ask("Which provider? [anthropic] ")).trim().toLowerCase() || "anthropic"])
      if (signIn === "claude-code") await run(["claude-code", "install"])
    }
    const consent = parseConsent(await ask(`${CONSENT} `))
    applyConsent(consent)
    if (consent && process.env.JUDE_DAEMON_AUTOSTART !== "off") await run(["daemon", "start"])
    console.log(consent ? "Thanks. Everything stays on this computer; `judecode status` shows what Jude has learned." : "Off. Nothing is logged; turn it on with `judecode config improver on` and `judecode config log on`.")
    const past = history()
    if (past.length && parseConsent(await ask(`Learn from your past coding-agent sessions now (${past.join(", ")})? They stay on this computer. [Y/n] `)) && (await run(["learn"])) === 0)
      await run(["decisions", "train"])
  } finally {
    rl.close()
  }
}
