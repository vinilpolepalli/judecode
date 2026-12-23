"""Score a local model (base, or base + LoRA adapter) on an evaluation file for the gate.

Run under the memory guard with --gpu. For each case: greedy decode, ROUGE-L F1 against the kept message, the
commit-message format check, a confidence (exp of the mean log-probability of the generated tokens, the router's
signal), and the generation latency with the model already loaded.

The sealed holdout is only read here, and only after its sha256 matches the manifest written when it was cut.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
import time


def tokens(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+|[<>]", text.lower())


def rouge_l(candidate: str, reference: str) -> float:
    a, b = tokens(candidate), tokens(reference)
    if not a or not b:
        return 0.0
    prev = [0] * (len(b) + 1)
    for x in a:
        row = [0] * (len(b) + 1)
        for j, y in enumerate(b, 1):
            row[j] = prev[j - 1] + 1 if x == y else max(prev[j], row[j - 1])
        prev = row
    lcs = prev[-1]
    if lcs == 0:
        return 0.0
    p, r = lcs / len(a), lcs / len(b)
    return 2 * p * r / (p + r)


def clean(text: str) -> str:
    """Drop the thinking block Qwen3.5's template opens in the prompt: the answer can start with a bare </think>."""
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S)
    return re.sub(r"^.*?</think>", "", text, flags=re.S).strip()


def format_ok(message: str) -> bool:
    text = message.replace("\r", "").strip()
    lines = text.split("\n")
    subject = lines[0].strip() if lines else ""
    if not subject or len(subject) > 72 or subject.endswith("."):
        return False
    if len(lines) > 1 and lines[1].strip():
        return False
    if "```" in text or re.match(r"^(here is|here's|sure|certainly|commit message:)", text, re.I):
        return False
    if re.match(r"^[\"'`].*[\"'`]$", text, re.S):
        return False
    return True


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--model", required=True)
    p.add_argument("--adapter")
    p.add_argument("--cases", required=True, help="holdout.jsonl (sealed, needs --manifest) or valid.jsonl")
    p.add_argument("--manifest")
    p.add_argument("--out", required=True)
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--max-tokens", type=int, default=96)
    a = p.parse_args()

    if a.manifest:
        manifest = json.load(open(a.manifest))
        digest = hashlib.sha256(open(a.cases, "rb").read()).hexdigest()
        if digest != manifest["sha256"]:
            print(f"refusing: holdout sha256 {digest} does not match the sealed manifest", file=sys.stderr)
            return 2

    from mlx_lm import load, stream_generate
    from mlx_lm.sample_utils import make_sampler

    model, tok = load(a.model, adapter_path=a.adapter) if a.adapter else load(a.model)
    sampler = make_sampler(temp=0.0)
    cases = [json.loads(l) for l in open(a.cases)]
    if a.limit:
        cases = cases[: a.limit]
    out = open(a.out, "w")
    for i, case in enumerate(cases):
        messages = case["messages"]
        if messages and messages[-1]["role"] == "assistant":  # valid.jsonl carries the answer as the last turn
            reference = messages[-1]["content"]
            messages = messages[:-1]
        else:
            reference = case["reference"]
        try:  # thinking off, as in training (Qwen3's template takes enable_thinking; others ignore the TypeError path)
            prompt = tok.apply_chat_template(messages, add_generation_prompt=True, tokenize=False, enable_thinking=False)
        except TypeError:
            prompt = tok.apply_chat_template(messages, add_generation_prompt=True, tokenize=False)
        started = time.time()
        text, logprobs, first = "", [], None
        for r in stream_generate(model, tok, prompt, max_tokens=a.max_tokens, sampler=sampler):
            if first is None:
                first = time.time()
            text += r.text
            logprobs.append(float(r.logprobs[r.token]))
            if r.finish_reason:
                break
        elapsed = time.time() - started
        text = clean(text)
        confidence = math.exp(sum(logprobs) / len(logprobs)) if logprobs else 0.0
        row = {
            "id": case.get("id", str(i)),
            "prediction": text,
            "reference": reference,
            "rouge_l": round(rouge_l(text, reference), 4),
            "format_ok": format_ok(text),
            "confidence": round(confidence, 4),
            "latency_ms": round(elapsed * 1000),
            "first_token_ms": round(((first or started) - started) * 1000),
            "tokens": len(logprobs),
        }
        out.write(json.dumps(row) + "\n")
        out.flush()
        if (i + 1) % 25 == 0:
            print(f"scored {i + 1}/{len(cases)}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
