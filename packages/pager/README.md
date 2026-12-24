# The Rust terminal UI

This folder builds the terminal UI of Jude Code. The UI is the one of Grok Build,
https://github.com/xai-org/grok-build, Copyright 2023-2026 SpaceXAI, released under the Apache License 2.0
([LICENSE](LICENSE)). Jude Code is not built, sponsored or endorsed by them, and their name and logo are theirs.

Only the UI is used. It runs as its own program, `judecode-tui`, and starts `judecode acp --pager` as its agent. The two
talk over ACP, the Agent Client Protocol, on stdin and stdout. The model requests, tools, permissions, sessions and
settings are those of Jude Code's engine, and `packages/cli/src/acp/pager.ts` translates between the two.

## What is here

| Path | What it is |
| --- | --- |
| `UPSTREAM` | the commit of their repository we build from |
| `changes/` | our changes to it, applied in order |
| `crossterm.patch` | our change to crossterm, the library that turns what the terminal sends into keys |
| `external.rs` | starts the agent program and connects the UI to it |
| `starter/` | the program that starts the UI |
| `macos/` | what building for a Mac on Linux needs |
| `prepare.sh FOLDER` | fetches their code at that commit and applies our changes |
| `build.sh FOLDER [TARGET [FILE]]` | builds `judecode-tui` there |
| `licences.py FOLDER` | writes `THIRD_PARTY_LICENSES`, the list of the software in it |

## How judecode starts it

`judecode` opens this UI from `factory/judecode-tui` in its own folder (`packages/cli/src/new-ui.ts`). It opens the classic
one, `packages/tui`, with `--classic` or `--server`, after `judecode config ui classic`, and when this program is missing,
does not start or has another version. To use it with judecode run from source:

```sh
packages/pager/prepare.sh /tmp/ui
export JUDECODE_TUI=$(packages/pager/build.sh /tmp/ui | tail -1)
```

The changes take out what belongs to their service: sign-in, usage reports, crash reports, the update check, remote
settings, announcements, feedback, the marketplace, voice, and their agent.

## Moving to a newer version

Put the new commit in `UPSTREAM` and run `prepare.sh`. Each change names the text it replaces and stops when that text
is not there exactly as expected, so what needs a look is what stops. Then compare what the model is sent with what the
other UI sends for the same keystrokes, record the network traffic of a session, and run `licences.py`.

## Building for a release

`script/release.sh VERSION` does all of this and packs the result. To build the UI on another machine:

```sh
pip install ziglang==0.17.1 cargo-zigbuild==0.25.1
packages/pager/prepare.sh /tmp/ui
JUDECODE_VERSION=0.2.0 packages/pager/build.sh /tmp/ui linux-x64 built/judecode-tui-linux-x64
```

and the same for `linux-arm64` and `darwin-arm64`. Then `JUDECODE_TUI_DIR=built script/release.sh 0.2.0`.

## Building for a Mac on Linux

`build.sh FOLDER darwin-arm64` needs [zig](https://ziglang.org) and
[cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild). The linker needs to know which system calls exist on a
Mac. `macos/stubs.py` writes files that name the ones in `macos/symbols.txt`; they are written by hand, and nothing in
them comes from Apple's SDK. When a new version calls more, the linker names them, and
`python3 -I macos/missing.py LOG macos/symbols.txt` adds them from its log.
