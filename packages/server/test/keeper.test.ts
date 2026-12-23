import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { binaryPath } from "@opencode/pty"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { Keeper } from "../src/keeper"

const binary = process.platform === "win32" ? undefined : (process.env.OPENCODE_PTY_BIN ?? binaryPath)
const real = binary !== undefined && existsSync(binary) ? it.live : it.live.skip

real(
  "a command outlives its server for as long as a keeper owns the daemon",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      const server = yield* Scope.make()
      const context = yield* Layer.buildWithScope(
        AppNodeBuilder.build(LayerNode.group([PersistentPty.node, Bus.node]), [
          Global.node.replace(Global.layerWith({ data: directory, state: directory })),
        ]),
        server,
      )
      const pty = Context.get(context, PersistentPty.Service)
      const outputPath = path.join(directory, "out")
      yield* pty.createPipe({
        program: "/bin/sh",
        args: ["-c", "while [ ! -e stop ]; do echo alive; sleep 0.05; done; echo stopped"],
        cwd: directory,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        groupID: "test",
        outputPath,
        metadata: {},
      })
      const handoff = yield* pty.handoff()
      expect(handoff).not.toBeNull()
      const ready = Promise.withResolvers<void>()
      const keeper = yield* Keeper.keep(JSON.stringify(handoff), ready.resolve).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Effect.promise(() => ready.promise)
      yield* Scope.close(server, Exit.void)

      const lines = Effect.promise(async () => (await readFile(outputPath, "utf8")).split("\n").length)
      const before = yield* lines
      yield* Effect.sleep(500)
      expect(yield* lines).toBeGreaterThan(before)

      yield* Effect.promise(() => Bun.write(path.join(directory, "stop"), ""))
      yield* Fiber.join(keeper)
      expect(yield* Effect.promise(() => readFile(outputPath, "utf8"))).toEndWith("alive\nstopped\n")
      // The daemon goes with its keeper.
      while (existsSync(handoff!.directory)) yield* Effect.sleep(20)
    }),
  { timeout: 20_000 },
)

it.live("says nothing when there is nothing to keep", () =>
  Effect.gen(function* () {
    let ready = false
    yield* Keeper.keep("not a ticket", () => (ready = true))
    yield* Keeper.keep(
      JSON.stringify({ directory: "/nowhere/pty", instanceID: "a", ticket: "b", expiresAt: Date.now() + 60_000 }),
      () => (ready = true),
    )
    expect(ready).toBe(false)
  }),
)
