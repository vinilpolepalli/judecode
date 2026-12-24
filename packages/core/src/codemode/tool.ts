export * as CodeModeTool from "./tool.js"

import { ToolFailure, type ToolDefinition } from "@opencode/ai/effect"
import { CodeMode, compactSignature, Namespace, Tool } from "@opencode/codemode"
import type {
  Content,
  Context as ToolContext,
  Error,
  Info,
  Metadata,
  Namespace as ToolNamespace,
  Result,
} from "@opencode/schema/tool"
import { Identifier } from "@opencode/schema/identifier"
import { CallID } from "@opencode/schema/tool"
import { Clock, Context, Effect, Ref, Schema, Scope, Semaphore } from "effect"
import { toSessionError } from "../session/to-session-error.js"
import { definition, normalizedName } from "../tool/runtime.js"
import { FileAccess } from "../file-access.js"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Location } from "../location.js"
import { Permission } from "../permission.js"
import { PositiveInt } from "../schema.js"
import { Slim } from "../slim.js"
import { CodeModeAgents } from "./agents.js"
import { CodeModeApi } from "./api.js"
import { CodeModeBun } from "./bun.js"
import { CodeModeCatalog } from "./catalog.js"
import { CodeModeDiffs } from "./diffs.js"
import { CodeModeExecution } from "./execution.js"
import { CodeModeFetch } from "./fetch.js"
import { CodeModePath } from "./path.js"

const ExecuteFile = Schema.Struct({
  data: Schema.String,
  mime: Schema.String,
  name: Schema.optionalKey(Schema.String),
})

const ExecuteCall = Schema.Struct({
  tool: Schema.String,
  status: Schema.Literals(["running", "completed", "error"]),
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})

type ExecuteCall = typeof ExecuteCall.Type

const ExecuteOutput = Schema.Struct({
  output: Schema.String,
  toolCalls: Schema.Array(ExecuteCall),
  error: Schema.optionalKey(Schema.Literal(true)),
  files: Schema.Array(ExecuteFile),
})

type CollectedFiles = {
  readonly index: number
  readonly files: Array<typeof ExecuteFile.Type>
}

type Node<T> = {
  tool?: T
  namespace?: ToolNamespace
  readonly children: Map<string, Node<T>>
}

type ToolNode = Node<Tool.Tool<Run>>

type Tools = {
  [name: string]: Tool.Tool<Run> | Namespace.Namespace<Run> | Tools
}

// Per-execution parts of a runtime shared by every execution against the same inventory.
class Run extends Context.Service<
  Run,
  {
    readonly executeTool: (name: string, tool: Info, input: unknown) => Effect.Effect<unknown, unknown>
    readonly hooks: CodeMode.Hooks
  }
>()("@opencode/CodeModeTool/Run") {}

/** The `execute` call a script's tool calls run under. */
export const Parent = Context.Reference<CallID | undefined>("@opencode/CodeModeTool/Parent", {
  defaultValue: () => undefined,
})

/** The session's Location and file services, which a run with the experimental `path` and `Bun` globals acts through. */
export type Services = Location.Service | CodeModeBun.Services

/** Those services alone, so a run they are given to keeps its own scope and the rest of its context. */
export const services = Effect.map(
  Effect.context<Services>(),
  Context.pick(Location.Service, FileAccess.Service, FileMutation.Service, FileWrite.Service),
)

/** What `opencode://` fetch acts through: this process's OpenCode API and the session's Location. */
export type Api = CodeModeApi.Service | Location.Service

export type Inventory = {
  readonly tools: ReadonlyMap<string, Info>
  readonly namespaces?: ReadonlyMap<string, ToolNamespace>
  /** Each tool's registered direct definition, by registry ID. */
  readonly definitions?: ReadonlyMap<string, ToolDefinition>
}

/** With the `codemode_agents` flag, the session's agent() and llm(): see `CodeModeAgents`. */
export type Agents = CodeModeAgents.Service

const extensions = [
  CodeModeFetch.extension,
  CodeModePath.extension,
  CodeModeBun.extension,
  CodeModeAgents.extension,
] as const
const runExtensions = (full: boolean, agents: boolean) => [
  CodeModeFetch.extension,
  ...(full ? [CodeModePath.extension, CodeModeBun.extension] : []),
  ...(agents ? [CodeModeAgents.extension] : []),
]

const executionServices = (
  context: ToolContext,
  permission: Permission.Interface,
  services?: Context.Context<Services>,
  api?: Context.Context<Api>,
  agents?: Context.Context<Agents>,
) =>
  Effect.map(Effect.abortSignal, (signal) =>
    Context.merge(
      Context.merge(services ?? Context.empty(), api ?? Context.empty()),
      agents ?? Context.make(CodeModeAgents.Service, CodeModeAgents.unavailable),
    ).pipe(Context.add(CodeModeExecution.Service, { ...context, signal }), Context.add(Permission.Service, permission)),
  )

// Invariant model-facing guidance; the changing tool catalog is delivered through Instructions. With `full_codemode`,
// the runtime also has Bun's file APIs.
const description = (full: boolean) =>
  [
    full
      ? "Run JavaScript in a confined Code Mode runtime to work with files and data, script tool calls and HTTP requests, and compose their results."
      : "Run JavaScript in a confined Code Mode runtime to script tool calls and HTTP requests and compose their results.",
    "Write plain JavaScript and send it exactly as written: no code fence, and no JSON or other wrapper around it.",
    "Each call is a fresh program; nothing carries over from earlier calls.",
    full
      ? "`fetch` is available for HTTP requests, and Bun's file APIs (`Bun.file`, `Bun.write`, `Bun.Glob`) for files, in place of Node's `fs`. Imports and timers are unavailable: there is no `setTimeout` or sleep. All other external access goes through `tools`."
      : "`fetch` is available for HTTP requests. Imports, direct filesystem access, and timers are unavailable: there is no `setTimeout` or sleep. All other external access goes through `tools`.",
    "Inside `execute`, the only callable tools are those explicitly listed in the Code Mode catalog instructions or returned by the `search` function. Ignore tools shown outside the Code Mode catalog. They are not available in the Code Mode runtime.",
    'Call tools through `tools` using only exact paths and signatures from the catalog. Do not infer or normalize tool names; preserve bracket notation such as `tools.<namespace>["tool-name"](input)`.',
    "Prefer an explicit `return`; if omitted, the final top-level expression becomes the result.",
    "Await every call whose completion matters; pending calls are interrupted when execution ends. Run independent calls concurrently with `Promise.allSettled`.",
    ...(full
      ? [
          "Scripts still running after their timeout move to the background and keep running. Background scripts return a job ID immediately, and you will be notified when they complete; do not poll for them.",
        ]
      : []),
  ].join("\n")

const slimDescription = (full: boolean) =>
  [
    "Run a JavaScript program that calls tools, works with files and data, and makes HTTP requests. Send plain JavaScript, with no code fence.",
    full
      ? "It has `tools`, `fetch`, `path`, and `Bun.file`, `Bun.write` and `Bun.Glob`, but no imports, `fs` or timers."
      : "It has `tools` and `fetch`, but no imports, file access or timers.",
    "Each program starts fresh. `return` what you need to see, and await every call: pending ones stop when the program ends.",
    ...(full
      ? ["One that passes its timeout keeps running in the background, and you are told when it ends: do not poll."]
      : []),
  ].join(" ")

// Mirrors the shell tool's `timeout` and `background`; only with `full_codemode`, where every script runs as a job.
export const FullInput = Schema.Struct({
  ...CodeMode.Input.fields,
  timeout: Schema.optionalKey(PositiveInt).annotate({
    description: `Optional time in milliseconds to wait for the script before moving it to the background (default ${2 * 60 * 1_000}). The script keeps running in the background after that; it is never stopped. With \`background: true\` the call returns immediately instead.`,
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run the script in the background and return immediately with its job ID (useful for long-running work). You will be notified when it completes. DO NOT poll for completion.",
  }),
})

const SlimFullInput = Schema.Struct({
  ...CodeMode.Input.fields,
  timeout: Schema.optionalKey(PositiveInt).annotate({
    description: "Milliseconds before the program moves to the background (default 120000)",
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({ description: "Start it in the background at once" }),
})

export const create = (
  inventory: Inventory,
  executeTool: (name: string, tool: Info, input: unknown, context: ToolContext) => Effect.Effect<Result, Error>,
  permission: Permission.Interface,
  /** With `full_codemode`, the session's services, which turn on the experimental `path` and `Bun` globals. */
  services?: Context.Context<Services>,
  /** What `opencode://` fetch sends requests through. Without it, `opencode://` fails as unavailable. */
  api?: Context.Context<Api>,
  /** With `codemode_agents`, what runs agent() and llm(). Without it, programs don't get them. */
  agents?: Context.Context<Agents>,
) => {
  return {
    name: "execute",
    description: Slim.enabled() ? slimDescription(services !== undefined) : description(services !== undefined),
    input: services ? Slim.pick(SlimFullInput, FullInput) : CodeMode.Input,
    freeform: { type: "text", field: "code" },
    output: ExecuteOutput,
    execute: ({ code }, context) =>
      Effect.gen(function* () {
        const callIndex = yield* Ref.make(0)
        const files = yield* Ref.make<Array<CollectedFiles>>([])
        const long: Array<LongOutput> = []
        const slow: Array<number> = []
        // Changed only under the lock; each publish and the result take a copy.
        const calls: Array<ExecuteCall> = []
        const lock = Semaphore.makeUnsafe(1)
        // Each update replaces the last, so send at most one per 100 ms; a trailing one carries the latest rows.
        // A success drops a pending one when the scope closes, since the result carries the final rows.
        const scope = yield* Effect.scope
        const publishedAt = yield* Ref.make(Number.NEGATIVE_INFINITY)
        const trailing = yield* Ref.make(false)
        const publish = Effect.gen(function* () {
          yield* Ref.set(trailing, false)
          yield* Ref.set(publishedAt, yield* Clock.currentTimeMillis)
          const changed = diffs.files()
          yield* context.progress({
            toolCalls: calls.slice(),
            ...(changed.length > 0 ? { files: changed } : {}),
          })
        })
        const record = (update: (items: Array<ExecuteCall>) => void) =>
          lock.withPermit(
            Effect.gen(function* () {
              update(calls)
              if (yield* Ref.get(trailing)) return
              const wait = (yield* Ref.get(publishedAt)) + 100 - (yield* Clock.currentTimeMillis)
              if (wait <= 0) return yield* publish
              yield* Ref.set(trailing, true)
              yield* Effect.sleep(wait).pipe(Effect.andThen(lock.withPermit(publish)), Effect.forkIn(scope))
            }),
          )
        // The files the program changes, shown under the call as it runs and when it ends in the foreground. A failed
        // or stopped one keeps them too, since they really changed.
        const diffs = CodeModeDiffs.make(record(() => {}))
        const written = CodeMode.keepBackslashes(code, TEXT_PARAMETERS)
        const result = yield* runtime(inventory)
          .execute(written.code, undefined, {
            extensions: runExtensions(services !== undefined, agents !== undefined),
          })
          .pipe(
            Effect.provideService(Run, {
              executeTool: (name, tool, input) =>
                Effect.gen(function* () {
                  const index = yield* Ref.getAndUpdate(callIndex, (index) => index + 1)
                  // Its own ID, so plugin hooks and traces can tell the program's calls apart. It has no row, so
                  // until the program ends its permission requests show on this call's.
                  const id = CallID.make(`call_${Identifier.ascending()}`)
                  yield* permission.nested(id, context.id).pipe(Scope.provide(scope))
                  // The program sees the same failure text the model gets for a direct call.
                  const call = executeTool(name, tool, input, {
                    ...context,
                    id,
                    codemode: true,
                    // Progress replaces the execute call's own, so an inner tool's updates would hide the call rows.
                    progress: () => Effect.void,
                    // A stop is the execute call's to handle: a nested call never fails it with its own error.
                    cancel: undefined,
                  }).pipe(
                    Effect.provideService(Parent, context.id),
                    Effect.mapError((error) => new ToolFailure({ message: toSessionError(error).message, error })),
                  )
                  // The name the program called, so a namespaced tool that happens to be named edit or write records nothing.
                  const executed = yield* CodeModeDiffs.around(diffs, name, input, call)
                  const content = resultContent(executed)
                  const outputFileParts = outputFiles(content)
                  if (outputFileParts.length > 0)
                    yield* Ref.update(files, (items) => [...items, { index, files: outputFileParts }])
                  const value = resultValue(executed)
                  const cut = longOutput(value, executed)
                  if (cut) long.push(cut)
                  const seconds = commandSeconds(value)
                  if (seconds >= SLOW_COMMAND) slow.push(seconds)
                  return value
                }),
              hooks: progressHooks(record),
            }),
            // A failed or interrupted call keeps its last progress, so send pending rows before it settles.
            Effect.onError(() =>
              lock.withPermit(Ref.get(trailing).pipe(Effect.flatMap((pending) => (pending ? publish : Effect.void)))),
            ),
            // Readers outlive the fetch call that returned them, up to the end of this program's scope.
            Effect.provide(yield* executionServices(context, permission, services, api, agents)),
            Effect.provideService(CodeModeDiffs.Service, diffs),
          )
        const toolCalls = calls.slice()
        const collected = (yield* Ref.get(files))
          .toSorted((left, right) => left.index - right.index)
          .flatMap((item) => item.files)
        const output = [
          formatResult(cutLongOutputs(result, long), written.warning),
          ...slow.map((seconds) => `[a command ran for ${Math.round(seconds)} seconds]`),
        ].join("\n\n")
        const value: typeof ExecuteOutput.Type = {
          output,
          toolCalls,
          files: collected,
          ...(result.ok ? {} : { error: true }),
        }
        const content: Array<Content> = [
          { type: "text", text: value.output },
          ...value.files.map((file) => ({
            type: "file" as const,
            uri: `data:${file.mime};base64,${file.data}`,
            mime: file.mime,
            ...(file.name === undefined ? {} : { name: file.name }),
          })),
        ]
        const changed = diffs.files()
        const metadata: Metadata = {
          toolCalls: value.toolCalls,
          ...(value.error ? { error: true } : {}),
          ...(changed.length > 0 ? { files: changed } : {}),
        }
        return {
          output: value,
          content,
          metadata,
        }
      }).pipe(Effect.scoped),
  } satisfies Info
}

// Rows appear in start order; the same call object arrives at both hooks, so a call finds its row again.
function progressHooks(record: (update: (items: Array<ExecuteCall>) => void) => Effect.Effect<unknown>) {
  const rows = new WeakMap<object, number>()
  const start = (call: object, entry: ExecuteCall) =>
    record((items) => {
      rows.set(call, items.length)
      items.push(entry)
    })
  const settle = (call: object, result: CodeMode.CallResult) => {
    const index = rows.get(call)
    if (index === undefined) return Effect.void
    return record((items) => {
      items[index] = { ...items[index], status: result.status === "success" ? "completed" : "error" }
    })
  }
  return {
    "tool.before": (call) => {
      const shown = displayInput(call.input)
      return start(call, { tool: call.name, status: "running", ...(shown ? { input: shown } : {}) })
    },
    "tool.after": settle,
    // Only listed extension functions get a row; anything else stays out of the TUI.
    "extension.before": (call) => {
      switch (call.name) {
        case "fetch":
          return start(call, { tool: call.name, status: "running", input: CodeModeFetch.display(call.args) })
        case "agent":
        case "llm":
          return start(call, {
            tool: call.name,
            status: "running",
            input: CodeModeAgents.display(call.name, call.args),
          })
        default:
          if (call.extension === "bun")
            return start(call, { status: "running", ...CodeModeBun.display(call.name, call.args) })
          return Effect.void
      }
    },
    "extension.after": settle,
  } satisfies CodeMode.Hooks
}

type LongOutput = { readonly whole: string; readonly shown: string }

// A program gets all of a long file or command output, so that it can change and save it. The model is shown the cut one.
const longOutput = (value: unknown, executed: Result): LongOutput | undefined => {
  if (typeof value !== "object" || value === null) return
  if ("content" in value && typeof value.content === "string" && typeof executed.metadata?.shown === "string")
    return { whole: value.content.trim(), shown: executed.metadata.shown }
  if (executed.metadata?.truncated !== true) return
  if (!("output" in value) || typeof value.output !== "string") return
  const shown = resultContent(executed)[0]
  const whole = value.output.trim()
  return shown?.type === "text" ? { whole, shown: shown.text } : undefined
}

// Cuts such an output wherever a program returns or logs it unchanged, on its own or inside a larger result.
const cutLongOutputs = (result: CodeMode.Result, long: ReadonlyArray<LongOutput>): CodeMode.Result => {
  if (long.length === 0) return result
  const text = (value: string) => long.reduce((all, { whole, shown }) => all.replaceAll(whole, () => shown), value)
  const data = (value: CodeMode.DataValue): CodeMode.DataValue => {
    if (typeof value === "string") return text(value)
    if (Array.isArray(value)) return value.map(data)
    if (typeof value !== "object" || value === null) return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, data(item)]))
  }
  return {
    ...result,
    ...(result.ok ? { value: data(result.value) } : {}),
    ...(result.logs ? { logs: result.logs.map(text) } : {}),
  }
}

const isPinned = (registration: Info) => {
  const codemode = registration.options?.codemode
  const pinned = typeof codemode === "object" && codemode !== null ? codemode.pinned : undefined
  return (pinned ?? registration.options?.pinned) === true
}

// The part of these results that programs use. `search` gives the whole of it.
const SLIM_OUTPUT: Readonly<Record<string, string>> = {
  read: '{ type: "text"; content: string; next?: number } | { type: "directory"; entries: Array<string>; next?: number } | { type: "media" }',
  shell: "{ exitCode: number | null; output: string; outputPath?: string; shellID?: string }",
  websearch: "Array<{ url: string; title?: string; content?: string }>",
}

const slimSignature = (path: string, tool: Tool.Tool<Run>) => {
  const signature = compactSignature(path, tool)
  const output = SLIM_OUTPUT[path]
  const start = signature.indexOf("): Promise<")
  if (output === undefined || start === -1) return signature
  // A plugin may have replaced the tool by one with another result.
  const full = signature.slice(start)
  if (![...output.matchAll(/\w+\??:/g)].every(([field]) => full.includes(field))) return signature
  return `${signature.slice(0, start)}): Promise<${output}>`
}

export const catalog = (inventory: Inventory) => {
  const pinned = new Set(Array.from(inventory.tools.values()).filter(isPinned).map(qualifiedName))
  const compact = new Map(
    Slim.enabled()
      ? Array.from(inventory.tools, ([name, registration]) => [
          qualifiedName(registration),
          () => slimSignature(qualifiedName(registration), inventoryTool(inventory, name, registration)),
        ])
      : [],
  )
  const root: CatalogNode = { children: new Map() }
  for (const namespace of inventory.namespaces?.values() ?? []) getNode(root, namespace.name).namespace = namespace
  for (const tool of runtime(inventory).catalog)
    getNode(root, tool.path).tool = {
      type: "tool",
      name: tool.path.split(".").at(-1) ?? tool.path,
      description: tool.description,
      // Rendered only for the tools the catalog shows.
      get signature() {
        return compact.get(tool.path)?.() ?? tool.signature
      },
      pinned: pinned.has(tool.path),
    }
  return {
    tools: renderCatalog(root),
  } satisfies CodeModeCatalog.Inventory
}

type CatalogNode = Node<CodeModeCatalog.Tool>

function renderCatalog(root: CatalogNode): ReadonlyArray<CodeModeCatalog.Tool | CodeModeCatalog.Namespace> {
  return Array.from(root.children)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .flatMap(([name, node]) => {
      const tools = renderCatalog(node)
      const namespace =
        node.namespace === undefined && tools.length === 0
          ? undefined
          : {
              type: "namespace" as const,
              name,
              ...(node.namespace?.description === undefined ? {} : { description: node.namespace.description }),
              tools,
            }
      if (node.tool === undefined) return namespace === undefined ? [] : [namespace]
      if (namespace === undefined) return [node.tool]
      return [node.tool, namespace]
    })
}

// Inventories are immutable snapshots, so tool definitions, schemas, and the search index are built
// once per inventory and shared by its catalog and every execution.
const runtimes = new WeakMap<
  Inventory,
  CodeMode.Runtime<Run | CodeModeExecution.Service | Permission.Service | CodeModeAgents.Service>
>()

function runtime(inventory: Inventory) {
  const cached = runtimes.get(inventory)
  if (cached) return cached
  const created = CodeMode.make({ tools: inventoryTools(inventory), extensions, hooks: runHooks })
  runtimes.set(inventory, created)
  return created
}

// A shell command and the text of a file keep the backslashes they were written with.
const TEXT_PARAMETERS = { shell: ["command"], write: ["content"], edit: ["oldString", "newString"] }

/**
 * Runs one program over `inventory` with no model step, binding `bindings` as outer globals.
 */
export const check = (
  inventory: Inventory,
  input: {
    readonly code: string
    readonly bindings: Readonly<Record<string, CodeMode.DataValue>>
    readonly limits: CodeMode.ExecutionLimits
    readonly context: ToolContext
    readonly permission: Permission.Interface
    readonly services?: Context.Context<Services>
  },
  executeTool: (name: string, tool: Info, input: unknown) => Effect.Effect<Result, Error>,
) =>
  CodeMode.make({
    tools: inventoryTools(inventory),
    extensions,
    hooks: runHooks,
    limits: input.limits,
  })
    .execute(CodeMode.keepBackslashes(input.code, TEXT_PARAMETERS).code, input.bindings, {
      extensions: runExtensions(input.services !== undefined, false),
    })
    .pipe(
      Effect.provideService(Run, {
        executeTool: (name, tool, input) => executeTool(name, tool, input).pipe(Effect.map(resultValue)),
        hooks: {},
      }),
      (program) =>
        Effect.flatMap(executionServices(input.context, input.permission, input.services), (services) =>
          Effect.provide(program, services),
        ),
      Effect.scoped,
    )

function inventoryTools(inventory: Inventory) {
  // A path may carry namespace metadata, a callable tool, child tools, or all three.
  const root: ToolNode = { children: new Map() }
  for (const namespace of inventory.namespaces?.values() ?? []) getNode(root, namespace.name).namespace = namespace
  for (const [name, registration] of inventory.tools)
    getNode(root, qualifiedName(registration)).tool = inventoryTool(inventory, name, registration)
  return renderTools(root)
}

function inventoryTool(inventory: Inventory, name: string, registration: Info) {
  const codemode = registration.options?.codemode
  // Without Code Mode overrides, the Code Mode definition is the direct one.
  const child =
    (typeof codemode === "object" && codemode !== null ? undefined : inventory.definitions?.get(name)) ??
    definition(registration, true)
  return Tool.make({
    description: child.description,
    input: child.inputSchema,
    freeform: registration.freeform !== undefined,
    // JSON Schema, which Code Mode renders but does not check: Core has validated the result of the tool that ran,
    // and a plugin may have renamed the call to a tool with another output.
    output: child.outputSchema ?? { type: ["string", "null"] },
    execute: (input) => Run.use((run) => run.executeTool(name, registration, input)),
  })
}

function resultContent(executed: Result) {
  return typeof executed.content === "string"
    ? [{ type: "text" as const, text: executed.content }]
    : (executed.content ?? [])
}

function resultValue(executed: Result) {
  if (executed.output !== undefined) return executed.output
  const text = resultContent(executed)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
  return text === "" ? null : text
}

const runHooks = {
  "tool.before": (call) => Run.use((run) => run.hooks["tool.before"]?.(call) ?? Effect.void),
  "tool.after": (call, result) => Run.use((run) => run.hooks["tool.after"]?.(call, result) ?? Effect.void),
  "extension.before": (call) => Run.use((run) => run.hooks["extension.before"]?.(call) ?? Effect.void),
  "extension.after": (call, result) => Run.use((run) => run.hooks["extension.after"]?.(call, result) ?? Effect.void),
} satisfies CodeMode.Hooks<Run>

function getNode<T>(root: Node<T>, path: string) {
  return path.split(".").reduce((parent, name) => {
    const child: Node<T> = parent.children.get(name) ?? { children: new Map() }
    parent.children.set(name, child)
    return child
  }, root)
}

function renderTools(root: ToolNode) {
  const callables = new Map<string, Tool.Tool<Run>>()
  const tools = renderChildren(root, [], callables)
  for (const [path, tool] of callables) tools[path] = tool
  return tools
}

function renderChildren(node: ToolNode, path: ReadonlyArray<string>, callables: Map<string, Tool.Tool<Run>>): Tools {
  return Object.fromEntries(
    Array.from(node.children).flatMap(([name, child]) => {
      const next = [...path, name]
      // A record cannot hold both a top-level tool and namespace under the same key.
      if (path.length === 0 && child.tool !== undefined && (child.namespace !== undefined || child.children.size > 0)) {
        const tools: Tools = {}
        flattenTools(child, next, tools)
        return Object.entries(tools)
      }
      return [[name, renderEntry(child, next, callables)]]
    }),
  )
}

function renderEntry(
  node: ToolNode,
  path: ReadonlyArray<string>,
  callables: Map<string, Tool.Tool<Run>>,
): Tools[string] {
  const tools = renderChildren(node, path, callables)
  // CodeMode merges this dotted tool path with the nested namespace entry.
  if (node.tool !== undefined && (node.namespace !== undefined || node.children.size > 0))
    callables.set(path.join("."), node.tool)
  if (node.namespace !== undefined)
    return Namespace.make({
      description: node.namespace.description,
      tools,
    })
  if (node.tool === undefined) return tools
  if (node.children.size === 0) return node.tool
  return tools
}

function flattenTools(node: ToolNode, path: ReadonlyArray<string>, tools: Tools) {
  if (node.tool !== undefined) tools[path.join(".")] = node.tool
  for (const [name, child] of node.children) flattenTools(child, [...path, name], tools)
}

/** An inventory tool and its registry ID, by registry ID or by the path a program calls it at (`opencode.session.search`). */
export const find = (inventory: Inventory, name: string) => {
  const registration = inventory.tools.get(name)
  if (registration) return { id: name, registration }
  const entry = Array.from(inventory.tools).find(([, item]) => qualifiedName(item) === name)
  return entry && { id: entry[0], registration: entry[1] }
}

export function qualifiedName(registration: Info) {
  const normalized = normalizedName(registration)
  if (registration.options?.namespace === undefined) return normalized
  return `${registration.options.namespace}.${normalized}`
}

// Tool inputs arrive as parsed JSON, so the JSON value cast is a boundary fact.
function displayInput(input: unknown): Record<string, typeof Schema.Json.Type> | undefined {
  if (input === null || input === undefined) return
  if (typeof input !== "object" || Array.isArray(input)) return { input: input as typeof Schema.Json.Type }
  if (Object.keys(input).length === 0) return
  return input as Record<string, typeof Schema.Json.Type>
}

// Programs seldom return how long a command took. Without that a model can't tell that a check hung until its own time
// limit, and runs it again unchanged.
const SLOW_COMMAND = 60

const commandSeconds = (value: unknown) =>
  typeof value === "object" && value !== null && "wallTimeSeconds" in value && typeof value.wallTimeSeconds === "number"
    ? value.wallTimeSeconds
    : 0

function formatResult(result: CodeMode.Result, warning?: string) {
  const output = result.ok
    ? formatValue(result.value)
    : [result.error.message, ...(result.error.suggestions ?? []).filter((hint) => !result.error.message.includes(hint))]
        .join("\n")
        .trim()
  const items = [
    ...((result.ok && result.warnings) || []).map((item) => `- [${item.kind}] ${item.message}`),
    ...(warning === undefined ? [] : [`- ${warning}`]),
  ]
  const warnings = items.length > 0 ? `Warnings:\n${items.join("\n")}` : undefined
  const logs = result.logs && result.logs.length > 0 ? `Logs:\n${result.logs.join("\n")}` : undefined
  // A program that only logs returns undefined (sent as null); a "null" line before its logs says nothing.
  const value = result.ok && result.value === null && (warnings || logs) ? undefined : output
  return [value, warnings, logs].filter((part) => part !== undefined && part !== "").join("\n\n")
}

// A program that reads several files or runs several commands returns their text in an object or array. As JSON, every
// line break and quote in it costs an escape, so slim mode writes such text out under its path instead.
function formatSections(value: CodeMode.DataValue, path = ""): string {
  if (typeof value === "string" && value.includes("\n")) return path === "" ? value : `${path}:\n${value}`
  if (typeof value !== "object" || value === null || !hasLines(value))
    return `${path === "" ? "" : `${path}: `}${typeof value === "string" ? value : JSON.stringify(value)}`
  return Object.entries(value)
    .map(([key, item]) =>
      formatSections(item, Array.isArray(value) ? `${path}[${key}]` : path === "" ? key : `${path}.${key}`),
    )
    .join("\n")
}

const hasLines = (value: CodeMode.DataValue): boolean => {
  if (typeof value === "string") return value.includes("\n")
  return typeof value === "object" && value !== null && Object.values(value).some(hasLines)
}

// Compact JSON: indentation adds tokens on every later step without helping the model. Clients pretty-print it.
function formatValue(value: CodeMode.DataValue) {
  if (typeof value === "string") return value
  if (Slim.enabled() && hasLines(value)) return formatSections(value)
  return JSON.stringify(value) ?? String(value)
}

function outputFiles(content: ReadonlyArray<Content>): Array<typeof ExecuteFile.Type> {
  return content.flatMap((part) => {
    if (part.type !== "file") return []
    const prefix = `data:${part.mime};base64,`
    if (!part.uri.startsWith(prefix)) return []
    return [
      {
        data: part.uri.slice(prefix.length),
        mime: part.mime,
        ...(part.name === undefined ? {} : { name: part.name }),
      },
    ]
  })
}
