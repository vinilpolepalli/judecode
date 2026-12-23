"""Mine (diff, kept commit message) pairs from local git history for the commit-message ask.

Read-only: runs `git log` / `git show` against each repository and never writes to it.

Labels are outcomes. A message counts as a label only when the commit is still in the branch (the user kept it).

`--labels any` (the default, "allow kept AI text"): every kept commit counts,
including messages an AI drafted that the user kept (a Co-Authored-By: Claude / Codex / ... trailer, or a commit an
agent made in a logged Jude Code or Claude Code session). The user chose to keep that text, so it is treated as the
user's own label. The terms-of-service question this raises (provider terms on using outputs to build models) is the
user's call and is documented, not enforced here.

`--labels human`: the stricter option. Messages with an AI co-author trailer and commits made in a logged agent
session are left out too, so only text the user typed remains.

In both modes, messages that Jude itself suggested (its router's own answers, local or frontier) are left out. That
is a data-quality rule, not a legal one: training on the model's own output would reinforce its own mistakes. The
factory writes them, with the agent-session SHAs, to `--exclude FILE` from calls.db. The counts of what was included
and excluded are written to stats.json so the report can say where every label came from.

Splits are by time: the newest `--holdout` commits form the sealed holdout, the next `--valid` the validation set,
the rest train. `--extra-train REPO` adds another repository's kept commits to the training split only (never to
validation or the holdout), for when the user's own history is too small; `--primary-repeat N` repeats the user's
own training commits N times so the extra history does not drown their style. The holdout goes to <out>/sealed/holdout.jsonl with its sha256 in <out>/sealed/MANIFEST.json; the
training command is only ever given <out>/data, so it cannot read the holdout.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import subprocess
import sys

AI = re.compile(
    r"co-authored-by:.*(claude|anthropic|openai|codex|copilot|cursor|gemini|devin|aider)|generated with|🤖",
    re.I,
)
BOT = re.compile(r"\[bot\]|dependabot|renovate|github-actions|automation", re.I)
SYSTEM = (
    "You write git commit messages. Given a diff, reply with the commit message only: a subject line of at most "
    "72 characters in the repository's usual style, then optionally a blank line and a short body."
)
LABEL_SOURCE = {
    "any": "messages of commits still in the branch (kept by the user), AI-drafted ones the user kept included; Jude's own suggestions excluded",
    "human": "messages of commits still in the branch (kept by the user); AI-co-authored and agent-session messages excluded; Jude's own suggestions excluded",
}
# Leaves the message inside --max-seq-length 1536 even for dense diffs (about 2 chars per token).
MAX_DIFF_CHARS = 2500


def git(repo: str, *args: str) -> str:
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, errors="replace", check=False).stdout


def clean(message: str) -> str:
    lines = [l for l in message.strip().splitlines() if not re.match(r"^(co-authored-by|signed-off-by|change-id):", l, re.I)]
    text = "\n".join(lines).strip()
    # Squash-merge PR numbers cannot be predicted from the diff.
    subject, _, body = text.partition("\n")
    subject = re.sub(r"\s*\(#\d+\)\s*$", "", subject).strip()
    return (subject + ("\n" + body if body.strip() else "")).strip()


def diff_of(repo: str, sha: str) -> str:
    stat = git(repo, "show", "--stat=100", "--format=", sha).strip()
    patch = git(repo, "show", "--format=", "-U2", "--no-color", sha)
    text = f"{stat}\n\n{patch}"
    if len(text) > MAX_DIFF_CHARS:
        text = text[:MAX_DIFF_CHARS] + "\n[diff truncated]"
    return text


def prompt(diff: str) -> list[dict]:
    return [{"role": "system", "content": SYSTEM}, {"role": "user", "content": diff}]


def mine(repo: str, ref: str, labels: str, limit: int, stats: dict, exclude: dict | None = None) -> list[dict]:
    raw = git(repo, "log", ref, "--no-merges", f"-{limit}", "--format=%H%x1f%ct%x1f%an%x1f%ae%x1f%B%x1e")
    rows = []
    shas = set((exclude or {}).get("shas", []))
    suggestions = set(clean(m) for m in (exclude or {}).get("messages", []))
    s = stats.setdefault(repo, {
        "commits": 0,
        "bot_excluded": 0,
        "jude_suggestion_excluded": 0,
        "ai_authored_excluded": 0,
        "agent_session_excluded": 0,
        "empty_excluded": 0,
        "kept": 0,
        "kept_ai_coauthored": 0,
        "kept_agent_session": 0,
    })
    for entry in raw.split("\x1e"):
        entry = entry.strip()
        if not entry:
            continue
        sha, ts, name, email, body = (entry.split("\x1f") + [""] * 5)[:5]
        s["commits"] += 1
        if BOT.search(name + " " + email):
            s["bot_excluded"] += 1
            continue
        message = clean(body)
        # Data quality, both modes: never train on Jude's own suggestions.
        if message and message in suggestions:
            s["jude_suggestion_excluded"] += 1
            continue
        ai = bool(AI.search(body))
        agent = sha in shas
        if labels == "human" and ai:
            s["ai_authored_excluded"] += 1
            continue
        if labels == "human" and agent:
            s["agent_session_excluded"] += 1
            continue
        diff = diff_of(repo, sha)
        if not message or len(diff.strip()) < 20:
            s["empty_excluded"] += 1
            continue
        s["kept"] += 1
        s["kept_ai_coauthored"] += int(ai)
        s["kept_agent_session"] += int(agent)
        rows.append({"repo": os.path.basename(repo.rstrip("/")), "sha": sha, "ts": int(ts), "diff": diff, "message": message})
    return rows


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--repo", action="append", required=True, help="repository to mine (repeat); REPO or REPO@REF")
    p.add_argument("--out", required=True)
    p.add_argument("--labels", choices=["any", "human"], default="any", help="any: every kept commit, AI-drafted included (default); human: AI-co-authored and agent-session commits left out")
    p.add_argument("--limit", type=int, default=4000, help="newest N commits per repo")
    p.add_argument("--holdout", type=int, default=200)
    p.add_argument("--valid", type=int, default=100)
    p.add_argument("--max-train", type=int, default=1500)
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--extra-train", action="append", default=[], help="repository whose kept commits are added to train only (repeat); REPO or REPO@REF")
    p.add_argument("--extra-max", type=int, default=400, help="at most N extra-train commits (a seeded sample)")
    p.add_argument("--primary-repeat", type=int, default=1, help="repeat the primary repos' training commits N times")
    p.add_argument("--exclude", help="JSON {shas: [...], messages: [...]} of agent-made commits and Jude suggestions")
    a = p.parse_args()
    exclude = json.load(open(a.exclude)) if a.exclude and os.path.exists(a.exclude) else None

    stats: dict = {}
    rows: list[dict] = []
    for spec in a.repo:
        repo, _, ref = spec.partition("@")
        rows += mine(os.path.expanduser(repo), ref or "HEAD", a.labels, a.limit, stats, exclude)
    # Dedupe on the message and diff before splitting, so no holdout case has a twin in train.
    seen, unique = set(), []
    for r in sorted(rows, key=lambda r: r["ts"]):
        key = hashlib.sha256((r["message"] + r["diff"]).encode()).hexdigest()
        if key not in seen:
            seen.add(key)
            unique.append(r)
    if len(unique) < a.holdout + a.valid + 20:
        print(json.dumps({"error": "not enough labelled commits", "labelled": len(unique), "stats": stats}))
        return 3
    holdout = unique[-a.holdout:]
    valid = unique[-(a.holdout + a.valid):-a.holdout]
    primary = unique[: -(a.holdout + a.valid)]
    extra: list[dict] = []
    for spec in a.extra_train:
        repo, _, ref = spec.partition("@")
        extra += mine(os.path.expanduser(repo), ref or "HEAD", a.labels, a.limit, stats, exclude)
    extra_unique = []
    for r in sorted(extra, key=lambda r: r["ts"]):
        key = hashlib.sha256((r["message"] + r["diff"]).encode()).hexdigest()
        if key not in seen:
            seen.add(key)
            extra_unique.append(r)
    random.Random(a.seed).shuffle(extra_unique)
    extra_unique = extra_unique[: a.extra_max]
    train = primary * max(1, a.primary_repeat) + extra_unique
    random.Random(a.seed).shuffle(train)
    train = train[: a.max_train]

    data = os.path.join(a.out, "data")
    sealed = os.path.join(a.out, "sealed")
    os.makedirs(data, exist_ok=True)
    os.makedirs(sealed, exist_ok=True)

    def chat(r):
        return {"messages": prompt(r["diff"]) + [{"role": "assistant", "content": r["message"]}]}

    for name, split in (("train", train), ("valid", valid)):
        with open(os.path.join(data, f"{name}.jsonl"), "w") as f:
            for r in split:
                f.write(json.dumps(chat(r)) + "\n")
    path = os.path.join(sealed, "holdout.jsonl")
    with open(path, "w") as f:
        for r in holdout:
            f.write(json.dumps({"id": f"{r['repo']}:{r['sha'][:12]}", "messages": prompt(r["diff"]), "reference": r["message"]}) + "\n")
    digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
    json.dump({"file": "holdout.jsonl", "sha256": digest, "n": len(holdout), "first_ts": holdout[0]["ts"]}, open(os.path.join(sealed, "MANIFEST.json"), "w"), indent=2)
    summary = {
        "labels": a.labels,
        "train": len(train),
        "valid": len(valid),
        "holdout": len(holdout),
        "holdout_sha256": digest,
        "repos": stats,
        "train_mix": {
            "primary_unique": len(primary),
            "primary_repeat": max(1, a.primary_repeat),
            "extra": len(extra_unique),
            "extra_repos": a.extra_train,
            "primary_share_of_train": round(sum(1 for r in train if not any(r is e for e in extra_unique)) / max(1, len(train)), 3),
        },
        "label_source": LABEL_SOURCE[a.labels],
    }
    json.dump(summary, open(os.path.join(a.out, "stats.json"), "w"), indent=2)
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main())
