# Small web pages, built from scratch

Four setups got the same six requests, three runs each: judecode's fast and normal mode, Claude Code 2.1.355 and Codex
0.179.0. All 72 runs are here, including the ones that don't work. They are a demo, not a benchmark: three runs per
request are too few to rank tools. The benchmark is in [RESULTS.md](../RESULTS.md).

| File | What it has |
| --- | --- |
| [prompts.md](prompts.md) | the six requests, word for word, with the list of checks for each |
| [comparison.md](comparison.md) | time, cost and checks of every run, and where judecode won, lost or was level |
| [index.json](index.json) | the same for a program, with a note on each check and the errors of ten more openings |
| `all/<request>/<tool>-<run>/files/index.html` | the page. Download it and open it in a browser |
| `all/<request>/<tool>-<run>/events.jsonl` | the tool's steps, with the seconds and dollars so far |

**The pages are the tools' own unedited output.** That includes every name they chose: shops, people, titles such as
"Space Invaders". We picked none of them, and we have no connection with the owners of such names. In the step lists
the home folder is written as `~`, and the models' thinking and the output of commands are left out.

## How they were made

- On 23 December 2026, with the setup of our sealed test ([PLAN.md](../PLAN.md)): judecode and Claude Code on Claude
  Sonnet 5.5, Codex on GPT-6.2 Sol, and otherwise each tool's default settings. That is medium effort for Claude Code
  and low for Codex. Cost is Amazon Bedrock's list price.
- judecode was build bf13a4666a. Release 0.2.0-alpha.1 differs from it only by an unused package that was taken out
  and an added licence file.
- Each run began in an empty folder in a fresh container, without internet and without a browser. The four tools of a
  request started together, in random order.
- The requests, the checks and the rules were fixed before any tool saw a request. No run hit a limit or was repeated.
- Each request has 9 to 11 checks. A script opens the page in a real browser, presses the keys and moves the mouse as
  the request describes, and looks at the picture. The checks don't judge looks, and they don't cover everything a
  request asks for.

## Which run is shown

For each tool and request, one run is marked as shown: bold in comparison.md, `"shown": true` in index.json. It is
always the one with the middle time of the three, whether it works or not. Nobody chose by looks. For the space
shooter that means a black screen from fast mode and an empty one from Codex. The film fields in index.json are about
recordings that are not in this repository.

"Level" in comparison.md means less than 24% apart in time or 6% in cost. Setups that behave the same differed by up
to that much in our earlier tests.

## What we changed after seeing results

All of it applies to every tool and every run of a request alike.

- **Checks run three times, not once,** and pass if they passed at least twice. Some pages work on one opening and
  break on the next.
- **Checks were corrected in three rounds** where they had misread a page: a score made of little squares, a number in
  a hidden box, a ball in weak gravity. From the first round to the last, passed checks went from 150 to 157 for fast
  mode, 161 to 168 for normal mode, 159 to 173 for Claude Code and 160 to 162 for Codex. We went through the failures
  that remained by hand.
- **Ten more openings of every page** were added. They change no check. Pages that opened without an error all ten
  times, out of 18 for each tool: normal mode 17, Codex 16, fast mode 15, Claude Code 15.

We opened the pages on one Linux computer without a graphics card. Pages that break now and then may do so more or
less often on yours.
