"""Convert an mlx-lm LoRA adapter into the Hugging Face PEFT layout Cloudflare Workers AI (and most servers) load.

mlx-lm stores `<module>.lora_a` as [in, r] and `<module>.lora_b` as [r, out] with a `scale`; PEFT stores
`base_model.model.<module>.lora_A.weight` as [r, in] and `...lora_B.weight` as [out, r] with lora_alpha = scale * r.
Local file conversion only; it uploads nothing.

    python to_peft.py <mlx-adapter-dir> <out-dir> [--model-type mistral|gemma|llama]
"""

from __future__ import annotations

import argparse
import json
import os
import sys


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("adapter")
    p.add_argument("out")
    p.add_argument("--model-type", default="mistral", choices=["mistral", "gemma", "llama"])
    a = p.parse_args()

    import mlx.core as mx

    config = json.load(open(os.path.join(a.adapter, "adapter_config.json")))
    rank = int(config.get("lora_parameters", {}).get("rank", 8))
    scale = float(config.get("lora_parameters", {}).get("scale", 20.0))
    weights = mx.load(os.path.join(a.adapter, "adapters.safetensors"))
    out, targets = {}, set()
    for key, value in weights.items():
        module, _, kind = key.rpartition(".")
        if module.startswith("language_model."):
            module = module[len("language_model."):]
        targets.add(module.split(".")[-1])
        if kind == "lora_a":
            out[f"base_model.model.{module}.lora_A.weight"] = value.T
        elif kind == "lora_b":
            out[f"base_model.model.{module}.lora_B.weight"] = value.T
    os.makedirs(a.out, exist_ok=True)
    mx.save_safetensors(os.path.join(a.out, "adapter_model.safetensors"), out)
    json.dump(
        {"peft_type": "LORA", "task_type": "CAUSAL_LM", "r": rank, "lora_alpha": scale * rank, "lora_dropout": 0.0,
         "target_modules": sorted(targets), "bias": "none", "model_type": a.model_type},
        open(os.path.join(a.out, "adapter_config.json"), "w"),
        indent=2,
    )
    size = os.path.getsize(os.path.join(a.out, "adapter_model.safetensors"))
    print(json.dumps({"tensors": len(out), "rank": rank, "lora_alpha": scale * rank, "bytes": size, "under_300MB": size < 300e6}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
