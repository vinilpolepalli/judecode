import { afterAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { findAccess, useAccess } from "../src/access.ts"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-access-"))
afterAll(() => fs.rmSync(home, { recursive: true, force: true }))
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true })
  fs.writeFileSync(path.join(home, file), text)
}

test("finds keys in the environment, and says where they are without their value", () => {
  const found = findAccess({ ANTHROPIC_API_KEY: "secret-a", OPENAI_API_KEY: "secret-o", AWS_PROFILE: "work" }, path.join(home, "nobody"))
  expect(found.map((a) => `${a.provider}/${a.model}`)).toEqual(["anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol", "amazon-bedrock/global.anthropic.claude-sonnet-5-5"])
  expect(JSON.stringify(found)).not.toContain("secret-")
  expect(findAccess({}, path.join(home, "nobody"))).toEqual([])
})

test("lists the AWS profiles that can sign in, the default one first", () => {
  put(".aws/credentials", "[old]\naws_access_key_id = secret-id\naws_secret_access_key = secret-key\n\n[default]\naws_access_key_id=secret-id\n")
  put(".aws/config", "[default]\nregion = eu-west-1\n[profile sso]\nsso_session = corp\n[sso-session corp]\nsso_start_url = https://example.com\n[profile empty]\nregion = us-west-2\n")
  const found = findAccess({}, home)
  expect(found.map((a) => a.settings)).toEqual([
    { profile: "default", region: "eu-west-1" },
    { profile: "old", region: "us-east-1" },
    { profile: "sso", region: "us-east-1" },
  ])
  expect(JSON.stringify(found)).not.toContain("secret-")
})

test("offers API keys Codex and OpenCode saved, never a plan sign-in", () => {
  const agents = path.join(home, "agents")
  put("agents/.codex/auth.json", JSON.stringify({ OPENAI_API_KEY: "secret-codex", tokens: { access_token: "plan" } }))
  put("agents/.local/share/opencode/auth.json", JSON.stringify({ anthropic: { type: "oauth", access: "plan" }, openai: { type: "api", key: "secret-opencode" } }))
  const found = findAccess({}, agents)
  expect(found.map((a) => a.from)).toEqual(["the API key Codex saved", "the API key OpenCode saved"])
  expect(found.map((a) => a.key!())).toEqual(["secret-codex", "secret-opencode"])
  expect(JSON.stringify(found)).not.toMatch(/secret-|plan/)
  // A key in the environment wins over a saved one for the same provider.
  expect(findAccess({ OPENAI_API_KEY: "x" }, agents).map((a) => a.from)).toEqual(["OPENAI_API_KEY in your environment"])
})

test("sets the model and the provider's settings, and keeps what the user has", () => {
  const file = path.join(home, "config", "opencode.json")
  const [bedrock] = findAccess({}, home)
  expect(useAccess(bedrock!, file)).toBe("amazon-bedrock/global.anthropic.claude-sonnet-5-5")
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
    providers: { "amazon-bedrock": { settings: { profile: "default", region: "eu-west-1" } } },
    model: "amazon-bedrock/global.anthropic.claude-sonnet-5-5",
  })
  fs.writeFileSync(file, JSON.stringify({ theme: "mine", model: "openai/other", provider: { "amazon-bedrock": { options: { endpoint: "x" } } } }))
  expect(useAccess(bedrock!, file)).toBe("openai/other")
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
    theme: "mine",
    model: "openai/other",
    provider: { "amazon-bedrock": { options: { endpoint: "x", profile: "default", region: "eu-west-1" } } },
  })
  // Comments would be lost, so a .jsonc file is left to its owner.
  fs.writeFileSync(file + "c", "{}")
  expect(() => useAccess(bedrock!, file)).toThrow(/opencode\.jsonc/)
})
