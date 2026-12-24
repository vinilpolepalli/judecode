import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import path from "path"
import { LanguageModel, Message } from "@opencode/ai/effect"
import type { LLMClientService, LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { FlagResolve } from "@opencode/core/flag/resolve"
import { Form } from "@opencode/core/form"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Plugin } from "@opencode/core/plugin"
import { IdentityPlugin } from "@opencode/core/plugin/identity"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { Skill } from "@opencode/core/skill"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Slim } from "@opencode/core/slim"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { Money } from "@opencode/schema/money"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { withEnv } from "./fixture/env"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { readInitial, readUpdate } from "./lib/instructions"
import { registerToolPlugin, toolDefinitions, toolNodeReplacements } from "./lib/tool"

const before = process.env.JUDE_SLIM
beforeAll(() => {
  process.env.JUDE_SLIM = "on"
})
afterAll(() => {
  process.env.JUDE_SLIM = before
})

const it = testEffect(Layer.empty)

test("JUDE_SLIM turns slim mode off, and it is on by default", () => {
  const read = (value: string | undefined) => {
    if (value === undefined) delete process.env.JUDE_SLIM
    else process.env.JUDE_SLIM = value
    return Slim.enabled()
  }
  expect([undefined, "", "on", "1"].map(read)).toEqual([true, true, true, true])
  expect(["off", "OFF", "0", "false"].map(read)).toEqual([false, false, false, false])
  process.env.JUDE_SLIM = "on"
})

test("turns programs on in release builds, unless the user turned them off", () => {
  const resolve = (overrides?: string) =>
    FlagResolve.resolve({ entries: [], channel: "latest", overrides }).full_codemode.enabled
  expect(resolve()).toBe(true)
  expect(resolve("-full_codemode")).toBe(false)
  process.env.JUDE_SLIM = "off"
  expect(resolve()).toBe(false)
  process.env.JUDE_SLIM = "on"
})

test("only the variant without thinking first is told how to work without it", () => {
  const text = (variant?: string) =>
    IdentityPlugin.identity({
      name: "Claude Sonnet 5.5",
      ref: Model.Ref.make({
        providerID: Provider.ID.make("anthropic"),
        id: Model.ID.make("claude-sonnet-5-5"),
        ...(variant ? { variant: Model.VariantID.make(variant) } : {}),
      }),
    })
  const name = "Your model: Claude Sonnet 5.5, `anthropic/claude-sonnet-5-5`"
  expect([text(), text("medium")]).toEqual([name, name])
  expect(text("direct")).toStartWith(`${name}\n\nBetween tool calls`)
  expect(text("direct")).toContain("Write a long file with a direct call")
  expect(text("direct")).toContain("Keep checks short.")
  expect(text("direct")).toContain("with key and pointer events alone")
})

describe("catalog", () => {
  const tool = (name: string, description: string, pinned = false): CodeModeCatalog.Tool => ({
    type: "tool",
    name,
    description,
    signature: `tools.${name}({ q: string }): Promise<string>`,
    pinned,
  })

  test("lists tools on one line each and leaves the harness's rare ones to search", () => {
    const text = CodeModeInstructions.render(
      CodeModeCatalog.summarize({
        tools: [
          tool("shell", "Run a command.\nMore about it.", true),
          {
            type: "namespace",
            name: "machine",
            description: "Other computers.",
            tools: [tool("machine.copy", "Copy")],
          },
          {
            type: "namespace",
            name: "github",
            description: "GitHub.",
            tools: [tool("github.issues", "List issues. By repository.")],
          },
        ],
      }),
    )
    expect(text.split("\n").slice(-4)).toEqual([
      "- github (1 tool) // GitHub.",
      "- tools.github.issues({ q: string }): Promise<string> // List issues.",
      "- machine (1 tool, none shown) // Other computers.",
      "- tools.shell({ q: string }): Promise<string> // Run a command. More about it.",
    ])
    expect(text).toContain("search(")
  })

  test("does not mention search when every tool is listed", () => {
    expect(
      CodeModeInstructions.render(CodeModeCatalog.summarize({ tools: [tool("shell", "Run", true)] })),
    ).not.toContain("search(")
  })
})

describe("skills", () => {
  const skill = (id: string, description: string) =>
    Skill.Info.make({
      id: Skill.ID.make(id),
      name: Skill.Name.make(id),
      description,
      path: AbsolutePath.make(path.resolve("/skills", id, "SKILL.md")),
      content: "Guidance",
    })
  const layer = (list: () => Skill.Info[]) =>
    AppNodeBuilder.build(SkillInstructions.node, [
      Skill.node.replace(Layer.mock(Skill.Service, { list: () => Effect.succeed(list()) })),
    ])

  it.effect("names every skill, however many there are, in a bounded list", () => {
    let skills = Array.from({ length: 60 }, (_, index) =>
      skill(`skill-${index}`, `Use for ${"a long case ".repeat(40)}`),
    )
    return Effect.gen(function* () {
      const service = yield* SkillInstructions.Service
      const load = service.load(PermissionPolicy.empty)
      const initial = yield* load.pipe(Effect.flatMap(readInitial))
      for (const item of skills) expect(initial.text).toContain(`\n- ${item.id}: Use for a long case`)
      expect(initial.text.length).toBeLessThan(6_000)

      skills = [...skills, skill("extra", "Extra help")]
      expect(yield* load.pipe(Effect.flatMap((list) => readUpdate(list, initial)))).toMatchObject({
        text: "New skills are available:\n- extra: Extra help",
      })
    }).pipe(Effect.provide(layer(() => skills)))
  })
})

describe("effort", () => {
  const here = location({ directory: AbsolutePath.make("test") })
  const catalog = AppNodeBuilder.build(LayerNode.group([Provider.node, Model.node, SessionRunnerModel.node]), [
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(here))),
  ])
  const providerID = Provider.ID.make("anthropic")
  const variant = (id: string) => Model.VariantID.make(id)

  // The variant a session's requests are sent with, for a model that offers `variants`.
  const sent = (id: string, chosen?: string, variants = ["low", "medium", "high"]) =>
    Effect.gen(function* () {
      const providers = yield* Provider.Service
      const models = yield* Model.Service
      const runner = yield* SessionRunnerModel.Service
      yield* providers.transform((editor) => {
        editor.update(providerID, () => {})
        editor.models.update(providerID, Model.ID.make(id), (model) => {
          model.variants = variants.map((item) => ({ id: variant(item) }))
        })
      })
      const session = Session.Info.make({
        id: Session.ID.make("ses_slim_effort"),
        projectID: Project.ID.global,
        title: "test",
        model: { id: Model.ID.make(id), providerID, ...(chosen === undefined ? {} : { variant: variant(chosen) }) },
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: here,
      })
      return (yield* runner.select(session, models.available)).variant
    }).pipe(Effect.provide(catalog))

  it.effect("is each model's own unless JUDE_EFFORT names one", () =>
    withEnv({ JUDE_EFFORT: undefined }, () =>
      Effect.gen(function* () {
        expect(yield* sent("claude-sonnet-5-5")).toBeUndefined()
        expect(yield* sent("claude-sonnet-5-5", "default")).toBe(variant("default"))
        process.env.JUDE_EFFORT = "default"
        expect(yield* sent("claude-sonnet-5-5")).toBeUndefined()
      }),
    ),
  )

  it.effect("goes to Sonnet 5.5 alone, and gives way to a chosen one", () =>
    withEnv({ JUDE_EFFORT: "medium" }, () =>
      Effect.gen(function* () {
        for (const id of ["claude-sonnet-5-5", "global.anthropic.claude-sonnet-5-5", "anthropic/claude-sonnet-5.5"]) {
          expect(yield* sent(id)).toBe(variant("medium"))
          expect(yield* sent(id, "default")).toBe(variant("medium"))
          expect(yield* sent(id, "high")).toBe(variant("high"))
        }
        for (const id of ["claude-haiku-5-5", "claude-sonnet-4-5", "claude-sonnet-5", "claude-opus-5-5", "gpt-6-sol"])
          expect(yield* sent(id)).toBeUndefined()
        expect(yield* sent("claude-sonnet-5-5", undefined, ["high"])).toBeUndefined()
        process.env.JUDE_SLIM = "off"
        expect(yield* sent("claude-sonnet-5-5")).toBeUndefined()
        process.env.JUDE_SLIM = "on"
      }),
    ),
  )

  it.effect("is what a switch away from the default is recorded as leaving", () =>
    withEnv({ JUDE_EFFORT: "medium" }, () =>
      Effect.sync(() => {
        const ref = (id: string, chosen: string) =>
          Model.Ref.make({ id: Model.ID.make(id), providerID, variant: variant(chosen) })
        const switched = (id: string) =>
          toLLMMessages(
            [
              SessionMessage.ModelSelected.make({
                id: SessionMessage.ID.make("msg_slim_effort"),
                type: "model-switched",
                model: ref(id, "high"),
                previous: ref(id, "default"),
                time: { created: DateTime.makeUnsafe(0) },
              }),
            ],
            ref(id, "high"),
          )
        expect(switched("claude-sonnet-5-5")).toEqual([Message.effort({ effort: "high", previous: "medium" })])
        expect(switched("claude-haiku-5-5")).toEqual([Message.effort({ effort: "high" })])
      }),
    ),
  )
})

describe("a run nobody watches", () => {
  // Built inside each test: the tool is registered, or not, when the layer is.
  const read = Effect.gen(function* () {
    const builtins = yield* InstructionBuiltIns.Service
    const tools = yield* Tool.Service
    yield* registerToolPlugin(QuestionTool.Plugin)
    return {
      text: (yield* readInitial(yield* builtins.load())).text,
      question: (yield* toolDefinitions(tools)).some((tool) => tool.name === QuestionTool.name),
    }
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([InstructionBuiltIns.node, Tool.node, Permission.node, Form.node]), [
        ...toolNodeReplacements(),
        Form.node.replace(Layer.mock(Form.Service, {})),
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("test") }))),
        ),
      ]),
    ),
  )

  it.live("has no question tool, and says why", () =>
    withEnv({ JUDE_UNATTENDED: "1" }, () =>
      Effect.gen(function* () {
        const run = yield* read
        expect(run.question).toBe(false)
        expect(run.text).toContain("Nobody can answer questions during this run")
        process.env.JUDE_SLIM = "off"
        expect((yield* read).question).toBe(true)
        process.env.JUDE_SLIM = "on"
      }),
    ),
  )

  it.live("is not what a session with a person is", () =>
    withEnv({ JUDE_UNATTENDED: undefined }, () =>
      Effect.gen(function* () {
        const run = yield* read
        expect(run.question).toBe(true)
        expect(run.text).not.toContain("Nobody can answer")
      }),
    ),
  )
})

const modelLayer = Layer.succeed(
  SessionRunnerModel.Service,
  SessionRunnerModel.Service.of({
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: (_session, _available, request) =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          LanguageModel.make({ id: request.agent, provider: "test", route: OpenAIChat.route }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

const harness = Effect.fnUntraced(function* () {
  const scope = yield* Effect.scope
  const global = yield* Layer.buildWithScope(tempGlobalLayer, scope)
  const llmContext = yield* Layer.buildWithScope(
    TestLLM.testLayer({ fallback: TestLLM.text("fallback", "fallback") }),
    scope,
  )
  const context = yield* Layer.buildWithScope(
    AppNodeBuilder.build(
      LayerNode.group([Database.node, Bus.node, Session.node, SessionExecution.node, LocationServiceMap.node]),
      [
        Database.node.replace(Database.configured({ path: ":memory:" })),
        Global.node.replace(Layer.succeedContext(global)),
        offlineModels,
        PluginSupervisor.node.replace(makeLocationNode({ name: "test/slim-plugins", layer: Layer.empty, deps: [] })),
        LayerNodePlatform.llmClient.replace(Layer.succeedContext(llmContext as Context.Context<LLMClientService>)),
        SessionRunnerModel.node.replace(modelLayer),
      ],
    ),
    scope,
  )
  const locations = Context.get(context, LocationServiceMap.Service)
  const sessions = Context.get(context, Session.Service)
  const llm = Context.get(llmContext, TestLLM.Test)
  const open = Effect.fnUntraced(function* () {
    const dir = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        }),
      ),
    ).pipe(Effect.provide(locations.get(location)))
    yield* Tool.Service.use((tools) =>
      tools.transform((editor) =>
        editor.add({
          name: "echo",
          description: "Echo text",
          input: Schema.Struct({ text: Schema.String.annotate({ description: "Text to repeat" }) }),
          output: Schema.String,
          options: { codemode: { pinned: true } },
          execute: (input) => Effect.succeed({ output: input.text }),
        }),
      ),
    ).pipe(Effect.provide(locations.get(location)))
    return yield* sessions.create({
      location,
      title: "Slim",
      model: Model.Ref.make({ id: Model.ID.make("build"), providerID: Provider.ID.make("test") }),
    })
  })
  const prompt = (session: Session.Info, text: string) =>
    sessions.prompt({ sessionID: session.id, text }).pipe(Effect.andThen(sessions.wait(session.id)))
  const answers = (session: Session.Info) =>
    sessions
      .context(session.id)
      .pipe(
        Effect.map((messages) =>
          messages.flatMap((message) =>
            message.type === "assistant"
              ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
              : [],
          ),
        ),
      )
  return { llm, open, prompt, answers }
})

const serve = (llm: TestLLM.TestInterface, responses: ReadonlyArray<TestLLM.Response>) => {
  const queue = [...responses]
  return llm.serve(() => queue.shift() ?? TestLLM.text("unexpected request", "unexpected"))
}
const program = (id: string, code: string) => TestLLM.toolCall(id, "execute", { code })

it.live("writes text from several calls out as text, not as escaped JSON", () =>
  Effect.gen(function* () {
    const h = yield* harness()
    const session = yield* h.open()
    yield* serve(h.llm, [
      program(
        "call-1",
        `const read = await Promise.all(["a\\n'b'", "c"].map((text) => tools.echo({ text }))); return { read, ok: true }`,
      ),
      program("call-2", `return { ok: true, names: ["a", "b"] }`),
      TestLLM.text("Closing", "closing"),
    ])
    yield* h.prompt(session, "Check it")
    const requests = yield* h.llm.requests()
    const result = (request: LLMRequest | undefined) => {
      const part = request?.messages.at(-1)?.content[0]
      return part?.type === "tool-result" ? part.result.value : undefined
    }
    expect(result(requests[1])).toBe("read[0]:\na\n'b'\nread[1]: c\nok: true")
    expect(result(requests[2])).toBe('{"ok":true,"names":["a","b"]}')
  }),
)

it.live("two projects share the tools and the first system part, and nothing project-bound is in them", () =>
  Effect.gen(function* () {
    const h = yield* harness()
    const [a, b] = [yield* h.open(), yield* h.open()]
    yield* serve(h.llm, [TestLLM.text("A", "a"), TestLLM.text("B", "b")])
    yield* h.prompt(a, "Hello")
    yield* h.prompt(b, "Hello")
    const [first, second] = yield* h.llm.requests()
    expect(JSON.stringify(first?.tools)).toBe(JSON.stringify(second?.tools))
    expect(first?.system[0]?.text).toBe(second!.system[0]!.text)
    expect(first?.system[0]?.text).toContain("- tools.echo({ text: string }): Promise<string> // Echo text")
    const rest = (request: LLMRequest | undefined) =>
      request!.system
        .slice(1)
        .map((part) => part.text)
        .join("\n")
    expect(rest(first)).toContain("Today's date")
    expect(rest(first)).toContain(a.location.directory)
    expect(rest(second)).toContain(b.location.directory)
    expect(a.location.directory).not.toBe(b.location.directory)
  }),
)
