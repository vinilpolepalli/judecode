#!/usr/bin/env bun
/**
 * Refreshes the bundled models.dev catalog snapshot at src/models-dev/snapshot.txt,
 * or writes it to the path given as the first argument. Beside the bundled one, src/models-dev/pinned.ts then says when
 * it was fetched, with its hash. What people get without picking a model stays as src/models-dev/unpicked.ts has it.
 * The snapshot is the boot-time floor for the catalog when no cache entry exists
 * and fetching is disabled or unavailable; live fetch still refreshes on top.
 */
import path from "node:path"
import { committedSnapshot, fetchModelsSnapshot, pin } from "./models-snapshot"

const target = process.argv[2] ? path.resolve(process.argv[2]) : Bun.fileURLToPath(committedSnapshot)
const snapshot = await fetchModelsSnapshot()
await Bun.write(target, snapshot.text)
if (!process.argv[2])
  await Bun.write(
    pin,
    `/** Where the bundled model list comes from. Written by script/update-models-snapshot.ts. */
export const PINNED = {
  url: ${JSON.stringify(snapshot.pinned.url)},
  fetched: ${JSON.stringify(snapshot.pinned.fetched)},
  /** SHA-256 of the list as published, and of snapshot.txt, which leaves out the fields judecode never reads. */
  published: ${JSON.stringify(snapshot.pinned.published)},
  bundled: ${JSON.stringify(snapshot.pinned.bundled)},
}
`,
  )
console.log(`Wrote ${snapshot.providers} providers (${snapshot.text.length} bytes) to ${target}`)
