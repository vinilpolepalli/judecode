# The sealed test: judecode's two modes against nine other arms

Run once, 22 Dec 2026 14:44 UTC to 23 Dec 03:34 UTC, by the frozen plan in [PLAN.md](PLAN.md). judecode is 0.2.0-alpha.1, the
file built for release with its shipped defaults: judecode-linux-arm64.tar.gz, SHA-256
100e57d8c7f61a5a0595f7e2691a92883abff455e982821afc7fd42fe1325a44. Nothing in the plan, the arms or the build changed after the
first task started. Every run is in [runs.csv](runs.csv).

The tested file came from build bf13a4666a. The files of the public release were built again and have other checksums. They
differ from the tested build only by an unused package that was taken out, `@anthropic-ai/claude-agent-sdk`, whose licence
gives us no permission to pass it on, and by an added licence file, THIRD_PARTY_LICENSES.

## Verdict

| | SWE-bench Verified, 150 tasks, two runs each (decides the claims) | Terminal-Bench 2.1, 41 tasks, one run each (decides nothing) |
|---|---|---|
| **Claim N, normal mode** | **holds**, every part | **does not point the same way**: only the solves part passes |
| **Claim F, fast mode** | **holds**, every part | **does not point the same way**: cheaper than Claude Code and OpenCode, not cheaper or faster than Codex |

No decision type was on. Every saving here is plain engineering or, in fast mode, partly the effort setting.

**Every cost here is from an empty prompt cache.** [COLD-CACHE.md](COLD-CACHE.md) calculates what a warm one would change.

## SWE-bench: each claim, part by part

A ratio below 1 means that judecode is cheaper or faster. Intervals are 95%.

| Part | Normal mode | | Fast mode | |
|---|---|---|---|---|
| cost over Claude Code | 0.51 [0.47, 0.55] | passes | 0.36 [0.34, 0.38] | passes |
| cost over Codex | 0.67 [0.61, 0.73] | passes | 0.48 [0.45, 0.52] | passes |
| cost over OpenCode | 0.62 [0.59, 0.66] | passes | 0.45 [0.42, 0.48] | passes |
| at least 30% under OpenCode | 0.62 | passes | 0.45 | passes |
| solves against the best rival, OpenCode | -1.0 points [-4.0, +1.7] | passes (-5 allowed) | -6.3 [-10.0, -3.0] | not claimed |
| typical time over Claude Code | 1.22 [1.14, 1.31] | not claimed | 0.80 [0.74, 0.85] | passes |
| typical time over Codex | 1.03 [0.93, 1.14] | not claimed | 0.67 [0.62, 0.73] | passes |
| typical time over OpenCode | 0.94 [0.88, 0.99] | not claimed | 0.61 [0.56, 0.66] | passes |
| total time over Claude Code / Codex / OpenCode | 1.48 / 1.86 / 0.91 | not claimed | 0.61 / 0.76 / 0.38 | printed only |

- **Fast mode's speed and solves belong together.** It solved 78.7% of its runs: 6.3 points fewer than OpenCode, level with
  Claude Code (79.0%) and Codex (77.3%).
- **Normal mode is not faster** than Claude Code or Codex.
- **Each of the two runs alone gives the same verdict** on every part.

**Cost by task length**, over Claude Code / Codex / OpenCode. Both modes are cheaper on the longest third too, but there normal
mode's lead over Codex is within chance:

| Third of the tasks | Normal mode | Fast mode |
|---|---|---|
| shortest | 0.33 / 0.45 / 0.50 | 0.28 / 0.39 / 0.42 |
| middle | 0.42 / 0.54 / 0.56 | 0.33 / 0.43 / 0.43 |
| longest | 0.68 / 0.90 [0.80, 1.02] / 0.72 | 0.44 / 0.57 / 0.47 |

## SWE-bench: every arm

| Arm | Solved | $ per run | $ per solved | Seconds per run |
|---|---|---|---|---|
| OpenCode, Haiku 5.5 | 229/300, 76.3% | 0.0053 | 0.007 | 36.4 |
| pi | 235/300, 78.3% | 0.0256 | 0.033 | 14.0 |
| **judecode, fast** | 236/300, 78.7% | 0.0260 | 0.033 | 12.9 |
| **judecode, normal** | 252/300, 84.0% | 0.0361 | 0.043 | 31.3 |
| mini-swe-agent | 263/300, 87.7% | 0.0433 | 0.049 | 41.1 |
| OpenCode at medium effort | 236/300, 78.7% | 0.0464 | 0.059 | 21.2 |
| Codex | 232/300, 77.3% | 0.0539 | 0.070 | 16.9 |
| OpenCode | 255/300, 85.0% | 0.0579 | 0.068 | 34.4 |
| Claude Code | 237/300, 79.0% | 0.0713 | 0.090 | 21.1 |
| Codex, GPT-6.3 Astra (one run) | 121/150, 80.7% | 0.1537 | 0.191 | 27.4 |
| Claude Code, Opus 5.5 (one run) | 134/150, 89.3% | 0.1759 | 0.197 | 65.8 |

- **judecode does not beat pi on cost.** Fast mode costs the same (1.01 [0.98, 1.05]), solves as many (+0.3 points [-2.0, +3.0])
  and takes 0.90 [0.87, 0.94] of its typical time. Normal mode costs 1.41 [1.32, 1.50] of pi and solves 5.7 points more
  [2.0, 9.7].
- **judecode does not beat mini-swe-agent on solves.** Normal mode solves 3.7 points fewer [-6.7, -0.7], for 0.83 [0.79, 0.88]
  of the cost and 0.52 [0.49, 0.56] of the typical time.
- **Claude Code with Opus 5.5 solves the most.** Normal mode solves 5.3 points fewer in the table, at about a fifth of the cost.

**How much of fast mode is only the effort setting.** Most of the time saving, and little of the cost saving:

| | Cost | Typical time | Solves |
|---|---|---|---|
| OpenCode at medium effort over OpenCode (any user can set this) | 0.80 [0.76, 0.84] | 0.68 [0.62, 0.73] | -6.3 points [-10.7, -2.7] |
| judecode fast over OpenCode at medium effort (the harness) | 0.56 [0.53, 0.59] | 0.90 [0.85, 0.96] | 0.0 points [-2.7, +2.7] |

## Terminal-Bench

| Arm | Solved | $ per run | Seconds per run |
|---|---|---|---|
| OpenCode, Haiku 5.5 | 28/41 | 0.0283 | 317.0 |
| Codex | 31/41 | 0.0770 | 66.7 |
| **judecode, fast** | 35/41 | 0.0838 | 184.0 |
| pi | 35/41 | 0.0858 | 175.9 |
| mini-swe-agent | 30/41 | 0.0955 | 111.4 |
| OpenCode at medium effort | 32/41 | 0.1087 | 180.3 |
| Claude Code | 38/41 | 0.1344 | 142.8 |
| **judecode, normal** | 37/41 | 0.1393 | 129.6 |
| OpenCode | 35/41 | 0.1456 | 195.1 |
| Codex, GPT-6.3 Astra | 33/41 | 0.1926 | 57.1 |
| Claude Code, Opus 5.5 | 37/41 | 0.3430 (0.3477 with the four calls below) | 244.8 |

| Over Claude Code / Codex / OpenCode | Normal mode | Fast mode |
|---|---|---|
| total cost | 1.04 [0.76, 1.32] / 1.81 [1.15, 2.62] / 0.96 [0.76, 1.19] | 0.62 [0.48, 0.78] / 1.09 [0.69, 1.63] / 0.58 [0.46, 0.68] |
| typical cost | 0.71 / 1.18 / 0.76 | 0.49 / 0.81 / 0.52 |
| typical time | 1.14 / 2.25 / 0.87 | 0.97 [0.76, 1.22] / 1.92 [1.31, 2.89] / 0.74 [0.56, 0.98] |
| total time | 0.91 / 1.94 / 0.66 | 1.29 / 2.76 / 0.94 |
| solves, points | -2.4 / +14.6 / +4.9 | -7.3 / +9.8 / 0.0 |

- **Normal mode costs 1.81 times what Codex costs.** Three tasks make 70% of the difference: regex-chess, gcode-to-text and
  schemelike-metacircular-eval. Every arm on Sonnet 5.5 cost more than Codex here, from 1.09 times (fast) to 1.89 (OpenCode).
- **Three tasks take 61% of fast mode's time:** schemelike-metacircular-eval (2,400 s, its limit), llm-inference-batching-scheduler
  (1,102 s) and regex-chess (1,092 s). The model took only 254, 41 and 215 s of that. The rest went into commands that judecode
  ran or waited for.
- 41 tasks with one run each cannot rank harnesses.

## Checks

- **Runs:** 3,451 of 3,451, all graded. None was lost to the host, so none was repeated. No task lacks its second run.
- **What was loaded:** the audit is CLEAN for every arm. Versions and models in every result are the pinned ones.
- **Tokens:** every count of four of the six models equals CloudWatch's. The other two differ slightly, see below.
- **Compaction:** no judecode run came near it. The largest prompt was 63,525 tokens.
- **Limits:** judecode hit a time limit twice: normal mode on sympy-16597 (one of two runs, counted as not solved) and fast mode on
  schemelike-metacircular-eval (solved). No run hit the $3 limit.
- **After the answer:** judecode waited for a running command in five runs (sympy-16597 twice in normal mode; query-optimize,
  regex-chess and schemelike in fast mode), and left one running once (train-fasttext, fast). The two runs that hit a time limit
  are among the five.
- **Harness errors:** four, all OpenCode, three of them on Haiku. They count as they stand.
- **Declined tasks:** the model refused one cipher-breaking task in both judecode modes and four other arms, and a second one in
  two arms. Codex ended both after one short answer. Opus 5.5 refused two DNA tasks. All count as not solved.
- **A second calculation** from the raw results, written separately from the verdict script, gives the same ratios.

Two small differences between the meter and CloudWatch:

- Four calls of Claude Code with Opus 5.5 were refused before a word was written. The meter prices such calls at zero, because
  CloudWatch showed no tokens for them on Sonnet. For Opus it shows them. That is $0.19 too little for this arm on
  Terminal-Bench. No claim uses it.
- One failed call of the small model that names OpenCode's sessions is missing from the meter's count. It has no tokens.

## Cost

| | Estimate | Actual |
|---|---|---|
| SWE-bench | $159 | $159.20 |
| Terminal-Bench | $48 | $58.80 |
| EC2 | $8 | $11.60 (13.8 hours, setup and checks included) |
| **Total** | **$215** (cap $345) | **$229.60** |

The Bedrock dollars are list prices times the usage Bedrock returned. They were not compared with an AWS bill.

## What this does not show

- SWE-bench Verified is public and old, so every model may have seen the fixes. That affects all arms.
- The SWE-bench tasks are short: the largest prompt of either mode was 28,429 tokens. The result says nothing about sessions of
  hours, and the longer Terminal-Bench tasks do not back the claims.
- The main arms run one model each, Sonnet 5.5 (Codex: GPT-6.2 Sol). The seconds are those of one host and one day on Bedrock.
- The sealed tasks are used up. Another claim needs the 116 tasks in reserve.

## Every run

[runs.csv](runs.csv) has one line for each of the 3,451 runs: the benchmark, the task, the arm, which run of that task it is,
whether it was solved (1 or 0), its dollars at list price, its seconds and how it ended. `error` means that the harness ended
with an error, also when the model declined the task. `timeout` means that the run hit its time limit. The arms
`claude-code-default` and `codex-default` are the ones on Opus 5.5 and GPT-6.3 Astra. The patches and the transcripts are not
published.
