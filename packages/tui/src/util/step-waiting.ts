export interface StepWaiting {
  readonly phase: "sent" | "accepted" | "thinking"
  readonly provider: string
  readonly model: string
  /** Milliseconds since the request went out. */
  readonly elapsed: number
  /** Milliseconds after which an unanswered request is given up and sent again. */
  readonly timeout?: number
}

/** What a model step that has shown nothing yet is waiting for, with the time it has taken so far. */
export function describe(input: StepWaiting) {
  const seconds = `${Math.floor(input.elapsed / 1000)}s`
  if (input.phase !== "sent") return `${input.model} is thinking · ${seconds}`
  const limit = input.timeout === undefined ? "" : ` of ${Math.round(input.timeout / 1000)}s`
  return `${input.provider} hasn't answered yet · ${seconds}${limit}`
}

export * as StepWaiting from "./step-waiting"
