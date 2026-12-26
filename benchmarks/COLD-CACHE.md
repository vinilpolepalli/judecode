# What a warm prompt cache would do to the costs

**Calculated on 26 December 2026 from the raw runs of 22 and 26 December, not measured.** No model was called for it.

Every run of these tests on Amazon Bedrock started with an empty prompt cache, like the first session of the day
([PLAN.md](PLAN.md) says how). This page works out the other end: every tool's session starts within minutes of its last one and
reads its whole fixed prompt from Bedrock's cache, where in our runs it had to store it first.

## Verdict

**Jude Code's lead shrinks against every tool with a long prompt. Fast mode stays clearly cheaper than Claude Code, Codex and
OpenCode. Normal mode stays cheaper than Claude Code and OpenCode, but no longer than Codex.** That is on the 150 short bug fixes.
On the 41 longer tasks, where Jude Code was not cheaper than Codex, [Codex's lead grows](#on-the-41-longer-tasks).

Cost of Jude Code divided by the cost of the other tool, with 95% intervals. Below 1, Jude Code is cheaper.

| Jude Code **fast** over | Cold cache, measured | Warm cache, calculated | In words |
|---|---|---|---|
| Claude Code | 0.36 [0.34, 0.38] | 0.51 [0.48, 0.54] | 49% cheaper instead of 64% |
| Codex | 0.48 [0.45, 0.52] | 0.66 [0.60, 0.74] | 34% cheaper instead of 52% |
| OpenCode | 0.45 [0.42, 0.48] | 0.54 [0.50, 0.59] | 46% cheaper instead of 55% |
| pi | 1.01 [0.98, 1.05] | 0.98 [0.93, 1.03] | no clear difference, as before |

| Jude Code **normal** over | Cold cache, measured | Warm cache, calculated | In words |
|---|---|---|---|
| Claude Code | 0.51 [0.47, 0.55] | 0.77 [0.70, 0.85] | 23% cheaper instead of 49% |
| Codex | 0.67 [0.61, 0.73] | 1.01 [0.91, 1.12] | **no clear difference** instead of 33% cheaper |
| OpenCode | 0.62 [0.59, 0.66] | 0.83 [0.78, 0.87] | 17% cheaper instead of 38% |
| pi | 1.41 [1.32, 1.50] | 1.49 [1.38, 1.62] | 49% dearer instead of 41% |

| [GPT-6.3 Astra](ASTRA.md), Jude Code at low effort over | Cold cache, measured | Warm cache, calculated | In words |
|---|---|---|---|
| Codex | 0.49 [0.47, 0.51] | 0.75 [0.70, 0.79] | 25% cheaper instead of 51% |

### On the 41 longer tasks

**With a warm cache, normal mode would cost about 2.5 times as much as Codex, and fast mode about 1.5 times.** Calculated in the same
way from the Terminal-Bench runs of 22 December, one per task, and not measured either.

| Jude Code on longer tasks | Cold cache, measured | Warm cache, calculated | In words |
|---|---|---|---|
| **Fast** over Codex | 1.09 [0.69, 1.63] | 1.47 [0.86, 2.35] | 47% dearer instead of 9%, neither outside chance |
| **Fast** over Claude Code | 0.62 [0.48, 0.78] | 0.76 [0.59, 0.96] | 24% cheaper instead of 38% |
| **Fast** over OpenCode | 0.58 [0.46, 0.68] | 0.63 [0.50, 0.74] | 37% cheaper instead of 42% |
| **Normal** over Codex | 1.81 [1.15, 2.62] | 2.53 [1.52, 3.88] | **153% dearer** instead of 81% |
| **Normal** over Claude Code | 1.04 [0.76, 1.32] | 1.30 [0.95, 1.71] | no clear difference, as before |
| **Normal** over OpenCode | 0.96 [0.76, 1.19] | 1.07 [0.85, 1.37] | no clear difference, as before |

The fixed prompts came out up to 4% smaller in these runs than in the table below. They were the same in every task, apart from the
working folder in one task and, for Codex, the time zone in four.

**Not to be mixed up with the 39% and 15% that the [README](../README.md#results) estimates for Anthropic's own API.** There only
Claude Code's prompt was taken as warm, because Anthropic shares that cache between all users. Here every tool's prompt is warm.

## How it was calculated, the same for every tool

1. **The fixed prompt** is everything before the task: the tool list and the system prompt. Claude Code sends a further block after
   the task, which can't be reused and is not counted. The fixed part was the same in all runs of a tool, apart from the date, our
   random tag and one version line of Claude Code.
2. **Its size** comes from the tokens Bedrock returned for the first prompt, with a straight line fitted through all runs of the
   tool.
3. **The saving:** those tokens are priced as a cache read instead of a cache write. That is $0.10 instead of $2.50 per million
   tokens, and $0.40 instead of $10 on GPT-6.3 Astra. Everything else stays as it ran.
4. **Ratios and intervals** as in [RESULTS.md](RESULTS.md): 10,000 resamples of whole tasks.

| Tool | Fixed prompt, tokens | Cost per task, cold (measured) | Cost per task, warm (calculated) |
|---|---|---|---|
| Jude Code fast | 2,651 | $0.0260 | $0.0196 |
| Jude Code normal | 2,651 | $0.0361 | $0.0298 |
| pi | 2,350 | $0.0256 | $0.0200 |
| Codex, GPT-6.2 Sol | 10,163 | $0.0539 | $0.0295 |
| OpenCode | 9,087 | $0.0579 | $0.0360 |
| Claude Code | 13,654 | $0.0713 | $0.0385 |
| Jude Code at low effort, GPT-6.3 Astra | 2,858 | $0.0735 | $0.0460 |
| Codex, GPT-6.3 Astra | 9,122 | $0.1493 | $0.0617 |

**What it read:** 300 runs of each tool on the 150 tasks of 22 December, 41 of each on the longer tasks, and 40 of each on GPT-6.3
Astra. From each run it took the first request the tool sent, the token counts that Bedrock returned, and the cost. The raw
requests are not in this repository, so the script is not here either.

**You can redo the last step from the files that are here.** Take a tool's fixed prompt from the table, times $2.40 per million
tokens ($9.60 on GPT-6.3 Astra), off the cost of each of its runs in [runs.csv](runs.csv) and [runs-astra.csv](runs-astra.csv), and
divide the averages.

## Checks

- **The cold ratios** equal the published ones in [RESULTS.md](RESULTS.md) and [ASTRA.md](ASTRA.md).
- **A second way to size the fixed prompt**, by its share of the characters, moves no ratio by more than 0.02.
- **Claude Code's size has a real reading beside it.** On 24 December Anthropic's cache returned 13,518 tokens for the same block
  ([OPUS56.md](OPUS56.md)), 1% less than the 13,654 here.

## What this can't tell

- **None of these runs started warm**, so we have not seen how much each tool really reuses from one session to the next. If they
  all reuse about the same share, the truth for a user lies between the two columns.
- **Claude Code may reuse less.** A version line before its system prompt changes from task to task. Anthropic's API reused the
  prompt anyway. For Bedrock we don't know. If it could not, its cost would stay at $0.071 and Jude Code's lead would grow, not
  shrink.
- **The cache is short.** All Claude tools here stored for five minutes. OpenAI models on Bedrock keep it for 30 minutes.
- **Only the tools and tasks above are covered.** jcode, Goose, Crush and Grok Build, the web pages and the games are not.
- **The intervals cover the choice of tasks**, not whether the assumption holds.
- **Time** could change with a warm cache too. It was not calculated. Solves should not change.
