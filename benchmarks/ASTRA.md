# Jude Code and Codex on GPT-6.3 Astra, bug fixes

Run on 26 Dec 2026, 20:02 to 20:16 UTC, on Amazon Bedrock, by a plan that was fixed before the first scored run. The prompt,
containers, limits and grader are those of the test of 22 Dec, which [PLAN.md](PLAN.md) and [RESULTS.md](RESULTS.md) describe. Every
run is in [runs-astra.csv](runs-astra.csv).

## Verdict

**On GPT-6.3 Astra at low effort, Jude Code costs 51% less than Codex, takes about as long, and solves about as many tasks.** Both
started every run with an empty prompt cache. With a warm one it would cost about 25% less. That is
[calculated](COLD-CACHE.md), not measured.

| | Solved | Cost per task | Cost per solved task | Average time | Typical time |
|---|---|---|---|---|---|
| Jude Code at low effort | 32 of 40, 80.0% | $0.073 | $0.092 | 16.9 s | 14.1 s |
| Codex | 31 of 40, 77.5% | $0.149 | $0.193 | 14.3 s | 13.1 s |

| Jude Code over Codex | Ratio, 95% interval | |
|---|---|---|
| cost | 0.49 [0.47, 0.51] | **51% cheaper** (calculated about 25% with a warm cache, not measured) |
| typical time | 1.07 [0.94, 1.23] | no clear difference |
| total time | 1.18 [0.90, 1.54] | no clear difference |
| solved | +2.5 points [0.0, +7.5] | no clear difference: one task |

Typical time is the geometric mean.

- Jude Code was cheaper in all 40 tasks and faster in 19.
- Both solved the same 31 tasks. Jude Code alone solved one more, django__django-15022.
- **40 tasks can't show small differences.** "About as long" and "about as many" mean that no difference was shown, not that there is
  none.

## The setup

- **Jude Code 0.2.0-alpha.5**, installed from GitHub by its own installer. **Low effort was set by hand.** Low is what Codex uses for
  this model as installed.
- **Codex 0.179.0.** Both ran on GPT-6.3 Astra through Bedrock's Responses API.
- **40 of the 150 published tasks, one run per tool**, drawn with seed 20261226, which was written down before any run. We had
  planned 50. The budget allowed 40, and that was settled before the first scored run.
- For each task the two tools ran back to back in random order, four runs at a time.
- A round of games on this model was started on 24 Dec and stopped within half a minute, with nothing read.

## Why it costs less

- **The shorter prompt.** Jude Code's first request is 3,243 tokens, Codex's 9,506. Storing the extra 6,263 tokens costs $0.063 per
  task, and the whole gap is $0.076.
- **The work itself was the same size.** Jude Code wrote 539 tokens per task and Codex 531.

## What to know before quoting it

- **Every run started with a cold cache, in both tools**, as in the table of 22 Dec. In back-to-back work both could reuse their fixed
  prompt, and Codex would gain more. If both reused all of it, Jude Code would be about 25% cheaper instead of 51%: 0.75 [0.70, 0.79].
  This was calculated after the run, not measured. [COLD-CACHE.md](COLD-CACHE.md) says how.
- **One of the 80 scored runs stalled**, Jude Code's on django__django-13089: three calls of 31 to 34 s each, 126 s in total. It
  counts, by the plan. Without that task, typical time is 1.04 [0.92, 1.19] and total time 1.03 [0.86, 1.22]. Cost and solves hardly
  change.
- **Why it stalled is not settled.** In the trial runs before the test one run stalled the same way, with one "Model capacity is
  unavailable" from Bedrock. Both stalled runs were Jude Code's: 2 of its 46, none of Codex's 46. That can be chance, and the repeat
  of the trial run was normal, but a cause in Jude Code is not ruled out.
- **Codex had run these tasks on this model before**, on 22 Dec ("codex-default" in [runs.csv](runs.csv)). It solved 31 of the 40 then
  too, at $0.143 per task. Its typical time was 20.8 s then and 13.1 s now, so times from different days can't be compared.
- **Not comparable with the Sonnet 5.5 table or the [Opus 5.6](OPUS56.md) test.** Those used other models, other tasks or another
  route.
- Short tasks, old public code, one run per task.

## Checks

- **Runs:** 80 of 80 ended normally and were graded. None was repeated, no call failed or was refused, and no answer was blank.
- **Effort:** low in all 120 requests to GPT-6.3 Astra that were kept, at least one from every run. Jude Code names each session with
  one call to GPT-6 Luna, which is counted.
- **What was loaded:** nothing from outside the containers.
- **A second calculation**, written separately and before any score was read, gives the same numbers. It works out the dollars from
  the token counts.
- **Price:** AWS's list, read again that day: $8 in, $0.40 cache read, $10 cache write, $40 out per million tokens.
- **Not checked:** the dollars are list price times returned usage. They were not compared with the AWS bill.
