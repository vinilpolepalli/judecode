/**
 * Jude Code's defaults for upstream OpenCode switches. Imported first by index.ts, so it runs before any module reads
 * the environment, and the background server inherits the same values. Each one can still be overridden by setting
 * the variable yourself.
 *
 * - No update checks against OpenCode's update service (the updater also refuses on its own; see updater.ts).
 * - The models catalog comes from the copy bundled in the binary, not from models.opencode.ai every 5 minutes.
 *   Set OPENCODE_DISABLE_MODELS_FETCH=0 (and OPENCODE_MODELS_URL to a mirror if you like) to refresh it live.
 * - No free models from OpenCode's hosted gateway: the first run asks you to sign in with your own provider.
 */
process.env.OPENCODE_DISABLE_AUTOUPDATE ??= "1"
process.env.OPENCODE_DISABLE_MODELS_FETCH ??= "1"
process.env.OPENCODE_DISABLE_FREE_MODELS ??= "1"

export {}
