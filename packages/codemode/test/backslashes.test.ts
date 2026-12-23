import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { CodeMode, Tool } from "../src/index.js"

const parameters = { shell: ["command"], write: ["content"], edit: ["oldString", "newString"] }

/** Runs a program as Code Mode does, with a shell that is real or only says what it was given. */
const run = async (program: string, real = false) => {
  const given: Array<string> = []
  const text = (key: string) =>
    Tool.make({
      description: "Take a text",
      input: Schema.Struct({ [key]: Schema.String }),
      output: Schema.String,
      execute: (input) =>
        Effect.promise(async () => {
          given.push(String(input[key]))
          if (!real) return ""
          const shell = Bun.spawn(["bash", "-c", String(input[key])], { stdout: "pipe", stderr: "pipe" })
          return ((await new Response(shell.stdout).text()) + (await new Response(shell.stderr).text())).trim()
        }),
    })
  const { code, warning } = CodeMode.keepBackslashes(program, parameters)
  const result = await Effect.runPromise(
    CodeMode.execute({ code, tools: { shell: text("command"), write: text("content"), edit: text("newString") } }),
  )
  return { given, warning, code, value: result.ok ? result.value : result.error.message }
}

describe("a command arrives as written", () => {
  const raw = String.raw
  for (const [name, command] of [
    ["grep alternatives", raw`grep -n 'get_response\|def load\|^import' base.py`],
    ["a word boundary, which JavaScript reads as a backspace", raw`grep -rn 'locs\b' src`],
    ["regular expression classes", raw`grep -nE '^\s*def \w+\(self, \d+\)\.' base.py`],
    ["a find with a group and an end", raw`find . \( -name \*.ts -o -name \*.js \) -exec wc -l {} \;`],
    ["sed groups, back references and slashes", raw`sed -n 's/\(a\)\/\(b\)/\2\/\1/p' x.txt`],
    ["an awk pattern", raw`awk '/v[0-9]+\.[0-9]+/ && !/\/\*/ {print $1}' x.txt`],
    ["Python in a here-document", raw`python3 - <<'E' && echo 're.findall(r"\bdef\b|\d+\.\d+", s)'`],
    ["a null byte", raw`tr '\0' ' ' < /proc/self/environ`],
    ["a Windows path", raw`type C:\Users\Public\bin\app.log`],
  ] as const)
    test(name, async () => {
      const escaped = command.replaceAll('"', '\\"')
      const { given, warning } = await run(`await tools.shell({ command: "${escaped}" })`)
      expect(given).toEqual([command])
      expect(warning).toBeUndefined()
    })

  test("in every way a program writes one out", async () => {
    const { given, warning } = await run(
      raw`
      const file = "x.py"
      await tools.shell({ command: 'grep "a\|b" x.py' })
      await tools.shell({ command: \`grep 'a\|b' \${file} | grep 'c\|d'\` })
      await tools.shell({ command: "cd src && " + "grep 'a\|b' " + file })
      await tools.shell({ command: file ? "grep 'a\|b' x" : "ls" })
    `
        .replaceAll("\\`", "`")
        .replaceAll("\\$", "$"),
    )
    expect(given).toEqual([
      raw`grep "a\|b" x.py`,
      raw`grep 'a\|b' x.py | grep 'c\|d'`,
      raw`cd src && grep 'a\|b' x.py`,
      raw`grep 'a\|b' x`,
    ])
    expect(warning).toBeUndefined()
  })

  test("next to a search that reads \\| otherwise", async () => {
    const { given, warning } = await run(
      raw`await tools.shell({ command: "grep 'a\|b' x; ls | grep -i -E 'c|d'\nsed -E 's/x/y/' z\ngrep -n 'e\|f' z" })`,
    )
    expect(given).toEqual([raw`grep 'a\|b' x; ls | grep -i -E 'c|d'` + "\nsed -E 's/x/y/' z\n" + raw`grep -n 'e\|f' z`])
    expect(warning).toBeUndefined()
  })

  test("and does in a shell what it says", async () => {
    const lines = raw`printf 'a.b 1\naxb 2\n' | `
    const program = (command: string) =>
      `return await tools.shell({ command: "${lines.replaceAll("\\", "\\\\") + command}" })`
    expect((await run(program(raw`grep 'a\.b'`), true)).value).toBe("a.b 1")
    expect((await run(program(raw`sed 's/\(.\)\.\(.\)/\2.\1/'`), true)).value).toBe("b.a 1\naxb 2")
    expect((await run(program(raw`awk '/a\.b/ {print $2}'`), true)).value).toBe("1")
  })

  test("next to one that is left alone", async () => {
    const { given, warning } = await run(raw`await tools.shell({ command: "grep 'a\|b' x; echo \$HOME" })`)
    expect(given).toEqual([raw`grep 'a\|b' x; echo $HOME`])
    expect(warning).toContain(raw`strings: \$ in \$HOME (line 1). Where`)
  })

  test("so does the text of a file", async () => {
    const { given, warning } = await run(raw`
      await tools.write({ content: "import re\nWORD = re.compile(r'\b\w+\.\d+')\n" })
      await tools.edit({ oldString: "x", newString: "re.sub(r'(a)\|b', r'\1', s)" })
    `)
    expect(given).toEqual(["import re\nWORD = re.compile(r'\\b\\w+\\.\\d+')\n", raw`re.sub(r'(a)\|b', r'\1', s)`])
    expect(warning).toBeUndefined()
  })
})

describe("what could be meant either way is left alone and named", () => {
  const raw = String.raw
  for (const [name, program, given, named] of [
    [
      "a Windows path with a line break in it",
      raw`await tools.shell({ command: "del C:\Users\name\old" })`,
      "del C:Users\nameold",
      raw`C:\Users\name\old (line 1)`,
    ],
    [
      "a Windows path that starts with a tab",
      raw`await tools.shell({ command: "dir C:\temp" })`,
      "dir C:\temp",
      raw`\t in C:\temp (line 1)`,
    ],
    ["\\| for rg", raw`await tools.shell({ command: "rg 'a\|b' src" })`, "rg 'a|b' src", raw`\| in a\|b (line 1)`],
    [
      "\\| for grep -E",
      raw`await tools.shell({ command: "grep -rnE 'a\|b' src" })`,
      "grep -rnE 'a|b' src",
      raw`\| in a\|b (line 1)`,
    ],
    [
      "\\| for grep with a value in between",
      raw`await tools.shell({ command: "grep --perl-regexp " + "-n 'a\|b' src" })`,
      "grep --perl-regexp -n 'a|b' src",
      raw`\| in a\|b (line 1)`,
    ],
    [
      "\\| for sed -E",
      raw`await tools.shell({ command: "sed -E 's/a\|b/c/' x" })`,
      "sed -E 's/a|b/c/' x",
      raw`\| in s/a\|b/c/ (line 1)`,
    ],
    [
      "quotes inside quotes",
      raw`await tools.shell({ command: 'grep "say \"hi\"" x' })`,
      'grep "say "hi"" x',
      raw`\" in`,
    ],
    [
      "a dollar sign",
      raw`await tools.shell({ command: "for f in a; do echo \$f; done" })`,
      "for f in a; do echo $f; done",
      raw`\$ in \$f; (line 1)`,
    ],
    ["an exclamation mark", raw`await tools.shell({ command: "echo hi\!" })`, "echo hi!", raw`\! in hi\! (line 1)`],
    [
      "a dollar sign in a template",
      "await tools.shell({ command: `echo \\$HOME` })",
      "echo $HOME",
      raw`\$ in \$HOME (line 1)`,
    ],
    [
      "a closing tag for a page",
      raw`await tools.write({ content: "<script>\nrun()\n<\/script>" })`,
      "<script>\nrun()\n</script>",
      raw`\/ in `,
    ],
  ] as const)
    test(name, async () => {
      const result = await run(program)
      expect(result.code).toBe(program)
      expect(result.given).toEqual([given])
      expect(result.warning).toContain(named)
      expect(result.warning).toContain(raw`Where the text needs a backslash, write \\.`)
    })

  test("a string that is not written out for a tool", async () => {
    const program = raw`const text = "grep 'a\|b' x"
await tools.shell({ command: text })
return new RegExp("\bhi\b").test("hi")`
    const result = await run(program)
    expect(result.code).toBe(program)
    expect(result.given).toEqual(["grep 'a|b' x"])
    expect(result.value).toBe(false)
    expect(result.warning).toContain(raw`\| in a\|b (line 1), \b in \bhi\b (line 3)`)
  })

  test("names three and counts the rest", () => {
    const program = raw`return ["\d1", "\d2", "\d3", "\d4", "\d5"]`
    expect(CodeMode.keepBackslashes(program, parameters).warning).toContain("(line 1) and 2 more. Where")
  })
})

test("programs without a lost backslash are untouched and say nothing", () => {
  for (const program of [
    String.raw`await tools.shell({ command: "grep 'a\\|b' x && printf 'a\n\tb\r\n'" })`,
    String.raw`await tools.shell({ command: 'echo it\'s' })`,
    "await tools.shell({ command: `cd /x\ngrep '\\\\d' \\`date\\` \\${HOME}` })",
    "await tools.shell({ command: String.raw`grep 'a\\|b' x` })",
    String.raw`await tools.write({ content: "class C:\n    def f(self):\n        return x" })`,
    String.raw`await tools.write({ content: "if q:\n\treturn 1\nQ:\nWhat" })`,
    String.raw`return "a\u0041\x41".split("\0").map((x) => x.replace(/\|\d/g, "")).join("\/")`,
    "const n = 1; await tools.shell({ command: `echo $\\{n} \\${n} ${n}` })",
    'return `costs \\$5, says \\"hi\\"`',
  ])
    expect(CodeMode.keepBackslashes(program, parameters)).toEqual({ code: program })
})

test("what JavaScript refuses stays an error the model sees", async () => {
  expect((await run("return await tools.shell({ command: `sed 's/\\(a\\)/\\1/' x` })")).value).toContain("SyntaxError")
  expect((await run(String.raw`return await tools.shell({ command: "dir C:\users" })`)).value).toContain("SyntaxError")
})
