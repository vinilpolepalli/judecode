import type { FormFields, IntegrationInfo, IntegrationMethod } from "@opencode/client"
import type { OpenCodeClient } from "@opencode/client/effect"
import { Data, Effect } from "effect"
import type { Card, PagerCard, Style } from "./pager-card"
import { PagerForm } from "./pager-form"
import { errorMessage } from "../util/error"

/**
 * `/login` in the Rust UI. Every step is asked in the UI's question window, and the sign-in goes to the engine that is
 * already running, so its models can be used at once. The UI only hands over what was typed; the engine keeps it.
 */

type Method = Exclude<IntegrationMethod, { type: "env" }>
type Key<Kind extends Method["type"]> = Extract<Method, { type: Kind }>

export type Choice = { readonly id: string; readonly name: string; readonly note: string }
/** Without a message the person closed it. */
export type Outcome = { readonly message?: string; readonly pickFrom?: string }

type Input = {
  readonly client: OpenCodeClient
  readonly cards: PagerCard.Interface
  readonly sessionID: string
  readonly directory: string
  readonly provider: string
  readonly openUrl: (url: string) => void
  readonly copy: (text: string) => void
}

const Again = "Open the page again"
const CopyIt = "Copy the address"
const Popular = ["opencode", "opencode-go", "openai", "github-copilot", "anthropic", "google"]
class Left extends Data.TaggedError("PagerLogin.Left") {}
const Leaves: Style = { closesOnEsc: true }

/** The providers `/login` lists, in the order of the other UI. Tool servers are signed in from their own list. */
export function choices(integrations: ReadonlyArray<IntegrationInfo>): Choice[] {
  const rank = (integration: IntegrationInfo) =>
    (Popular.indexOf(integration.id) + Popular.length + 1) % (Popular.length + 1)
  return integrations
    .filter((integration) => integration.metadata?.source !== "mcp")
    .filter((integration) => methods(integration).length > 0 || accounts(integration).length > 0)
    .filter((integration) => integration.id !== "opencode-go" || accounts(integration).length > 0)
    .toSorted((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map((integration) => ({ id: integration.id, name: integration.name, note: note(integration) }))
}

function note(integration: IntegrationInfo) {
  const [connection] = integration.connections
  if (!connection) return ""
  if (connection.status) return "sign in again"
  if (integration.connections.length > 1) return `${integration.connections.length} accounts`
  return connection.type === "env"
    ? `connected with $${connection.name}`
    : connection.label === integration.name
      ? "connected"
      : `connected: ${connection.label}`
}

/** An account nobody named has the provider's own name. */
function connected(integration: IntegrationInfo, label: string) {
  return label === integration.name ? `${label} is connected` : `${integration.name} is connected with ${label}`
}

function methods(integration: IntegrationInfo) {
  return integration.methods
    .filter((method): method is Method => method.type !== "env")
    .toSorted((a, b) => Number(a.type === "key") - Number(b.type === "key"))
}

function accounts(integration: IntegrationInfo) {
  return integration.connections.filter((connection) => connection.type === "credential")
}

export const run = Effect.fn("cli.acp.pager.login")(function* (input: Input) {
  const found = yield* input.client.integration.get({
    integrationID: input.provider as never,
    location: { directory: input.directory },
  })
  const integration = found.data as unknown as IntegrationInfo
  return yield* steps(input, integration).pipe(
    Effect.catch((error) => (error instanceof Left ? Effect.succeed<Outcome>({}) : Effect.fail(error))),
  )
})

const steps = Effect.fnUntraced(function* (input: Input, integration: IntegrationInfo) {
  const available = methods(integration)
  const existing = accounts(integration)
  if (existing.length > 0) {
    const add = available.length > 0 ? [{ label: "Add an account or a new key" }] : []
    const use = existing.slice(1).map((account) => ({ label: `Use ${account.label}`, account }))
    const remove = existing.map((account) => ({ label: `Remove ${account.label}`, account }))
    const label = yield* pick(input, connected(integration, existing[0]!.label), [...add, ...use, ...remove])
    const removed = remove.find((option) => option.label === label)
    if (removed) {
      yield* input.client.credential.remove({ credentialID: removed.account.id as never })
      return {
        message:
          removed.account.label === integration.name
            ? `Removed ${integration.name}.`
            : `Removed ${removed.account.label} from ${integration.name}.`,
      } satisfies Outcome
    }
    const used = use.find((option) => option.label === label)
    if (used) {
      yield* input.client.credential.activate({ credentialID: used.account.id as never })
      return { message: `${integration.name} now uses ${used.account.label}.` } satisfies Outcome
    }
  }
  if (available.length === 0)
    return { message: `${integration.name} is signed in to with an environment variable only.` } satisfies Outcome
  const labels = available.map((method) => (method.type === "key" ? (method.label ?? "API key") : method.label))
  const label =
    available.length === 1
      ? labels[0]
      : yield* pick(
          input,
          `Sign in to ${integration.name}`,
          labels.map((label) => ({ label })),
        )
  const method = available[labels.indexOf(label!)]!
  const answer = method.type === "command" ? undefined : yield* form(input, method.form)
  const connect = {
    integrationID: integration.id as never,
    location: { directory: input.directory },
    ...(answer ? { answer } : {}),
  }
  switch (method.type) {
    case "key": {
      const key = yield* typed(input, `${method.label ?? `${integration.name} API key`}`)
      yield* input.client.integration.connect.key({ ...connect, key })
      break
    }
    case "external":
      yield* input.client.integration.connect.external({ ...connect, methodID: method.id as never })
      break
    case "command":
      yield* command(input, integration, method)
      break
    case "oauth": {
      const started = yield* input.client.integration.oauth.connect({ ...connect, methodID: method.id as never })
      yield* browser(input, integration, started.data)
      break
    }
  }
  const pickFrom = yield* offered(input, integration)
  return { message: `Connected to ${integration.name}.`, ...(pickFrom ? { pickFrom } : {}) } satisfies Outcome
})

/** The name of the provider whose models came with the sign-in, once the engine has them. */
const offered = Effect.fnUntraced(function* (input: Input, integration: IntegrationInfo) {
  const location = { directory: input.directory }
  for (let waited = 0; waited < 40; waited++) {
    const [providers, models] = yield* Effect.all([
      input.client.provider.list({ location }),
      input.client.model.list({ location }),
    ])
    const provider = providers.data.find(
      (provider) =>
        (provider.id === integration.id || provider.integrationID === integration.id) &&
        models.data.some((model) => model.enabled && model.providerID === provider.id),
    )
    if (provider) return provider.name
    yield* Effect.sleep("250 millis")
  }
  return undefined
})

const browser = Effect.fnUntraced(function* (
  input: Input,
  integration: IntegrationInfo,
  attempt: { attemptID: string; url: string; instructions: string; mode: "auto" | "code"; paste?: true },
) {
  const params = {
    integrationID: integration.id as never,
    attemptID: attempt.attemptID as never,
    location: { directory: input.directory },
  }
  const cancel = input.client.integration.oauth.cancel(params).pipe(Effect.timeout("5 seconds"), Effect.ignore)
  input.openUrl(attempt.url)
  let card: Card | undefined
  const { instructions, typeHere } = guide(attempt)
  const person = Effect.gen(function* () {
    let problem = ""
    while (true) {
      const text = [
        problem || `Finish signing in to ${integration.name} in the browser page that just opened.`,
        ...instructions,
        attempt.url,
      ]
      card = input.cards.open(
        input.sessionID,
        [{ text: text.join("\n\n"), options: [{ label: Again }, { label: CopyIt }, { label: "Cancel" }] }],
        { ...Leaves, optionsOnly: !typeHere, ...(typeHere ? { typeHere } : {}) },
      )
      const opened = card
      const [answer] = (yield* Effect.promise(() => opened.answers)) ?? []
      const code = answer?.text?.trim()
      if (code) {
        const failed = yield* input.client.integration.oauth.complete({ ...params, code }).pipe(
          Effect.as(undefined),
          Effect.catch((error) => Effect.succeed(errorMessage(error))),
        )
        if (failed === undefined) return attempt.mode === "code" ? undefined : yield* Effect.never
        problem = failed
        continue
      }
      if (answer?.labels[0] === Again) input.openUrl(attempt.url)
      else if (answer?.labels[0] === CopyIt) input.copy(attempt.url)
      else return yield* Effect.fail(new Left())
    }
  })
  const settled = input.client.integration.oauth.status(params).pipe(
    Effect.delay("500 millis"),
    Effect.repeat({ until: (status) => status.data.status !== "pending" }),
    Effect.flatMap((status) => finished(status.data)),
  )
  yield* Effect.raceFirst(
    attempt.mode === "code" ? person : settled,
    attempt.mode === "code" ? Effect.never : person,
  ).pipe(
    Effect.onError(() => cancel),
    Effect.ensuring(Effect.sync(() => card?.close())),
  )
})

/** What to do on the page, also for someone who opens it on another computer. */
function guide(attempt: { instructions: string; mode: "auto" | "code"; paste?: true }) {
  if (attempt.mode === "code")
    return {
      instructions: [attempt.instructions, "Then paste the code from the page on the last line here."],
      typeHere: "Paste the code here",
    }
  if (!attempt.paste) return { instructions: [attempt.instructions], typeHere: undefined }
  return {
    instructions: [
      "On another computer? Copy the address and open it there. The page you end on won't load. Copy that page's address and paste it on the last line here.",
    ],
    typeHere: "Paste the address of the last page here",
  }
}

const command = Effect.fnUntraced(function* (input: Input, integration: IntegrationInfo, method: Key<"command">) {
  const location = { directory: input.directory }
  const started = yield* input.client.integration.command.connect({
    integrationID: integration.id as never,
    methodID: method.id as never,
    location,
  })
  const params = { integrationID: integration.id as never, attemptID: started.data.attemptID, location }
  const cancel = input.client.integration.command.cancel(params).pipe(Effect.timeout("5 seconds"), Effect.ignore)
  let card: Card | undefined
  let shown: string | undefined
  let leave: () => void = () => {}
  const left = new Promise<void>((resolve) => (leave = resolve))
  const show = (output: string) => {
    if (output === shown) return
    shown = output
    const before = card
    const next = input.cards.open(
      input.sessionID,
      [{ text: [`Waiting for ${method.label}`, output].filter(Boolean).join("\n\n"), options: [{ label: "Cancel" }] }],
      { ...Leaves, optionsOnly: true },
    )
    card = next
    before?.close()
    void next.answers.then(() => {
      if (card === next) leave()
    })
  }
  const settled = Effect.gen(function* () {
    while (true) {
      const status = yield* input.client.integration.command.status(params)
      if (status.data.status !== "pending") return yield* finished(status.data)
      show(status.data.message?.trim() ?? "")
      yield* Effect.sleep("500 millis")
    }
  })
  yield* Effect.raceFirst(settled, Effect.promise(() => left).pipe(Effect.andThen(Effect.fail(new Left())))).pipe(
    Effect.onError(() => cancel),
    Effect.ensuring(Effect.sync(() => card?.close())),
  )
})

function finished(status: { readonly status: string; readonly message?: string }) {
  if (status.status === "complete") return Effect.void
  return Effect.fail(
    new Error(
      status.status === "failed" ? (status.message ?? "The sign-in failed") : "The sign-in took too long. Try again.",
    ),
  )
}

const pick = Effect.fnUntraced(function* (
  input: Input,
  text: string,
  options: ReadonlyArray<{ readonly label: string }>,
) {
  const card = input.cards.open(input.sessionID, [{ text, options }], { ...Leaves, optionsOnly: true })
  const answers = yield* Effect.promise(() => card.answers)
  return answers?.[0]?.labels[0] ?? (yield* Effect.fail(new Left()))
})

const typed = Effect.fnUntraced(function* (input: Input, text: string) {
  while (true) {
    const card = input.cards.open(input.sessionID, [{ text }], { ...Leaves, secret: true })
    const answers = yield* Effect.promise(() => card.answers)
    if (!answers) return yield* Effect.fail(new Left())
    const value = answers[0]?.text?.trim()
    if (value) return value
  }
})

const form = Effect.fnUntraced(function* (input: Input, fields: unknown) {
  if (!fields) return undefined
  const { cards, sessionID, openUrl } = input
  const answer = yield* Effect.promise(() =>
    PagerForm.ask({ cards, sessionID, fields: fields as FormFields, style: Leaves, open: openUrl }),
  )
  return answer ?? (yield* Effect.fail(new Left()))
})

export * as PagerLogin from "./pager-login"
