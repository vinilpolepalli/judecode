# Contributing to Jude Code

Jude Code is an alpha. Issues and small, focused pull requests are welcome.

## Setup

```sh
bun install            # Bun 1.4.4 or newer
./bin/judecode         # run the agent from source
```

## Checks

```sh
(cd packages/jude && bun test)                     # Jude's own layer: call log, factory, router, Claude Code add-on
for p in cli core tui; do (cd packages/$p && bun run typecheck); done
```

## Layout

- `packages/jude`: what Jude Code adds: the call log, ask mining, the model factory (`factory/*.py`, MLX), the
  router, deploy targets and the Claude Code add-on.
- `packages/cli`, `packages/tui`, `packages/core`, `packages/server` and the rest: the agent, inherited from
  OpenCode. Keep changes there small, so the fork can keep taking upstream fixes.
- `install`: the installer. `.github/workflows/release.yml`: builds the release binaries on a version tag.

## Conventions

- Commit messages: `type(scope): summary`.
- No network calls to services the user did not choose. Anything that sends data off the machine needs an explicit
  opt-in and a line in the README.
- Never use a model's own answers as training labels. A commit message that the user kept is the user's label, whoever
  drafted it (see [packages/jude/CLAUDE_CODE.md](packages/jude/CLAUDE_CODE.md#labels-kept-text-ai-drafted-included-never-judes-own-suggestions)).

By contributing you agree that your contribution is released under the MIT licence.
