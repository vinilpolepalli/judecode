import { MessageTooLargeError, ndJsonStream } from "@agentclientprotocol/sdk"
import { OpenCode } from "@opencode/client/effect"
import { Service } from "@opencode/client/effect/service"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { Global } from "@opencode/util/global"
import { openUrl } from "@opencode/util/open"
import { Effect, Option } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import path from "node:path"
import { Writable } from "node:stream"
import { ACP } from "../../acp/agent"
import { ACPPager } from "../../acp/pager"
import { PagerModels } from "../../acp/pager-models"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Standalone } from "../../services/standalone"

export default Runtime.handler(
  Commands.commands.acp,
  Effect.fn("cli.acp")(function* (input) {
    if (input.login) {
      const login = yield* Effect.promise(() => import("./auth/login"))
      return yield* login.default({
        target: Option.none(),
        method: Option.none(),
        answer: [],
      })
    }
    process.env.OPENCODE_CLIENT = "acp"
    if (input.pager) process.env.JUDE_TOOL_INPUT_DELTAS = "1"
    const endpoint = yield* Standalone.start()
    const connect = (headers: Record<string, string> = {}) =>
      OpenCode.make({ baseUrl: endpoint.url }).pipe(
        Effect.provideServiceEffect(
          HttpClient.HttpClient,
          HttpClient.HttpClient.pipe(
            Effect.map(
              HttpClient.mapRequest(HttpClientRequest.setHeaders({ ...Service.headers(endpoint), ...headers })),
            ),
          ),
        ),
        Effect.provide(FetchHttpClient.layer),
      )
    const client = yield* connect()
    const stdio = ndJsonStream(Writable.toWeb(process.stdout), Bun.stdin.stream())
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const pager = Effect.fnUntraced(function* () {
      const { fastMode } = yield* Effect.promise(() => import("@opencode/jude/db"))
      const models = PagerModels.make({
        client,
        file: path.join(Global.Path.state, "model.json"),
        fast: () => fastMode(),
      })
      const stream = ACPPager.wrap({
        stream: stdio,
        client,
        run,
        models,
        openUrl: (url) => void openUrl(url).catch(() => undefined),
        clientIn: (directory) => connect({ "x-opencode-directory": encodeURIComponent(directory) }),
        events: client.event.subscribe(),
      })
      return yield* ACP.connect(client, stream, { withoutModels: true, initialModel: models.initial })
    })
    const connection = yield* input.pager ? pager() : ACP.connect(client, stdio)
    const failure = yield* Effect.raceFirst(
      Effect.promise(() => connection.closed).pipe(
        Effect.map(() =>
          connection.signal.reason instanceof MessageTooLargeError
            ? `incoming message exceeded the ${connection.signal.reason.maxMessageBytes / 1024 / 1024} MiB limit`
            : undefined,
        ),
      ),
      endpoint.exited.pipe(
        Effect.match({
          onSuccess: (code) => `code ${code}`,
          onFailure: (error) =>
            error.cause instanceof CrossSpawnSpawner.KilledBySignal ? `signal ${error.cause.signal}` : error.message,
        }),
        Effect.map((reason) => `server exited unexpectedly (${reason})`),
      ),
    )
    // Exit directly: closing the scope would wait on the server's graceful shutdown, and its lease pipe ends it anyway.
    yield* Effect.sync(() => {
      if (failure) process.stderr.write(`judecode acp: ${failure}\n`)
      process.exit(failure ? 1 : 0)
    })
  }),
)
