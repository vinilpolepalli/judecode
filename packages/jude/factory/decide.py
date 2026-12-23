"""Jude Code's decision model: one small open base (MLX, 4-bit) plus one LoRA for every decision type.

    decide.py train --model BASE --data DIR --adapter OUT [--iters N]
    decide.py score --model BASE [--adapter A] --job CASES::OUT::MANIFEST ...
    decide.py serve --model BASE --policy POLICY.json [--port 8472]

Questions are typed (yes/no, choice, rank): every answer is one token ("yes", "no", "A", "B", ...). The model reads the
question once and the probability of each answer token at the next position is the answer; nothing is generated, so
one decision is one forward pass (tens of milliseconds for a 0.6B base). Thinking is off everywhere: training targets
are rendered by the chat template with an empty, closed thinking block, and scoring and serving put the same closed
block at the end of the prompt.

Training uses mlx-lm's own LoRA trainer (`mlx_lm.lora`), nothing else. Gated DeltaNet bases (Qwen3.5, Qwen3-Next)
are refused: mlx-lm cannot train them within this memory, so the default base is a plain-attention Qwen3.

Run every subcommand under the memory guard when it exists (the TypeScript side does).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time

GDN = ("qwen3_5", "qwen3_next")


def refuse_gdn(model: str) -> None:
    config = json.load(open(os.path.join(model, "config.json")))
    if config.get("model_type") in GDN:
        raise SystemExit(
            f"refusing: {model} is a Gated DeltaNet model ({config['model_type']}); mlx-lm's trainer cannot train it "
            "within memory. Use a plain-attention base such as mlx-community/Qwen3-0.6B-4bit."
        )


def prompt_text(tok, prompt: str) -> str:
    messages = [{"role": "user", "content": prompt}]
    try:
        return tok.apply_chat_template(messages, add_generation_prompt=True, tokenize=False, enable_thinking=False)
    except TypeError:
        return tok.apply_chat_template(messages, add_generation_prompt=True, tokenize=False)


class Scorer:
    def __init__(self, model: str, adapter: str | None):
        from mlx_lm import load

        self.base = model
        self.adapter = adapter
        self.model, self.tok = load(model, adapter_path=adapter) if adapter else load(model)
        self.cache: dict[str, int] = {}

    def answer_id(self, answer: str) -> int:
        if answer not in self.cache:
            ids = self.tok.encode(answer, add_special_tokens=False)
            self.cache[answer] = ids[0]
        return self.cache[answer]

    def probs(self, prompt: str, answers: list[str]) -> list[float]:
        import mlx.core as mx

        ids = mx.array(self.tok.encode(prompt_text(self.tok, prompt), add_special_tokens=False))[None]
        logits = self.model(ids)[0, -1]
        picked = mx.array([self.answer_id(a) for a in answers])
        chosen = logits[picked].astype(mx.float32)
        p = mx.softmax(chosen, axis=-1)
        mx.eval(p)
        out = [float(x) for x in p.tolist()]
        del ids, logits
        return out


def length_filter(tok, src: str, dst: str, max_len: int) -> None:
    """Drop examples longer than max_len tokens: a truncated example can lose its target and turn the loss into NaN."""
    os.makedirs(dst, exist_ok=True)
    counts = {}
    for split in ("train", "valid"):
        kept = dropped = 0
        with open(os.path.join(src, f"{split}.jsonl")) as f, open(os.path.join(dst, f"{split}.jsonl"), "w") as out:
            for line in f:
                if not line.strip():
                    continue
                row = json.loads(line)
                n = len(tok.encode(prompt_text(tok, row["prompt"]))) + 8
                if n <= max_len:
                    out.write(line)
                    kept += 1
                else:
                    dropped += 1
        counts[split] = {"kept": kept, "dropped_too_long": dropped}
    json.dump(counts, open(os.path.join(dst, "filter.json"), "w"), indent=2)
    print(json.dumps({"length_filter": counts}), flush=True)


def train(a) -> int:
    if "/sealed" in os.path.abspath(a.data) or os.path.exists(os.path.join(a.data, "holdout.jsonl")):
        print("refusing: the training data path holds the sealed holdout", file=sys.stderr)
        return 2
    refuse_gdn(a.model)
    from mlx_lm.utils import load_tokenizer

    os.makedirs(a.adapter, exist_ok=True)
    data = os.path.join(a.adapter, "data")
    length_filter(load_tokenizer(a.model), a.data, data, a.max_seq_length)
    cfg = os.path.join(a.adapter, "train-config.yaml")
    with open(cfg, "w") as f:
        f.write(f"lora_parameters:\n  rank: {a.rank}\n  scale: 20.0\n  dropout: 0.0\n")
    from mlx_lm import lora

    sys.argv = [
        "mlx_lm.lora", "--model", a.model, "--train", "--data", data, "--adapter-path", a.adapter,
        "--iters", str(a.iters), "--batch-size", str(a.batch_size), "--grad-accumulation-steps", str(a.grad_accumulation),
        "--grad-checkpoint", "--num-layers", str(a.num_layers),
        "--learning-rate", str(a.learning_rate), "--max-seq-length", str(a.max_seq_length), "--mask-prompt",
        "--steps-per-report", "20", "--steps-per-eval", str(max(50, a.iters // 3)), "--val-batches", "10",
        "--save-every", str(max(100, a.iters)), "--seed", str(a.seed), "-c", cfg,
    ]
    started = time.time()
    lora.main()
    json.dump(
        {"model": a.model, "iters": a.iters, "batch_size": a.batch_size, "grad_accumulation": a.grad_accumulation, "num_layers": a.num_layers, "rank": a.rank,
         "learning_rate": a.learning_rate, "seconds": round(time.time() - started, 1), "trainer": "mlx_lm.lora"},
        open(os.path.join(a.adapter, "train-summary.json"), "w"), indent=2,
    )
    return 0


def score(a) -> int:
    scorer = Scorer(a.model, a.adapter)
    for job in a.job:
        cases, out, manifest = (job.split("::") + ["", ""])[:3]
        if manifest:
            want = json.load(open(manifest))["sha256"]
            got = hashlib.sha256(open(cases, "rb").read()).hexdigest()
            if want != got:
                print(f"refusing: {cases} sha256 {got} does not match its sealed manifest", file=sys.stderr)
                return 2
        rows = [json.loads(l) for l in open(cases) if l.strip()]
        with open(out, "w") as f:
            for row in rows:
                t = time.time()
                p = scorer.probs(row["prompt"], row["answers"])
                f.write(json.dumps({"id": row["id"], "probs": p, "ms": round((time.time() - t) * 1000, 1)}) + "\n")
        print(f"scored {len(rows)} -> {out}", flush=True)
    return 0


def serve(a) -> int:
    from http.server import BaseHTTPRequestHandler, HTTPServer

    state = {"scorer": None, "mtime": None, "adapter": None}

    def champion() -> str | None:
        try:
            policy = json.load(open(a.policy))
            adapter = (policy.get("champion") or {}).get("adapter")
            return adapter if adapter and os.path.exists(os.path.join(adapter, "adapters.safetensors")) else None
        except Exception:
            return None

    def load(adapter: str | None) -> Scorer:
        if state["scorer"] is None or adapter != state["adapter"]:
            state["scorer"] = Scorer(a.model, adapter)
            state["adapter"] = adapter
            print(json.dumps({"loaded": adapter, "t": time.time()}), flush=True)
        return state["scorer"]

    def current(adapter: str | None = None) -> Scorer:
        # A request may name its champion adapter (each benchmark task has its own JUDE_CODE_HOME, one server serves
        # them all); otherwise the champion in the policy file this server was started with.
        if adapter and os.path.exists(os.path.join(adapter, "adapters.safetensors")):
            return load(adapter)
        try:
            mtime = os.stat(a.policy).st_mtime
        except OSError:
            mtime = None
        if state["scorer"] is None or mtime != state["mtime"]:
            state["mtime"] = mtime
            return load(champion())
        return state["scorer"]

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, code: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path == "/health":
                s = current()
                return self.reply(200, {"base": a.model, "adapter": s.adapter, "pid": os.getpid()})
            self.reply(404, {"error": "not found"})

        def do_POST(self):
            if self.path != "/decide":
                return self.reply(404, {"error": "not found"})
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))))
                t = time.time()
                s = current(body.get("adapter"))
                p = s.probs(body["prompt"], body["answers"])
                state["last"] = time.time()
                self.reply(200, {"probs": p, "ms": round((time.time() - t) * 1000, 1), "model": s.adapter or "base"})
            except Exception as e:  # noqa: BLE001
                self.reply(400, {"error": str(e)})

    current()
    server = HTTPServer(("127.0.0.1", a.port), Handler)
    server.timeout = 5
    state["last"] = time.time()
    print(json.dumps({"serving": a.port, "pid": os.getpid(), "idle_exit_s": a.idle_exit}), flush=True)
    try:
        while not a.idle_exit or time.time() - state["last"] < a.idle_exit:
            server.handle_request()
    except KeyboardInterrupt:
        pass
    print(json.dumps({"exit": "idle" if a.idle_exit else "stopped"}), flush=True)
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("train")
    t.add_argument("--model", required=True)
    t.add_argument("--data", required=True)
    t.add_argument("--adapter", required=True)
    t.add_argument("--iters", type=int, default=300)
    t.add_argument("--batch-size", type=int, default=2)
    t.add_argument("--grad-accumulation", type=int, default=2)
    t.add_argument("--num-layers", type=int, default=16)
    t.add_argument("--rank", type=int, default=8)
    t.add_argument("--learning-rate", type=float, default=1e-4)
    t.add_argument("--max-seq-length", type=int, default=1536)
    t.add_argument("--seed", type=int, default=7)
    s = sub.add_parser("score")
    s.add_argument("--model", required=True)
    s.add_argument("--adapter")
    s.add_argument("--job", action="append", default=[])
    v = sub.add_parser("serve")
    v.add_argument("--model", required=True)
    v.add_argument("--policy", required=True)
    v.add_argument("--port", type=int, default=8472)
    v.add_argument("--idle-exit", type=int, default=0, help="exit after this many seconds without a decision (0: never)")
    a = p.parse_args()
    import signal

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    import mlx.core as mx

    # MLX keeps freed buffers in a cache that grows with every new prompt length; without a cap a long scoring run
    # reaches several GB for a 0.6B model. Cap it (training gets more room).
    mx.set_cache_limit((512 if a.cmd == "train" else 128) * 2**20)
    return {"train": train, "score": score, "serve": serve}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
