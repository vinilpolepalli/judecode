/**
 * What Claude Code hooks hand us can contain secrets the user typed or a command printed. Everything the hooks store
 * goes through `redact` first, and files that hold credentials are never read or stored at all.
 */

export const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]"],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted anthropic key]"],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g, "[redacted key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted github token]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted aws key id]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[redacted slack token]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[redacted google key]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted jwt]"],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [redacted]"],
  // KEY=value and "password": "value": keep the name, drop the value. --token value too.
  [
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|secret|token|passw(?:or)?d|credential|auth|cookie|session[_-]?key)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)(?!\[redacted)[^\s"',;&|]{6,}/gi,
    "$1$2[redacted]",
  ],
  [/(--?(?:api-key|token|password|passwd|secret|auth-token)\s+)(?!\[redacted)\S{6,}/gi, "$1[redacted]"],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[redacted]@"],
]

export function redact(text: string) {
  let out = text
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  return out
}

/** Deep-redact every string in a JSON-like value. */
export function redactValue<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T
  if (Array.isArray(value)) return value.map(redactValue) as T
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactValue(v)])) as T
  return value
}

/** Files whose contents are credentials or Claude Code's own state: never hashed, read, or stored. */
const SENSITIVE =
  /(^|\/)(\.credentials\.json|\.claude\.json|\.netrc|\.npmrc|\.pypirc|\.pgpass|id_rsa|id_ecdsa|id_ed25519|.*\.pem|.*\.p12|.*\.key)$|(^|\/)\.env(\.[\w.-]+)?$|\/\.aws\/credentials$|\/\.ssh\/|\/\.gnupg\/|\/Library\/Keychains\/|(^|\/)\.claude\/\.credentials/

export function sensitivePath(file: string) {
  return SENSITIVE.test(file)
}

/** Does a shell command touch a sensitive file or print secrets wholesale (env, keychain)? Then keep only its shape. */
export function sensitiveCommand(command: string) {
  return (
    /(\.credentials\.json|\.claude\.json|\.netrc|\.aws\/credentials|\.ssh\/|id_rsa|id_ed25519|(^|[\s/])\.env\b)/.test(command) ||
    /(^|[;&|]\s*)(env|printenv|set)\s*($|[;&|])|security\s+find-(generic|internet)-password|\bgh auth token\b|\bclaude\s+setup-token\b/.test(command)
  )
}
