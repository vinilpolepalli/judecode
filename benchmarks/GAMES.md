# 3D browser games from one prompt

Two rounds, both run on 24 December 2026 on Amazon Bedrock. Every run of both is below and in [runs-games.csv](runs-games.csv).

- **[The last round](#the-last-round-direct-against-claude-code):** `direct` against Claude Code, both on Claude Sonnet 5.5. 18 runs. Release
  0.2.0-alpha.4 has this version of `direct`, and 0.2.0-alpha.5 has the same one.
- **[The first round](#the-first-round-four-setups):** four setups, two of them on GPT-6.2 Sol. 36 runs. The "unreleased setting" in it was an
  earlier version of `direct`.

**The two rounds are not added together.** They had different prompts, and `direct` was changed in between.

`direct` is a setting of Claude Sonnet 5.5 for building something new from one request. The [README](../README.md#start) says how to pick
it. We made it, and we judged all the games ourselves.

## The last round: direct against Claude Code

Run from 11:22 to 14:38 UTC. Both tools got the same three published prompts, three runs each: 18 runs, nine per tool. Neither tool had been
given any of these prompts before. The prompts, the checks and the rules were fixed before the first run.

### Verdict

- **Jude Code cost 62% less than Claude Code and took 70% less time. It passed 119 of 126 checks, Claude Code 125.**
- **One of Jude Code's nine games can't be played past its second level.** That is the third dungeon. Every other game of both tools can be
  played to its end.
- **Claude Code's three KITEWAKE games look clearly richer** than Jude Code's. The checks don't judge that.
- **Two checks were close calls.** Had either gone the other way, Jude Code would be seven checks behind instead of six, and with both, eight.

| Nine runs each, both on Sonnet 5.5 | Cost | Time | Checks passed of 126 |
|---|---|---|---|
| Jude Code, `direct` | $11.73 | 7,099 s | 119 |
| Claude Code | $31.42 | 23,951 s | 125 |

Costs are list prices, and percentages are rounded down.

### Each prompt and each repeat

Jude Code's figure is always the first.

| | Cost | Time | Cheaper by | Less time by | Checks passed of 42 |
|---|---|---|---|---|---|
| Torchlight Depths | $2.51 against $10.11 | 1,425 s against 6,225 s | 75% | 77% | 37 against 41 |
| Crazy Jetski Rider | $1.79 against $2.52 | 1,053 s against 1,497 s | 28% | 29% | 41 against 42 |
| KITEWAKE | $7.43 against $18.79 | 4,621 s against 16,229 s | 60% | 71% | 41 against 42 |
| Repeat 1 | $5.12 against $10.60 | 2,916 s against 8,984 s | 51% | 67% | 40 against 42 |
| Repeat 2 | $3.55 against $10.74 | 2,251 s against 7,815 s | 66% | 71% | 40 against 42 |
| Repeat 3 | $3.06 against $10.07 | 1,932 s against 7,152 s | 69% | 72% | 39 against 41 |

- **Jude Code did not win every pair of runs.** In the first repeat of the jetski Claude Code was cheaper and faster: $0.73 and 395 s
  against $0.85 and 540 s.
- **Where the time went:** the model took 4,815 s in Jude Code and 13,814 s in Claude Code. The rest, mostly the tools' own tests of their
  games, took 2,285 s and 10,137 s.

### Every run of this round

The words in brackets are the checks that failed.

| Game | Tool | Run | Cost | Time | Model calls | Checks of 14 |
|---|---|---|---|---|---|---|
| Torchlight Depths | Jude Code, `direct` | 1 | $0.79 | 450 s | 24 | 13 (hud) |
| Torchlight Depths | Jude Code, `direct` | 2 | $0.91 | 485 s | 34 | 13 (hud) |
| Torchlight Depths | Jude Code, `direct` | 3 | $0.81 | 489 s | 21 | 11 (explore, boss, hud) |
| Torchlight Depths | Claude Code | 1 | $3.24 | 1,684 s | 34 | 14 |
| Torchlight Depths | Claude Code | 2 | $3.64 | 2,045 s | 56 | 14 |
| Torchlight Depths | Claude Code | 3 | $3.23 | 2,496 s | 47 | 13 (explore) |
| Crazy Jetski Rider | Jude Code, `direct` | 1 | $0.85 | 540 s | 43 | 13 (gates) |
| Crazy Jetski Rider | Jude Code, `direct` | 2 | $0.60 | 330 s | 20 | 14 |
| Crazy Jetski Rider | Jude Code, `direct` | 3 | $0.34 | 183 s | 14 | 14 |
| Crazy Jetski Rider | Claude Code | 1 | $0.73 | 395 s | 6 | 14 |
| Crazy Jetski Rider | Claude Code | 2 | $1.04 | 729 s | 13 | 14 |
| Crazy Jetski Rider | Claude Code | 3 | $0.74 | 372 s | 7 | 14 |
| KITEWAKE | Jude Code, `direct` | 1 | $3.48 | 1,926 s | 108 | 14 |
| KITEWAKE | Jude Code, `direct` | 2 | $2.04 | 1,436 s | 76 | 13 (wind) |
| KITEWAKE | Jude Code, `direct` | 3 | $1.91 | 1,259 s | 79 | 14 |
| KITEWAKE | Claude Code | 1 | $6.63 | 6,905 s | 95 | 14 |
| KITEWAKE | Claude Code | 2 | $6.06 | 5,041 s | 122 | 14 |
| KITEWAKE | Claude Code | 3 | $6.09 | 4,283 s | 83 | 14 |

### What went wrong

- **Jude Code, dungeon run 3** (explore, boss): a pillar stands in the stairwell of level 2. The hero can never go down, and the boss on level 3
  can't be reached. Jude Code's closing notes say that it never got past level 2, but don't call it a fault.
- **Jude Code, all three dungeons** (hud): the prompt asks for a pixel font in the display, and none of them has one.
- **Jude Code, jetski run 1** (gates): the boost gates are flat pads on the water. Nothing stands on the track.
- **Jude Code, KITEWAKE run 2** (wind): the three wind marks are buried in the kite, so only short white dashes show. The jump itself works.
- **Jude Code, KITEWAKE run 2, found after judging:** near the end the flight goes through a far mountain. The bird is gone for about half a second,
  and the picture is one plain colour for a third of a second. None of the 14 checks covers this, so the score stays as it was. We saw it while
  filming. The 12 games we did not film have not been looked at for faults this short.
- **Claude Code, dungeon run 3** (explore): the hero stands in one spot of a corridor for about four minutes, then frees himself.

The two close calls:
- **Jude Code, KITEWAKE run 3, passed:** its three wind marks are pale, near-white on near-white. Seen from the next column, all three can be
  made out as they light up.
- **Claude Code, dungeon run 3, failed:** the standing hero above. The check says that he never stands stuck.

### How it was run

| Setup | Version | Setting |
|---|---|---|
| Jude Code | a build with the version of `direct` that is in 0.2.0-alpha.4 | `direct` |
| Claude Code | 2.1.355 | as installed |

- **Prompts:** KITEWAKE, a run over moving kites, by [Happycapy](https://x.com/happycapyai/status/2128439721936441595); Crazy Jetski Rider, a race
  over water, by [Mento](https://x.com/meent0/status/2131419901793325421); and Torchlight Depths, a dungeon that plays itself until you take
  over, by [Loktar](https://x.com/loktar00/status/2119231421709459949). The words are the authors'. We have no connection with them.
- Each run had a fresh container with 4 processors, 12 GB, Chromium and internet access. Three ran at a time. The two tools of a prompt ran one
  after the other, in random order.
- Time is from the start of the tool to its exit. The limits were two hours, 600 model calls and $8 a run. No run hit a limit, crashed or was
  repeated. The small call that names a Jude Code session is in its cost.
- **A false start:** the first launch had the wrong limits and was stopped after about a minute. Three runs had begun and cost $0.09 together.
  We did not look at what they had made, and they are not in the table.

### How the games were judged

- Each prompt has 14 checks, written before the first run. A check that could not be decided counts as failed.
- Every game was played in Chrome on a graphics card at 1920 by 1080, with key presses and the mouse only, by scripts that we adapted to each
  game. We looked at the frames. A script could read the game's state to steer, but not change it.
- **We judged the games ourselves and knew which tool had built which. The judge is also the one who changed `direct`.**
- Where our script failed, we repaired it and played again, for both tools. That turned a doubtful check into a pass in three of Claude Code's
  games and two of Jude Code's.

### What this round does not show

- Anything about bug fixes, or about work in an existing code base.
- Anything about other models, or about Claude on Anthropic's own API. Everything ran on Bedrock.
- How the games look beyond the 14 checks. Three prompts and nine runs for each tool are few.

## The first round: four setups

**The "unreleased setting" below is an earlier version of `direct`.** It was never offered in a release. Release 0.2.0-alpha.4 has the version of
the last round, above. The results stand as they were first published.

Run on 24 Dec 2026, 00:16 to 02:43 UTC, on Amazon Bedrock. Four setups got the same three published prompts, three runs each: 36 runs, nine
per setup. The prompts, the checks and the rules were fixed before any tool saw a prompt. Every run is in the table below and in
[runs-games.csv](runs-games.csv).

### Verdict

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

### How much the savings moved

| | Jude Code against Codex, GPT-6.2 Sol | Jude Code with the unreleased setting against Claude Code, Sonnet 5.5 |
|---|---|---|
| Repeat 1 | 53% cheaper, 54% less time | 60% cheaper, 40% less time |
| Repeat 2 | 13% cheaper, 6% less time | 50% cheaper, 29% less time |
| Repeat 3 | 39% cheaper, 45% less time | 63% cheaper, 54% less time |
| Flight simulator | 35% cheaper, 44% less time | 53% cheaper, 38% less time |
| Floating-island tram | 39% cheaper, 34% less time | 71% cheaper, 54% less time |
| Crab island | 35% cheaper, 29% less time | 46% cheaper, 27% less time |

### Every run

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

### What went wrong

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

### How it was run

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
- **Jude Code reached GPT-6.2 Sol over Bedrock's Converse API.** Since 0.2.0-alpha.5 it uses Bedrock's Responses API for GPT, where the account
  allows it. We did not repeat these runs with it.
- None of these prompts was used while Jude Code was being changed.
- Each run had a fresh container with 4 processors, 12 GB, Chromium and internet access. Three ran at a time. The four setups of a prompt ran
  one after another, in random order.
- Time is from the start of the tool to its exit. No run hit a limit, crashed or was repeated. The small call that names a Jude Code session
  is in its cost.

### How the games were judged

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

### What this does not show

- Which tool builds better games beyond the 14 checks. They don't judge looks.
- How Jude Code does on GPT-6.2 Sol without setting the effort to low, or on Sonnet 5.5 in its released modes.
- Anything about other prompts, or about long work in an existing code base.
