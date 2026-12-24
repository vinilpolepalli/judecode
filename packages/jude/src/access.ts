import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { root } from "./home.ts"

/**
 * The model access a developer already has on this computer, for `judecode setup`: API keys in the environment, AWS
 * profiles, and API keys that Codex or OpenCode saved. It reports where each one is, never its value. Plan sign-ins (OAuth
 * tokens) and anything of Claude Code's are never read.
 */
export interface Access {
  readonly provider: "anthropic" | "openai" | "amazon-bedrock"
  /** Where it is, for the person choosing. */
  readonly from: string
  /** The model judecode starts with. */
  readonly model: string
  /** What the provider needs in judecode's config to use it. */
  readonly settings?: Record<string, string>
  /** Another agent's saved key: read, and copied into judecode's own store, only once the user picks it. */
  readonly key?: () => string
}

export const NAMES = { anthropic: "Anthropic", openai: "OpenAI", "amazon-bedrock": "Amazon Bedrock" } as const

/** Claude Sonnet 5.5 is the model the short prompt was measured on; GPT-6.2 Sol has the same list price. */
export const MODELS = { anthropic: "claude-sonnet-5-5", openai: "gpt-6.2-sol", "amazon-bedrock": "global.anthropic.claude-sonnet-5-5" } as const

const access = (provider: Access["provider"], from: string, more: Partial<Access> = {}): Access => ({ provider, from, model: MODELS[provider], ...more })

export function findAccess(env: Record<string, string | undefined> = process.env, home = os.homedir()): Access[] {
  const bedrockEnv = ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_PROFILE"].find((name) => env[name])
  return [
    ...(env.ANTHROPIC_API_KEY ? [access("anthropic", "ANTHROPIC_API_KEY in your environment")] : []),
    ...(env.OPENAI_API_KEY ? [access("openai", "OPENAI_API_KEY in your environment")] : []),
    ...(bedrockEnv ? [access("amazon-bedrock", `${bedrockEnv} in your environment`)] : awsProfiles(env, home)),
    ...savedKeys(env, home),
  ]
}

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

/** AWS profiles that say how to sign in. judecode passes the name to the AWS SDK, which reads the keys itself. */
function awsProfiles(env: Record<string, string | undefined>, home: string) {
  const profiles = new Map<string, { signsIn: boolean; region?: string }>()
  for (const file of [env.AWS_SHARED_CREDENTIALS_FILE ?? path.join(home, ".aws", "credentials"), env.AWS_CONFIG_FILE ?? path.join(home, ".aws", "config")]) {
    let name: string | undefined
    for (const line of read(file).split("\n")) {
      const section = /^\s*\[\s*(?:(profile|sso-session|services)\s+)?([^\]]+?)\s*\]/.exec(line)
      if (section) name = section[1] && section[1] !== "profile" ? undefined : section[2]
      const [, key, value] = /^\s*([a-z_]+)\s*=\s*(\S+)/.exec(line) ?? []
      if (!name || !key || !value) continue
      const profile = profiles.get(name) ?? { signsIn: false }
      if (key === "region") profile.region = value
      if (/^(aws_access_key_id|sso_session|sso_start_url|role_arn|credential_process|login_session)$/.test(key)) profile.signsIn = true
      profiles.set(name, profile)
    }
  }
  return [...profiles]
    .filter(([, p]) => p.signsIn)
    .sort(([a], [b]) => Number(b === "default") - Number(a === "default"))
    .map(([name, p]) => access("amazon-bedrock", `AWS profile "${name}"`, { settings: { profile: name, region: env.AWS_REGION ?? p.region ?? "us-east-1" } }))
}

/** API keys that other agents keep in a file: Codex's auth.json and OpenCode's. */
function savedKeys(env: Record<string, string | undefined>, home: string) {
  const json = (file: string) => {
    try {
      return JSON.parse(read(file)) as Record<string, unknown>
    } catch {
      return {}
    }
  }
  const codex = json(path.join(env.CODEX_HOME ?? path.join(home, ".codex"), "auth.json")).OPENAI_API_KEY
  const opencode = json(path.join(env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "opencode", "auth.json"))
  return [
    ...(typeof codex === "string" && codex && !env.OPENAI_API_KEY ? [access("openai", "the API key Codex saved", { key: () => codex })] : []),
    ...(["anthropic", "openai"] as const).flatMap((provider) => {
      const saved = opencode[provider] as { type?: string; key?: string } | undefined
      const key = saved?.type === "api" ? saved.key : undefined
      return key && !env[`${provider.toUpperCase()}_API_KEY`] ? [access(provider, "the API key OpenCode saved", { key: () => key })] : []
    }),
  ]
}

export const configFile = () => path.join(root(), "config", "opencode.json")

/** Make this access and its model the default, keeping the rest of the config. A model the user already set stays. */
export function useAccess(choice: Access, file = configFile()) {
  const jsonc = file + "c"
  if (fs.existsSync(jsonc)) throw new Error(`you keep your settings in ${jsonc}; set "model": "${choice.provider}/${choice.model}" there`)
  const text = read(file)
  const config = (text.trim() ? JSON.parse(text) : {}) as Record<string, any>
  // Older OpenCode configs say provider.<id>.options; both forms work, but not mixed in one file.
  const [providers, settings] = config.provider ? ["provider", "options"] : ["providers", "settings"]
  if (choice.settings) {
    const all = (config[providers] ??= {})
    const provider = (all[choice.provider] ??= {})
    provider[settings] = { ...provider[settings], ...choice.settings }
  }
  config.model ??= `${choice.provider}/${choice.model}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
  return String(config.model)
}
