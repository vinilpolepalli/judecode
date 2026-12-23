export * as Slim from "./slim.js"

import { Model } from "@opencode/schema/model"

/**
 * Jude Code's slim mode: a shorter prompt and tool set, and a prompt prefix that is the same in every project.
 * `JUDE_SLIM=off` restores OpenCode's own, so the effect can be measured. Read by the server, so changing it takes a
 * server restart.
 */
export const enabled = () => !OFF.has((process.env.JUDE_SLIM ?? "").trim().toLowerCase())

const OFF = new Set(["off", "0", "false", "no"])

/**
 * Whether this server was started for one `judecode run`, where nobody can answer a question. The command sets it for
 * the private server it starts; a session continued elsewhere gets its questions back.
 */
export const unattended = () => enabled() && oneOff()

/** Whether this server was started for one `judecode run`, so that no other server takes over from it. */
export const oneOff = () => process.env.JUDE_UNATTENDED === "1"

/**
 * The effort to ask for when nobody chose one, or nothing for the model's own. Only Sonnet 5.5 has one, the model it was
 * measured on. Off, because medium effort solves somewhat fewer tasks. `JUDE_EFFORT=medium` turns it on for a whole
 * server; for one session or as a setting there is fast mode.
 */
export const effort = (modelID: string) => {
  const setting = (process.env.JUDE_EFFORT ?? "").trim().toLowerCase() || EFFORT
  return setting !== "default" && enabled() && /claude-sonnet-5[.-]5(?!\d)/.test(modelID)
    ? Model.VariantID.make(setting)
    : undefined
}

const EFFORT: string = "default"

/** `slim` in slim mode, else OpenCode's own value. */
export const pick = <A, B>(slim: A, vanilla: B) => (enabled() ? slim : vanilla)

/** The first sentence of `text` on one line, cut at a word to at most `max` characters. */
export const brief = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim()
  const sentence = /^.*?[.!?](?=\s+[A-Z`"'(]|$)/.exec(line)?.[0] ?? line
  return cut(sentence, max)
}

/** `text` on one line, cut at a word to at most `max` characters. */
export const cut = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim()
  if (line.length <= max) return line
  const head = line.slice(0, max - 1)
  const space = head.lastIndexOf(" ")
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:.]+$/, "")}…`
}
