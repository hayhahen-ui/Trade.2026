/* ============================================================
 * Trade.2026 — News Fusion Agent / Wave 2: runner (chỉ shadow)
 * Một vòng = synthesis (Mistral Agents) → fusion (tin ↔ drift kỹ thuật).
 * Chỉ ghi log trong data/. KHÔNG bắn tín hiệu, KHÔNG import notify.js.
 * File riêng để cron Wave 1 (tools/news-run.js) trên trạm giữ nguyên.
 *
 *   node tools/news-run-wave2.js --dry-run
 *       fixture tools/testdata/news2, không mạng, không key (test/luyện).
 *   node tools/news-run-wave2.js --replay --since 2026-11-20 [--data-dir DIR]
 *       chạy lại trên log thật đã rsync từ trạm (vẫn là shadow).
 *   node tools/news-run-wave2.js --live
 *       một vòng thật: gọi agents + kéo nến OKX 1H để tính drift 2h.
 *
 * Chưa gắn cron. Exit: 0 = xong sạch | 1 = xong nhưng có cụm lỗi/cần chạy lại | 2 = lỗi chí mạng.
 * ============================================================ */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ROOT } = require("../exception/paths.js");
const { readJsonl, appendJsonl } = require("../exception/log.js");
const ingest = require("./news-ingest.js");
const synth = require("./news-synthesis.js");
const fusion = require("./news-fusion.js");

const FIX = path.join(__dirname, "testdata", "news2");

function parseArgs(argv) {
  const a = { mode: null, since: null, dataDir: null, now: null, fixtures: null, maxClusters: null };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--dry-run") a.mode = "dry";
    else if (v === "--replay") a.mode = a.mode || "replay";
    else if (v === "--live") a.mode = "live";
    else if (v === "--since") a.since = argv[++i];
    else if (v === "--data-dir") a.dataDir = argv[++i];
    else if (v === "--now") a.now = Date.parse(argv[++i]);
    else if (v === "--fixtures") a.fixtures = argv[++i];
    else if (v === "--max-clusters") a.maxClusters = parseInt(argv[++i], 10);
  }
  return a;
}

function sinceMs(s) {
  if (!s) return null;
  const ms = Date.parse(String(s).length === 10 ? s + "T00:00:00Z" : s);
  return Number.isFinite(ms) ? ms : null;
}

function fmtUtc(ms) {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/* Dựng data-dir chạy dry-run từ fixture (không đụng data/ thật). */
function fixtureDataDir(fixtures) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "news2-dry-"));
  for (const f of ["feed.jsonl"]) {
    const src = path.join(fixtures, f);
    fs.copyFileSync(src, path.join(dir, "news-feed.jsonl"));
  }
  fs.copyFileSync(path.join(fixtures, "triage.jsonl"), path.join(dir, "news-triage.jsonl"));
  const headsUpSrc = path.join(fixtures, "heads-up.jsonl");
  if (fs.existsSync(headsUpSrc)) fs.copyFileSync(headsUpSrc, path.join(dir, "heads-up.jsonl"));
  const driftSrc = path.join(fixtures, "drift-scenario.json");
  if (fs.existsSync(driftSrc)) fs.copyFileSync(driftSrc, fusion.driftPathOf(dir));
  return dir;
}

function latestTs(rows) {
  let max = 0;
  for (const r of rows) {
    const t = Number(r && r.ts);
    if (Number.isFinite(t) && t > max) max = t;
  }
  return max || null;
}

/* Một vòng đầy đủ. opts: {mode, dataDir, since, now, dryRun, maxClusters, fetch} */
async function runOnce(opts = {}) {
  const started = Date.now();
  let dataDir = opts.dataDir;
  if (!dataDir) dataDir = ROOT + "/data";
  const since = Number.isFinite(opts.since) ? opts.since : null;

  // --since: chỉ chấm cụm có tin sau mốc này (replay trên log trạm).
  if (since) {
    const kept = readJsonl(path.join(dataDir, "news-triage.jsonl")).filter((r) => Number(r && r.ts) >= since);
    const keptFeed = readJsonl(ingest.feedPathOf(dataDir)).filter((r) => Number(r && r.ts) >= since);
    const replayDir = fs.mkdtempSync(path.join(os.tmpdir(), "news2-replay-"));
    for (const r of kept) appendJsonl(path.join(replayDir, "news-triage.jsonl"), r);
    for (const r of keptFeed) appendJsonl(ingest.feedPathOf(replayDir), r);
    if (fs.existsSync(fusion.driftPathOf(dataDir))) fs.copyFileSync(fusion.driftPathOf(dataDir), fusion.driftPathOf(replayDir));
    dataDir = replayDir;
  }

  const now = Number.isFinite(opts.now) ? opts.now
    : (latestTs(readJsonl(path.join(dataDir, "news-triage.jsonl"))) || Date.now());

  const syn = await synth.synthesize({ dataDir, now, dryRun: opts.dryRun, maxClusters: opts.maxClusters });

  // Fusion dùng nhận định mới + nhận định cũ trong cửa sổ tin (để replay nhiều vòng vẫn nối được).
  const assessments = readJsonl(synth.assessmentPathOf(dataDir));
  const fus = await fusion.runFusion({
    dataDir, now, assessments, fetch: opts.fetch,
    headsUpLog: fs.existsSync(path.join(dataDir, "heads-up.jsonl")) ? path.join(dataDir, "heads-up.jsonl") : undefined,
  });

  const retry = syn.rows.filter((r) => r.needsRetry).length;
  const errors = syn.calls.filter((c) => c.status === "error").length;
  return {
    mode: opts.mode || "live",
    dataDir,
    now,
    syn,
    fus,
    retry,
    errors,
    partial: retry > 0 || errors > 0,
    elapsedMs: Date.now() - started,
  };
}

function printReport(r) {
  console.log("=== News Fusion Wave 2 — " + r.mode.toUpperCase() + " — " + fmtUtc(r.now) + " ===");
  console.log("Synthesis" + (r.syn.dryRun ? " (dry-run, rule — KHÔNG phải model thật)" : " (agents + web_search)") + ":");
  console.log("  cụm: " + r.syn.clusters + " | chấm: " + r.syn.rows.length + " | bỏ qua: " + r.syn.skipped + " | vượt trần: " + r.syn.capped);
  for (const c of r.syn.calls) {
    console.log("  " + c.clusterId + ": " + c.status + " | " + c.model + " | " + c.latencyMs + " ms | token " +
      c.usage.prompt + "/" + c.usage.completion + " | ~$" + c.estCostUsd + (c.error ? " — " + c.error : ""));
  }
  for (const a of r.syn.rows) {
    console.log("  → " + a.direction + " | mag " + a.magnitude + " | conf " + a.confidence + " | " + a.horizon +
      " | " + a.category + "/" + a.importance + " | " + String(a.summary_vi).slice(0, 70));
  }
  console.log("Fusion (shadow — không gửi kênh nào):");
  console.log("  drift 2h: " + (Object.keys(r.fus.drift).length
    ? Object.keys(r.fus.drift).map((k) => k + " " + Number(r.fus.drift[k]).toFixed(2) + "%").join(" | ")
    : "—"));
  console.log("  heads-up tin+kỹ thuật: " + r.fus.headsUp.length + " | explain: " + r.fus.explains.length +
    " | chặn cooldown: " + r.fus.suppressed);
  for (const h of r.fus.headsUp) {
    console.log("  ⚡ " + h.coin + " " + h.direction + " " + h.pct + "% — " + String(h.summary_vi).slice(0, 70) +
      " (shadow, channels: [])");
  }
  console.log("Chi phí ước tính: ~$" + r.syn.estCostUsd + " | dữ liệu: " + r.dataDir);
  console.log("Thời gian: " + r.elapsedMs + " ms");
}

async function main(argv) {
  const a = parseArgs(argv);
  const opts = { mode: a.mode || "live", dataDir: a.dataDir, since: sinceMs(a.since), now: a.now, maxClusters: a.maxClusters };

  if (opts.mode === "dry") {
    const fixtures = a.fixtures || FIX;
    if (!fs.existsSync(path.join(fixtures, "triage.jsonl"))) {
      console.error("Không thấy fixture: " + fixtures);
      return 2;
    }
    opts.dryRun = true;
    opts.dataDir = fixtureDataDir(fixtures);
    opts.fetch = null; // không mạng
    if (!Number.isFinite(opts.now)) {
      opts.now = latestTs(readJsonl(path.join(opts.dataDir, "news-triage.jsonl"))) || Date.now();
    }
    opts.mode = "dry";
  }

  const r = await runOnce(opts);
  printReport(r);
  return r.partial ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
}

module.exports = { runOnce, printReport, parseArgs, sinceMs, fixtureDataDir, latestTs, main };
