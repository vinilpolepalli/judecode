import { source } from "./clean.ts"

/**
 * Capy keeps its threads in the cloud. Its public API lists a thread's messages but only names the tools they used, so
 * labels need what an agent inside Capy can read: each call's input and result, cut to their first 4,000 characters.
 * This is a program for such an agent: `judecode learn --capy-export` prints it, and a Capy thread on this computer
 * runs it. It redacts in Capy's sandbox, before anything is written here, and only reads threads the person owns.
 *
 * One folder per thread or subagent: thread.json (what tools.thread.get says about it) and one file per transcript
 * page, in the shape of GET /threads/{id}/messages. A folder made from the public API reads the same way, without
 * labels.
 */
export const program = (options: { dir: string; skip?: string }) => `// Saves your own Capy threads to this computer for \`judecode learn\`. It only reads. Run it again until left is 0.
const DIR = ${JSON.stringify(options.dir)}
const SKIP = ${options.skip ? `new RegExp(${JSON.stringify(options.skip)}, "i")` : "undefined"}
${source()}
const ID_FIELDS = new Set(["id", "callId", "createdAt", "cursor", "beforeCursor", "tool", "model", "editOf", "clientKey"])
const redactText = (text) => {
  // A whole tool input is JSON: redacting inside its strings keeps it readable as JSON.
  if (/^[[{]/.test(text))
    try {
      return JSON.stringify(redacted(JSON.parse(text)))
    } catch {}
  return clean(text)
}
const redacted = (value) =>
  typeof value === "string" ? redactText(value) : Array.isArray(value) ? value.map(redacted) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ID_FIELDS.has(k) ? v : redacted(v)])) : value
const THREAD = /jam_[0-9A-HJKMNP-TV-Z]{26}/g

// A program may make 256 calls: a long thread is left half read, with the place to go on from.
const LIMIT = 235
let used = 0
const call = (tool, input) => (used++, tool(input))
const lines = async (command) => {
  const out = []
  for (let from = 1; ; from += 400) {
    const page = (await call(tools.capy.bash, { command: \`(\${command}) | sed -n '\${from},\${from + 399}p'\` })).output.split("\\n").filter((l) => l.startsWith("jam_"))
    out.push(...page)
    if (page.length < 400) return out
  }
}

const listed = new Map()
for (let cursor; ; ) {
  const page = await call(tools.thread.list, { scope: "all", owner: "me", include_archived: true, limit: 100, ...(cursor ? { cursor } : {}) })
  for (const t of page.items) listed.set(t.id, t)
  cursor = page.cursor
  if (!cursor) break
}
const me = [...listed.values()][0]?.owner.user_id
// "<id> <when it was saved> <status then> <pages> <cursor of the next page>"
const saved = new Map((await lines(\`cat "\${DIR}"/*/saved 2>/dev/null\`)).map((l) => l.split(" ")).map(([id, at, status, n, next]) => [id, { at, status, n: Number(n), next }]))
// Capy lists a thread's subagents without their ids. The ids turn up in the folders Capy keeps on this computer and in transcripts already saved.
const named = await lines(\`{ ls ~/.capy/worktrees ~/.capy/tool-outputs 2>/dev/null; grep -ohE 'jam_[0-9A-HJKMNP-TV-Z]{26}' "\${DIR}"/*/*.json 2>/dev/null; } | grep -oE '^jam_[0-9A-HJKMNP-TV-Z]{26}' | sort -u\`)
const stale = (id) => {
  const was = saved.get(id)
  if (!was) return true
  const thread = listed.get(id)
  return was.status === "partial" || (thread ? thread.last_activity_at > was.at : /working|waiting|queued/.test(was.status))
}
const wanted = (title) => !(SKIP && SKIP.test(title ?? ""))
const todo = [...new Set([...listed.keys(), ...named])].filter((id) => stale(id) && wanted(listed.get(id)?.title))

const result = { listed: listed.size, known: new Set([...listed.keys(), ...named]).size, saved: 0, pages: 0, notes: [] }
const file = (id, name, content) => call(tools.capy.write, { path: \`\${DIR}/\${id}/\${name}\`, content })
const mark = (id, at, ...rest) => file(id, "saved", [id, at, ...rest].join(" ") + "\\n")
const read = (id, transcript) => call(tools.thread.get, { thread_id: id, transcript: { ...transcript, limit: 100, tools: true } })
async function save(id) {
  const was = saved.get(id)?.status === "partial" ? saved.get(id) : undefined
  const at = was?.at ?? new Date(await now()).toISOString()
  let thread
  try {
    thread = await read(id, was ? { after: was.next } : { since: "2000-01-01T00:00:00Z" })
  } catch {
    return mark(id, at, "unreadable")
  }
  if (thread.owner.user_id !== me || !wanted(thread.title)) return mark(id, at, "skipped")
  const { transcript, recent, open_asks, watches, ...about } = thread
  if (!was) await file(id, "thread.json", JSON.stringify({ ...redacted(about), listed: listed.has(id) }))
  let n = was?.n ?? 0
  for (let page = transcript; page?.items.length; ) {
    const mentions = [...new Set(JSON.stringify(page).match(THREAD))].filter((other) => other !== id)
    await file(id, \`\${String(++n).padStart(4, "0")}.json\`, JSON.stringify({ ...redacted(page), mentions }))
    result.pages++
    if (!page.cursor) break
    if (used >= LIMIT) return mark(id, at, "partial", n, page.cursor)
    page = (await read(id, { after: page.cursor })).transcript
  }
  await mark(id, at, thread.status, n)
  result.saved++
}

const queue = [...todo]
await Promise.all(
  Array.from({ length: 5 }, async () => {
    while (queue.length && used < LIMIT - 10) {
      const id = queue.shift()
      try {
        await save(id)
      } catch (error) {
        result.notes.push(\`\${id}: \${String(error).slice(0, 160)}\`)
      }
    }
  }),
)
return { ...result, todo: todo.length, left: queue.length, calls: used }
`
