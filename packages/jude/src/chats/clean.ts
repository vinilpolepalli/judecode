import os from "node:os"
import { PATTERNS } from "../claude-code/redact.ts"

/**
 * What leaves a transcript for the labelled set goes through here first. `redact` knows the shapes of real keys; this
 * also drops email addresses, ids, and any long run of mixed letters and digits, which no decision needs and which
 * could be a key it does not know, or part of one that was cut in half.
 */
const LONG = /[A-Za-z0-9+/_=-]{20,}/g
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
/** A password given to a command on its own flag, which `redact` has no name to know it by. */
const LOGIN = /((?:^|\s)(?:-u|--user|--proxy-user)[\s=]+["']?[^\s:"']+:)[^\s"']+|(\bsshpass\s+-p\s*)\S+/g
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi

const RULES = [...PATTERNS, [LOGIN, "$1$2[redacted]"], [EMAIL, "[email]"], [ID, "[redacted]"]] as const

export function clean(text: string) {
  return RULES.reduce((out, [pattern, instead]) => out.replace(pattern, instead), text)
    .replace(LONG, (run) => (looksRandom(run) ? "[redacted]" : run))
    .replaceAll(os.homedir(), "~")
}

/** Judged piece by piece, so a path or a snake_case name made of ordinary words stays. */
function looksRandom(run: string) {
  return run.split(/[/_-]/).some((piece) => {
    // Capy's ids for threads and operations: a time and a counter, in capitals. They name folders, so a path needs them.
    if (/^01[0-9A-HJKMNP-TV-Z]{24}$/.test(piece)) return false
    if (/^[0-9a-f]{32,}$/i.test(piece)) return true
    if (piece.length < 20) return false
    const turns = piece.match(/[a-z][A-Z0-9]|[A-Z][0-9]|[0-9][A-Za-z]/g)?.length ?? 0
    return /\d/.test(piece) && /[A-Za-z]/.test(piece) && turns >= piece.length / 8
  })
}

/** `clean` as JavaScript source, for a program that has to redact where this module cannot be loaded. Only the home folder is left as it is. */
export const source = () =>
  [
    `const RULES = [${RULES.map(([pattern, instead]) => `[${pattern}, ${JSON.stringify(instead)}]`).join(",\n  ")}]`,
    `const looksRandom = ${looksRandom}`,
    `const clean = (text) => RULES.reduce((out, [pattern, instead]) => out.replace(pattern, instead), text).replace(${LONG}, (run) => (looksRandom(run) ? "[redacted]" : run))`,
  ].join("\n")

/** `clean`, then the last `n` characters: cutting first could leave half a key that no pattern knows. */
export const tail = (text: string, n: number) => clean(text.slice(-n * 20)).slice(-n)
