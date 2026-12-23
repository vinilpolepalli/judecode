import { describe, expect, test } from "bun:test"
import { budget, MIN_CHARS, trim } from "../src/decisions/trim.ts"

const lines = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i)).join("\n")

describe("trim", () => {
  test("leaves output up to the minimum alone", () => {
    const output = "x\n".repeat(MIN_CHARS / 2)
    expect(output.length).toBe(MIN_CHARS)
    expect(trim(output)).toEqual({ view: output, removed: "" })
  })

  test("keeps the start, the end and the problem of a long test run", () => {
    const output = [
      "============ test session starts ============",
      lines(200, (i) => `tests/test_${i}.py::test_case_${i} PASSED`),
      "E   AssertionError: assert 3 == 4",
      lines(200, (i) => `tests/more_${i}.py::test_case_${i} PASSED`),
      "===== 1 failed, 400 passed in 12.31s =====",
    ].join("\n")
    const { view, removed } = trim(output, { path: "/tmp/full.txt" })
    expect(view).toContain("test session starts")
    expect(view).toContain("AssertionError: assert 3 == 4")
    expect(view).toContain("1 failed, 400 passed")
    expect(view).toContain("/tmp/full.txt")
    expect(view.length).toBeLessThan(budget(output.length) + 600)
    expect(removed).toContain("tests/test_100.py::test_case_100 PASSED")
    expect(view).not.toContain("tests/test_100.py::test_case_100 PASSED")
  })

  test("every line of the output is in the view or in the removed part, in order", () => {
    const output = lines(300, (i) => (i % 40 === 0 ? `def handler_${i}(self):` : `    value_${i} = compute(${i})`))
    const { view, removed } = trim(output)
    const shown = view.split("\n").filter((l) => !/^\[(\.\.\.|trimmed)/.test(l))
    const cut = removed.split("\n")
    expect(shown.length + cut.length).toBe(300)
    expect([...shown, ...cut].sort()).toEqual(output.split("\n").sort())
    const at = cut.map((l) => output.indexOf(l + "\n"))
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  test("outlines code and names each file of a search", () => {
    const code = lines(200, (i) => (i === 90 ? "90:    def as_sql(self, compiler, connection):" : `${i}:        self.item_${i} = ${i}`))
    expect(trim(code).view).toContain("def as_sql")
    const search = lines(120, (i) => `src/${"abc"[Math.floor(i / 40)]}/file.ts:${i}: const alpha_${i} = use(beta)`)
    const { view } = trim(search)
    for (const dir of "abc") expect(view).toContain(`src/${dir}/file.ts`)
  })

  test("cuts one very long line without breaking a character", () => {
    const { view, removed } = trim("a" + "😀".repeat(5_000))
    expect(view).toContain("characters left out")
    expect(removed.length).toBeGreaterThan(0)
    expect(view.isWellFormed() && removed.isWellFormed()).toBe(true)
  })

  test("is deterministic and fast on the largest tool result", () => {
    const output = lines(5_000, (i) => `${i} warning: item ${i} of the log`).slice(0, 50 * 1024)
    const first = trim(output)
    const started = performance.now()
    for (let i = 0; i < 20; i++) expect(trim(output)).toEqual(first)
    expect((performance.now() - started) / 20).toBeLessThan(20)
  })
})
