import fs from "node:fs"
import path from "node:path"
import { ensure, root } from "../home.ts"
import { projectOf } from "./place.ts"
import { sameFile } from "./tests.ts"

/**
 * The user's own pull requests, from GitHub's command line tool when it is signed in: what CI, reviewers and
 * maintainers said about the work after the session ended. Only reads.
 */

export interface Pull {
  readonly number: number
  readonly state: "OPEN" | "CLOSED" | "MERGED"
  readonly createdAt: string
  readonly mergedAt: string | null
  readonly closedAt: string | null
  readonly repository: { readonly nameWithOwner: string }
  readonly author?: { readonly login: string }
  readonly files: { readonly nodes: { readonly path: string }[] } | null
  readonly reviews: { readonly nodes: { readonly state: string; readonly submittedAt: string; readonly author: { readonly login: string } | null }[] } | null
  readonly commits: { readonly nodes: { readonly commit: { readonly committedDate: string; readonly parents: { readonly totalCount: number }; readonly statusCheckRollup: { readonly state: string } | null } }[] }
}

const file = () => path.join(root(), "chats", "pulls.jsonl")

const QUERY = `query($endCursor: String) { search(query: "author:@me is:pr created:>=SINCE", type: ISSUE, first: 10, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { ... on PullRequest {
  number state createdAt mergedAt closedAt author { login } repository { nameWithOwner } files(first: 60) { nodes { path } } reviews(first: 25) { nodes { state submittedAt author { login } } }
  commits(last: 25) { nodes { commit { committedDate parents(first: 1) { totalCount } statusCheckRollup { state } } } } } } } }`

/** Fetches them all again. False when gh is missing, signed out or GitHub does not answer. */
export function fetch(since: string) {
  for (let tries = 0; tries < 3; tries++) {
    const r = Bun.spawnSync(["gh", "api", "graphql", "--paginate", "-f", `query=${QUERY.replace("SINCE", since)}`, "--jq", ".data.search.nodes[]"], { stdout: "pipe", stderr: "ignore" })
    if (r.exitCode !== 0) continue
    ensure(path.dirname(file()))
    fs.writeFileSync(file(), r.stdout, { mode: 0o600 })
    return true
  }
  return false
}

export function read(): Pull[] {
  if (!fs.existsSync(file())) return []
  return fs.readFileSync(file(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Pull)
}

const DAY = 24 * 3600_000
const at = (time: string | null) => (time ? Date.parse(time) : Number.POSITIVE_INFINITY)

/** What became of work on these files ("project|file") that stood finished at `ts`: a pull request that was open then or opened soon after, and shares a file. */
export function verdict(pulls: ReadonlyArray<Pull>, files: ReadonlyArray<string>, ts: number): { no?: string; yes?: string } | undefined {
  const mine = files.map((f) => ({ names: (projectOf(f.split("|")[0]!)?.names ?? []).map((n) => n.toLowerCase().split("/")[1]!.replace(/-(r|h|aiml|v)\d*$/, "")), file: f.slice(f.indexOf("|") + 1) }))
  const pull = pulls
    .filter((p) => at(p.createdAt) < ts + 3 * DAY && ts < Math.min(at(p.mergedAt), at(p.closedAt)))
    .filter((p) => mine.some((m) => m.file && m.names.includes(p.repository.nameWithOwner.toLowerCase().split("/")[1]!) && p.files?.nodes.some((f) => sameFile(f.path, m.file))))
    .sort((a, b) => Math.abs(at(a.createdAt) - ts) - Math.abs(at(b.createdAt) - ts))[0]
  if (!pull) return undefined
  const end = Math.min(at(pull.mergedAt), at(pull.closedAt))
  // The stop came before the push that carried the work.
  const pushes = pull.commits.nodes.map((n) => n.commit).filter((c) => c.parents.totalCount < 2 && at(c.committedDate) > ts - 60_000)
  const [first, ...more] = pushes
  if (first && /FAILURE|ERROR/.test(first.statusCheckRollup?.state ?? "")) return { no: "its pull request failed CI" }
  if (pull.reviews?.nodes.some((r) => r.state === "CHANGES_REQUESTED" && r.author?.login !== pull.author?.login && at(r.submittedAt) > ts && at(r.submittedAt) <= end)) return { no: "a reviewer asked for a change" }
  if (first && more.some((c) => at(c.committedDate) > at(first.committedDate) + 10 * 60_000)) return { no: "its pull request changed again" }
  return { yes: pull.state === "MERGED" ? "its pull request was merged" : pull.state === "CLOSED" ? "its pull request was closed" : "its pull request is open and unchanged" }
}
