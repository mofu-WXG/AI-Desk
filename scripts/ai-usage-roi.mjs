#!/usr/bin/env node
/**
 * Read-only T3 Code model usage & local Qwen4 ROI reporter.
 * Reads ~/.t3/userdata/statev2.sqlite and ~/.t3/userdata/usage-model-rates.json.
 * Never mutates state or prints secrets/LAN IPs.
 *
 * Usage:
 *   node scripts/ai-usage-roi.mjs [--hours 24] [--since ISO] [--until ISO] [--cny 7.25] [--json]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

function parseArgs(argv) {
  const opts = { hours: 24, since: null, until: null, cny: 7.25, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--hours" && argv[i + 1]) opts.hours = Number(argv[++i]) || 24;
    else if (a === "--since" && argv[i + 1]) opts.since = argv[++i];
    else if (a === "--until" && argv[i + 1]) opts.until = argv[++i];
    else if (a === "--cny" && argv[i + 1]) opts.cny = Number(argv[++i]) || 7.25;
    else if (a === "--json") opts.json = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/ai-usage-roi.mjs [--hours 24] [--since ISO] [--until ISO] [--cny 7.25] [--json]");
      process.exit(0);
    }
  }
  const now = new Date();
  if (!opts.since) opts.since = new Date(now.getTime() - opts.hours * 3600_000).toISOString();
  if (!opts.until) opts.until = now.toISOString();
  return opts;
}

function loadRates() {
  const ratesPath = path.join(os.homedir(), ".t3/userdata/usage-model-rates.json");
  if (!fs.existsSync(ratesPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(ratesPath, "utf8"));
    return raw.document || raw.models || raw;
  } catch {
    return {};
  }
}

function lookupRate(model, ratesDoc) {
  const m = String(model || "").toLowerCase();
  if (!m || m.includes("strata") || m.includes("qwen4")) {
    return { input: 0, cache: 0, output: 0, isLocal: true };
  }
  const candidates = [
    m,
    `gemini/${m}`,
    `azure_ai/${m}`,
    `anthropic/${m}`,
    `deepseek/${m}`,
    m.replace(/^opencode\//, ""),
  ];
  for (const key of candidates) {
    const entry = ratesDoc[key];
    if (entry && (entry.input_cost_per_token || entry.output_cost_per_token)) {
      return {
        input: Number(entry.input_cost_per_token || 0) * 1e6,
        cache: Number(entry.cache_read_input_token_cost || 0) * 1e6,
        output: Number(entry.output_cost_per_token || 0) * 1e6,
        isLocal: false,
      };
    }
  }
  // Safe fallbacks aligned with T3 rate table if key alias differs
  if (m.includes("gemini-4-neon")) return { input: 3.0, cache: 0.15, output: 15.0, isLocal: false };
  if (m.includes("gemini-4-carbon")) return { input: 4.0, cache: 0.2, output: 20.0, isLocal: false };
  if (m.includes("gpt-6.2-sol")) return { input: 2.0, cache: 0.1, output: 10.0, isLocal: false };
  if (m.includes("gpt-6.2-astra")) return { input: 8.0, cache: 0.4, output: 40.0, isLocal: false };
  if (m.includes("deepseek-flash")) return { input: 0.3, cache: 0.006, output: 1.2, isLocal: false };
  return { input: 0, cache: 0, output: 0, isLocal: false };
}

function queryTurns(sinceIso, untilIso) {
  const dbPath = path.join(os.homedir(), ".t3/userdata/statev2.sqlite");
  if (!fs.existsSync(dbPath)) {
    throw new Error(`T3 SQLite database not found at ${dbPath}`);
  }
  const sql = `
    SELECT
      pt.thread_id AS threadId,
      t.title AS title,
      COALESCE(
        NULLIF(json_extract(pt.payload_json, '$.model'), ''),
        NULLIF(json_extract(t.payload_json, '$.modelSelection.model'), ''),
        NULLIF(json_extract(t.payload_json, '$.model'), ''),
        'unknown'
      ) AS model,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) AS inputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS cachedInputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS outputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.reasoningTokens'), 0) AS reasoningTokens,
      pt.started_at AS startedAt
    FROM orchestration_v2_projection_provider_turns pt
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
    WHERE pt.started_at >= '${sinceIso.replace(/'/g, "")}'
      AND pt.started_at <= '${untilIso.replace(/'/g, "")}'
      AND (
        COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) > 0
        OR COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) > 0
      )
    ORDER BY pt.started_at ASC;
  `;
  const raw = execFileSync("sqlite3", ["-json", dbPath, sql], { encoding: "utf8" }).trim();
  return raw ? JSON.parse(raw) : [];
}

function fmtM(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rates = loadRates();
  const rows = queryTurns(opts.since, opts.until);

  const byModel = new Map();
  for (const r of rows) {
    const key = r.model || "unknown";
    const cur = byModel.get(key) || {
      model: key,
      turns: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    const inp = Number(r.inputTokens || 0);
    const cached = Number(r.cachedInputTokens || 0);
    const outp = Number(r.outputTokens || 0);
    cur.turns += 1;
    cur.inputTokens += inp;
    cur.cachedInputTokens += cached;
    cur.uncachedInputTokens += Math.max(0, inp - cached);
    cur.outputTokens += outp;
    cur.reasoningTokens += Number(r.reasoningTokens || 0);
    byModel.set(key, cur);
  }

  let grandTotal = 0;
  let grandOutput = 0;
  let grandCloudUsd = 0;
  let localTotal = 0;
  let localOutput = 0;
  let localCounterfactualSolUsd = 0;
  let localCounterfactualNeonUsd = 0;

  const summaryRows = [];
  for (const m of byModel.values()) {
    const rate = lookupRate(m.model, rates);
    const total = m.inputTokens + m.outputTokens;
    const usd =
      (m.uncachedInputTokens * rate.input +
        m.cachedInputTokens * rate.cache +
        m.outputTokens * rate.output) /
      1e6;
    grandTotal += total;
    grandOutput += m.outputTokens;
    if (rate.isLocal) {
      localTotal += total;
      localOutput += m.outputTokens;
      // Realistic counterfactual assuming cloud 96% prompt cache hit rate
      const eqCached = m.inputTokens * 0.96;
      const eqUncached = m.inputTokens * 0.04;
      localCounterfactualSolUsd += (eqUncached * 2.0 + eqCached * 0.1 + m.outputTokens * 10.0) / 1e6;
      localCounterfactualNeonUsd += (eqUncached * 3.0 + eqCached * 0.15 + m.outputTokens * 15.0) / 1e6;
    } else {
      grandCloudUsd += usd;
    }
    summaryRows.push({
      model: m.model,
      isLocal: rate.isLocal,
      turns: m.turns,
      totalTokens: total,
      cacheHitPct: m.inputTokens > 0 ? +((m.cachedInputTokens / m.inputTokens) * 100).toFixed(1) : 0,
      uncachedInputTokens: m.uncachedInputTokens,
      outputTokens: m.outputTokens,
      usd: +usd.toFixed(3),
      cny: +(usd * opts.cny).toFixed(2),
    });
  }

  summaryRows.sort((a, b) => b.totalTokens - a.totalTokens);

  const estSaveSolPct =
    grandCloudUsd + localCounterfactualSolUsd > 0
      ? +((localCounterfactualSolUsd / (grandCloudUsd + localCounterfactualSolUsd)) * 100).toFixed(1)
      : 0;
  const estSaveNeonPct =
    grandCloudUsd + localCounterfactualNeonUsd > 0
      ? +((localCounterfactualNeonUsd / (grandCloudUsd + localCounterfactualNeonUsd)) * 100).toFixed(1)
      : 0;

  const report = {
    window: { since: opts.since, until: opts.until },
    totals: {
      turns: rows.length,
      totalTokens: grandTotal,
      outputTokens: grandOutput,
      cloudEquivalentUsd: +grandCloudUsd.toFixed(2),
      cloudEquivalentCny: +(grandCloudUsd * opts.cny).toFixed(1),
    },
    localOffload: {
      totalTokenSharePct: grandTotal > 0 ? +((localTotal / grandTotal) * 100).toFixed(2) : 0,
      outputTokenSharePct: grandOutput > 0 ? +((localOutput / grandOutput) * 100).toFixed(2) : 0,
      estimatedCloudSavedUsdRange: [
        +localCounterfactualSolUsd.toFixed(2),
        +localCounterfactualNeonUsd.toFixed(2),
      ],
      estimatedCloudSavedPctRange: [estSaveSolPct, estSaveNeonPct],
      targetPctRange: [20, 35],
    },
    models: summaryRows,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n=== AI Desk Model Usage & Local ROI (${opts.since} -> ${opts.until}) ===`);
  if (summaryRows.length === 0) {
    console.log("No turns found in the selected window.");
    return;
  }
  console.log("Model".padEnd(34) + "Turns".padStart(6) + "Total".padStart(10) + "Cache%".padStart(8) + "Output".padStart(9) + "USD".padStart(9) + "CNY".padStart(9));
  console.log("-".repeat(85));
  for (const r of summaryRows) {
    console.log(
      r.model.slice(0, 33).padEnd(34) +
        String(r.turns).padStart(6) +
        fmtM(r.totalTokens).padStart(10) +
        `${r.cacheHitPct}%`.padStart(8) +
        fmtM(r.outputTokens).padStart(9) +
        `$${r.usd.toFixed(2)}`.padStart(9) +
        `¥${r.cny.toFixed(1)}`.padStart(9)
    );
  }
  console.log("-".repeat(85));
  console.log(
    `Cloud API-equivalent total: $${report.totals.cloudEquivalentUsd.toFixed(2)} (≈ ¥${report.totals.cloudEquivalentCny.toFixed(1)})`
  );
  console.log(
    `Local offload share: total=${report.localOffload.totalTokenSharePct}% | output=${report.localOffload.outputTokenSharePct}%`
  );
  console.log(
    `Estimated cloud-equivalent savings (96% cache counterfactual): $${report.localOffload.estimatedCloudSavedUsdRange[0]} - $${report.localOffload.estimatedCloudSavedUsdRange[1]} (${report.localOffload.estimatedCloudSavedPctRange[0]}% - ${report.localOffload.estimatedCloudSavedPctRange[1]}%, target 20%-35%)`
  );
}

main();
