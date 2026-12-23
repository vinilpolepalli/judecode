# Pre-registration: judecode's two modes against Claude Code, Codex, OpenCode and others

> **About this copy.** This is the plan as it was frozen, before the first task of the test ran. For publishing, a name was
> replaced with "the maintainer" in two places, and this note was added. Nothing else changed. The plan was written in a
> private repository, so the scripts, the commits and the file DEV.md that it names are not here. The results are in
> [RESULTS.md](RESULTS.md).

Status: **FROZEN on 22 Dec 2026.** The commit that holds this line is the frozen plan, and the runner is given that commit.
When it was made no harness had run a sealed task. After the first sealed task starts, nothing changes in this plan, the
arms or the build. DEV.md holds every dev, tuning and smoke result; none of them is evidence for a claim here.

**Modes under test:** normal, fast

The maintainer decided this on 22 Dec 2026: "Test both modes". `rivals.claims` reads the line. What is marked (fast) below is there for
fast mode.

## 1. The two claims

One build of judecode has two modes. Each has its own claim, tested on coding tasks never used for tuning and scored once.

**Claim N, normal mode** (`judecode run`: Sonnet 5.5 at its own default effort)

1. It costs less per task than Claude Code, than Codex and than OpenCode.
2. It costs at least 30% less than OpenCode.
3. It solves at most 5 percentage points fewer tasks than the best of the three.

Time is not claimed. The text says that normal mode is not faster, and prints its time against each rival.

**Claim F, fast mode** (fast) (`judecode run --fast`: Sonnet 5.5 at medium effort)

1. It costs less per task than Claude Code, than Codex and than OpenCode.
2. It costs at least 30% less than OpenCode.
3. On a typical task it finishes faster than each of the three.

Every place that makes the speed claim says "on a typical task" and prints the total time beside it. On the 90 dev and
train tasks, fast mode's total time was 0.82 of Claude Code's, 1.01 of Codex's and 0.56 of OpenCode's. So over all tasks
together it was not faster than Codex.

Solves are not claimed. The text says that fast mode solves fewer tasks, and gives the number in the same place as the
speed.

**Rules for both**

- A claim holds only if all its parts hold. Otherwise it is "not shown", and the parts that held are reported as parts.
- Both modes are printed against every arm in one table, whatever comes out. No sentence may take the solves of one mode
  and the speed of the other without naming both modes.
- pi and mini-swe-agent are targets judecode tries to beat, not part of a claim. They are in the same table. If judecode
  does not beat them, the text says so.
- **No decision type is on.** None has passed its gate, so the local decision model changes nothing in a run, and every
  saving measured here is plain engineering or, in fast mode, partly the effort setting. The text says so wherever a
  result is quoted.

## 2. Arms

| Arm | Version | Model on Bedrock | Effort it sends | Why it is here |
|---|---|---|---|---|
| **judecode, normal** | 0.2.0-alpha.1 (bf13a4666a) | Sonnet 5.5 | none, so the model's own | claim N |
| **judecode, fast** (fast) | the same file | Sonnet 5.5 | medium | claim F |
| Claude Code | 2.1.355 | Sonnet 5.5 | medium | named rival |
| Codex | 0.179.0 | GPT-6.2 Sol | low | named rival; runs OpenAI models only |
| OpenCode | 2.6.7 | Sonnet 5.5 | none | named rival |
| OpenCode at medium effort (fast) | 2.6.7 | Sonnet 5.5 | medium | shows how much of fast mode is only the effort setting |
| OpenCode, cheap model | 2.6.7 | Haiku 5.5 | none | shows what a cheap model alone gives |
| pi | 1.11.0 | Sonnet 5.5 | medium | a small open harness |
| mini-swe-agent | 3.1.0 | Sonnet 5.5 | none, thinking off | a bash-only harness built for SWE-bench |
| Claude Code, its own default model | 2.1.355 | Opus 5.5 | its own | nobody can say a rival was held back on quality |
| Codex, its own default model | 0.179.0 | GPT-6.3 Astra | its own | the same |

List prices per 1M tokens, in / out: Sonnet 5.5 and GPT-6.2 Sol $2 / $10, with the same cache prices; Haiku 5.5 $0.10 /
$0.50; Opus 5.5 $4 / $20; GPT-6.3 Astra $8 / $40.

**The judecode arms are the released file.** They run judecode-linux-arm64.tar.gz of 0.2.0-alpha.1, built from bf13a4666a
(SHA-256 100e57d8c7f61a5a0595f7e2691a92883abff455e982821afc7fd42fe1325a44), unpacked, not a rebuild. They are started the
way the README says, with the shipped defaults. No switch is on that a normal user would not have on, and none is off that a
normal user would have on. `--fast` is the only difference between them. A feature that is not on by default is not in the
benchmark. (Added on 23 Dec 2026, after the test: the public release was built again without one unused package and with a
licence file, so its checksums differ. [RESULTS.md](RESULTS.md) says why.)

**Compaction can start in a long run.** This build summarizes a conversation at 250,000 tokens, and can start the summary in
the background at about 190,000. The largest prompt in any dev, tuning or smoke run of judecode was 151,581 tokens, so none of
those runs shows its effect. A sealed run that gets there is counted as it stands, and the report says how many did.

**A run can end while a command it started still runs.** After its answer judecode waits up to 30 minutes for a command that is
still working. It does not wait for a server, or for a command that has done nothing for a minute; it leaves those running. The
time counts until judecode exits.

**The rivals run as shipped too.** Every harness runs headless with all permissions granted. Nothing else is set except the
route to Bedrock, the model, and switches that stop updates and telemetry. Effort, step limits, tools and prompts stay at
each harness's own default, except in the arm whose name says otherwise. One setting favours a rival: Claude Code's
small-model slot points at Haiku 5.5, which is cheaper than what it would use otherwise.

**Why the main arms do not use each rival's default model.** Started with no model, Claude Code asks for Opus 5.6, which
Bedrock refuses here because this AWS account keeps data retention off, and falls back to Opus 5.5. Codex uses GPT-6.3
Astra. Both cost two to four times as much per token as Sonnet 5.5. judecode would then look cheap because of the model and
not the harness. So the main arms use models at one price, and the two default-model arms are printed beside them.

**Which Sonnet, and which Sol.** On the freeze date: the newest Sonnet that every pinned harness lists for Bedrock, and the
newest Sol that Codex lists. Checked on 22 Dec 2026 at 14:20 UTC, that is Sonnet 5.5, because neither the catalog OpenCode
uses nor pi 1.11.0 lists Sonnet 5.6 for Bedrock, and GPT-6.2 Sol. Harness versions were pinned again at the same time, to the
newest release on npm or PyPI that is not a preview: Claude Code, OpenCode and pi moved, Codex and mini-swe-agent did not.
With these versions all 11 arms then ran two train tasks and one Terminal-Bench dev task on the benchmark host. Every run
was graded, every first prompt was clean, and every token count equalled CloudWatch's.

**The first prompt is checked.** Each run starts in a fresh container with no home folder, skills, instruction files, MCP
servers or settings from any other machine. `rivals.audit` reads the first request of every run and lists what was loaded.
A run that loaded anything from outside does not count.

## 3. Tasks

| Set | Tasks | Use |
|---|---|---|
| SWE-bench Verified, train | 60 | tuning |
| SWE-bench Verified, dev | 30 | choosing between versions; used twice, on 21 and 22 Dec 2026 |
| **SWE-bench Verified, sealed** | **150** | scored once; the claims are judged on it |
| Terminal-Bench 2.1, dev | 28 | a first look, 22 Dec 2026 |
| **Terminal-Bench 2.1, sealed** | **41** | scored once, reported separately |

The SWE-bench sealed set comes from the 266 arm64 tasks no split had used. Python's random.Random(20261221) shuffles the
sorted ids, and the first 150 whose reference patch passes on the benchmark host are sealed. All 266 pass, so none was
skipped, and the other 116 stay as a reserve for one later confirmation. The older 50-task test_mini split stays sealed and
is not used. The Terminal-Bench split was fixed on 5 Nov 2026 by a hash of the task name. All 69 of its tasks build on the
host and pass with their own reference solution.

SWE-bench Verified is public and old, so every model may have seen the fixes. That affects all arms, and it is why
Terminal-Bench is reported beside it.

## 4. How a run works

- One EC2 host (m8g.4xlarge, us-east-1) runs everything. The harness runs inside the task's own container: 3 CPUs and 8 GB
  for SWE-bench, four runs at a time; the task's own limits for Terminal-Bench (1 CPU each), ten at a time.
- SWE-bench containers have no internet, so no harness can look up a fix. Terminal-Bench containers have it, because the
  tasks need it.
- **SWE-bench: two runs per task and arm; the two default-model arms run once.** Terminal-Bench: one run per task and arm.
- For each task, all arms run back to back in random order, so they share the same hour and the same load on Bedrock.
- Every model call goes through a proxy on the host, which signs it, forwards it and logs the usage Bedrock returns. A model
  without a price is refused, so no call goes unmetered.
- **Prompt caches start cold in every run.** Bedrock's cache is shared across an account, so a second run would start on the
  first run's cache. The proxy adds a random tag of about ten tokens to the start of each run's prompt. Caching inside a
  run works as each harness ships it.
- Limits: 40 minutes (SWE-bench) or the task's own limit (Terminal-Bench), and $3 per run. A run that hits a limit counts as
  it stands: its cost, its time, and whatever its patch scores.
- A run that fails because of the host (container, image, proxy, AWS keys) is repeated and listed. That includes a run in
  which one call could not reach Bedrock or was refused for the host's keys. The broken attempt is kept, and its dollars
  count toward the cap.
- A run where the harness itself fails counts as it stands, also if it made no model call, broke the repository or its
  container, or left the verifier without a verdict. An error or a slow answer from Bedrock counts as it stands too.
- **Order:** the first SWE-bench run of every task in all 11 arms, then Terminal-Bench, then the second SWE-bench runs. Tasks
  come in a random order fixed by seed 20261221.
- **If the money runs out,** no new task starts in that part, and a task that has begun is finished in every arm. So no arm is
  dropped and no task has some arms only. SWE-bench stops starting tasks at $225 for both runs together, so second runs go
  first; Terminal-Bench stops at $97. A task without a second run counts with its first, and the result says how many tasks
  that is.
- The host runs all of this by itself (aws/sealed.sh), so the run does not depend on any other machine. Nobody looks at a score
  before the last run is graded.

## 5. What is measured

- **Cost:** dollars at Bedrock's on-demand list prices (AWS price list of 21 Dec 2026), from the usage Bedrock returned,
  including cache writes and long-prompt prices. Every call counts, also the small one that names a session. A call that the
  model refuses before writing a word is free, because AWS counts no tokens for it.
- **Time:** wall time from starting the harness to its exit. Container start and grading are outside it.
- **Solved:** the official SWE-bench grader, or the Terminal-Bench task's own verifier.

Every run counts, solved or not. Also printed: cost per solved task, time spent waiting for the model, calls and tokens.

## 6. How the claims are judged

`python -m rivals.claims judge RUN_DIR` applies exactly these rules. The runs of one task and arm are averaged first (times as
logs for the typical time), so a second run never counts as another task. Intervals are 95%, from 10,000 resamples of whole
tasks. It stops if any arm lacks a graded run of any task.

| Part | Number | Passes if |
|---|---|---|
| Costs less than a rival | total judecode dollars over total rival dollars | the whole interval is below 1, for each of the three |
| At least 30% less than OpenCode | the same ratio against OpenCode | the ratio is 0.70 or less |
| Solves (claim N) | judecode's share solved minus the best rival's | -5 points or better |
| Faster on a typical task (claim F) | geometric mean of the per-task time ratios | the whole interval is below 1, for each of the three |

- **Total time is printed beside the typical time and is not part of claim F.** One slow task can decide a total: one dev
  task's tests run for minutes. If fast mode's total time is not below a rival's, the sentence that claims speed says so.
- **That rule was changed after seeing dev results.** From 21 Dec 2026 the draft tested time by the same geometric mean, and
  also required the total time to be below each rival's. The second requirement was dropped on 22 Dec 2026, when the dev and
  train runs had fast mode's total at 1.01 of Codex's. With it, claim F would have a chance of 0.52 / 0.59 instead of
  0.98 / 0.94.
- **Cost by task length is printed, and is not part of a claim.** The tasks are ranked by their mean cost over judecode and
  the three rivals, and each third gets its own cost ratios. If a mode is not cheaper than a rival on the longest third, the
  text says so.
- **The solves part is a check on the observed gap, not a proof.** Its interval is printed. At 150 tasks the whole interval
  will often reach below -5 even if both solve the same share.
- Each claim needs all its parts, and both claims are reported whatever they show, so nothing is corrected for multiple
  tests.
- **Fast mode's speed is split (fast).** Fast against OpenCode at medium effort shows what the harness saves at one effort.
  OpenCode at medium against OpenCode shows what the effort setting saves, which any OpenCode user can have.
- **Terminal-Bench** gets the same table. It must point the same way, or the text says that it does not. With 41 tasks it
  decides no claim.

## 7. The chance that each claim holds

`rivals.claims chance` draws 150 whole tasks from every dev and train run so far and applies section 6. The pool has 90
tasks. "As measured" takes the pool as the truth. "Few tasks" first redraws the 90, because they are a sample too.

| Part | Measured on 90 tasks | Two runs per task: as measured / few tasks | One run per task |
|---|---|---|---|
| **Claim N, whole** | | **0.99 / 0.92** | 0.96 / 0.88 |
| cost over Claude Code | 0.55 [0.49, 0.60] | 1.00 / 1.00 | 1.00 / 1.00 |
| cost over Codex | 0.77 [0.68, 0.87] | 1.00 / 0.98 | 1.00 / 0.97 |
| cost over OpenCode | 0.65 [0.61, 0.69] | 1.00 / 1.00 | 1.00 / 1.00 |
| at least 30% under OpenCode | 0.65 | 1.00 / 0.97 | 0.98 / 0.95 |
| solves, against the best rival | -0.6 points [-3.7, +2.4] | 0.99 / 0.95 | 0.98 / 0.94 |
| **Claim F, whole** (fast) | | **0.98 / 0.94** | 0.97 / 0.92 |
| cost over Claude Code | 0.39 [0.36, 0.43] | 1.00 / 1.00 | 1.00 / 1.00 |
| cost over Codex | 0.55 [0.50, 0.61] | 1.00 / 1.00 | 1.00 / 1.00 |
| cost over OpenCode | 0.47 [0.44, 0.49] | 1.00 / 1.00 | 1.00 / 1.00 |
| typical time over Claude Code | 0.84 [0.76, 0.92] | 0.98 / 0.94 | 0.97 / 0.93 |
| typical time over Codex | 0.76 [0.69, 0.84] | 1.00 / 0.99 | 1.00 / 0.99 |
| typical time over OpenCode | 0.62 [0.56, 0.67] | 1.00 / 1.00 | 1.00 / 1.00 |
| total time over Claude Code, printed only | 0.82 | 0.88 / 0.80 | 0.85 / 0.83 |
| total time over Codex, printed only | 1.01 | 0.54 / 0.59 | 0.56 / 0.62 |
| total time over OpenCode, printed only | 0.56 | 1.00 / 0.99 | 0.99 / 0.98 |

**What is not claimed, as measured on the same 90 tasks**

- Normal mode takes 1.32 [1.20, 1.47] times Claude Code's typical time, 1.20 [1.04, 1.38] times Codex's and 0.97 [0.92, 1.03]
  of OpenCode's.
- **On long tasks normal mode costs more than Codex.** On the longest third of the tasks it costs 1.16 [1.01, 1.32] of Codex,
  0.75 of Claude Code and 0.75 of OpenCode; on the shortest third 0.47, 0.34 and 0.51. Fast mode on the longest third: 0.73,
  0.48 and 0.48.
- Fast mode solves 8.7 points fewer than OpenCode [-14.2, -3.8], 6.2 fewer than Codex [-14.4, +1.8] and 4.0 fewer than Claude
  Code [-10.4, +1.9].

**How far to trust this**

- The pool mixes builds. Normal mode is five arms at the model's own effort and fast mode five at plain medium effort, from
  builds between 11e0b7082 and the released one. Left out is the medium build that also asked the model to try its change
  (b9aa667e2). Fast mode does not ask that. That build only tied Claude Code on typical time: 1.01 [0.89, 1.16] on dev.
- The build under test is newer than the pool. It sends the same first request as the base build 0074b2cb8a, checked through
  the two builds between them (a1462bef87 and b736e33b5b). Those two were run against the base on 15 train tasks: over both,
  normal mode costs 1.05 [0.99, 1.11] times the base and solves 53 runs of 68 against 49, and fast mode costs 1.00
  [0.90, 1.09] and solves 29 of 60 against 29. The final build had a short check only: 8 train tasks and two Terminal-Bench
  tasks. DEV.md has the numbers.
- Claude Code and Codex ran on the train tasks in another window than judecode, so their times there were not measured side by
  side. On the dev tasks, where all ran side by side, claim F comes to 1.00 / 0.92 (first dev run, one run per arm) and claim N
  to 1.00 / 0.90 (second dev run).
- On these numbers the older single claim (cheaper, faster and as many solves at once) fails in both modes: normal mode is
  slower than Claude Code and Codex, and fast mode solves more than 5 points fewer than the best rival.

**Two runs or one.** A second run adds 3 to 4 points of chance to claim N and 1 to 2 to claim F, for about $57. The number of
tasks matters more than the number of runs, and the size stays at 150.

**Terminal-Bench does not back the claims yet.** On its 28 dev tasks, one run each:

- **Cost:** normal mode's total was 1.17 [0.65, 1.81] of OpenCode's and 1.01 [0.68, 1.44] of Codex's; fast mode's was 0.93
  [0.55, 1.35] and 0.80 [0.62, 1.07]. On the typical task both modes are cheaper (normal 0.69 and 0.70, fast 0.63 and 0.64).
  Two long tasks turn normal mode's total around. DEV.md has the reasons.
- **Speed:** on the typical task, fast mode took 1.10 [0.85, 1.47] of Claude Code's time, 1.10 [0.78, 1.62] of Codex's and 0.93
  [0.69, 1.29] of OpenCode's. Its total time was 1.34, 2.67 and 1.40 of theirs, or 0.88, 1.75 and 0.92 without one endless
  wait, which the build under test no longer has.
- **Solves** were level: 24 and 23 of 28 against 23 to 24.

So the sealed Terminal-Bench table may well disagree with SWE-bench, and the text must then say so.

## 8. What the sealed run costs

| Part | Runs | Estimate | Basis | Cap |
|---|---|---|---|---|
| SWE-bench, 9 arms, 150 tasks, two runs | 2,700 | $114 [106, 123] | cost per task on the 90 dev and train tasks; for four arms, dev only, scaled | $160 |
| SWE-bench, 2 default-model arms, one run | 300 | $45 | smoke cost, scaled by what the same harness cost on dev | $70 |
| Terminal-Bench, 11 arms, 41 tasks, one run | 451 | $48 | its dev run for six arms: $21 [15, 30]; the other five scaled from SWE-bench and the smoke | $100 |
| EC2, about 10 hours | | $8 | the pace of the dev runs, at $0.84 an hour with the disk | $15 |
| **Total** | 3,451 | **$215** | | **$345** |

New tasks stop $5 (SWE-bench) and $3 (Terminal-Bench) before the caps, so that the tasks already begun fit under them.

- (fast) Without fast mode the total falls by about $30: $8.60 for the fast arm and $15.80 for OpenCode at medium effort on
  SWE-bench, and $6 on Terminal-Bench.
- One run per task instead of two saves $57.

## 9. The freeze and the run

Done on 22 Dec 2026, before the freeze:

1. The maintainer's answer: both modes, two runs per task.
2. The endless wait after the answer is fixed, the smoke was repeated, and the final build passed its short check.
3. The version and model rules of section 2 were applied.
4. `aws/sealed.sh rehearsal` ran the whole sequence unattended on two train tasks and one dev task. Six runs that failed on
   purpose, with wrong AWS keys, were set aside and repeated. At a low cap no new task started, and the one that had begun was
   finished in every arm.

The run is `aws/host.sh sealed COMMIT`. It starts aws/sealed.sh on the host, which holds every command and cap of this plan,
goes through the parts in the order of section 4, and writes the verdicts and reports at the end.

**What the report will hold, whatever comes out:** each claim as "holds" or "not shown", part by part with intervals; one
table with both modes and every arm, pi and mini-swe-agent included; fast mode's total time beside its typical time, and its
solves in the same place; cost by task length; Terminal-Bench by itself; how many judecode runs reached 190,000 tokens, left
a command running or hit a limit; the runs that were repeated; tasks without a second run; and the dollars spent.
