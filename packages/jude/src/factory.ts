import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { db } from "./db.ts"
import { available, cap, DEFAULT_MODEL, spent } from "./frontier.ts"
import { calibrate, decide, judge, readJsonl, routed, RULE, sampleIDs, scoreFrontier, summary, type Judged, type Scored } from "./gate.ts"
import { ensure, factoryDir, memguard, paths, python } from "./home.ts"
import { labelSource } from "./mine.ts"
import * as Registry from "./registry.ts"

/**
 * The model factory: mine labels from outcomes, train a LoRA on a small open base, gate it against the frontier on a
 * sealed holdout, and register it (promoted only when the gate passes). Heavy steps run under JUDE_MEMGUARD when it
 * is set (see home.ts).
 */

/** Plain attention (no Gated DeltaNet), Apache 2.0: mlx-lm trains it as is. The decision model uses the same base. */
export const DEFAULT_BASE = "mlx-community/Qwen3-0.6B-4bit"

export function resolveBase(base = process.env.JUDE_BASE_MODEL || DEFAULT_BASE) {
  if (fs.existsSync(base)) return base
  const dir = path.join(os.homedir(), ".cache", "huggingface", "hub", `models--${base.replace("/", "--")}`, "snapshots")
  const snapshot = fs.existsSync(dir) ? fs.readdirSync(dir).map((s) => path.join(dir, s)).find((s) => fs.existsSync(path.join(s, "config.json"))) : undefined
  if (!snapshot) throw new Error(`base model ${base} is not on disk; download it first (see judecode models build --help)`)
  return snapshot
}

function run(cmd: string[], log: string, heavy: boolean) {
  const full = heavy ? [...memguard(), ...cmd] : cmd
  fs.appendFileSync(log, `\n$ ${full.join(" ")}\n`)
  const out = fs.openSync(log, "a")
  const result = Bun.spawnSync(full, { stdout: out, stderr: out, cwd: os.tmpdir() })
  fs.closeSync(out)
  if (result.exitCode !== 0) throw new Error(`step failed (exit ${result.exitCode}): ${cmd.slice(0, 4).join(" ")} ... see ${log}`)
}

const script = (name: string) => path.join(factoryDir(), name)

export interface BuildOptions {
  readonly repos?: string[]
  /** Repositories whose kept commits are added to the training split only, when the user's own history is small. */
  readonly extraTrain?: string[]
  readonly extraMax?: number
  /** Repeat the user's own training commits this many times, so extra history does not drown their style. */
  readonly primaryRepeat?: number
  /** "any" (default): every kept commit, AI-drafted ones included. "human": AI-co-authored and agent-session ones left out. */
  readonly labels?: "human" | "any"
  readonly iters?: number
  readonly base?: string
  readonly frontierModel?: string
  readonly holdout?: number
  readonly valid?: number
  readonly frontierLimit?: number
  readonly resume?: string
  readonly log?: (line: string) => void
}

/** Asks with a builder. Every other ask gets a plan from the call log, and a refusal to train on frontier text. */
export const BUILDERS = ["commit-message"] as const

/**
 * Commits an agent made in a logged Jude Code or Claude Code session (with or without a co-author trailer), and
 * messages Jude itself suggested. The label miner always leaves out Jude's own suggestions (data quality: never train
 * on the model's own output). Agent-session commits count as labels when the user kept them, unless `--labels human`.
 */
export function agentCommits(file?: string) {
  const handle = db(file)
  const shas = (handle.query("SELECT DISTINCT commit_sha FROM tool_events WHERE commit_sha IS NOT NULL AND commit_sha NOT LIKE 'pending%'").all() as { commit_sha: string }[]).map((r) => r.commit_sha)
  const messages = (handle.query("SELECT DISTINCT commit_message FROM tool_events WHERE intent = 'commit-suggestion' AND commit_message IS NOT NULL").all() as { commit_message: string }[]).map((r) => r.commit_message)
  return { shas, messages }
}

export async function build(ask: string, options: BuildOptions = {}) {
  const say = options.log ?? ((line: string) => console.log(line))
  if (!(BUILDERS as readonly string[]).includes(ask)) return plan(ask, say)

  const registry = Registry.read()
  const version = options.resume ? Number(options.resume.split("-v").pop()) : Registry.nextVersion(registry, ask)
  const name = `${ask}-v${version}`
  const dir = ensure(path.join(paths().models, name))
  const log = path.join(dir, "build.log")
  const dataset = path.join(dir, "dataset")
  const adapter = path.join(dir, "adapter")
  const base = resolveBase(options.base)
  const py = python()
  say(`building ${name} (base ${options.base ?? DEFAULT_BASE}); log: ${log}`)

  // 1. Labels: commit messages that are still in the branch, from local repos, read-only.
  if (!fs.existsSync(path.join(dataset, "stats.json"))) {
    const repos = options.repos?.length ? options.repos : [process.cwd()]
    const exclude = path.join(dataset, "exclude.json")
    fs.mkdirSync(dataset, { recursive: true })
    fs.writeFileSync(exclude, JSON.stringify(agentCommits()))
    run(
      [
        py, "-I", script("commits.py"),
        ...repos.flatMap((r) => ["--repo", r]),
        ...(options.extraTrain ?? []).flatMap((r) => ["--extra-train", r]),
        ...(options.extraMax !== undefined ? ["--extra-max", String(options.extraMax)] : []),
        ...(options.primaryRepeat !== undefined ? ["--primary-repeat", String(options.primaryRepeat)] : []),
        "--out", dataset, "--labels", options.labels ?? "any",
        "--holdout", String(options.holdout ?? 200), "--valid", String(options.valid ?? 100), "--exclude", exclude,
      ],
      log,
      false,
    )
  }
  const stats = JSON.parse(fs.readFileSync(path.join(dataset, "stats.json"), "utf8"))
  say(`  data: ${stats.train} train, ${stats.valid} valid, ${stats.holdout} sealed holdout (${stats.label_source})`)

  // Pre-register the gate in the model's report before anything reads the sealed holdout.
  preregister(name, dir, dataset, stats, options.frontierModel ?? DEFAULT_MODEL)

  // 2. Train: LoRA on the base, only ever shown dataset/data.
  if (!fs.existsSync(path.join(adapter, "adapters.safetensors"))) {
    say(`  training ${options.iters ?? 1500} steps${memguard().length ? " under JUDE_MEMGUARD" : ""}...`)
    run([py, "-I", script("train.py"), "--model", base, "--data", path.join(dataset, "data"), "--adapter", adapter, "--iters", String(options.iters ?? 1500)], log, true)
  }

  // 3. Score: base model (baseline) and the trained model, on validation and on the sealed holdout.
  const scores = ensure(path.join(dir, "scores"))
  const holdout = path.join(dataset, "sealed", "holdout.jsonl")
  const manifest = path.join(dataset, "sealed", "MANIFEST.json")
  const valid = path.join(dataset, "data", "valid.jsonl")
  const jobs: [string, string[]][] = [
    ["local-valid.jsonl", ["--adapter", adapter, "--cases", valid]],
    ["local-holdout.jsonl", ["--adapter", adapter, "--cases", holdout, "--manifest", manifest]],
    ["base-holdout.jsonl", ["--cases", holdout, "--manifest", manifest]],
  ]
  // The model that serves the ask today, on the same new holdout, for comparison (never part of the decision).
  const incumbent = incumbentOf(ask, name)
  if (incumbent) jobs.push([`incumbent-${incumbent.name}-holdout.jsonl`, ["--adapter", incumbent.adapter, "--cases", holdout, "--manifest", manifest]])
  for (const [out, args] of jobs) {
    const file = path.join(scores, out)
    if (fs.existsSync(file) && readJsonl(file).length > 0) continue
    say(`  scoring ${out.replace(".jsonl", "")}...`)
    run([py, "-I", script("score_local.py"), "--model", base, ...args, "--out", file], log, true)
  }

  // 4. Frontier comparison on the same cases (compared against, never trained on), within the spend cap.
  const frontierModel = options.frontierModel ?? DEFAULT_MODEL
  const limit = options.frontierLimit ?? 0
  let frontierValid: Scored[] = []
  let frontierHoldout: Scored[] = []
  if (available()) {
    say(`  frontier ${frontierModel} on validation and holdout (spend so far $${spent().toFixed(4)} of $${cap()})...`)
    frontierValid = await scoreFrontier({ cases: valid, out: path.join(scores, `frontier-valid-${frontierModel}.jsonl`), model: frontierModel, limit, what: `gate:${name}:valid` })
    frontierHoldout = await scoreFrontier({ cases: holdout, out: path.join(scores, `frontier-holdout-${frontierModel}.jsonl`), model: frontierModel, limit, what: `gate:${name}:holdout` })
    // Meaning: blind pairwise votes by the frontier model, both orders. Validation (all cases) for the threshold,
    // the pre-registered holdout sample for the gate, and the incumbent on the same sample for comparison.
    const read = (file: string) => readJsonl<Scored>(path.join(scores, file))
    say(`  meaning: pairwise votes on validation and on the pre-registered holdout sample (spend so far $${spent().toFixed(4)})...`)
    const validLocal = read("local-valid.jsonl")
    await judge({ cases: valid, local: validLocal, other: frontierValid, ids: validLocal.map((r) => r.id), out: path.join(scores, `meaning-valid-${frontierModel}.jsonl`), model: frontierModel, what: `judge:${name}:valid` })
    const holdoutLocal = read("local-holdout.jsonl")
    const ids = sampleIDs(holdoutLocal.map((r) => r.id))
    await judge({ cases: holdout, local: holdoutLocal, other: frontierHoldout, ids, out: path.join(scores, `meaning-holdout-${frontierModel}.jsonl`), model: frontierModel, what: `judge:${name}:holdout` })
    if (incumbent)
      await judge({ cases: holdout, local: read(`incumbent-${incumbent.name}-holdout.jsonl`), other: frontierHoldout, ids, out: path.join(scores, `meaning-holdout-incumbent-${incumbent.name}-${frontierModel}.jsonl`), model: frontierModel, what: `judge:${name}:incumbent` })
  } else say("  no frontier key: the gate cannot compare, so the model stays a candidate")

  // 5. Gate.
  evaluate(name, { ask, version, dir, dataset, adapter, stats, frontierModel, base: options.base ?? DEFAULT_BASE })
  say(report(name))
  return name
}


/** The gate, from the scores on disk: no model runs and no API calls, so it can be recomputed (`judecode models regate`). */
export function evaluate(
  name: string,
  input: { ask: string; version: number; dir: string; dataset: string; adapter: string; stats: Record<string, unknown>; frontierModel: string; base: string },
) {
  const { ask, version, dir, dataset, adapter, stats, frontierModel } = input
  const scores = path.join(dir, "scores")
  const read = (file: string) => (fs.existsSync(path.join(scores, file)) ? readJsonl<Scored>(path.join(scores, file)) : [])
  const frontierValid = read(`frontier-valid-${frontierModel}.jsonl`)
  const frontierHoldout = read(`frontier-holdout-${frontierModel}.jsonl`)
  const judged = (file: string) => (fs.existsSync(path.join(scores, file)) ? readJsonl<Judged>(path.join(scores, file)) : undefined)
  const local = read("local-holdout.jsonl")
  const baseline = read("base-holdout.jsonl")
  const prereg = fs.existsSync(path.join(dir, "preregistration.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "preregistration.json"), "utf8")) : undefined
  // Models pre-registered under the meaning rule are gated on it; older ones (commit-message-v1) keep their rule.
  const meaningValid = prereg ? judged(`meaning-valid-${frontierModel}.jsonl`) : undefined
  const meaning = prereg ? judged(`meaning-holdout-${frontierModel}.jsonl`) : undefined
  if (prereg && frontierHoldout.length && !meaning?.length) throw new Error(`${name} was pre-registered with a meaning gate, but no meaning judgment is on disk`)
  const threshold = frontierValid.length ? calibrate(read("local-valid.jsonl"), frontierValid, meaningValid) : undefined
  const decision = frontierHoldout.length ? decide(local, frontierHoldout, meaning) : undefined
  const incumbent = fs.readdirSync(scores).find((f) => /^incumbent-.*-holdout\.jsonl$/.test(f))
  const incumbentName = incumbent?.replace(/^incumbent-/, "").replace(/-holdout\.jsonl$/, "")
  const incumbentRows = incumbent ? read(incumbent) : []
  const incumbentMeaning = incumbentName ? judged(`meaning-holdout-incumbent-${incumbentName}-${frontierModel}.jsonl`) : undefined
  const gate = {
    ask,
    frontierModel,
    margin: prereg ? RULE.join(" ") : "promote if the 95% paired-bootstrap lower bound of (local - frontier) ROUGE-L > -0.02 and format pass within 0.05",
    preregistered: prereg,
    data: stats,
    local: summary(local),
    baseline: summary(baseline),
    frontier: frontierHoldout.length ? summary(frontierHoldout) : undefined,
    incumbent: incumbentName
      ? {
          name: incumbentName,
          ...summary(incumbentRows),
          meaning: incumbentMeaning?.length ? decide(incumbentRows, frontierHoldout, incumbentMeaning).meaning : undefined,
        }
      : undefined,
    decision,
    threshold,
    routedHoldout: threshold && frontierHoldout.length ? routed(local, frontierHoldout, threshold.threshold) : undefined,
    train: JSON.parse(fs.readFileSync(path.join(adapter, "train-summary.json"), "utf8")),
    adapterBytes: fs.statSync(path.join(adapter, "adapters.safetensors")).size,
  }
  fs.writeFileSync(path.join(dir, "gate.json"), JSON.stringify(gate, null, 2) + "\n")

  Registry.add({
    name,
    ask,
    version,
    base: input.base,
    adapter,
    dataset,
    created: new Date().toISOString(),
    status: Registry.read().models[name]?.status === "retired" ? "retired" : decision?.promote ? "candidate" : decision ? "rejected" : "candidate",
    threshold: threshold?.threshold,
    gate,
    deployments: Registry.read().models[name]?.deployments ?? {},
    labelSource: `${labelSource(ask, {})}; ${stats.label_source}`,
  })
  if (decision?.promote && Registry.read().models[name]?.status !== "retired") Registry.promote(name)
  if (prereg) writeReport(name, dir, gate, { local, frontier: frontierHoldout, incumbent: incumbentRows, meaning: meaning ?? [], cases: path.join(dataset, "sealed", "holdout.jsonl") })
  return gate
}

/** The model that serves the ask now (if any, other than `name`), with its adapter on disk. */
function incumbentOf(ask: string, name: string) {
  const registry = Registry.read()
  const current = registry.active[ask]
  const entry = current && current !== name ? registry.models[current] : undefined
  return entry && fs.existsSync(path.join(entry.adapter, "adapters.safetensors")) ? entry : undefined
}

/**
 * Write the gate rule into the model's report (REPORT.md, plus preregistration.json) before the sealed holdout is
 * read. Written once: a later run never rewrites it, so the rule cannot move after the results are known.
 */
export function preregister(name: string, dir: string, dataset: string, stats: Record<string, unknown>, frontierModel: string) {
  const file = path.join(dir, "preregistration.json")
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"))
  const scored = fs.existsSync(path.join(dir, "scores", "local-holdout.jsonl"))
  if (scored) return undefined // scored before pre-registration existed: stays on its old rule
  const manifest = JSON.parse(fs.readFileSync(path.join(dataset, "sealed", "MANIFEST.json"), "utf8"))
  const record = { written: new Date().toISOString(), model: name, frontierModel, holdout_sha256: manifest.sha256, holdout_n: manifest.n, rule: RULE }
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
  fs.writeFileSync(
    path.join(dir, "REPORT.md"),
    [
      `# ${name}`,
      "",
      `## Pre-registered gate`,
      "",
      `Written ${record.written}, before the sealed holdout (n=${manifest.n}, sha256 \`${manifest.sha256}\`) was scored by any model. The comparison model is ${frontierModel}.`,
      "",
      ...RULE.map((r) => `- ${r}`),
      "",
      `## Data`,
      "",
      `- Labels: ${stats.label_source}`,
      `- ${stats.train} train, ${stats.valid} validation, ${stats.holdout} sealed holdout`,
      ...(stats.train_mix ? [`- Training mix: ${JSON.stringify(stats.train_mix)}`] : []),
      "",
      RESULTS,
      "",
      "(not run yet)",
      "",
    ].join("\n"),
  )
  return record
}

const RESULTS = "## Results"

function writeReport(
  name: string,
  dir: string,
  gate: Record<string, any>,
  rows: { local: Scored[]; frontier: Scored[]; incumbent: Scored[]; meaning: Judged[]; cases: string },
) {
  const file = path.join(dir, "REPORT.md")
  const head = fs.readFileSync(file, "utf8").split(RESULTS)[0]!
  const f = (x: number | undefined, d = 3) => (x === undefined || x === null ? "n/a" : x.toFixed(d))
  const pct = (x: number | undefined) => (x === undefined ? "n/a" : `${(x * 100).toFixed(0)}%`)
  const d = gate.decision
  const line = (label: string, s: Record<string, any> | undefined, meaning?: string) =>
    s ? `| ${label} | ${s.n} | ${f(s.rougeL)} | ${pct(s.formatOK)} | ${meaning ?? "-"} | ${pct(s.degenerate)} | ${s.latencyP50Ms} |` : undefined
  const pref = (m: Record<string, any> | undefined) => (m ? `${f(m.preference, 2)} [${f(m.low, 2)}, ${f(m.high, 2)}]` : undefined)
  const byID = (xs: Scored[]) => new Map(xs.map((r) => [r.id, r]))
  const [l, fr, inc] = [byID(rows.local), byID(rows.frontier), byID(rows.incumbent)]
  const diffs = new Map(readJsonl<{ id: string; messages: { role: string; content: string }[] }>(rows.cases).map((c) => [c.id, c.messages.find((m) => m.role === "user")!.content]))
  const cut = (t: string | undefined, n = 160) => {
    const one = (t ?? "").trim().replace(/\s*\n\s*/g, " / ").replace(/\|/g, "\\|")
    return one.length > n ? one.slice(0, n - 1) + "…" : one || "(empty)"
  }
  const examples = rows.meaning.slice(0, 10).map((m, i) => {
    const files = (diffs.get(m.id) ?? "").split("\n").filter((x) => x.includes("|")).map((x) => x.split("|")[0]!.trim()).slice(0, 3).join(", ")
    return [
      `### ${i + 1}. \`${m.id}\` (${files || "files n/a"})`,
      "",
      `| | message |`,
      `| --- | --- |`,
      `| kept (label) | ${cut(l.get(m.id)?.reference)} |`,
      `| ${name} | ${cut(l.get(m.id)?.prediction)} |`,
      ...(inc.size ? [`| ${gate.incumbent?.name} | ${cut(inc.get(m.id)?.prediction)} |`] : []),
      `| ${gate.frontierModel} | ${cut(fr.get(m.id)?.prediction)} |`,
      "",
      `Meaning votes (${name} vs ${gate.frontierModel}, both orders): ${m.votes.join(", ")} -> ${name} scores ${m.score}`,
      "",
    ].join("\n")
  })
  const body = [
    RESULTS,
    "",
    `Gated ${new Date().toISOString()}. Holdout sha256 \`${gate.data.holdout_sha256}\`.`,
    "",
    `| model | n | ROUGE-L | format | meaning pref. vs ${gate.frontierModel} [95% CI] | degenerate | p50 ms |`,
    `| --- | --- | --- | --- | --- | --- | --- |`,
    line(`**${name}**`, gate.local, pref(d?.meaning)),
    gate.incumbent ? line(`${gate.incumbent.name} (incumbent)`, gate.incumbent, pref(gate.incumbent.meaning)) : undefined,
    line(gate.frontierModel, gate.frontier, "0.50 (reference)"),
    line("base (no adapter)", gate.baseline),
    "",
    d ? `- ROUGE-L, ${name} - ${gate.frontierModel}: ${f(d.delta.mean)} [95% CI ${f(d.delta.low)}, ${f(d.delta.high)}]` : undefined,
    d ? `- Decision: **${d.promote ? "PROMOTE (ties or wins on every pre-registered check)" : `REJECT: ${d.reasons.join("; ")}`}**` : undefined,
    gate.threshold ? `- Router threshold (validation only): ${f(gate.threshold.threshold, 4)}, validation coverage ${pct(gate.threshold.coverage)}${gate.threshold.meaning !== undefined ? `, validation meaning pref. on covered cases ${f(gate.threshold.meaning, 2)}` : ""}` : undefined,
    gate.routedHoldout ? `- Routed on the holdout (local when confident and well-formed): coverage ${pct(gate.routedHoldout.coverage)}, ROUGE-L ${f(gate.routedHoldout.rougeL)}, format ${pct(gate.routedHoldout.formatOK)}` : undefined,
    "",
    `Meaning is the share of blind pairwise votes (both orders) won against ${gate.frontierModel} on the same ${d?.meaning?.n ?? 0} sampled holdout cases; 0.5 is even.`,
    "",
    `## Side by side (the first 10 cases of the meaning sample)`,
    "",
    ...examples,
  ]
    .filter((x) => x !== undefined)
    .join("\n")
  fs.writeFileSync(file, `${head}${body}\n`)
}

export function regate(name: string) {
  const entry = Registry.read().models[name]
  if (!entry) throw new Error(`no model named ${name}`)
  const stats = JSON.parse(fs.readFileSync(path.join(entry.dataset, "stats.json"), "utf8"))
  const g = entry.gate as { frontierModel?: string } | undefined
  evaluate(name, { ask: entry.ask, version: entry.version, dir: path.dirname(entry.adapter), dataset: entry.dataset, adapter: entry.adapter, stats, frontierModel: g?.frontierModel ?? DEFAULT_MODEL, base: entry.base })
  return report(name)
}

export function report(name: string) {
  const entry = Registry.read().models[name]
  if (!entry) return `no model named ${name}`
  const g = entry.gate as Record<string, any>
  const f = (x: number | undefined) => (x === undefined ? "n/a" : x.toFixed(3))
  return [
    `${name}: ${entry.status}${entry.threshold !== undefined ? ` (router threshold ${entry.threshold.toFixed(3)})` : ""}`,
    `  holdout n=${g.local.n}: local ROUGE-L ${f(g.local.rougeL)} format ${f(g.local.formatOK)} p50 ${g.local.latencyP50Ms} ms`,
    `                base  ROUGE-L ${f(g.baseline.rougeL)} format ${f(g.baseline.formatOK)} p50 ${g.baseline.latencyP50Ms} ms`,
    g.frontier ? `                ${g.frontierModel} ROUGE-L ${f(g.frontier.rougeL)} format ${f(g.frontier.formatOK)} p50 ${g.frontier.latencyP50Ms} ms` : "                frontier: not run",
    g.incumbent ? `                ${g.incumbent.name} (incumbent) ROUGE-L ${f(g.incumbent.rougeL)} format ${f(g.incumbent.formatOK)}${g.incumbent.meaning ? ` meaning ${f(g.incumbent.meaning.preference)}` : ""}` : "",
    g.decision?.meaning ? `  meaning: local preferred ${f(g.decision.meaning.preference)} of votes vs frontier [95% CI ${f(g.decision.meaning.low)}, ${f(g.decision.meaning.high)}], n=${g.decision.meaning.n}` : "",
    g.decision?.localDegenerate !== undefined ? `  degenerate answers: local ${f(g.decision.localDegenerate)}, frontier ${f(g.decision.frontierDegenerate)}` : "",
    g.decision ? `  local - frontier ROUGE-L ${f(g.decision.delta.mean)} [95% CI ${f(g.decision.delta.low)}, ${f(g.decision.delta.high)}] -> ${g.decision.promote ? "PROMOTE (ties or wins)" : `REJECT: ${g.decision.reasons.join("; ")}`}` : "",
    g.routedHoldout ? `  routed (local when confidence >= threshold and the format check passes): coverage ${(g.routedHoldout.coverage * 100).toFixed(0)}%, ROUGE-L ${f(g.routedHoldout.rougeL)}, format ${f(g.routedHoldout.formatOK)}` : "",
    `  labels: ${entry.labelSource}`,
  ]
    .filter(Boolean)
    .join("\n")
}

/** For an ask with no builder: show what the call log holds for it, and which outcome could label it. */
function plan(ask: string, say: (line: string) => void) {
  const handle = db()
  const calls = handle.query("SELECT COUNT(*) AS n FROM calls WHERE ask = ? OR intent = ?").get(ask, ask) as { n: number }
  const signals = handle
    .query(`SELECT o.signal, COUNT(*) AS n, AVG(o.value) AS mean FROM outcomes o JOIN calls c ON c.id = o.call_id WHERE c.ask = ? OR c.intent = ? GROUP BY o.signal`)
    .all(ask, ask) as { signal: string; n: number; mean: number }[]
  say(`no builder for "${ask}" yet. Builders: ${BUILDERS.join(", ")}.`)
  say(`  ${calls.n} logged calls; outcome signals: ${signals.map((s) => `${s.signal} ${s.n}x (mean ${s.mean.toFixed(2)})`).join(", ") || "none"}`)
  say(`  label source: ${labelSource(ask, Object.fromEntries(signals.map((s) => [s.signal, s])))}`)
  say("  Jude will not train on the frontier's answers to these calls (provider terms); labels must come from outcomes.")
  return undefined
}
