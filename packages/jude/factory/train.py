"""Run an mlx-lm LoRA fine-tune for one Jude Code ask (Apple silicon only).

Heavy jobs run under JUDE_MEMGUARD when it is set (see packages/jude/src/home.ts); otherwise directly.

Bases with linear-attention (Gated DeltaNet) layers, such as Qwen3.5 and Qwen3-Next, have no memory-efficient
gradient in mlx-lm yet: its fallback keeps one state per token, which does not fit in a laptop's memory. This script
refuses them unless JUDE_ALLOW_GDN=1 (for machines with plenty of memory). Pick a base without those layers with
JUDE_BASE_MODEL.

Only the data directory (train.jsonl, valid.jsonl) is passed to mlx-lm: the sealed holdout is never visible here.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time


def filter_by_length(model: str, src: str, dst: str, max_len: int) -> str:
    """Drop examples longer than max_len tokens. With --mask-prompt, a truncated example can lose every target token,
    and its loss (0/0) turns the weights into NaN. Writes the kept examples to dst and returns it."""
    from mlx_lm.utils import load_tokenizer

    tok = load_tokenizer(model)
    os.makedirs(dst, exist_ok=True)
    counts = {}
    for split in ("train", "valid"):
        kept = dropped = 0
        with open(os.path.join(src, f"{split}.jsonl")) as f, open(os.path.join(dst, f"{split}.jsonl"), "w") as out:
            for line in f:
                n = len(tok.apply_chat_template(json.loads(line)["messages"], tokenize=True))
                if n <= max_len - 8:
                    out.write(line)
                    kept += 1
                else:
                    dropped += 1
        counts[split] = {"kept": kept, "dropped_too_long": dropped}
    json.dump(counts, open(os.path.join(dst, "filter.json"), "w"), indent=2)
    print(json.dumps({"length_filter": counts}), flush=True)
    return dst


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--model", required=True)
    p.add_argument("--data", required=True)
    p.add_argument("--adapter", required=True)
    p.add_argument("--iters", type=int, default=400)
    p.add_argument("--batch-size", type=int, default=1)
    p.add_argument("--num-layers", type=int, default=8)
    p.add_argument("--rank", type=int, default=8)
    p.add_argument("--learning-rate", type=float, default=1e-4)
    p.add_argument("--max-seq-length", type=int, default=1536)
    p.add_argument("--grad-accumulation", type=int, default=4)
    p.add_argument("--seed", type=int, default=7)
    a = p.parse_args()

    if "/sealed" in os.path.abspath(a.data):
        print("refusing: the training data path is inside the sealed holdout", file=sys.stderr)
        return 2
    if os.path.exists(os.path.join(a.data, "holdout.jsonl")):
        print("refusing: a holdout file sits in the training data directory", file=sys.stderr)
        return 2

    config = json.load(open(os.path.join(a.model, "config.json")))
    if config.get("model_type") in ("qwen3_5", "qwen3_next") and os.environ.get("JUDE_ALLOW_GDN") != "1":
        print(
            f"refusing: {config.get('model_type')} has Gated DeltaNet layers, which mlx-lm cannot train within a laptop's "
            "memory yet. Set JUDE_BASE_MODEL to a base without them, or JUDE_ALLOW_GDN=1 if this machine has the memory.",
            file=sys.stderr,
        )
        return 3

    os.makedirs(a.adapter, exist_ok=True)
    data = filter_by_length(a.model, a.data, os.path.join(a.adapter, "data"), a.max_seq_length)
    cfg = os.path.join(a.adapter, "train-config.yaml")
    with open(cfg, "w") as f:
        f.write(f"lora_parameters:\n  rank: {a.rank}\n  scale: 20.0\n  dropout: 0.0\n")

    from mlx_lm import lora

    sys.argv = [
        "mlx_lm.lora",
        "--model", a.model,
        "--train",
        "--data", data,
        "--adapter-path", a.adapter,
        "--iters", str(a.iters),
        "--batch-size", str(a.batch_size),
        "--num-layers", str(a.num_layers),
        "--learning-rate", str(a.learning_rate),
        "--max-seq-length", str(a.max_seq_length),
        "--mask-prompt",
        "--grad-accumulation-steps", str(a.grad_accumulation),
        "--grad-checkpoint",
        "--steps-per-report", "10",
        "--steps-per-eval", str(max(50, a.iters // 4)),
        "--val-batches", "20",
        "--save-every", str(max(100, a.iters // 2)),
        "--seed", str(a.seed),
        "-c", cfg,
    ]
    started = time.time()
    lora.main()
    json.dump(
        {"model": a.model, "iters": a.iters, "batch_size": a.batch_size, "num_layers": a.num_layers, "rank": a.rank,
         "learning_rate": a.learning_rate, "max_seq_length": a.max_seq_length, "seconds": round(time.time() - started, 1)},
        open(os.path.join(a.adapter, "train-summary.json"), "w"),
        indent=2,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
