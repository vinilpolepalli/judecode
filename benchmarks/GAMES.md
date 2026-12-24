# 3D browser games from one prompt

Run on 24 Dec 2026, 00:16 to 02:43 UTC, on Amazon Bedrock. Four setups got the same three published prompts, three runs each: 36 runs, nine
per setup. The prompts, the checks and the rules were fixed before any tool saw a prompt. Every run is in the table below and in
[runs-games.csv](runs-games.csv).

## Verdict

- **On GPT-6.2 Sol, Jude Code cost 36% less than Codex and took 39% less time.** It passed 124 of 126 checks, Codex 122.
- **On Sonnet 5.5, Jude Code with a setting that is not released cost 58% less than Claude Code and took 42% less time, but its games were
  worse.** They passed 119 of 126 checks, Claude Code's all 126, and two of the nine couldn't be finished. That is why the setting is not
  released.
- **The savings differed a lot between repeats**, and nine runs for each setup are few.

| Nine runs each | Cost | Time | Checks passed of 126 | Games that can't be finished |
|---|---|---|---|---|
| Jude Code, GPT-6.2 Sol | $1.87 | 1,089 s | 124 | 0 |
| Codex, GPT-6.2 Sol | $2.95 | 1,790 s | 122 | 1 |
| Jude Code, Sonnet 5.5, unreleased setting | $7.73 | 7,801 s | 119 | 2 |
| Claude Code, Sonnet 5.5 | $18.41 | 13,479 s | 126 | 0 |

Costs are list prices, and percentages are rounded down.

## How much the savings moved

| | Jude Code against Codex, GPT-6.2 Sol | Jude Code with the unreleased setting against Claude Code, Sonnet 5.5 |
|---|---|---|
| Repeat 1 | 53% cheaper, 54% less time | 60% cheaper, 40% less time |
| Repeat 2 | 13% cheaper, 6% less time | 50% cheaper, 29% less time |
| Repeat 3 | 39% cheaper, 45% less time | 63% cheaper, 54% less time |
| Flight simulator | 35% cheaper, 44% less time | 53% cheaper, 38% less time |
| Floating-island tram | 39% cheaper, 34% less time | 71% cheaper, 54% less time |
| Crab island | 35% cheaper, 29% less time | 46% cheaper, 27% less time |

## Every run

The words in brackets are the checks that failed.

| Game | Tool | Model | Run | Cost | Time | Model calls | Checks of 14 |
|---|---|---|---|---|---|---|---|
| Flight simulator | Jude Code | GPT-6.2 Sol | 1 | $0.19 | 137 s | 17 | 14 |
| Flight simulator | Jude Code | GPT-6.2 Sol | 2 | $0.44 | 268 s | 42 | 14 |
| Flight simulator | Jude Code | GPT-6.2 Sol | 3 | $0.34 | 170 s | 32 | 13 (steer) |
| Flight simulator | Codex | GPT-6.2 Sol | 1 | $0.46 | 381 s | 57 | 14 |
| Flight simulator | Codex | GPT-6.2 Sol | 2 | $0.41 | 250 s | 42 | 14 |
| Flight simulator | Codex | GPT-6.2 Sol | 3 | $0.63 | 403 s | 56 | 14 |
| Flight simulator | Jude Code, unreleased setting | Sonnet 5.5 | 1 | $0.92 | 1,654 s | 39 | 14 |
| Flight simulator | Jude Code, unreleased setting | Sonnet 5.5 | 2 | $1.49 | 1,234 s | 60 | 13 (crash) |
| Flight simulator | Jude Code, unreleased setting | Sonnet 5.5 | 3 | $0.98 | 757 s | 36 | 14 |
| Flight simulator | Claude Code | Sonnet 5.5 | 1 | $1.98 | 1,960 s | 44 | 14 |
| Flight simulator | Claude Code | Sonnet 5.5 | 2 | $2.83 | 1,910 s | 45 | 14 |
| Flight simulator | Claude Code | Sonnet 5.5 | 3 | $2.41 | 2,103 s | 42 | 14 |
| Floating-island tram | Jude Code | GPT-6.2 Sol | 1 | $0.13 | 81 s | 7 | 14 |
| Floating-island tram | Jude Code | GPT-6.2 Sol | 2 | $0.15 | 83 s | 8 | 14 |
| Floating-island tram | Jude Code | GPT-6.2 Sol | 3 | $0.18 | 96 s | 10 | 14 |
| Floating-island tram | Codex | GPT-6.2 Sol | 1 | $0.31 | 177 s | 25 | 14 |
| Floating-island tram | Codex | GPT-6.2 Sol | 2 | $0.21 | 102 s | 11 | 14 |
| Floating-island tram | Codex | GPT-6.2 Sol | 3 | $0.24 | 118 s | 16 | 14 |
| Floating-island tram | Jude Code, unreleased setting | Sonnet 5.5 | 1 | $0.71 | 606 s | 31 | 13 (drive) |
| Floating-island tram | Jude Code, unreleased setting | Sonnet 5.5 | 2 | $0.56 | 838 s | 20 | 13 (world) |
| Floating-island tram | Jude Code, unreleased setting | Sonnet 5.5 | 3 | $0.61 | 734 s | 22 | 14 |
| Floating-island tram | Claude Code | Sonnet 5.5 | 1 | $2.09 | 1,696 s | 17 | 14 |
| Floating-island tram | Claude Code | Sonnet 5.5 | 2 | $2.01 | 1,434 s | 14 | 14 |
| Floating-island tram | Claude Code | Sonnet 5.5 | 3 | $2.45 | 1,652 s | 27 | 14 |
| Crab island | Jude Code | GPT-6.2 Sol | 1 | $0.14 | 80 s | 10 | 13 (chest) |
| Crab island | Jude Code | GPT-6.2 Sol | 2 | $0.12 | 68 s | 7 | 14 |
| Crab island | Jude Code | GPT-6.2 Sol | 3 | $0.19 | 106 s | 16 | 14 |
| Crab island | Codex | GPT-6.2 Sol | 1 | $0.21 | 105 s | 12 | 14 |
| Crab island | Codex | GPT-6.2 Sol | 2 | $0.20 | 96 s | 14 | 10 (hop, cave, seven, finish) |
| Crab island | Codex | GPT-6.2 Sol | 3 | $0.27 | 159 s | 27 | 14 |
| Crab island | Jude Code, unreleased setting | Sonnet 5.5 | 1 | $0.76 | 589 s | 34 | 14 |
| Crab island | Jude Code, unreleased setting | Sonnet 5.5 | 2 | $0.95 | 754 s | 37 | 12 (seven, finish) |
| Crab island | Jude Code, unreleased setting | Sonnet 5.5 | 3 | $0.75 | 634 s | 31 | 12 (seven, finish) |
| Crab island | Claude Code | Sonnet 5.5 | 1 | $1.92 | 1,156 s | 33 | 14 |
| Crab island | Claude Code | Sonnet 5.5 | 2 | $1.22 | 662 s | 20 | 14 |
| Crab island | Claude Code | Sonnet 5.5 | 3 | $1.50 | 905 s | 20 | 14 |

## What went wrong

- **Unreleased setting, crab runs 2 and 3:** one of the seven shards lies on the jetty, further out than the crab can go, so the game can't be
  finished. In both runs Jude Code reported that all seven had been collected. Its tests had moved the crab with code or a script, not with
  the keys.
- **Unreleased setting, flight run 2:** after a crash, a new flight starts without a visible plane until the page is loaded again.
  **Tram run 1:** once the brake key is pressed, the brake never lets go. **Tram run 2:** the lighthouse is missing.
- **Codex, crab run 2:** an invisible wall runs across the island. Three of seven shards can be reached, so the game can't be finished.
- **Jude Code on GPT-6.2 Sol, flight run 3:** the steering is the wrong way round: D and E take the plane left, A and Q right. It can still be
  flown and landed.
- **Jude Code on GPT-6.2 Sol, crab run 1:** after some landings the crab counts as still in the air, and then no chest opens until the ground
  changes. The game can be finished.

## How it was run

| Setup | Version | Setting |
|---|---|---|
| Jude Code, GPT-6.2 Sol | a build with the engine changes of 0.2.0-alpha.3 | low effort, set by hand, because that is what Codex uses |
| Codex | 0.179.0 | as installed |
| Jude Code, Sonnet 5.5 | the same build | a setting for large builds that is not released |
| Claude Code | 2.1.355 | as installed |

- **Prompts:** a flight simulator by [aditya](https://x.com/adxtyahq/status/2096256412263604522), a floating-island tram by
  [YouWare](https://x.com/YouWareAI/status/2100838828433179037) and a crab island by
  [ZEUS](https://x.com/zeuuss_01/status/2096337882931712076). The words are the authors'. For the crab the author asks for the text to be
  saved as a file and for one line that points to it, so every tool found the file in its folder. We left out the `/goal` in front of that
  line, which is a command of one tool. We have no connection with the authors.
- None of these prompts was used while Jude Code was being changed.
- Each run had a fresh container with 4 processors, 12 GB, Chromium and internet access. Three ran at a time. The four setups of a prompt ran
  one after another, in random order.
- Time is from the start of the tool to its exit. No run hit a limit, crashed or was repeated. The small call that names a Jude Code session
  is in its cost.

## How the games were judged

- Each prompt has 14 checks: does the plane take off with the keys, does a station let people on, can all seven shards be collected, does it
  stay at 55 frames a second, and so on.
- Every game was played in Chrome on a graphics card at 1920 by 1080 with key presses and the mouse only, by a script that steers and that we
  adapted to each game. We looked at the frames. A check that could not be decided counts as failed.
- We judged the games ourselves and knew which tool had built which.
- Three early flights were flown before the last changes to the script. All three passed every check.
- The wrong steering in Jude Code's third flight on GPT-6.2 Sol was found after the first verdict, while filming. Our check had read the
  game's own heading, which is wrong in the same way. We then compared the frames with the left and the right key held in all twelve flights.
  The other eleven steer the right way.
- One Claude Code game had one second at 27.5 frames a second in its first play and none in the second. We counted the check as passed.

## What this does not show

- Which tool builds better games beyond the 14 checks. They don't judge looks.
- How Jude Code does on GPT-6.2 Sol without setting the effort to low, or on Sonnet 5.5 in its released modes.
- Anything about other prompts, or about long work in an existing code base.
