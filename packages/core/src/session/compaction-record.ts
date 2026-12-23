export * as SessionCompactionRecord from "./compaction-record.js"

import path from "path"
import { DateTime, Duration, Effect, Option, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { FileRetention } from "../file-retention.js"
import { Token } from "../util/token.js"
import type { SessionMessage } from "./message.js"
import { SessionRecentText } from "./recent-text.js"
import type { SessionSchema } from "./schema.js"

/**
 * What a summary loses, kept beside it: the user's messages and what the agent said and ran, word for word, and a file
 * with the whole conversation that the agent can search. `JUDE_COMPACTION_RECORD=off` leaves both out, so the effect can
 * be measured. Read by the server.
 */
export const enabled = () => !OFF.has((process.env.JUDE_COMPACTION_RECORD ?? "").trim().toLowerCase())

const OFF = new Set(["off", "0", "false", "no"])

/** The folder in judecode's data folder that holds one text file per compacted session. */
const DIRECTORY = "history"
const fileOf = (data: string, sessionID: SessionSchema.ID) => path.join(data, DIRECTORY, `${sessionID}.txt`)
/** A session's file goes with the session, or this long after its last compaction (`cleanup`). */
export const RETENTION = Duration.days(30)

/**
 * The most tokens of the user's messages, and as many again of the agent's own words and calls, that one checkpoint
 * shows: this many, or this share of the size at which the session is compacted when that is less.
 */
export const TOKENS = 10_000
export const TOKENS_SHARE = 0.04
/** Characters kept of one user message, from its start and end, and of one text or call of the agent, from its start. */
export const USER_CHARS = 4_000
export const AGENT_CHARS = 400

const Entry = Schema.Struct({ by: Schema.Literals(["user", "agent"]), text: Schema.String })
type Entry = typeof Entry.Type
/** `shown` entries come before the recent messages the checkpoint keeps whole; the rest wait for the next one. */
const Words = Schema.Struct({ entries: Schema.Array(Entry), shown: Schema.Int })
export type Words = typeof Words.Type
const decode = Schema.decodeUnknownOption(Words)

type Checkpoint = Pick<SessionMessage.CompactionCompleted, "metadata">

const read = (checkpoint: Checkpoint | undefined) => Option.getOrUndefined(decode(checkpoint?.metadata?.words))

/** The path of the file with the conversation before a checkpoint, when one was written. */
export const file = (checkpoint: Checkpoint | undefined) =>
  typeof checkpoint?.metadata?.history === "string" ? checkpoint.metadata.history : undefined

/**
 * Everything the user and the agent have written up to now. `keepID` is where the messages kept whole start, and
 * `ceiling` the size at which the session is compacted.
 */
export const words = (
  messages: ReadonlyArray<SessionMessage.Info>,
  keepID: string | undefined,
  previous: Checkpoint | undefined,
  ceiling: number,
): Words => {
  const start = keepID === undefined ? -1 : messages.findIndex((message) => message.id === keepID)
  const split = start < 0 ? messages.length : start
  const before = [...(read(previous)?.entries ?? []), ...messages.slice(0, split).flatMap(toEntries)]
  const shown = newest(before, Math.min(TOKENS, Math.floor(ceiling * TOKENS_SHARE)))
  return { entries: [...shown, ...messages.slice(split).flatMap(toEntries)], shown: shown.length }
}

/** Drops the oldest entries past each side's share, and keeps the order. */
const newest = (entries: ReadonlyArray<Entry>, tokens: number) => {
  const left = { user: tokens, agent: tokens }
  return entries
    .toReversed()
    .filter((entry) => (left[entry.by] -= Token.estimate(entry.text) + 1) >= 0)
    .toReversed()
}

const toEntries = (message: SessionMessage.Info): Entry[] => {
  if (message.type === "user") return message.text.trim() ? [{ by: "user", text: ends(message.text.trim()) }] : []
  if (message.type === "shell" && message.metadata?.background !== true)
    return [{ by: "user", text: ends(`$ ${message.command}`) }]
  if (message.type !== "assistant") return []
  return message.content.flatMap((part): Entry[] => {
    if (part.type === "text") return part.text.trim() ? [{ by: "agent", text: head(part.text) }] : []
    if (part.type !== "tool") return []
    return [{ by: "agent", text: head(`${part.name}: ${input(part.state.input)}`) }]
  })
}

/** A call's only argument as it is, such as a command or a program, else all of them as JSON. */
const input = (value: string | Readonly<Record<string, unknown>>) => {
  if (typeof value === "string") return value
  const values = Object.values(value)
  return values.length === 1 && typeof values[0] === "string" ? values[0] : JSON.stringify(value)
}

const head = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length <= AGENT_CHARS ? line : `${whole(line.slice(0, AGENT_CHARS))}…`
}

const ends = (text: string) => {
  if (text.length <= USER_CHARS) return text
  const half = USER_CHARS / 2
  return `${whole(text.slice(0, half))}\n[… ${text.length - USER_CHARS} characters left out …]\n${text.slice(-half).replace(/^[\udc00-\udfff]/, "")}`
}

/** Without half of a surrogate pair at the end. */
const whole = (text: string) => text.replace(/[\ud800-\udbff]$/, "")

/** The checkpoint's blocks, or an empty string for a checkpoint without a record. */
export const format = (checkpoint: Checkpoint) => {
  const kept = read(checkpoint)
  const shown = kept?.entries.slice(0, kept.shown) ?? []
  const block = (by: Entry["by"], tag: string) => {
    const texts = shown.filter((entry) => entry.by === by).map((entry) => `- ${entry.text}`)
    return texts.length === 0 ? [] : [`<${tag}>\n${texts.join("\n")}\n</${tag}>`]
  }
  return [...block("user", "user-messages"), ...block("agent", "your-actions")].join("\n\n")
}

/** Explains the blocks and the file. The tags hold only the lists, so this goes beside them. */
export const note = (checkpoint: Checkpoint) => {
  const saved = file(checkpoint)
  return [
    ...(format(checkpoint)
      ? [
          "<user-messages> has the user's messages word for word, and <your-actions> the start of everything you said and ran, oldest first; <recent-context>, when there is one, continues both.",
        ]
      : []),
    ...(saved
      ? [
          `The whole conversation up to here, with the full output of every command, is in ${saved}. When you need an exact detail that is not below, such as a path, number, ID, error text or reason, search that file with grep before you guess, ask or say you do not know. Do not read it whole: it is long.`,
        ]
      : []),
  ].join(" ")
}

/**
 * Appends `messages` to the session's file and returns its path, or nothing when it cannot be written. A fork starts from
 * a copy of the file its first checkpoint names. `data` is judecode's data folder.
 */
export const save = Effect.fn("SessionCompactionRecord.save")(function* (
  fs: FSUtil.Interface,
  data: string,
  sessionID: SessionSchema.ID,
  messages: ReadonlyArray<SessionMessage.Info>,
  previous: Checkpoint | undefined,
) {
  const target = fileOf(data, sessionID)
  const directory = path.dirname(target)
  const source = file(previous)
  return yield* Effect.gen(function* () {
    yield* fs.ensureDir(directory)
    if (source !== undefined && source !== target && !(yield* fs.existsSafe(target)) && (yield* fs.existsSafe(source)))
      yield* fs.copyFile(source, target)
    yield* fs.writeFileString(target, messages.map(toText).filter(Boolean).join(""), { flag: "a", mode: 0o600 })
    return target
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("failed to save the conversation before a compaction", { file: target, cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  )
})

/** Deletes the files past `RETENTION`. */
export const cleanup = Effect.fn("SessionCompactionRecord.cleanup")(function* (fs: FSUtil.Interface, data: string) {
  const directory = path.join(data, DIRECTORY)
  const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
  yield* FileRetention.cleanup(
    fs,
    files.filter((name) => name.endsWith(".txt")).map((name) => path.join(directory, name)),
    RETENTION,
  )
})

/** Deletes the session's file, if it has one. */
export const remove = (fs: FSUtil.Interface, data: string, sessionID: SessionSchema.ID) =>
  fs.remove(fileOf(data, sessionID)).pipe(Effect.ignore)

const toText = (message: SessionMessage.Info): string => {
  const title = (who: string) => `\n=== ${who} ${DateTime.formatIso(message.time.created)}\n`
  if (message.type === "shell") return `${title("user")}$ ${message.command}\n${message.output?.output ?? ""}\n`
  if (message.type !== "assistant") {
    const text = SessionRecentText.messageToText(message)
    return text ? `${title(message.type)}${text}\n` : ""
  }
  const parts = message.content.flatMap((part) => {
    if (part.type === "text") return part.text.trim() ? [part.text] : []
    if (part.type !== "tool") return []
    const call = `--- call ${part.name}\n${input(part.state.input)}`
    if (part.state.status === "completed")
      return [`${call}\n--- result\n${SessionRecentText.serializeToolContent(part.state.content)}`]
    if (part.state.status === "error") return [`${call}\n--- error\n${part.state.error.message}`]
    return [call]
  })
  return parts.length === 0 ? "" : `${title("assistant")}${parts.join("\n")}\n`
}
