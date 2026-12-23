import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { resolveBase } from "./factory.ts"
import { ensure, memguard, paths, python } from "./home.ts"
import * as Registry from "./registry.ts"
import { healthy } from "./router.ts"

/**
 * Deploy targets. `local` serves the model with mlx_lm.server (OpenAI-compatible), under JUDE_MEMGUARD when it is
 * set (see home.ts). `cloudflare` and `aws` are dry runs: they
 * check the model against the target's limits and print the exact commands, and run none of them.
 */

export const DEFAULT_PORT = 8471

export async function startLocal(name: string, port = DEFAULT_PORT) {
  const entry = Registry.read().models[name]
  if (!entry) throw new Error(`no model named ${name}`)
  const url = `http://127.0.0.1:${port}`
  if (await healthy(url)) throw new Error(`something already answers on ${url}; pick another --port`)
  const log = path.join(ensure(paths().logs), `serve-${name}.log`)
  const cmd = [
    ...memguard(),
    python(), "-I", "-m", "mlx_lm.server", "--model", resolveBase(entry.base), "--adapter-path", entry.adapter,
    "--host", "127.0.0.1", "--port", String(port),
  ]
  const fd = fs.openSync(log, "a")
  const child = Bun.spawn(cmd, { stdout: fd, stderr: fd, stdin: "ignore" })
  child.unref()
  fs.closeSync(fd)
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (await healthy(url, 1000)) {
      Registry.setDeployment(name, { target: "local", url, port, pid: child.pid, started: new Date().toISOString() })
      return { url, pid: child.pid, log }
    }
    if (child.exitCode !== null) break
    await Bun.sleep(1000)
  }
  // Only the process we started is ever signalled.
  try {
    process.kill(child.pid, "SIGTERM")
  } catch {}
  throw new Error(`the local server did not come up; see ${log}`)
}

export async function stopLocal(name: string) {
  const entry = Registry.read().models[name]
  const pid = entry?.deployments.local?.pid
  if (pid) {
    // The guard forwards SIGTERM to the server's process group and then releases its locks.
    try {
      process.kill(pid, "SIGTERM")
    } catch {}
  }
  Registry.clearDeployment(name, "local")
  return pid
}

function adapterFacts(entry: Registry.Entry) {
  const config = JSON.parse(fs.readFileSync(path.join(entry.adapter, "adapter_config.json"), "utf8")) as {
    lora_parameters?: { rank?: number; scale?: number }
    num_layers?: number
  }
  const bytes = fs.statSync(path.join(entry.adapter, "adapters.safetensors")).size
  return { rank: config.lora_parameters?.rank ?? 8, scale: config.lora_parameters?.scale ?? 20, layers: config.num_layers, bytes }
}

const check = (ok: boolean, text: string) => `  [${ok ? "ok" : "FAIL"}] ${text}`

export function cloudflarePlan(entry: Registry.Entry) {
  const facts = adapterFacts(entry)
  const quantised = /4bit|8bit|q4|q8|mlx-community/i.test(entry.base)
  const cfBase = "@cf/mistral/mistral-7b-instruct-v0.2-lora"
  const finetune = `jude-${entry.name}`
  return [
    `Cloudflare Workers AI (DRY RUN: nothing below has been run)`,
    `Limits (developers.cloudflare.com/workers-ai/features/fine-tunes/loras, open beta): base on the LoRA list and not`,
    `quantised; rank up to 32; adapter_model.safetensors under 300 MB; files named adapter_config.json and`,
    `adapter_model.safetensors; adapter_config.json model_type one of mistral, gemma, llama; up to 100 adapters/account.`,
    ``,
    `Checks for ${entry.name}:`,
    check(facts.rank <= 32, `rank ${facts.rank} <= 32`),
    check(facts.bytes < 300 * 1024 * 1024, `adapter ${(facts.bytes / 1e6).toFixed(1)} MB < 300 MB`),
    check(!quantised, `base is unquantised (${entry.base}${quantised ? " is 4-bit MLX" : ""})`),
    check(false, `base family is on Cloudflare's LoRA list (it is ${entry.base}; no Qwen3.5 or small Qwen base has the LoRA flag)`),
    ``,
    `So this adapter cannot be uploaded as is. The commit-message ask has to be rebuilt on a supported base, then:`,
    `  # 1. Download the unquantised base Cloudflare serves (~14.5 GB) and retrain on it (needs more memory than a 16 GB`,
    `  #    Mac: a 32 GB+ Mac or a GPU box). Small bases with the LoRA flag (llama-3.2-3b-instruct, gemma-2b-it-lora) are`,
    `  #    marked deprecated on 2026-11-20, so mistral-7b-instruct-v0.2-lora is the one to target.`,
    `  judecode models build commit-message --base mistralai/Mistral-7B-Instruct-v0.2 --repo <repos...>`,
    `  # 2. Convert the MLX adapter to PEFT layout: keys base_model.model.model.layers.N.<proj>.lora_A.weight / lora_B.weight,`,
    `  #    lora_a transposed to [r, in], lora_b to [out, r], lora_alpha = scale * r; then set "model_type": "mistral"`,
    `  python3 packages/jude/factory/to_peft.py ${entry.adapter} ./cf-${entry.name}   # writes adapter_config.json + adapter_model.safetensors`,
    `  # 3. Upload (asset files cannot be edited after upload; create a new finetune to change them)`,
    `  npx wrangler login`,
    `  npx wrangler ai finetune create ${cfBase} ${finetune} ./cf-${entry.name}`,
    `  npx wrangler ai finetune list`,
    `  # 4. Call it (Worker: env.AI.run(model, { messages, lora: "${finetune}" }); or REST:)`,
    `  curl https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/ai/run/${cfBase} \\`,
    `    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \\`,
    `    -d '{"messages":[{"role":"system","content":"<commit system prompt>"},{"role":"user","content":"<diff>"}],"lora":"${finetune}","raw":false}'`,
    `  # 5. Point the router at it`,
    `  judecode deploy ${entry.name} --target cloudflare --url https://<your-worker>.workers.dev   (not implemented: dry run only)`,
    `Cost shape: per request (neurons), no idle cost. Token needed: Workers AI Write (wrangler login grants it).`,
  ].join("\n")
}

export function awsPlan(entry: Registry.Entry, region = "us-east-1") {
  const bucket = "<your-bucket>"
  const role = "JudeCodeModelImport"
  const trust = {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Service: "bedrock.amazonaws.com" },
        Action: "sts:AssumeRole",
        Condition: {
          StringEquals: { "aws:SourceAccount": "<account-id>" },
          ArnEquals: { "aws:SourceArn": `arn:aws:bedrock:${region}:<account-id>:model-import-job/*` },
        },
      },
    ],
  }
  const access = {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:ListBucket"],
        Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
        Condition: { StringEquals: { "aws:ResourceAccount": "<account-id>" } },
      },
    ],
  }
  return [
    `AWS Bedrock Custom Model Import (DRY RUN: nothing below has been run; no AWS call was made)`,
    `Bedrock imports full Hugging Face weights (safetensors + config.json + tokenizer files, FP16/BF16/FP32, not`,
    `quantised; transformers 4.51.3) for these families: Llama 2/3/3.1/3.2/3.3, Mistral, Mixtral, Qwen2/2.5/3 (Qwen3ForCausalLM),`,
    `GPT-OSS, Flan-T5, GPTBigCode. Regions: us-east-1, us-east-2, us-west-2, eu-central-1.`,
    ``,
    `Checks for ${entry.name}:`,
    check(false, `base architecture is importable (it is Qwen3.5, Qwen3_5ForConditionalGeneration with transformers 4.57: not on the list)`),
    check(false, `weights are unquantised (the base is MLX 4-bit; a LoRA must be fused onto a BF16 base before import)`),
    ``,
    `Rebuild on an importable base, fuse, upload, import:`,
    `  # 1. Train on an importable base, e.g. Qwen/Qwen3-1.7B (Qwen3ForCausalLM) or meta-llama/Llama-3.2-1B-Instruct`,
    `  judecode models build commit-message --base Qwen/Qwen3-1.7B --repo <repos...>`,
    `  # 2. Fuse the adapter into full BF16 weights in Hugging Face layout`,
    `  python -m mlx_lm.fuse --model Qwen/Qwen3-1.7B --adapter-path ${entry.adapter} --save-path ./bedrock-${entry.name} --dequantize`,
    `  # 3. Upload`,
    `  aws s3 sync ./bedrock-${entry.name} s3://${bucket}/jude/${entry.name}/ --region ${region}`,
    `  # 4. Least-privilege role Bedrock assumes to read the bucket`,
    `  cat > trust.json <<'JSON'\n${JSON.stringify(trust, null, 2)}\nJSON`,
    `  cat > access.json <<'JSON'\n${JSON.stringify(access, null, 2)}\nJSON`,
    `  aws iam create-role --role-name ${role} --assume-role-policy-document file://trust.json`,
    `  aws iam put-role-policy --role-name ${role} --policy-name s3-read --policy-document file://access.json`,
    `  # 5. Import`,
    `  aws bedrock create-model-import-job --region ${region} --job-name jude-${entry.name} \\`,
    `    --imported-model-name jude-${entry.name} --role-arn arn:aws:iam::<account-id>:role/${role} \\`,
    `    --model-data-source '{"s3DataSource":{"s3Uri":"s3://${bucket}/jude/${entry.name}/"}}'`,
    `  aws bedrock get-model-import-job --region ${region} --job-identifier <job-arn>     # wait for Complete`,
    `  aws bedrock list-imported-models --region ${region}                                # the modelArn`,
    `  # 6. Invoke (OpenAI chat body needs the chat template in tokenizer_config.json; retry ModelNotReadyException)`,
    `  aws bedrock-runtime invoke-model --region ${region} --model-id <model-arn> \\`,
    `    --body '{"messages":[{"role":"user","content":"<diff>"}],"max_tokens":96}' --cli-binary-format raw-in-base64-out out.json`,
    ``,
    `Cost shape: import is free; billed per Custom Model Unit per minute in 5-minute windows from the first call`,
    `($0.05718 per CMU-minute in us-east-1/us-west-2, $1.95 per CMU-month storage; check the pricing page). A copy scales`,
    `to zero after 5 idle minutes, so the next call has a cold start of tens of seconds: fine for batch work, not for the`,
    `interactive path. The router would keep the local model as the interactive answer and use Bedrock only when warm.`,
  ].join("\n")
}

export async function command(args: string[]) {
  if (args[0] === "stop" && args[1]) {
    const pid = await stopLocal(args[1])
    console.log(pid ? `stopped the local server for ${args[1]} (pid ${pid})` : `${args[1]} had no local server`)
    return 0
  }
  const [name, ...rest] = args
  const { values } = parseArgs({ args: rest, options: { target: { type: "string", default: "local" }, port: { type: "string" }, region: { type: "string" } } })
  const entry = name ? Registry.read().models[name] : undefined
  if (!entry) {
    console.log("usage: judecode deploy <model> --target local|cloudflare|aws [--port P]   (see `judecode models`)")
    return 2
  }
  if (values.target === "cloudflare") {
    console.log(cloudflarePlan(entry))
    Registry.setDeployment(entry.name, { target: "cloudflare", dryRun: true, started: new Date().toISOString() })
    return 0
  }
  if (values.target === "aws") {
    console.log(awsPlan(entry, values.region))
    Registry.setDeployment(entry.name, { target: "aws", dryRun: true, started: new Date().toISOString() })
    return 0
  }
  if (entry.status !== "promoted") console.log(`note: ${entry.name} is ${entry.status}, so the router will not send it traffic until it is promoted`)
  const started = await startLocal(entry.name, values.port ? Number(values.port) : undefined)
  console.log(`serving ${entry.name} at ${started.url} (pid ${started.pid}, log ${started.log}); stop it with \`judecode deploy stop ${entry.name}\``)
  return 0
}
