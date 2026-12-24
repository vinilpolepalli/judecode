import { PINNED } from "@opencode/core/models-dev/pinned"
import { unavailableModelHelp } from "@opencode/util/unavailable-model"

/** What to tell someone whose model isn't among the offered ones, with the date of the list this version came with. */
export const unavailableHelp = (
  asked: Parameters<typeof unavailableModelHelp>[0],
  offered: Parameters<typeof unavailableModelHelp>[1],
) => unavailableModelHelp(asked, offered, PINNED.fetched)

/** For someone whose settings name a model that can't be used, so that a new session starts on another. */
export const replacedHelp = (
  asked: Parameters<typeof unavailableModelHelp>[0],
  started: string,
  offered: Parameters<typeof unavailableModelHelp>[1],
) =>
  `Your settings name the model ${asked.providerID}/${asked.id}, which isn't available. New sessions start on ${started} instead. ${unavailableHelp(asked, offered)}`
