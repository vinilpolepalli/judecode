import { describe, expect, test } from "bun:test"
import { LLMEvent } from "@opencode/ai/effect"
import { Effect, Result, Stream } from "effect"
import { BlankOutput } from "../src/session/runner/blank-output.js"

const input = (text: string) => LLMEvent.toolInputDelta({ id: "call", name: "execute", text })

/** How many pieces got through, and whether the answer was stopped. */
const run = async (pieces: ReadonlyArray<LLMEvent>, limit?: number) => {
  let passed = 0
  const result = await Stream.fromIterable(pieces).pipe(
    BlankOutput.guard(limit),
    Stream.runForEach(() => Effect.sync(() => passed++)),
    Effect.result,
    Effect.runPromise,
  )
  if (Result.isFailure(result)) expect(BlankOutput.is(result.failure)).toBe(true)
  return { passed, stopped: Result.isFailure(result) }
}

/** A program as a JSON tool call carries it, in pieces of a few characters like a model's tokens. */
const written = (text: string, size = 7) =>
  (JSON.stringify({ code: text }).match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) ?? []).map(input)

describe("BlankOutput.guard", () => {
  test("stops the answer that ran away on 24 December: an unescaped quote, then blank space", async () => {
    const code = `{"code":"await Bun.write('index.html',page);return await tools.shell({command:\`node -e "`
    const blank = Array.from({ length: 5_000 }, (_, index) => input("\n" + " ".repeat(index % 70)))
    const result = await run([input(code), ...blank])
    expect(result.stopped).toBe(true)
    expect(result.passed).toBeLessThan(400)
  })

  test("counts blank space inside the JSON string, also when an escape is cut in two", async () => {
    expect((await run(written("x" + "\n".repeat(6_000)))).stopped).toBe(true)
    expect((await run(written("x" + "\n\t ".repeat(4_000), 1))).stopped).toBe(true)
  })

  test("finds a run in the middle of one piece", async () => {
    expect((await run([input("a" + " ".repeat(BlankOutput.LIMIT) + "b")])).stopped).toBe(true)
    expect((await run([input("a" + " ".repeat(BlankOutput.LIMIT - 1) + "b")])).stopped).toBe(false)
  })

  test("text and reasoning are watched too, each part on its own", async () => {
    const blank = " ".repeat(6_000)
    expect(
      (await run([LLMEvent.textDelta({ id: "a", text: blank }), LLMEvent.textDelta({ id: "a", text: blank })])).stopped,
    ).toBe(true)
    expect((await run([LLMEvent.reasoningDelta({ id: "a", text: blank + blank })])).stopped).toBe(true)
    expect(
      (await run([LLMEvent.textDelta({ id: "a", text: blank }), LLMEvent.textDelta({ id: "b", text: blank })])).stopped,
    ).toBe(false)
  })

  const table = Array.from(
    { length: 400 },
    (_, row) => `| ${String(row).padEnd(60)} | ${"".padEnd(120)} | ${"yes".padStart(80)} |`,
  )
  const nested = Array.from({ length: 300 }, (_, depth) => " ".repeat(depth * 4) + "if (a) {")
  for (const [name, text] of Object.entries({
    "a blank screen of 120 by 80": (" ".repeat(120) + "\n").repeat(80),
    "a file of 2,000 empty lines": "\n".repeat(2_000),
    "code nested 300 levels deep": nested.join("\n"),
    "a wide table with empty cells": table.join("\n"),
    "a string that spells out 5,000 line breaks": "const s = '" + "\\n".repeat(5_000) + "'",
    "a large minified file": "a=1;".repeat(50_000),
  }))
    test(`lets ${name} through`, async () => {
      const pieces = written(text)
      expect(await run(pieces)).toEqual({ passed: pieces.length, stopped: false })
    })
})
