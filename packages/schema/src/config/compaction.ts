export * as ConfigCompaction from "./compaction.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "../schema.js"

export class Keep extends Schema.Class<Keep>("Config.Compaction.Keep")({
  tokens: NonNegativeInt.pipe(optional),
}) {}

/** A share of the model's window such as "20%" or "12.5%", from 1% up to but not including 100%. */
export const Percent = Schema.String.check(Schema.isPattern(/^([1-9]\d?(\.\d+)?)%$/u)).annotate({
  identifier: "Config.Compaction.Percent",
})
export type Percent = typeof Percent.Type

/** Tokens of conversation at which a session is compacted. Below the least, a checkpoint alone would fill it. */
export const Limit = Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(20_000)), Schema.Literal(false)])
export type Limit = typeof Limit.Type

export class Info extends Schema.Class<Info>("Config.Compaction")({
  auto: Schema.Boolean.pipe(optional),
  background: Schema.Boolean.pipe(optional).annotate({
    description:
      "Write the summary in the background as the session nears automatic compaction, so it does not wait for one (default: true). A summary that is never used still costs tokens.",
  }),
  keep: Keep.pipe(optional),
  limit: Limit.pipe(optional).annotate({
    description:
      "Tokens of conversation at which a session is compacted automatically, however large the model's window is (default: 250000, or 80% of the size at which the model's price goes up). Every step reads the whole conversation again, so a lower limit costs less and a higher one keeps more detail. false compacts only when the window is nearly full.",
  }),
  buffer: Schema.Union([Percent, NonNegativeInt]).pipe(optional).annotate({
    description:
      'Room kept free below the model\'s context window before automatic compaction, as a share of the window from "1%" to "99%", such as "20%" to compact at 80% full. A token count is also accepted.',
  }),
}) {}
