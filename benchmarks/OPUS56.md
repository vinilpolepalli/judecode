# Jude Code and Claude Code on Opus 5.6, on Anthropic's own API

Run on 24 Dec 2026, 02:22 to 05:22 UTC, by a plan that was fixed before the first task. The tasks, prompt, containers, limits and
grader are those of the test of 22 Dec, which [PLAN.md](PLAN.md) and [RESULTS.md](RESULTS.md) describe. That test ran on Amazon
Bedrock. This one ran on Anthropic's API. Every run is in [runs-opus56.csv](runs-opus56.csv).

## Verdict

**On Opus 5.6, Jude Code at medium effort is 8% cheaper than Claude Code, not faster, and solves about as many tasks.** The large lead
it has on Sonnet 5.5 on Bedrock does not carry over.

| | Solved | Cost per task | Cost per solved task | Average time | Typical time |
|---|---|---|---|---|---|
| Jude Code at medium effort | 124 of 138, 89.9% | $0.160 | $0.178 | 107 s | 48 s |
| Claude Code | 125 of 138, 90.6% | $0.174 | $0.192 | 104 s | 45 s |

| Jude Code over Claude Code | Ratio, 95% interval | |
|---|---|---|
| cost | 0.92 [0.85, 0.99] | 8% cheaper |
| typical time | 1.06 [0.96, 1.16] | no clear difference |
| total time | 1.03 [0.86, 1.24] | no clear difference |
| solved | -0.7 points [-5.1, +3.6] | no clear difference |

Typical time is the geometric mean. Both solved 120 of the tasks. Jude Code alone solved 4, Claude Code alone 5.

**138 of the 150 tasks.** The runs cost more than we expected and reached the limit we had set beforehand, so the last 12 tasks of the
random order were not started in either tool.

## Why the lead is small

- **Anthropic's shared cache helps Claude Code.** On Anthropic's own API, Claude Code reads 11,909 tokens of its fixed prompt from a
  cache that all its users share. It did so in every run, the first included. On Opus 5.6 they cost $0.20 per million tokens to read and
  $5 to store. Without that, Claude Code would have cost about $0.231 per task and Jude Code would be 31% cheaper: 0.69 [0.64, 0.74].
  This is calculated, not measured.
- **Its smaller prompt is Jude Code's main advantage**, about 3,100 first tokens against 18,200. The shared cache takes most of that
  away.
- **The rest is about equal.** Jude Code wrote 3,219 tokens per task, Claude Code 3,055. Jude Code waited 8% longer for the model on a
  typical task (1.08 [1.03, 1.13]).

## What this means for the Sonnet 5.5 numbers

**"64% cheaper than Claude Code" was measured on Amazon Bedrock, which has no such shared cache.** On Anthropic's own API the lead on
Sonnet 5.5 should be smaller too. If the same 11,909 tokens were read from the shared cache there, Claude Code would cost about $0.043
instead of $0.071 per task. Fast mode would then be about 39% cheaper instead of 64%, and normal mode about 15% instead of 49%.
**This is an estimate. We did not run Sonnet 5.5 on Anthropic's API.**

## Setup

- **Jude Code** is build bf13a4666a, version 0.2.0-alpha.1, with medium effort set by hand. That build does not know Opus 5.6, so its
  settings got one entry for it. **Claude Code** is 2.1.355 at its own default effort, which is medium too.
- **It is not fast mode.** Fast mode exists for Sonnet 5.5 only.
- **Normal mode was not run.** It sends Opus 5.6 no effort. Anthropic's documentation gives medium as the default then, so it should
  behave the same.
- One run per task and tool, four at a time. For each task the two tools ran back to back, in random order.
- Prices are Anthropic's list prices on 24 Dec 2026.

## Checks

- **Runs:** 276 of 276 ended normally and were graded. None was repeated, no model call failed, and no web search was tried.
- **What was loaded:** nothing from outside the containers.
- **A second calculation**, written separately, gives the same ratios. The cost of the runs equals the sum of their calls.
- **Caches:** Jude Code started cold in every run. In 134 of 138 runs Claude Code also read 1,609 tokens left by the run before, worth
  $0.008. If Jude Code had started on its own warm cache, as in back-to-back work, it would have cost up to $0.013 less per task. So
  these choices favour Claude Code a little.
- **Not checked:** the dollars are list prices times the usage that Anthropic returned. They were not compared with the bill.

## What this does not show

- Times and dollars can't be compared with the Sonnet 5.5 tables. Those runs were on Bedrock, on another day, and without the shared
  cache.
- One run per task, short tasks, old public code. Two or more runs would narrow the intervals.
