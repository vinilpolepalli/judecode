# Jude for Claude Code

Jude for Claude Code gives Claude Code users their own Jude models without switching tools. It plugs into the user's
own, unmodified Claude Code through two documented extension points:

- an **MCP server** named `judecode` (tools `mcp__judecode__*`), with one tool per promoted, deployed Jude model (today `jude_commit_message`) plus
  `jude_models`;
- **command hooks** that log each step of a Claude Code session into the same `~/.jude-code/calls.db` the Jude Code
  agent uses, so `judecode stats` and the model factory see Claude Code sessions too.

It also puts a **skill** in the project (`.claude/skills/judecode/SKILL.md`, the text of
[skills/judecode/SKILL.md](../../skills/judecode/SKILL.md)). The skill tells Claude how to hand a whole task to judecode
and check the result, and when to call the commit-message tool. The skill also works without the add-on, in Claude Code
and in Codex: `judecode skill` prints it.

## What each piece can and cannot do

| | Can | Cannot |
| --- | --- | --- |
| The add-on (Claude Code) | log each step on this computer; offer Claude your own trained commit-message model | change Claude Code's prompt, model, cost or speed; run judecode's decision models inside Claude Code; see tokens or cost |
| The skill (Claude Code or Codex) | hand a whole task to judecode, which works in the same folder with its short prompt and logs what it does | use a Claude plan: judecode bills the user's own key; promise a saving, because the session that hands over still pays for the brief and the check (not measured) |
| judecode itself | all of the above, plus the short prompt on every step | sign in with a Claude Pro or Max plan |

Only judecode itself has a measured saving (see the top-level README). `judecode learn` reads past Claude Code sessions
whether or not the add-on is installed.

The user signs in to Claude Code through Anthropic's own flow. Jude never reads, copies, stores or proxies Claude Code's
credentials or its API traffic, and the MCP server never calls a model API. In this add-on, the "frontier" side of
Jude's router is Claude itself: when the local model is not confident, the tool says so and Claude writes the answer.

## Install

The command is `judecode`, installed to `~/.jude-code/bin/judecode` by the installer (see the top-level README), or
run from a source checkout as `bin/judecode`. Its data stays in `~/.jude-code/`.

```sh
cd my-project
judecode claude-code install            # project scope in the current directory (default)
judecode claude-code install --dry-run  # print the changes, write nothing
judecode claude-code status
judecode claude-code uninstall          # removes exactly what install added

# optional, Apple silicon with `install --training`: serve a model you built so its tool appears
# (set JUDE_MEMGUARD to run it under your own memory limits)
judecode deploy commit-message-v1 --target local
judecode deploy stop commit-message-v1
```

`install` prints every line it adds to each file. It writes:

| File | What Jude adds |
| --- | --- |
| `<project>/.claude/settings.json` | hooks on `SessionStart`, `UserPromptSubmit`, `PreToolUse` (Edit, Write, MultiEdit, NotebookEdit), `PostToolUse`, `PostToolUseFailure` and `Stop`, each running `JUDE_CODE_HOME=... ~/.jude-code/bin/judecode claude-code hook # jude-claude-code` with a 5 s timeout (`JUDE_BUN=...` as well from a source checkout); `permissions.allow: ["mcp__judecode"]`; `enabledMcpjsonServers: ["judecode"]` |
| `<project>/.mcp.json` | `mcpServers.judecode`: stdio, `~/.jude-code/bin/judecode claude-code mcp`, env `JUDE_CODE_HOME` (and `JUDE_BUN` from source) |
| `<project>/.claude/skills/judecode/SKILL.md` | the skill (skip with `--no-skill`) |

These files hold paths on this computer, so keep them out of git. `install` also notes the project in
`~/.jude-code/claude-code.json`; `judecode claude-code uninstall --all` and `judecode uninstall` use that to find every
place it was installed.

A release binary runs the hook and the server itself, about 30 ms per hook call. From a source checkout, the launcher
sends them straight to `hook.ts` and `mcp.ts` with an empty bunfig, so they skip the CLI's own startup (about 12 ms) and
a project's own `bunfig.toml` never runs inside them.

The user's own settings, hooks, permissions and other MCP servers are kept. Re-running `install` changes nothing.
Installs made under the old names (an MCP server called `jude` with tools `mcp__jude__*`, the skill in
`skills/jude/`, hooks that ran `bun ... claude-code/hook.ts`, an `.mcp.json` entry that ran `mcp.ts` directly) are
recognised as Jude's own: re-running `install` migrates them to `judecode` instead of adding a second set, and
`uninstall` removes them too. A `jude` server that does not run Jude Code is left alone.
`uninstall` takes out only Jude's entries, which it recognises by the `# jude-claude-code` marker on the hook command,
and it deletes files and directories only if they end up empty.

`--scope user` writes hooks and the skill under `$HOME/.claude/` instead. The user-scope MCP entry lives in
`~/.claude.json`, which is Claude Code's own state file, and Jude never edits it, so `install` prints the
`claude mcp add --scope user judecode ...` command for the user to run. Jude refuses to edit the real
`~/.claude/settings.json` (or to use the home directory as a project) unless you pass `--yes`.

Claude Code behaviour worth knowing:
- Interactive Claude Code asks once to approve the `judecode` server from `.mcp.json`. `claude -p` loads project servers
  without asking.
- In a folder the user has not trusted, Claude Code ignores `permissions.allow` from a project's settings (seen in the
  end-to-end run: "Ignoring 1 permissions.allow entry from .claude/settings.json: this workspace has not been
  trusted"). Hooks still run under `-p`, which treats the folder as trusted. So for headless runs, pass
  `--allowedTools mcp__judecode`.

### Layout in the fork

Everything is in `packages/jude/src/claude-code/` and reuses the existing layer:

| File | Role | Reuses |
| --- | --- | --- |
| `hook.ts` | one process per hook event: reads the event's JSON, writes calls, tool events and outcomes | `record.ts` (`recordCall`, `toolBefore`, `toolAfter`, test and amend settling), `signature.ts`, `db.ts` |
| `mcp.ts` | stdio JSON-RPC MCP server (no SDK dependency) | `router.ts` (confidence threshold, format check, degenerate guard), `commit.ts` (`suggest`, training-format diff), `registry.ts`, `mine.ts` |
| `install.ts` | `judecode claude-code install, uninstall, status` | `registry.ts`, `router.healthy` |
| `redact.ts` | secret redaction, plus credential paths and commands that are never stored | |
| `bunfig.toml` | empty on purpose: the hook and server run with `--config` pointing here, so a project's own `bunfig.toml` preloads never run inside them | |

Changes to shared modules are small. `toolBefore` can persist the pre-edit state (`pending_edits`), because each hook
is its own process. `cc_sessions` holds what the hooks know about a session. `suggest` accepts a passed diff and
records HEAD, so it can tell exactly which commit followed a suggestion. The factory knows which commits agent sessions
made and which messages Jude suggested (see "Labels" below). `signature.ts` knows Claude Code's tool names.

## What it logs

Everything goes to `$JUDE_CODE_HOME/calls.db` (default `~/.jude-code/calls.db`) on this machine, and nowhere else.

| Hook event | Stored |
| --- | --- |
| `SessionStart` | session id, cwd, source, and the model when Claude Code sends it (in `-p` runs it did not) |
| `UserPromptSubmit` | the user's prompt, redacted, as the instruction for the steps that follow. With `judecode config log off`, only its template is kept (paths, ids, numbers and strings replaced) |
| `PreToolUse` (edits) | the edited file's pre-edit hash, plus its text (up to 500 KB, gzipped), until the edit's `PostToolUse` consumes it |
| `PostToolUse`, `PostToolUseFailure` | one `calls` row per tool step: provider `claude-code`, intent (`edit`, `run-tests`, `commit-message`, `locate`, ...), the prompt template, the files involved, and the gap before the tool started (the closest proxy for the model's time on that step). One `tool_events` row: for Bash, the redacted command and the last 2,000 characters of its redacted output; for edits, the path and the size of the change, never its content; for other tools, the redacted input and no output. The commit SHA and message after `git commit` |
| `Stop` | one `answer` row per turn, with Claude's final message (redacted, and dropped when `log off` is set) |
| `mcp__judecode__*` | no extra step. The MCP server logs the routed call itself (kind `router`; route `local`, `local-fallback` or `frontier`; confidence; latency), and the hook links that call to the session |

Outcome signals are the same ones the Jude Code agent produces, settled the same way:
- `tests_after`: a test run (exit code from `PostToolUse` or `PostToolUseFailure`'s `Exit code N`) settles every step
  since the previous run.
- `edit_kept`: was the edit kept, reverted or rewritten (checked by `judecode stats` after the 15-minute settle window).
- `commit_kept`: was the commit still in the branch, or amended. For a Jude suggestion: was it the message of the next
  commit.

Hooks never print to stdout (on `UserPromptSubmit`, stdout would enter Claude's context), always exit 0, never block
a tool, and give up after 3 s. `JUDE_CC_HOOKS=off` turns them into no-ops, and `JUDE_DEBUG=1` writes per-hook timings
to `logs/claude-code-hook.log`. Measured in the real run: 5 to 18 ms per hook from process start (median about 9 ms
in the unit test, which includes process spawn).

## What hooks can and cannot see, and how mining adapts

Hooks see: the user's prompt; each tool call's name, input and result, with its duration and, on failure, the exit
code; the final assistant text of each turn; the session id, cwd and permission mode; sometimes the model.

Hooks do not see: the model's prompt or system prompt, its raw responses and reasoning between tool calls, token
counts, cost, or cache use. The transcript file exists (`transcript_path`), but Jude does not read it, on purpose: it is
Claude Code's internal record of the user's conversation with Anthropic's model, and staying out of it keeps the
add-on clearly on the extension side of the line.

So ask mining works on what the user and the tools did, not on what the model was told:
- **One row per tool step** stands in for one model call. Its signature is the tool intent, the template of the user's
  prompt for that turn and the kinds of file involved, which is the same signature the Jude Code agent computes. The
  final text of each turn becomes one more `answer` row. Repeated asks still cluster ("run the tests for this file",
  "commit this"), and every outcome signal is still available, because outcomes come from git and test results, not
  from model text.
- **Wait** is approximated by the gap before each tool started. **Cost** shows as $0, because hooks cannot see tokens.
  For a subscription user, "share of plan used" cannot be measured from hooks.
- Training labels come from outcomes (see "Labels" below): a message counts because the user kept it.

## What it never touches

- Claude Code's credentials: OAuth tokens, `~/.claude/.credentials.json`, the macOS keychain entry, `ANTHROPIC_API_KEY`
  or any other environment variable. The hook and server inherit Claude Code's environment, as every hook and MCP
  server does, and read only `JUDE_*` variables, `HOME` and `CLAUDE_PROJECT_DIR`.
- Claude Code's API traffic: nothing is proxied. There is no `ANTHROPIC_BASE_URL`, no `apiKeyHelper`, no gateway.
- `~/.claude.json` and, without `--yes`, `~/.claude/settings.json`. The Claude Code binary.
- The transcript.
- Contents of credential files: reads, edits and shell commands that touch `.env*`, `.netrc`, `.npmrc`, `.pypirc`,
  SSH and GPG keys, `.aws/credentials`, `.claude.json` or `.claude/.credentials*`, and env dumps or keychain reads
  (`env`, `printenv`, `security find-*-password`, `gh auth token`), are logged as shape only: the path or a redacted
  command, with no output and no pre-edit text.
- Secrets in everything else: keys (`sk-ant-...`, `sk-...`, GitHub, AWS, Slack, Google), JWTs, bearer tokens,
  `password=...` and `--token ...` values, URL passwords and private-key blocks are replaced with `[redacted ...]`
  before anything is written.

## Labels: kept text, AI-drafted included; never Jude's own suggestions

A commit message the user kept is the user's label, even when an AI drafted it ("allow kept AI text"). So `judecode models build` defaults to `--labels any`:

| Commit | `--labels any` (default) | `--labels human` |
| --- | --- | --- |
| still in the branch, typed by the user | label | label |
| still in the branch, `Co-Authored-By: Claude` (or Codex, Copilot, ...) | label | left out |
| made by an agent in a logged Jude Code or Claude Code session, still in the branch | label | left out |
| its message is one Jude itself suggested (local or frontier route) | left out | left out |
| amended or dropped, bot authors, empty diffs | left out | left out |

`judecode models build` writes the agent-session SHAs (from `tool_events`) and the messages of `commit-suggestion`
events to `exclude.json`; `factory/commits.py --exclude` uses the SHAs only under `--labels human`, and always drops
Jude's suggestions. `stats.json` counts each case per repository (`kept_ai_coauthored`, `kept_agent_session`,
`jude_suggestion_excluded`, `ai_authored_excluded`, `agent_session_excluded`).

Leaving out Jude's own suggestions is a **data-quality rule, not a legal one**: a model trained on its own answers
reinforces its own mistakes. Including AI-drafted text is a **terms-of-service question** for each user:
Anthropic's and OpenAI's terms forbid using their outputs to build competing models, and a kept message that Claude
wrote is still Claude's output, whoever chose to keep it. It is noted here, not enforced in code: whether to train on
it is your call. `--labels human` is the option for a user who would rather not.

## Policy reasoning

Anthropic's legal and compliance page (https://code.claude.com/docs/en/legal-and-compliance, read 26 Nov 2026), under
"Authentication and credential use":

> "OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise
> subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."

> "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route
> requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not
> collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete
> through Anthropic's own flow."

> "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude
> subscription..."

Under "Can customers offer Claude Code in their products?" (this governs preinstalling or hosting Claude Code, which
this add-on does not do, but its principles are the same):

> "The Claude Code binary must not be modified."

> "Customers may not pay for, resell, or intermediate Claude usage on their end users' behalf."

How the add-on fits:
1. **No Claude.ai login in our app.** Jude has no sign-in for Claude. The user runs Anthropic's own `claude` and signs
   in through Anthropic's flow.
2. **No routing through plan credentials.** Jude never sends a request with the user's plan credentials. Claude Code
   makes all its own calls. Our MCP server and hooks are local processes that Claude Code starts, and they call only
   Jude's local model server on 127.0.0.1.
3. **No collecting, storing or intermediating credentials.** Nothing reads or stores them. The redaction above is
   defence in depth, for the case where a user pastes a token into a prompt.
4. **Unmodified binary; documented extension points only.** MCP servers, hooks and skills are features Claude Code
   documents for users to add.
5. **No intermediated usage.** The user's Claude usage is the user's own and billed to them. Jude does not pay for,
   resell or meter it. The add-on can only lower usage, when a local model answers instead of Claude.

Two things to know before you use it:
- The add-on keeps some of Claude's own text on your computer: the final message of each turn, and the shell commands
  Claude runs with the end of their output. `judecode config log off` stops that, except for the first 200 characters of
  each command. To keep nothing at all, set `JUDE_CC_HOOKS=off` or run `judecode claude-code uninstall`.
- `judecode models build` also trains on commit messages that Claude drafted and you kept. That may fall under
  Anthropic's rule against using its output to build competing models. We have not confirmed with Anthropic how the rule
  applies here. With `--labels human` those messages are left out, which avoids the question.

## End-to-end run (26 Nov 2026)

On an Apple-silicon Mac, with an unmodified `claude` 2.1.318 and its normal login, in a throwaway git project with a
temp `JUDE_CODE_HOME`, `claude -p ... --model haiku` ran three short tasks:

| Run | Task | Result |
| --- | --- | --- |
| 1 | add `sub`, test, call `jude_commit_message`, commit | The local model answered in 419 ms, confidence 0.334, but failed the format check, so the route was `local-fallback` and Claude wrote the message. Cause: the add-on's own `.claude/` and `.mcp.json` were staged and filled the 2,500-character diff. |
| 2 | add `mul`, same, with install files gitignored | `local`, 139 ms, confidence 0.303 (threshold 0.170). Claude committed with Jude's message, "fix(test): use mul as a function", and noted it was a weak fit. |
| 3 | add `div`, "commit the change" (no mention of Jude) | Claude called `jude_commit_message` on its own, guided by the skill and the server instructions: `local`, 187 ms. It judged the message wrong and wrote its own. Outcome `commit_kept = 0` for the suggestion. |

Each run took 15 to 19 s end to end. `judecode stats` mined the 3 sessions (29 calls, 8 asks), with `edit_kept` 6/6,
`tests_after` 15/15 and `commit_kept` 4 of 5. The model server peaked at 1.16 GB and was stopped afterwards.
`~/.claude/settings.json` had the same checksum before and after. (This run used the add-on's earlier server name,
`jude`.)

## Tests

`bun test` in `packages/jude` runs `test/claude-code.test.ts`, which covers redaction; a full hook session (prompt,
edit, failing and passing tests, commit, final answer); reverts and amends; credentials never stored; mining of Claude
Code rows; the real hook process (exit 0, silent stdout, timing); the MCP protocol; a local answer and its
outcome; fallbacks for low confidence and bad format; the real server over stdio; install, idempotency and uninstall
(the user's own settings preserved); migrating an older install's entries and names (`jude` to `judecode`), and
leaving an unrelated `jude` server alone; the MCP server through the `judecode`
launcher; user-scope guards; and the label rule (kept agent-session commits included by default, left out under
`--labels human`, Jude's own suggestion left out under both).
