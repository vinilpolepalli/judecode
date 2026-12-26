# Jude Code

**Status: alpha.** Expect rough edges, breaking changes and missing pieces. Please file issues.

Jude Code (`judecode`) is a coding agent for the terminal. It is a fork of
[OpenCode](https://github.com/anomalyco/opencode) (MIT) with a much shorter prompt: the first request of a task is
about a third of the size of OpenCode's. Its terminal UI is the one of [Grok Build](https://github.com/xai-org/grok-build)
(Apache 2.0), changed to run on judecode's own engine. OpenCode's UI is included too.

On 150 short bug fixes a task cost over a third less than with OpenCode, and about as many were solved. Every run started with
an empty prompt cache. In sessions a few minutes apart we [calculate](benchmarks/COLD-CACHE.md) about 17% less. On 41 longer tasks
the saving did not show. See [Results](#results).

It can also train small decision models on your own past sessions, on your computer. That part is an experiment, and none
of these models makes a choice today: the model you pick decides everything. See [the experiment](#experiment-learn-from-your-past-sessions).

You bring your own model access, and it works by itself or from inside Claude Code and Codex. It is not built by the
OpenCode team or by SpaceXAI, and is not affiliated with either. See [NOTICE](NOTICE).

## Install

macOS on Apple silicon, and Linux on arm64 or x64 (glibc):

```sh
curl -fsSL https://raw.githubusercontent.com/vinilpolepalli/judecode/main/install | sh
```

This needs `curl` and `tar`, and nothing else: no Bun, Node, Python or GPU. It downloads one archive (110 to 125 MB) with
two programs, `judecode` and its terminal UI, checks its SHA-256, puts them in `~/.jude-code` and adds
`~/.jude-code/bin` to your `PATH`. `sh install --help` lists the options.

```sh
judecode update              # the latest release; --check only looks
judecode uninstall           # the program, the background improver, the Claude Code add-on and the PATH line
judecode uninstall --purge   # and everything it recorded, in ~/.jude-code
```

From source, with [Bun](https://bun.sh) 1.4.4 or newer: `git clone https://github.com/vinilpolepalli/judecode && cd judecode && bun install && ./bin/judecode`.
That opens the classic UI. [packages/pager](packages/pager/README.md) says how to build the new one.

## Start

```sh
cd my-project
judecode
```

The first run looks for model access you already have and asks which one to use: `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`
in your environment, an AWS profile for Amazon Bedrock, or an API key that Codex or OpenCode saved. It shows where each
one is, never its value. If there is none, it helps you sign in with ChatGPT or add a key for another provider. Then it
asks what it may keep on your computer, and whether it may learn from your past sessions. It gets ready while you watch,
or in the background if you press Enter and start working. `judecode setup` asks again later, and `judecode setup --yes`
takes the first one it finds without questions. An Anthropic API key that isn't tied to a workspace also needs
`ANTHROPIC_WORKSPACE_ID` set where judecode starts. If judecode's background server is running, as it is after you used the
classic UI, run `judecode service restart` once it is set.

**Two terminal UIs.** `judecode` opens the new one. The classic UI, which comes from OpenCode, is one flag away:

```sh
judecode --classic            # this time
judecode config ui classic    # from now on; "new" switches back
```

Both send the model the same requests and share your sessions, settings and sign-ins. The classic UI also opens by itself,
and says why, if the new one cannot start on your computer. A few commands, such as `/diff`, exist only there.

For one task without the terminal UI: `judecode run "fix the failing test in parser.ts"`. It ends with the answer, unless a
command is still working in the background, such as a long test suite. Then it waits up to 30 minutes, so that the agent
gets the result; `--wait 5` makes that 5 minutes. It does not wait for a server, for a browser it left open to test with,
or for a command that has done nothing for a minute, unless it sleeps for a set time before its next step. Those keep running after it ends, and it prints how to stop each one.

**Fast mode** runs Claude Sonnet 5.5 at medium effort, for when you want speed more than solves. In [our
test](#results) a typical short task took 0.61 of the time it took OpenCode (0.38 over all tasks together) and cost
less than half, but fast mode solved 6.3 points fewer tasks. That cost is from an empty prompt cache; with a warm one we
[calculate](benchmarks/COLD-CACHE.md) 0.54 of OpenCode's. Fast mode is off by default. No other model has it.

- For one task: `judecode run --fast "..."`.
- In the terminal UI: `/fast` switches it on or off, best at the start of a session. The terminal UI remembers the choice
  for new sessions. On Amazon Bedrock, changing the effort in the middle of a session costs extra: the next message writes
  the whole conversation to the cache again, and judecode says so when you do it.
- As a setting for both: `judecode config fast on`. An effort you pick yourself goes first.

**`direct`** is for building something new from one request, such as a game or a web page. It is a setting of Claude Sonnet 5.5 and of no
other model. The model starts to work without thinking first, and when it has built something with a screen, it is sent back once to use it
from start to end with the keys alone. Building three 3D games, it [cost 62% less than Claude Code and took 70% less time, and passed 119 of
126 checks against 125](#results). We measured that on Amazon Bedrock only, before judecode planned the look of what it builds.

- For one task: `judecode run --model amazon-bedrock/global.anthropic.claude-sonnet-5-5#direct "..."`. With an Anthropic API key the model is
  `anthropic/claude-sonnet-5-5#direct`.
- In the new terminal UI: `/effort direct`. In the classic UI: `/variants`, then `direct`. Both remember it: new sessions with Sonnet 5.5 start in
  `direct` until you pick another effort. "Default" in the same lists is normal mode.

**Pages, games and app screens.** When you ask for something people look at, judecode plans the look before it writes: the palette, the light,
the lettering and what you see first. You can read the plan in a comment at the top of the first file. This adds about 700 words to the prompt,
with every model. We tried it with Claude Sonnet 5.5 and GPT-6.2 Sol. Fast mode is the cheaper choice for pages:

| Claude Sonnet 5.5 on Amazon Bedrock | Without the plan | With it |
| --- | --- | --- |
| A page for a bakery, normal mode | $0.18, 87 s | $0.25, 127 s |
| The same page, fast mode | $0.07, 35 s | $0.08, 41 s |
| Three app screens together, normal mode | $1.21, 603 s | $1.38, 688 s |
| The same three, fast mode | $0.41, 191 s | $0.41, 193 s |

*One to three builds each, so this is not a benchmark. The wording changed a little after these builds.*

- It goes by the words of your request, in English. "Build a settings page" and "Build a todo web app" count, and so does asking to redesign a page.
  "Build a todo app" counts only in an empty folder. "Build a CLI todo app" and "Build a todo app for Android" do not count.
- In a folder that already has code it is rarely used for a new screen. "Build a settings page" works there, "Add a settings page" does not.
- Bug fixes are sent as before, and so is almost all other work on code you already have.
- Tables can still come out with a cut heading or label.
- `JUDE_LOOK=off` turns it off. If you use the classic UI, run `judecode service restart` after setting it.

For bug fixes and other work in code you already have, use normal or fast mode. We tried an earlier version of `direct` on 60 small bug
fixes: it cost more and took longer than fast mode and solved about as many. The version in this release has not been measured on bug fixes.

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

**It also runs inside [T3 Code](https://github.com/pingdotgg/t3code)**, an app that runs other coding agents. Set up judecode
first, so that it works in a terminal with your model. Then put this in `~/.t3/userdata/settings.json`, with the full path that
`which judecode` prints. If the file already has settings, add only the `jude_code` part.

```json
{
  "providerInstances": {
    "jude_code": {
      "driver": "acpRegistry",
      "displayName": "Jude Code",
      "enabled": true,
      "config": {
        "source": "local",
        "commandPath": "/full/path/to/judecode",
        "commandArgs": ["acp"]
      }
    }
  }
}
```

Start T3 Code and pick Jude Code as the agent. We tried this with T3 Code 0.1.17 on Linux, from the command line. We did not try
the Mac app.

## Experiment: learn from your past sessions

An agent keeps deciding small things. Is the work finished? Does the model need all of this output? The idea is to train
small models for such choices on your own past sessions, so that the large model is asked less often.

**It does not help yet.** A model is switched on only after it passes a test on sessions it never saw. On our own sessions
none has passed, so all of them are off, and the model you pick decides everything.

Setup asks before it reads the Claude Code, Codex, OpenCode and saved Capy sessions on this computer. If you agree, it
trains on them at once, and goes on in the background with every new session: a model is trained and tested again when it
has a tenth more examples. This needs no GPU or server. It runs at low priority, while you work too, and no message waits
for it. All of it stays on your computer.

```sh
judecode status              # when it last trained and on how much, what passed, and why the rest is off
judecode learn               # reads your past sessions now; --help has the ways to leave sessions or projects out
judecode decisions train     # trains and tests now
judecode config learn off    # reads no more sessions of your other agents
judecode learn --forget      # the same, and deletes what it learned and every small model
```

## What leaves your computer

There is no telemetry, no analytics and no account. Your prompts and code go to the model provider you chose. When the
agent searches the web or opens a page, the search text or the address goes to that service. Setup downloads the search
tool ripgrep from GitHub if you don't have it. The first time the classic UI shows code in a language, it downloads that
language's syntax highlighting from GitHub. The new UI has its highlighting built in and makes no connections of its own.

**Claude Opus 5.6 on Amazon Bedrock** works only after an administrator of the AWS account has set its data retention mode to
`aws_review`. AWS then keeps prompts and answers for up to 30 days and may review them. The setting is for the whole account in that
region. judecode never changes it, and says so when AWS refuses the model without it.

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
| `judecode config improver off` | no training in the background |
| `judecode config learn off` | new sessions of your other coding agents are not read |
| `judecode config decisions off` | no trained decision model acts, even one that passed its test |
| `"warming": false` in the config file | no keep-alive requests |
| `JUDE_SLIM=off` | OpenCode's longer prompt and tools in place of the short ones |
| `JUDE_LOOK=off` | no [plan for the look](#start) of a page, a game or an app screen |
| `judecode config fast on` | [fast mode](#start) for new sessions |
| `JUDE_CC_HOOKS=off` | the Claude Code add-on logs nothing |

Two OpenCode features that contact OpenCode's servers are off in this fork: the update check and the refresh of the model
catalog, which comes with the program instead. The one in 0.2.0-alpha.6 is from 24 December 2026.
`OPENCODE_DISABLE_MODELS_FETCH=0` turns the refresh on.

## Results

On 22 December 2026 we tested both modes on 150 bug fixes from SWE-bench Verified that had not been used to build
judecode, with two runs of each. The plan and its two claims, one for each mode, were fixed before the first run. Both
claims held. On 23 December we ran jcode, Goose, Crush and Grok Build on the same tasks.

**These results were measured on build bf13a4666a.** Release 0.2.0-alpha.1 differs from it only by an unused
package that was taken out and an added licence file. Release 0.2.0-alpha.2 has a new terminal UI, a new setup and fixes, 0.2.0-alpha.3
has changes in the engine, 0.2.0-alpha.4 has `direct`, 0.2.0-alpha.5 has a newer model list and more changes in the engine, and
0.2.0-alpha.6 plans the look of pages, games and app screens. We did not repeat the tests with them. In the cases we compared, a
task's first requests to Claude in fast and normal mode are the same.
The test on GPT-6.3 Astra further down is a separate one, on 0.2.0-alpha.5.

| Agent | Solved | Cost per task | Cost against Claude Code, on Bedrock | Time per task | Typical time against Claude Code |
| --- | --- | --- | --- | --- | --- |
| **judecode, fast mode** | 78.7% | $0.026 | 64% cheaper | 13 s | 20% less |
| **judecode, normal mode** | 84.0% | $0.036 | 49% cheaper | 31 s | 22% more |
| pi 1.11.0 | 78.3% | $0.026 | 64% cheaper | 14 s | 11% less |
| mini-swe-agent 3.1.0 | 87.7% | $0.043 | 39% cheaper | 41 s | 133% more |
| OpenCode 2.6.7 at medium effort | 78.7% | $0.046 | 35% cheaper | 21 s | 12% less |
| Goose 1.64.0 | 84.0% | $0.049 | 32% cheaper | 28 s | 14% more |
| Codex 0.179.0 | 77.3% | $0.054 | 24% cheaper | 17 s | 19% more |
| OpenCode 2.6.7 | 85.0% | $0.058 | 19% cheaper | 34 s | 30% more |
| Claude Code 2.1.355 | 79.0% | $0.071 | | 21 s | |
| jcode 1.11.7 | 78.7% | $0.087 | 22% dearer | 12 s | 24% less |
| Crush 1.1.0 | 84.7% | $0.087 | 22% dearer | 35 s | 57% more |
| Grok Build 1.0.116 | 86.0% | $0.098 | 38% dearer | 49 s | 88% more |

*Everything in this table ran on Amazon Bedrock: 150 SWE-bench Verified tasks on Claude Sonnet 5.5, cost at list price, each tool
at its default effort unless its name says otherwise. Two runs per task; Goose, Crush and Grok Build one. jcode, Goose, Crush and
Grok Build ran on 23 Dec 2026, the others on 22 Dec.*

Codex did not run Sonnet 5.5: it only runs OpenAI's models, so it ran GPT-6.2 Sol, also on Bedrock and at the same list price.
Cost and time per task are averages over all runs. Typical time is the geometric mean, so that a few very long tasks do not
decide it. Square brackets below are 95% intervals.

> **The saving depends on where Claude runs.** The numbers above are from Amazon Bedrock. On Anthropic's own API, Claude Code
> reads about 11,900 tokens of its prompt from a cache that all its users share, so it costs less there and judecode's lead is
> smaller. On 24 December we ran both on Claude Opus 5.6 on Anthropic's API, at medium effort, on 138 of the same tasks, once
> each. judecode cost 8% less [1%, 15%], took about as long and solved about as many (89.9%, Claude Code 90.6%). We have not
> measured Sonnet 5.5 there. From these numbers we estimate that fast mode would cost about 39% less than Claude Code there, not
> 64%, and normal mode about 15% less, not 49%.

> **Every run in the table above started with an empty prompt cache**, like the first session of the day. In sessions a few minutes
> apart, each tool can reuse its fixed prompt, and that helps tools with long prompts most. We
> [calculated the effect](benchmarks/COLD-CACHE.md) and have not measured it: fast mode would then cost about 49% less than Claude
> Code, not 64%. Normal mode would cost about 23% less than Claude Code, not 49%, and about the same as Codex.

![Bar chart of the average cost per task, cheapest first, with the share of tasks each tool solved. Title: Jude Code fast, on Amazon Bedrock, is 64% cheaper than Claude Code. pi 2.6¢, 78.3% solved; Jude Code fast 2.6¢, 78.7% solved; Jude Code normal 3.6¢, 84.0% solved; mini-swe-agent 4.3¢, 87.7% solved; Goose 4.9¢, 84.0% solved; Codex 5.4¢, 77.3% solved; OpenCode 5.8¢, 85.0% solved; Claude Code 7.1¢, 79.0% solved; jcode 8.7¢, 78.7% solved; Crush 8.7¢, 84.7% solved; Grok Build 9.8¢, 86.0% solved. 150 SWE-bench Verified tasks, two runs each (Crush, Goose and Grok Build: one). Claude Sonnet 5.5 on Amazon Bedrock; Codex on GPT-6.2 Sol. Cost at Amazon Bedrock list price.](benchmarks/graphs/cost.png)

![Bar chart of the time on a typical task, shortest first, with the share of tasks each tool solved. Title: Jude Code fast, on Amazon Bedrock, is 20% faster than Claude Code on a typical task. jcode 9.3 s, 78.7% solved; Jude Code fast 9.8 s, 78.7% solved; pi 10.9 s, 78.3% solved; Claude Code 12.3 s, 79.0% solved; Goose 14.0 s, 84.0% solved; Codex 14.6 s, 77.3% solved; Jude Code normal 15.0 s, 84.0% solved; OpenCode 16.0 s, 85.0% solved; Crush 19.3 s, 84.7% solved; Grok Build 23.1 s, 86.0% solved; mini-swe-agent 28.7 s, 87.7% solved. 150 SWE-bench Verified tasks, two runs each (Crush, Goose and Grok Build: one). Claude Sonnet 5.5 on Amazon Bedrock; Codex on GPT-6.2 Sol. Cost at Amazon Bedrock list price.](benchmarks/graphs/time.png)

![Scatter plot of the share of tasks solved against the average cost per task. Cost runs from zero, the share from 75% to 90%. Cheap and good is the top left. pi 2.6¢, 78.3%; Jude Code fast 2.6¢, 78.7%; Jude Code normal 3.6¢, 84.0%; mini-swe-agent 4.3¢, 87.7%; Goose 4.9¢, 84.0%; Codex 5.4¢, 77.3%; OpenCode 5.8¢, 85.0%; Claude Code 7.1¢, 79.0%; jcode 8.7¢, 78.7%; Crush 8.7¢, 84.7%; Grok Build 9.8¢, 86.0%. 150 SWE-bench Verified tasks, two runs each (Crush, Goose and Grok Build: one). Claude Sonnet 5.5 on Amazon Bedrock; Codex on GPT-6.2 Sol. Cost at Amazon Bedrock list price.](benchmarks/graphs/cost-vs-solved.png)

*In the graph above, the share of tasks solved starts at 75%, not at zero.*

- **Normal mode costs less. It is not faster.** A task cost 0.51 of what it cost with Claude Code on Bedrock,
  0.67 of Codex and 0.62 of OpenCode, all from an empty cache. With a warm one we [calculate](benchmarks/COLD-CACHE.md) 0.77, 1.01 and
  0.83, so no lead over Codex. Normal mode solved 1.0 point fewer than OpenCode, the best of the three [-4.0, +1.7]. A typical
  task took 1.22 times as long as with Claude Code, 1.03 times Codex and 0.94 of OpenCode; all tasks together took
  1.48, 1.86 and 0.91. On the longest third of these tasks the lead in cost over Codex was within chance: 0.90
  [0.80, 1.02].
- **Fast mode costs less and is faster on a typical task, but it solves fewer.** A task cost 0.36 of Claude Code on
  Bedrock, 0.48 of Codex and 0.45 of OpenCode, all from an empty cache. With a warm one we
  [calculate](benchmarks/COLD-CACHE.md) 0.51, 0.66 and 0.54. A typical task took 0.80, 0.67 and 0.61 of their time; all tasks
  together took 0.61, 0.76 and 0.38. Fast mode solved 6.3 points fewer than OpenCode [-10.0, -3.0], and about as many as Claude Code and
  Codex.
- **Most of fast mode's speed is the effort setting.** OpenCode at medium effort, which any OpenCode user can choose,
  already takes 0.68 of OpenCode's time on a typical task and solves the same 6.3 points fewer. Against that, fast
  mode takes 0.90 of the time on a typical task (0.61 over all tasks together), at 0.56 of the cost from an empty cache.
- **Other tools match or beat it on some counts.** pi costs the same as fast mode and solves as many. mini-swe-agent solves
  3.7 points more than normal mode [0.7, 6.7]; it costs more and takes about twice as long on a typical task. jcode is as fast
  as fast mode and solves as many, at 3.3 times the cost, and it is faster than normal mode. Goose, Crush and Grok Build solve
  5 to 7 points more than fast mode and about as many as normal mode, at 1.35 to 2.7 times the cost of normal mode. These costs
  are from an empty cache too, and we have not calculated them for a warm one, except pi's, which stays level with fast mode. With
  other models, Claude Code on Opus 5.5 solved the most (89.3%, $0.176 a task, one run of each) and OpenCode on Haiku 5.5
  cost the least (76.3%, $0.005).

**On GPT-6.3 Astra, against Codex.** On 26 December we ran release 0.2.0-alpha.5 and Codex on 40 of the same tasks.

| GPT-6.3 Astra at low effort, on Bedrock | Solved | Cost per task | Cost against Codex | Typical time |
| --- | --- | --- | --- | --- |
| Jude Code 0.2.0-alpha.5 (Codex 0.179.0) | 80.0% (77.5%) | $0.073 ($0.149) | 51% cheaper; [calculated](benchmarks/COLD-CACHE.md) about 25% with a warm cache, not measured | 14 s (13 s), no clear difference |

*40 of the 150 SWE-bench Verified tasks, one run each, 26 Dec 2026, on Amazon Bedrock at list price. Low effort is Codex's setting as
installed and was set by hand in Jude Code. Every run started with a cold cache. [The full results](benchmarks/ASTRA.md)*

**Jude Code starts slowly and uses a lot of memory.** It took 562 ms until we could type, and one session used 390 MB. OpenCode
was about the same. Claude Code took 260 ms and 145 MB, and jcode 27 ms and 80 MB. This was the classic UI; we have not measured
the new one yet.

![Two bar charts, quickest start first: milliseconds until a typed word shows, and megabytes of memory of one session at an empty prompt. Codex 20 ms, 373 MB; jcode 27 ms, 80 MB; Grok Build 52 ms, 116 MB; Crush 83 ms, 89 MB; Goose 124 ms, 48 MB; Claude Code 260 ms, 145 MB; pi 307 ms, 120 MB; Jude Code 562 ms, 390 MB; OpenCode 562 ms, 397 MB. Empty prompt on one arm64 Linux server. Start: median of 10. Memory: median of 5.](benchmarks/graphs/start-memory.png)

**On longer tasks the results did not repeat.** We also ran 41 tasks from Terminal-Bench 2.1, once each. Neither mode
was cheaper or faster than Codex: in total, normal mode cost 1.81 times as much and fast mode 1.09 times, and a
typical task took 2.25 and 1.92 times as long. Normal mode was not clearly cheaper than Claude Code on Bedrock, 1.04
[0.76, 1.32], or OpenCode, 0.96 [0.76, 1.19], either. Fast mode did cost less than those two (0.62 and 0.58), but it
was not clearly faster than Claude Code. 41 tasks with one run each cannot rank agents.

These costs are from an empty prompt cache too. With a warm one Codex's lead would grow: we
[calculate](benchmarks/COLD-CACHE.md#on-the-41-longer-tasks) that normal mode would then cost about 2.5 times as much as Codex, and
fast mode about 1.5 times. We have not measured it.

![Two bar charts for longer tasks: average cost per task, and time on a typical task (geometric mean). Title: Jude Code did not beat Codex on cost or time. Codex 7.7¢, 24.3 s on a typical task, 67 s on average, 31 of 41 solved; Jude Code fast 8.4¢, 46.6 s on a typical task, 184 s on average, 35 of 41 solved; Jude Code normal 13.9¢, 54.7 s on a typical task, 130 s on average, 37 of 41 solved. 41 Terminal-Bench 2.1 tasks, one run each. Claude Sonnet 5.5 on Amazon Bedrock; Codex on GPT-6.2 Sol. Cost at Amazon Bedrock list price. Too few tasks to rank tools.](benchmarks/graphs/longer-tasks.png)

**Building small web pages from scratch.** We also gave four setups the same six requests, three runs each. Fast mode
took 0.62 of Claude Code's time and 0.49 of its cost on the same model on Bedrock, but passed fewer checks: 157 of 177, against
173. Codex took 0.76 of fast mode's time, cost less and passed 162. Normal mode was the slowest and the most
expensive: 1.64 times what Claude Code cost there. Three runs per request are a demo, not a benchmark.
[Every run](benchmarks/demos) is in this repository. They are from before judecode planned the look of a page, which
[costs more in normal mode](#start), and we did not repeat them.

**Building 3D browser games from one prompt, with `direct`.** On 24 December [`direct`](#start) and Claude Code got the same three published
prompts, three runs each, both on Claude Sonnet 5.5 and Amazon Bedrock. judecode cost 62% less and took 70% less time, and passed 119 of
126 checks against Claude Code's 125. Since 0.2.0-alpha.6 judecode plans the look of a game first, and we did not repeat these runs.

| judecode against Claude Code | Cost | Time | Cheaper by | Less time by | Checks passed |
| --- | --- | --- | --- | --- | --- |
| **All 18 runs** | $11.73 against $31.42 | 7,099 s against 23,951 s | 62% | 70% | 119 against 125 of 126 |
| Torchlight Depths, a dungeon | $2.51 against $10.11 | 1,425 s against 6,225 s | 75% | 77% | 37 against 41 of 42 |
| Crazy Jetski Rider, a race | $1.79 against $2.52 | 1,053 s against 1,497 s | 28% | 29% | 41 against 42 of 42 |
| KITEWAKE, a run over kites | $7.43 against $18.79 | 4,621 s against 16,229 s | 60% | 71% | 41 against 42 of 42 |
| Repeat 1 | $5.12 against $10.60 | 2,916 s against 8,984 s | 51% | 67% | 40 against 42 of 42 |
| Repeat 2 | $3.55 against $10.74 | 2,251 s against 7,815 s | 66% | 71% | 40 against 42 of 42 |
| Repeat 3 | $3.06 against $10.07 | 1,932 s against 7,152 s | 69% | 72% | 39 against 41 of 42 |

- **Not every run was a win.** In the jetski's first repeat Claude Code was cheaper and faster.
- **What was wrong with judecode's games:** the third dungeon can't be played past level 2. None of its three dungeons has the pixel font the
  prompt asks for. In the second KITEWAKE the three marks that show where the wind lifts you are buried in the kite. In one jetski race
  the gates are flat pads on the water.
- **Claude Code's KITEWAKEs look clearly richer.** The checks don't judge that. One of its dungeons failed a check too: the hero stood still for
  about four minutes.
- **Two checks were close calls.** Had either gone the other way, judecode would be seven checks behind instead of six, and with both, eight.
- **We judged the games ourselves,** and knew which tool had built which.

**An earlier round of games, with four setups.** They got three other published prompts, three runs each, also on Amazon Bedrock. With GPT-6.2 Sol
at low effort, which is what Codex uses, judecode cost 36% less than Codex and took 39% less time. Its nine games passed 124 of 126 checks,
Codex's 122. judecode reached GPT over Bedrock's Converse API in these runs. Since 0.2.0-alpha.5 it uses the Responses API there,
where the account allows it, and we did not repeat the runs. On Claude Sonnet 5.5 judecode ran an earlier version of `direct`, which was not released. It cost 58% less than Claude Code and
took 42% less time, but its games were worse: 119 checks against 126, and two of the nine couldn't be finished. The savings differed a lot
between repeats, from 13% to 53% of the cost against Codex and from 50% to 63% against Claude Code. We don't add the two rounds together: the
prompts were different, and `direct` was changed in between.

[Every run of both rounds](benchmarks/GAMES.md) is in this repository, with its faults, also [as a file](benchmarks/runs-games.csv).

**What this does not show.** The SWE-bench tasks are short: no request of either mode was longer than 28,429 tokens,
so this says nothing about sessions of hours. They are also old and public, so the models may have seen the fixes. No
trained decision model was on. The savings come from the shorter prompt and other plain engineering, and in fast mode
partly from the effort setting.

The [plan](benchmarks/PLAN.md), the [full results](benchmarks/RESULTS.md) and [every run](benchmarks/runs.csv) are in
this repository. So are the [results of jcode, Goose, Crush and Grok Build](benchmarks/PEERS.md) and
[their runs](benchmarks/runs-peers.csv), the [results on Opus 5.6](benchmarks/OPUS56.md) and
[those runs](benchmarks/runs-opus56.csv), the [results on GPT-6.3 Astra](benchmarks/ASTRA.md) and
[those runs](benchmarks/runs-astra.csv), and the [calculation for a warm prompt cache](benchmarks/COLD-CACHE.md).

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
[documentation](https://opencode.ai/docs/) applies to agents, tools, permissions and MCP servers, and to the themes and
keys of the classic UI. The new UI has its own themes (`/theme`). Global settings live in `~/.jude-code/config`.
OpenCode's hosted features (the Zen and Go gateways, OpenCode Console, session sharing, remote access through its relay,
self-update) are not available in this fork.

## Licence

MIT, except `packages/pager`, the terminal UI, which is under the Apache License 2.0 like the program it comes from. See
[LICENSE](LICENSE) (OpenCode's licence, kept unchanged), [packages/pager/LICENSE](packages/pager/LICENSE) and
[NOTICE](NOTICE). The programs contain software by others, some of it under other licences:
[THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES) and, for the terminal UI,
[packages/pager/THIRD_PARTY_LICENSES](packages/pager/THIRD_PARTY_LICENSES) have the lists and the texts.
