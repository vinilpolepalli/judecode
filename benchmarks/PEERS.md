# Jude Code beside jcode, Crush, Goose and Grok Build

Run on 23 Dec 2026, 20:50 UTC, to 24 Dec, 00:07 UTC, by a plan that was fixed before the first task. Same 150 SWE-bench Verified
tasks, prompt, containers, limits, price list and grader as the test of 22 Dec, which [PLAN.md](PLAN.md) and
[RESULTS.md](RESULTS.md) describe. The numbers of Jude Code (build bf13a4666a, version 0.2.0-alpha.1), Claude Code and the other tools
of that day are those of 22 Dec. Every new run is in [runs-peers.csv](runs-peers.csv).

## Verdict

- **Jude Code fast is the cheapest tool in the table together with pi**, and no tool is clearly faster on a typical task.
- **jcode is as fast as Jude Code fast and solves as many tasks, but costs 3.3 times as much.**
- **Goose, Crush and Grok Build solve about as many tasks as Jude Code normal**, for 1.35 to 2.7 times the money.
- **Jude Code is not the best tool on every count.** pi costs the same as fast mode, and seven of the nine other tools solve as many tasks
  as fast mode or more.
- **Jude Code loses on start time and memory**, to jcode most of all.

## Every tool against Claude Code

Typical time is the geometric mean over the tasks, so one very long task does not decide it. All on Claude Sonnet 5.5, except Codex on
GPT-6.2 Sol.

| Tool | Effort | Solved | Cost per task | Cost against Claude Code, on Bedrock | Typical time against Claude Code |
|---|---|---|---|---|---|
| **Jude Code fast** | medium | 78.7% | $0.026 | **64% cheaper** | **20% less** |
| pi | medium | 78.3% | $0.026 | 64% cheaper | 11% less |
| **Jude Code normal** | model's own | 84.0% | $0.036 | **49% cheaper** | 22% more |
| mini-swe-agent | model's own | 87.7% | $0.043 | 39% cheaper | 133% more |
| Goose (one run) | high | 84.0% | $0.049 | 32% cheaper | 14% more |
| Codex | low | 77.3% | $0.054 | 24% cheaper | 19% more |
| OpenCode | model's own | 85.0% | $0.058 | 19% cheaper | 30% more |
| Claude Code | medium | 79.0% | $0.071 | | |
| jcode | low | 78.7% | $0.087 | 22% dearer | 24% less |
| Crush (one run) | high | 84.7% | $0.087 | 22% dearer | 57% more |
| Grok Build (one run) | model's own | 86.0% | $0.098 | 38% dearer | 88% more |

Every cost and time difference in this table is outside chance (95%).

**These costs hold for Amazon Bedrock, where every tool ran.** On Anthropic's own API Claude Code costs less, so the savings against
it are smaller there: see [OPUS56.md](OPUS56.md).

**They are also from an empty prompt cache.** [COLD-CACHE.md](COLD-CACHE.md) calculates a warm one, but not for the four new tools.

## The four new tools, with 95% intervals

A ratio below 1 means cheaper or faster than the tool in the heading.

| Over Claude Code | Cost | Typical time | Total time | Solved, points |
|---|---|---|---|---|
| jcode | 1.22 [1.18, 1.26] | 0.76 [0.70, 0.82] | 0.57 [0.36, 0.82] | -0.3 [-3.3, +2.7] |
| Goose | 0.68 [0.64, 0.73] | 1.14 [1.04, 1.25] | 1.32 [1.05, 1.76] | +5.0 [+0.3, +10.0] |
| Crush | 1.22 [1.18, 1.26] | 1.57 [1.42, 1.75] | 1.64 [1.12, 2.42] | +5.7 [+1.7, +10.0] |
| Grok Build | 1.38 [1.32, 1.44] | 1.88 [1.72, 2.07] | 2.33 [1.82, 2.74] | +7.0 [+2.3, +12.0] |

| Over Jude Code fast | Cost | Typical time | Total time | Solved, points |
|---|---|---|---|---|
| jcode | 3.34 [3.13, 3.57] | 0.95 [0.90, 1.00] | 0.93 [0.81, 1.06] | 0.0 [-3.0, +3.0] |
| Goose | 1.88 [1.77, 2.00] | 1.42 [1.28, 1.60] | 2.17 [1.56, 3.05] | +5.3 [+0.7, +10.3] |
| Crush | 3.36 [3.15, 3.57] | 1.97 [1.76, 2.22] | 2.69 [2.02, 3.52] | +6.0 [+2.0, +10.3] |
| Grok Build | 3.78 [3.53, 4.03] | 2.35 [2.10, 2.66] | 3.83 [2.29, 6.88] | +7.3 [+2.7, +12.3] |

| Over Jude Code normal | Cost | Typical time | Total time | Solved, points |
|---|---|---|---|---|
| jcode | 2.40 [2.20, 2.62] | 0.62 [0.56, 0.69] | 0.38 [0.21, 0.64] | -5.3 [-9.7, -1.3] |
| Goose | 1.35 [1.26, 1.45] | 0.93 [0.86, 1.02] | 0.89 [0.65, 1.35] | 0.0 [-3.7, +3.7] |
| Crush | 2.41 [2.23, 2.61] | 1.29 [1.19, 1.40] | 1.11 [0.68, 1.84] | +0.7 [-2.7, +3.7] |
| Grok Build | 2.71 [2.54, 2.91] | 1.54 [1.44, 1.66] | 1.58 [1.41, 1.76] | +2.0 [-1.3, +5.7] |

## How the four new tools were set up

As shipped: no effort, step limit, tool or prompt was changed. All permissions were granted, updates and telemetry were off, each run had a
fresh home folder, and the containers had no internet.

| Tool | Version | Effort it sends | First prompt, tokens | What had to be set |
|---|---|---|---|---|
| jcode | 1.11.7 | low | about 14,300 | the address of the model. Its arm64 program needs a newer glibc than the task images have, so it ran with the host's |
| Crush | 1.1.0 | high | about 19,400 | the address; Claude Haiku 5.5 to name the session, which is cheaper than its own choice |
| Goose | 1.64.0 | high | about 6,700 | the address |
| Grok Build | 1.0.116 | none, so the model's own | about 17,000 | the address; Claude to name the session, because its own choice is a Grok model |

**These efforts are what the users of each tool get, and they are not the same setting.** This test can't say how jcode would do at
medium effort, for example.

## Where another tool is better

- **jcode is faster than Jude Code normal**, by 38% on a typical task, and solves 5.3 points fewer. Against fast mode its 5% shorter time is
  within chance, and it ran on another day.
- **Goose, Crush and Grok Build solve 5 to 7 points more than Jude Code fast.** They match normal mode.
- **mini-swe-agent still solves the most** on Sonnet 5.5, and pi still costs what fast mode costs.

## Why jcode costs so much

77% of its cost is storing its prompt of about 14,500 tokens in the model's cache for one hour, which costs more than the usual five minutes.
Jude Code's first prompt is about 3,100 tokens. At the five-minute price jcode would cost $0.062 per task: 13% less than Claude Code and
still 2.4 times Jude Code fast. In long sessions with pauses the one-hour cache can pay off. This test has none.

## Start time and memory

On one arm64 Linux server, at an empty prompt. Start: median of ten, with nothing of the tool running before. Memory: median of five,
the proportional share (PSS) of every process the tool starts. Every start and trial is in [start-memory.json](start-memory.json).
Jude Code is the build of 22 Dec with its classic terminal UI. The new UI of 0.2.0-alpha.2 was not measured.

| Tool | Ready to type | One session | Each further session |
|---|---|---|---|
| Codex | 20 ms | 373 MB | 19 MB |
| jcode | 27 ms | 80 MB | 6 MB |
| Grok Build | 52 ms | 116 MB | 7 MB |
| Crush | 83 ms | 89 MB | 28 MB |
| Goose | 124 ms | 48 MB | 16 MB |
| Claude Code | 260 ms | 145 MB | 32 MB |
| pi | 307 ms | 120 MB | 70 MB |
| **Jude Code** | **562 ms** | **390 MB** | **112 MB** |
| OpenCode | 562 ms | 397 MB | 108 MB |

Jude Code's memory includes the background learner that its default setup starts. Without it, one session takes 319 MB. Claude Code's
starts varied from 190 to 447 ms; the other tools' were steady.

## Checks

- **Runs:** 810 of 810, all graded, none lost to our host, none repeated. 60 of them are the drift check below, whose runs are not in the
  file.
- **Two runs broke by the tool's own doing** and count as they stand, as on 22 Dec. jcode sent back a changed conversation, which the model
  refused (django-16082, one of 300 runs). Grok Build waited 30 minutes for a test it had started itself and hit the 40-minute limit
  (sympy-16597, a task on which three arms hit the same limit on 22 Dec).
- **What was loaded:** nothing from outside the container. The audit flags one foreign path, which is in the text of the task itself.
- **Drift:** Jude Code fast and pi ran again on 30 of the tasks. Cost 0.87 [0.70, 1.03] and 1.03 [0.94, 1.14] of their 22 Dec runs, typical
  time 0.94 [0.81, 1.05] and 0.97 [0.91, 1.04], solved 3.3 points fewer each. All within chance. Thirty tasks can't rule out a shift of a few
  percent.
- **jcode's two runs alone** give the same picture: cost 1.22 and 1.22 of Claude Code, typical time 0.76 and 0.76.
- **A second calculation**, written separately, gives the same ratios.
- **Crush is priced slightly too low:** in two runs it quit while a call was open, and that call is missing. With it, Crush costs $0.0875
  instead of $0.0872.
- **Tokens against CloudWatch: not checked**, because other work used the same models in the same minutes. On 18 test calls the meter matched
  what Bedrock reported.

## What this does not show

- The four new tools ran one day after the others. Crush, Goose and Grok Build ran once per task, not twice, because two runs of all four would
  have passed the budget.
- Each tool ran at the effort it ships with. jcode at medium effort was not measured.
- These are short tasks on old public code. They say nothing about sessions of hours.
- The four tools reached the model through Anthropic's message format, the others through their own Bedrock support. Without this jcode and Crush
  would have run without a cache.
