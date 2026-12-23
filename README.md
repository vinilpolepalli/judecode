# Jude Code

**Status: alpha.** Expect rough edges, breaking changes and missing pieces. Please file issues.

Jude Code (`judecode`) is a coding agent for the terminal. It is a fork of
[OpenCode](https://github.com/anomalyco/opencode) (MIT) with a much shorter prompt: the first request of a task is
about a third of the size of OpenCode's. On 150 short bug fixes a task cost over a third less than with OpenCode, and
about as many were solved. On 41 longer tasks that saving did not show. See [Results](#results).

It can also train small decision models on your own past sessions, on your computer. That part is an experiment, and none
of these models makes a choice today: the model you pick decides everything. See [the experiment](#experiment-learn-from-your-past-sessions).

You bring your own model access, and it works by itself or from inside Claude Code and Codex. It is not built by the
OpenCode team and is not affiliated with OpenCode or Anomaly. See [NOTICE](NOTICE).

## Install

macOS on Apple silicon, and Linux on arm64 or x64 (glibc):

```sh
curl -fsSL https://raw.githubusercontent.com/vinilpolepalli/judecode/main/install | sh
```

This needs `curl` and `tar`, and nothing else: no Bun, Node, Python or GPU. It downloads one program (about 100 MB),
checks its SHA-256, puts it in `~/.jude-code/bin` and adds that folder to your `PATH`. `sh install --help` lists the
options.

```sh
judecode update              # the latest release; --check only looks
judecode uninstall           # the program, the background improver, the Claude Code add-on and the PATH line
judecode uninstall --purge   # and everything it recorded, in ~/.jude-code
```

From source, with [Bun](https://bun.sh) 1.4.4 or newer: `git clone https://github.com/vinilpolepalli/judecode && cd judecode && bun install && ./bin/judecode`.

## Start

```sh
cd my-project
judecode
```

The first run looks for model access you already have and asks which one to use: `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`
in your environment, an AWS profile for Amazon Bedrock, or an API key that Codex or OpenCode saved. It shows where each
one is, never its value. If there is none, it helps you sign in with ChatGPT or add a key for another provider. Then it
asks what it may keep on your computer. `judecode setup` asks again later, and `judecode setup --yes` takes the first
one it finds without questions.

For one task without the terminal UI: `judecode run "fix the failing test in parser.ts"`. It ends with the answer, unless a
command is still working in the background, such as a long test suite. Then it waits up to 30 minutes, so that the agent
gets the result; `--wait 5` makes that 5 minutes. It does not wait for a server, or for a command that has done nothing
for a minute. Those keep running after it ends, and it prints how to stop each one.

**Fast mode** runs Claude Sonnet 5.5 at medium effort, for when you want speed more than solves. In [our
test](#results) a typical short task took 0.61 of the time it took OpenCode (0.38 over all tasks together) and cost
less than half, but fast mode solved 6.3 points fewer tasks. So it is off by default. No other model has it.

- For one task: `judecode run --fast "..."`.
- In the terminal UI: `/fast` switches it on or off, best at the start of a session. The terminal UI remembers the choice
  for new sessions. On Amazon Bedrock, changing the effort in the middle of a session costs extra: the next message writes
  the whole conversation to the cache again, and judecode says so when you do it.
- As a setting for both: `judecode config fast on`. An effort you pick yourself goes first.

A Claude Pro or Max plan cannot be used here, because Anthropic does not allow plan sign-in in other apps.

## Use it from Claude Code or Codex

There are two pieces, and neither makes Claude Code or Codex itself cheaper or faster.

**The skill** lets either of them hand a whole task to judecode and check the result. The task runs on your own API key,
not on your plan.

```sh
mkdir -p ~/.claude/skills/judecode && judecode skill > ~/.claude/skills/judecode/SKILL.md    # Claude Code
mkdir -p ~/.agents/skills/judecode && judecode skill > ~/.agents/skills/judecode/SKILL.md    # Codex
```

**The add-on** is for Claude Code only. It logs each step of your sessions in that project into judecode's local log, and
adds a tool for each commit-message model you have trained. It includes the skill.

```sh
cd my-project
judecode claude-code install      # prints every change; --dry-run writes nothing
judecode claude-code uninstall    # removes exactly what install added
```

| | judecode | The skill | The add-on |
| --- | --- | --- | --- |
| Short prompt | yes | for the tasks handed over | no |
| Logs steps on this computer | yes | the tasks handed over | yes |
| Billed to | your key or ChatGPT plan | the same, plus the session that hands over | your Claude Code account |

Details: [packages/jude/CLAUDE_CODE.md](packages/jude/CLAUDE_CODE.md).

## Experiment: learn from your past sessions

An agent keeps deciding small things. Is the work finished? Does the model need all of this output? The idea is to train
small models for such choices on your own past sessions, so that the large model is asked less often.

**It does not help yet.** A model is switched on only after it passes a test on sessions it never saw. On our own sessions
none has passed, so all of them are off, and the model you pick decides everything.

```sh
judecode learn               # reads the Claude Code, Codex, OpenCode and saved Capy sessions on this computer
judecode decisions train     # trains and tests, in seconds, without a GPU or a server
judecode status              # what passed, and why the rest is off
```

All of this runs on your computer. With your consent, the background improver repeats it when the computer is idle:
`judecode daemon start|stop|status`. `judecode learn --help` has the ways to leave sessions or projects out.

## What leaves your computer

There is no telemetry, no analytics and no account. Your prompts and code go to the model provider you chose. When the
agent searches the web or opens a page, the search text or the address goes to that service. The first time the terminal
UI shows code in a language, it downloads that language's syntax highlighting from GitHub.

A task makes one request for each step of the agent. A new session makes one more, which sends your first message to a
small model of the family you chose for a session title: Claude Haiku if you use Claude, GPT Luna if you use GPT, and
otherwise your own model. Subagents, and long sessions that have to be summarised, make requests of their own. Every
request is in `judecode calls`, with its cost.

**Keep-alive sends a few more requests while a session waits.** A provider saves your conversation for a few minutes, so
that sending it again costs less. With Claude models, when a session has sent nothing for four and a half minutes because
you are away or a command runs long, judecode sends the saved conversation once more and asks for a one-word answer. That
renews the saved copy and costs less than having everything saved again. It stops 30 minutes after the last real request,
when a subagent or a `judecode run` has given its answer, or once these requests have cost as much as saving again would.
If a pause does outlast the saved copy, that session is saved for an hour at a time from then on, with a request every 54
minutes for up to three hours. Keep-alive is on by default. To turn it off, put this in
`~/.jude-code/config/opencode.json`, beside what is already there:

```json
{ "warming": false }
```

No prompt is sent twice to collect data: only the setting `JUDE_TIER_PROBE`, which is off, sends copies of your prompts to
a cheaper model to compare the two.

What it keeps is in `~/.jude-code` (or `JUDE_CODE_HOME`): your sessions, `calls.db` with each model call, tool step and
outcome (full text by default, with keys, tokens and passwords removed before anything is written), what `judecode learn`
made of your sessions, and your settings and sign-ins.

**Long sessions are summarised.** The model reads the whole conversation again at every step. At 250,000 tokens, or sooner
where a model charges more for long prompts, judecode therefore replaces the older part with a summary. To move that point,
put `compaction.limit` in `~/.jude-code/config/opencode.json`, beside what is already there: a number of tokens from
20,000, or `false` to wait until the model's window is nearly full.

```json
{ "compaction": { "limit": 400000 } }
```

**A summarised session leaves a plain-text copy of the conversation on your disk.** It is in `~/.jude-code/data/history`, so
that the agent can search it for details the summary left out. It has every message and command, and the output the model
saw. Nothing is removed: unlike in `calls.db`, a key or password that was printed is still in it. Only your user account can
read it. It is deleted with the session, or 30 days after the session was last summarised (when judecode next runs). To
leave it out, set `JUDE_COMPACTION_RECORD=off` and run `judecode service restart`. The agent then has only the summary and
forgets more.

| | |
| --- | --- |
| `judecode config log off` | keep only prompt templates, not the full text |
| `JUDE_CALL_LOG=off` | the agent writes nothing to `calls.db` |
| `JUDE_COMPACTION_RECORD=off` | no plain-text copy of a summarised session |
| `judecode config improver off` | no background improver |
| `judecode config decisions off` | no trained decision model acts, even one that passed its test |
| `"warming": false` in the config file | no keep-alive requests |
| `JUDE_SLIM=off` | OpenCode's longer prompt and tools in place of the short ones |
| `judecode config fast on` | [fast mode](#start) for new sessions |
| `JUDE_CC_HOOKS=off` | the Claude Code add-on logs nothing |

Two OpenCode features that contact OpenCode's servers are off in this fork: the update check and the refresh of the model
catalog, which comes with the program instead. `OPENCODE_DISABLE_MODELS_FETCH=0` turns the refresh on.

## Results

On 22 December 2026 we tested both modes on 150 bug fixes from SWE-bench Verified that had not been used to build
judecode, with two runs of each. The plan and its two claims, one for each mode, were fixed before the first run. Both
claims held. The results were measured on build bf13a4666a, and release 0.2.0-alpha.1 differs from it only by an unused
package that was taken out and an added licence file.

| Agent | Solved | Cost per task | Time per task |
| --- | --- | --- | --- |
| **judecode, normal mode** | 252 of 300, 84.0% | $0.036 | 31 s |
| **judecode, fast mode** | 236 of 300, 78.7% | $0.026 | 13 s |
| Claude Code 2.1.355 | 237 of 300, 79.0% | $0.071 | 21 s |
| Codex 0.179.0 | 232 of 300, 77.3% | $0.054 | 17 s |
| OpenCode 2.6.7 | 255 of 300, 85.0% | $0.058 | 34 s |
| OpenCode 2.6.7 at medium effort | 236 of 300, 78.7% | $0.046 | 21 s |
| pi 1.11.0 | 235 of 300, 78.3% | $0.026 | 14 s |
| mini-swe-agent 3.1.0 | 263 of 300, 87.7% | $0.043 | 41 s |

All of them ran Claude Sonnet 5.5 on Amazon Bedrock, except Codex, which only runs OpenAI's models: it ran GPT-6.2
Sol, which has the same list price. Each agent ran as it ships, apart from the effort where the name says so. Cost is
at list price, and cost and time are averages over all runs. Square brackets below are 95% intervals.

![Bar chart of the average cost per short coding task, with the share of tasks solved. pi 2.6¢, 78.3%; Jude Code fast 2.6¢, 78.7%; Jude Code normal 3.6¢, 84.0%; mini-swe-agent 4.3¢, 87.7%; Codex 5.4¢, 77.3%; OpenCode 5.8¢, 85.0%; Claude Code 7.1¢, 79.0%. 150 SWE-bench Verified tasks, 2 runs each, all on Claude Sonnet 5.5 except Codex, on GPT-6.2 Sol.](benchmarks/graphs/cost.png)

![Bar chart of the time on a typical short coding task (geometric mean), then the average time and the share solved. Jude Code fast 9.8 s, 13 s, 78.7%; OpenCode, medium effort 10.9 s, 21 s, 78.7%; pi 10.9 s, 14 s, 78.3%; Claude Code 12.3 s, 21 s, 79.0%; Codex 14.6 s, 17 s, 77.3%; Jude Code normal 15.0 s, 31 s, 84.0%; OpenCode 16.0 s, 34 s, 85.0%. Fast mode runs at medium effort, which is most of its lead over OpenCode. 150 SWE-bench Verified tasks, 2 runs each, all on Claude Sonnet 5.5 except Codex, on GPT-6.2 Sol.](benchmarks/graphs/speed.png)

- **Normal mode costs less. It is not faster.** A task cost 0.51 of what it cost with Claude Code, 0.67 of Codex and
  0.62 of OpenCode. Normal mode solved 1.0 point fewer than OpenCode, the best of the three [-4.0, +1.7]. A typical
  task took 1.22 times as long as with Claude Code, 1.03 times Codex and 0.94 of OpenCode; all tasks together took
  1.48, 1.86 and 0.91. On the longest third of these tasks the lead in cost over Codex was within chance: 0.90
  [0.80, 1.02].
- **Fast mode costs less and is faster on a typical task, but it solves fewer.** A task cost 0.36 of Claude Code, 0.48
  of Codex and 0.45 of OpenCode. A typical task took 0.80, 0.67 and 0.61 of their time; all tasks together took 0.61,
  0.76 and 0.38. Fast mode solved 6.3 points fewer than OpenCode [-10.0, -3.0], and about as many as Claude Code and
  Codex.
- **Most of fast mode's speed is the effort setting.** OpenCode at medium effort, which any OpenCode user can choose,
  already takes 0.68 of OpenCode's time on a typical task and solves the same 6.3 points fewer. Against that, fast
  mode takes 0.90 of the time on a typical task (0.61 over all tasks together), at 0.56 of the cost.
- **pi and mini-swe-agent each match or beat it on one count.** pi costs the same as fast mode and solves as many.
  mini-swe-agent solves 3.7 points more than normal mode [0.7, 6.7]; it costs more and takes about twice as long on a
  typical task. With other models, Claude Code on Opus 5.5 solved the most (89.3%, $0.176 a task, one run of each) and
  OpenCode on Haiku 5.5 cost the least (76.3%, $0.005).

**On longer tasks the results did not repeat.** We also ran 41 tasks from Terminal-Bench 2.1, once each. Neither mode
was cheaper or faster than Codex: in total, normal mode cost 1.81 times as much and fast mode 1.09 times, and a
typical task took 2.25 and 1.92 times as long. Normal mode was not clearly cheaper than Claude Code, 1.04
[0.76, 1.32], or OpenCode, 0.96 [0.76, 1.19], either. Fast mode did cost less than those two (0.62 and 0.58), but it
was not clearly faster than Claude Code. 41 tasks with one run each cannot rank agents.

![Two bar charts for longer tasks, average cost and time on a typical task (geometric mean). Jude Code did not beat Codex on either. Codex: 7.7¢, 24.3 s typical, 67 s average, 31 of 41 solved. Jude Code fast: 8.4¢, 46.6 s typical, 184 s average, 35 of 41 solved. Jude Code normal: 13.9¢, 54.7 s typical, 130 s average, 37 of 41 solved. 41 Terminal-Bench 2.1 tasks, 1 run each, all on Claude Sonnet 5.5 except Codex, on GPT-6.2 Sol. Too few tasks to rank tools.](benchmarks/graphs/longer-tasks.png)

**Building small web pages from scratch.** We also gave four setups the same six requests, three runs each. Fast mode
took 0.62 of Claude Code's time and 0.49 of its cost on the same model, but passed fewer checks: 157 of 177, against
173. Codex took 0.76 of fast mode's time, cost less and passed 162. Normal mode was the slowest and the most
expensive: 1.64 times what Claude Code cost. Three runs per request are a demo, not a benchmark.
[Every run](benchmarks/demos) is in this repository.

**What this does not show.** The SWE-bench tasks are short: no request of either mode was longer than 28,429 tokens,
so this says nothing about sessions of hours. They are also old and public, so the models may have seen the fixes. No
trained decision model was on. The savings come from the shorter prompt and other plain engineering, and in fast mode
partly from the effort setting.

The [plan](benchmarks/PLAN.md), the [full results](benchmarks/RESULTS.md) and [every run](benchmarks/runs.csv) are in
this repository.

**Keep-alive** was measured by itself. One long session, built to have three waits of seven minutes, cost $0.46 with
it and $0.92 without, in one run each. A session without long waits saves nothing.

## Optional: train a commit-message model (Apple silicon)

Nothing above needs this, and the installer leaves it out. `sh ~/.jude-code/install.sh --training` adds
[mlx-lm](https://github.com/ml-explore/mlx-lm) in a Python environment of its own (about 2 GB, needs
[uv](https://docs.astral.sh/uv/)). Then `judecode models build commit-message` trains a small model on commit messages you
kept, tests it on commits it never saw against Claude, and offers it to `judecode commit` and the Claude Code add-on only
if it does at least as well. That test calls Claude on your `ANTHROPIC_API_KEY` and stops at `JUDE_SPEND_CAP_USD` ($2).

By default a commit message you kept counts as yours even if an AI drafted it. OpenAI's and Anthropic's terms restrict
using their output to build competing models. Whether that applies to your own commit messages is your call:
`--labels human` leaves AI-written ones out. See
[packages/jude/CLAUDE_CODE.md](packages/jude/CLAUDE_CODE.md#labels-kept-text-ai-drafted-included-never-judes-own-suggestions).

## Configuration

Jude Code reads OpenCode's configuration format (`opencode.json`, and `.opencode/` in a project), so OpenCode's
[documentation](https://opencode.ai/docs/) applies to agents, tools, permissions, MCP servers and themes. Global
settings live in `~/.jude-code/config`. OpenCode's hosted features (the Zen and Go gateways, OpenCode Console,
session sharing, remote access through its relay, self-update) are not available in this fork.

## Licence

MIT. See [LICENSE](LICENSE) (OpenCode's licence, kept unchanged) and [NOTICE](NOTICE). The programs contain software by
others, some of it under other licences: [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES) has the list and the texts.
