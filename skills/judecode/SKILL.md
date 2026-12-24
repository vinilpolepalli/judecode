---
name: judecode
description: Hand a self-contained coding task (a bug fix, a small feature, missing tests) to judecode, a separate coding agent that runs in the terminal on the user's own API key, then check its work. Use it when the user asks for judecode, or asks what judecode has learned. Also use it before writing a git commit message, but only if a jude_commit_message tool is available.
---

# judecode

judecode is a coding agent of its own, not a tool of yours. It starts with a short prompt, does the task with its own
model calls, and leaves its changes in the working tree. Your part is to brief it well and to check what it did.

## Before the first use

Run `judecode --version`. If it is not found, try `~/.jude-code/bin/judecode`. If that is missing too, tell the user it is
not installed and point them to https://github.com/vinilpolepalli/judecode#install. Do not install it yourself unasked.

`judecode setup --list` shows which model access it can use, without showing any key. It cannot use your own sign-in or a
Claude plan: every task is billed to the user's API key, AWS account or ChatGPT plan. Say so the first time.

## Hand over a task

1. Run `git status --short`. If there are uncommitted changes, ask the user first, or work in a new `git worktree`, so that
   its changes and theirs do not mix.
2. Write the task for someone who has seen none of this conversation: what is wrong or wanted, the files you already
   know matter, what must not change, and the exact command that proves it works.
3. Run it from the project folder. It can take several minutes, so use a long timeout or run it in the background:

   ```sh
   judecode run --standalone --title "short name" "$(cat <<'TASK'
   <the task>
   TASK
   )"
   ```

   Give it one task at a time per folder. Add `--model provider/model` only if the user names a model.
4. Exit code 0 only means that it stopped by itself. Read `git diff` and run the proving command yourself before you call
   the task done. If it is wrong, fix it yourself or hand over again with what you found.
5. Tell the user what changed and that judecode did it. `judecode calls --limit 20` lists its model calls with their cost.

Keep small edits, questions about the code and anything that needs this conversation for yourself. Handing over is not
known to be cheaper or faster overall: this session still pays for the brief and the check. Do not promise a saving.

## What it has learned

- `judecode learn` reads the coding-agent sessions already on this computer and turns them into labelled yes/no
  decisions. `judecode decisions train` trains on them and switches on only the kinds that pass a held-out test.
  `judecode status` shows the result. All of it runs on this computer. Run `learn`, or `setup` with `--learn`, only when
  the user asks, because it reads their past sessions. After `setup --learn` it also reads new ones as they come.
- No decision has passed that test on its developers' own sessions, so do not tell the user to expect one. A decision that
  passes acts inside judecode only and changes nothing about how you work.

## Commit messages

If you have a `jude_commit_message` tool, stage the changes, call it, and commit with exactly the message it returns. If
it says that it is not confident, or you have no such tool, write the message yourself as usual.
