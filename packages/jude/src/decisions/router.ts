import * as Heads from "./heads.ts"
import * as Model from "./model.ts"
import * as Policy from "./policy.ts"
import { render } from "./question.ts"
import * as Store from "./store.ts"
import { spec, type Chooser, type DecisionState, type Proposal, type QuestionKind } from "./types.ts"

/**
 * The decision router. Per type: when the type is ON (its gate passed) and the decision model is confident (the
 * calibrated probability of its answer clears the type's validation threshold), Jude decides. Otherwise the agent
 * decides as before. One in `shadowEvery` Jude decisions per type is flagged as a shadow check: the caller also gets
 * the agent's own choice and reports it with `shadowResult`, and disagreement above the type's limit switches the type
 * off. Every decision is recorded and tagged with who made it and why.
 */

export interface Ask {
  readonly type: string
  readonly kind: QuestionKind
  readonly state: DecisionState
  readonly options: ReadonlyArray<string>
  readonly session?: string
  readonly step?: number
  readonly meta?: Record<string, unknown>
  /** The agent's choice when it is already known (e.g. it stopped: is_done = yes). */
  readonly agentChoice?: string | ReadonlyArray<string>
  readonly file?: string
}

export interface Decided {
  readonly recordID?: string
  /** Jude's choice when Jude decided; undefined means the agent decides. */
  readonly choice?: string
  readonly chooser: Chooser
  readonly shadow: boolean
  readonly proposal?: Proposal
  readonly reason: string
}

/** Temperature-scaled softmax over the server's option probabilities. */
export function calibrated(probs: number[], temperature: number) {
  const logits = probs.map((p) => Math.log(Math.max(p, 1e-9)) / Math.max(temperature, 1e-3))
  const max = Math.max(...logits)
  const exps = logits.map((l) => Math.exp(l - max))
  const sum = exps.reduce((a, b) => a + b, 0)
  return exps.map((e) => e / sum)
}

/**
 * Deterministic 1-in-N over the stored record count, not a process counter: a headless run is one process per task,
 * so a per-process counter would never reach N. The Nth, 2Nth, ... Jude decision of a type is a shadow check.
 */
export function shadowTurn(type: string, every = Policy.config().shadowEvery, file?: string) {
  const row = Store.table(file).query("SELECT COUNT(*) AS n FROM decisions WHERE type = ? AND chooser = 'jude'").get(type) as { n: number }
  return every > 0 && (row.n + 1) % every === 0
}

let started: Promise<unknown> | undefined

/**
 * A type is ON but no decision server answers (a fresh machine, or a benchmark task with its own JUDE_CODE_HOME and
 * no daemon): start one, once per process, that exits after 30 idle minutes. Never waited for: until it is up the
 * agent decides and the records say why. JUDE_DECIDE_AUTOSTART=off keeps it off.
 */
function autostart() {
  if (process.env.JUDE_DECIDE_AUTOSTART === "off") return
  started ??= Model.startServer({ idleExitS: 1800 }).catch(() => undefined)
}

/** Whether a type is ON that only the decision server can answer. */
export function needsServer() {
  const policy = Policy.read()
  if (!Policy.decisionsOn() || !policy.champion) return false
  const heads = Heads.read(policy.champion.heads)
  return Object.entries(policy.types).some(([type, t]) => t.enabled && !heads?.types[type])
}

/** Have the decision server up before the first decision needs it. */
export async function warm() {
  if (needsServer() && !(await Model.health())) autostart()
}

/** A type with a head is answered here, at once; the others by the decision server, if it answers in time. */
async function ask(input: Ask, q: ReturnType<typeof render>, champion: NonNullable<Policy.Policy["champion"]>) {
  const started = performance.now()
  const head = Heads.read(champion.heads)?.types[input.type]
  if (head) {
    const p = Heads.answer(input.type, head, input.state)
    return { probs: q.options.map((o) => (o === "yes" ? p : 1 - p)), ms: Number((performance.now() - started).toFixed(3)), model: `${champion.name} (${head.inputs})` }
  }
  const answer = await Model.ask(q.prompt, q.answers, Policy.config().timeoutMs, champion.adapter)
  if (!answer) autostart()
  return answer && { ...answer, model: champion.name }
}

export async function decide(input: Ask): Promise<Decided> {
  const policy = Policy.read()
  const typePolicy = policy.types[input.type]
  const s = spec(input.type, { kind: input.kind, question: input.state.question })
  const q = render({ type: input.type, kind: input.kind, state: input.state, options: input.options })
  let reason = !Policy.decisionsOn() ? "decisions off" : !typePolicy?.enabled ? "type OFF (gate not passed)" : !policy.champion ? "no champion model" : ""
  let proposal: Proposal | undefined
  let chooser: Chooser = "agent"
  let choice: string | undefined
  let shadow = false
  if (!reason) {
    const answer = await ask(input, q, policy.champion!)
    if (!answer) reason = "no answer from the decision server in time"
    else {
      const probs = calibrated(answer.probs, typePolicy!.temperature)
      // Yes/no types act on one answer (e.g. model_tier acts on "yes"); choice and rank types on their top answer.
      const actIndex = s.act ? q.options.indexOf(s.act) : probs.indexOf(Math.max(...probs))
      const p = probs[actIndex] ?? 0
      // The threshold was set on stored scores; allow float noise between the scorer and the live server.
      const acted = p >= typePolicy!.threshold - 1e-6
      proposal = {
        choice: q.options[actIndex]!,
        p,
        probs: Object.fromEntries(q.options.map((o, i) => [o, Number(probs[i]!.toFixed(4))])),
        threshold: typePolicy!.threshold,
        model: answer.model,
        latencyMs: answer.ms,
        acted,
      }
      if (acted) {
        chooser = "jude"
        choice = proposal.choice
        shadow = shadowTurn(input.type, undefined, input.file)
        reason = `p=${p.toFixed(3)} >= ${typePolicy!.threshold.toFixed(3)}`
      } else reason = `p=${p.toFixed(3)} < ${typePolicy!.threshold.toFixed(3)}`
    }
  }
  const recordID = Policy.recordingOn()
    ? Store.emit(
        {
          type: input.type,
          session: input.session,
          step: input.step,
          kind: input.kind,
          state: input.state,
          options: [...input.options],
          choice,
          chooser,
          proposal,
          shadow,
          meta: input.meta,
          tag: `${chooser}: ${reason}${shadow ? " [shadow]" : ""}`,
        },
        input.file,
      )
    : undefined
  if (recordID && input.agentChoice !== undefined) Store.update(recordID, { agentChoice: input.agentChoice }, input.file)
  return { recordID, choice, chooser, shadow, proposal, reason }
}

/** A shadow check's result: the agent's own choice for a decision Jude made. May switch the type off. */
export function shadowResult(recordID: string, agentChoice: string | ReadonlyArray<string>, file?: string) {
  Store.update(recordID, { agentChoice }, file)
  const record = Store.get(recordID, file)
  return record ? review(record.type, file) : undefined
}

/**
 * Auto-rollback for one type: over its last 20 shadow checks (at least 5), the share where Jude's choice differed
 * from the agent's; and over labelled records, Jude-decided outcomes against agent-decided ones (at least 10 each).
 * Either above the limit switches the type OFF, with the numbers and the reason in the policy and the event log.
 */
export function review(type: string, file?: string) {
  const policy = Policy.read()
  if (!policy.types[type]?.enabled) return { type, enabled: false }
  const s = spec(type)
  const records = Store.list({ type }, file)
  const same = (a: unknown, b: unknown) => JSON.stringify(Array.isArray(a) ? a[0] : a) === JSON.stringify(Array.isArray(b) ? b[0] : b)
  const shadows = records.filter((r) => r.chooser === "jude" && r.shadow && r.agent_choice !== null).slice(-20)
  const disagree = shadows.length ? shadows.filter((r) => !same(r.choice, r.agent_choice)).length / shadows.length : 0
  const since = Date.parse(policy.types[type]!.since ?? "1970-01-01")
  const labelled = records.filter((r) => r.label_value !== null && r.ts >= since)
  const jude = labelled.filter((r) => r.chooser === "jude")
  const agent = labelled.filter((r) => r.chooser !== "jude")
  const mean = (xs: typeof labelled) => xs.reduce((a, r) => a + (r.label_value ?? 0), 0) / Math.max(1, xs.length)
  let reason: string | undefined
  if (shadows.length >= 5 && disagree > s.maxDisagree)
    reason = `shadow disagreement ${disagree.toFixed(2)} over ${shadows.length} checks > ${s.maxDisagree}`
  else if (jude.length >= 10 && agent.length >= 10 && mean(jude) < mean(agent) - 0.15)
    reason = `Jude-decided outcomes ${mean(jude).toFixed(2)} (n=${jude.length}) worse than agent-decided ${mean(agent).toFixed(2)} (n=${agent.length})`
  if (reason) {
    Policy.setType(type, { enabled: false, reason: `rolled back: ${reason}` })
    Policy.event("rollback", { type, reason, shadows: shadows.length, disagree })
  }
  return { type, enabled: !reason, disagree, shadows: shadows.length, reason }
}
