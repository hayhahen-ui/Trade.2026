/* ============================================================
 * Trade.2026 — News Fusion Agent / Wave 1: runner 1 vòng
 * ingest RSS → triage Mistral → in tổng kết. Chạy tay được,
 * chạy cron/systemd 1 phút trên trạm Linode được.
 *
 *   node tools/news-run.js                 # thật (cần MISTRAL_API_KEY)
 *   node tools/news-run.js --dry-run       # fixture, không mạng, không key
 *   node tools/news-run.js --eval          # chấm golden set, in accuracy/chi phí
 *
 * Trạm Linode (cron 1 phút, ghi log vòng):
 *   * * * * * cd /srv/trade2026 && set -a && . /etc/trade-news.env && set +a && /usr/bin/node tools/news-run.js >> /var/log/trade-news.log 2>&1
 * systemd timer: OnCalendar=minutely, ExecStart=/usr/bin/node tools/news-run.js.
 * MISTRAL_API_KEY để trong EnvironmentFile=/etc/trade-news.env (quyền 600), không nhét vào crontab.
 *
 * Exit: 0 = xong sạch | 1 = xong nhưng có phần lỗi (feed chết, batch lỗi,
 * dòng cần chạy lại) | 2 = lỗi chí mạng.
 *
 * Wave 1: chỉ ingest + triage + log. KHÔNG bắn tín hiệu, KHÔNG ghi Supabase.
 * ============================================================ */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const ingestFn = require("./news-ingest.js");
const triageFn = require("./news-triage.js");
const { ROOT } = require("../exception/paths.js");

function parseArgs(argv) {
  const a = { dryRun: false, dataDir: null, fixtures: null, limit: null, batchSize: null, eval: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--dry-run") a.dryRun = true;
    else if (v === "--eval") a.eval = true;
    else if (v === "--data-dir") a.dataDir = argv[++i];
    else if (v === "--fixtures") a.fixtures = argv[++i];
    else if (v === "--limit") a.limit = parseInt(argv[++i], 10);
    else if (v === "--batch-size") a.batchSize = parseInt(argv[++i], 10);
  }
  return a;
}

function fmtUtc(ms) {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function tally(rows) {
  const byCat = {};
  const byImp = {};
  for (const r of rows) {
    byCat[r.category] = (byCat[r.category] || 0) + 1;
    byImp[r.importance] = (byImp[r.importance] || 0) + 1;
  }
  return { byCat, byImp };
}

/* 1 vòng đầy đủ. opts: {dataDir, dryRun, fetchText, now, limit, batchSize, apiKey} */
async function runOnce(opts = {}) {
  const started = Date.now();
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();

  const ing = await ingestFn.ingest({
    dataDir: opts.dataDir,
    fetchText: opts.fetchText,
    now,
    maxItemsPerFeed: opts.maxItemsPerFeed,
  });
  const tri = await triageFn.triage({
    dataDir: opts.dataDir,
    dryRun: opts.dryRun,
    limit: opts.limit,
    batchSize: opts.batchSize,
    apiKey: opts.apiKey,
    now,
  });

  // Dòng rule (dry-run / cứu hộ) là chế độ mong đợi, không tính là lỗi; fallback model thì có.
  const needsRetry = tri.rows.filter((r) => r.needsRetry && r.parse !== "rule").length;
  const partial = ing.errorCount > 0 || tri.errorCount > 0 || needsRetry > 0;
  return {
    ing,
    tri,
    needsRetry,
    partial,
    elapsedMs: Date.now() - started,
    dataDir: ingestFn.resolveDataDir(opts.dataDir),
  };
}

function printReport(r, opts) {
  console.log("=== News Fusion — vòng " + fmtUtc(Date.now()) + (opts.dryRun ? " (DRY-RUN: fixture, không mạng)" : "") + " ===");
  console.log("Ingest:");
  for (const f of r.ing.perFeed) {
    console.log(
      "  " + (f.ok ? "OK  " : "FAIL") + " " + f.id.padEnd(20) +
      " +" + String(f.added).padStart(2) + " mới / " + f.items + " item" +
      (f.error ? "  — " + f.error : "")
    );
  }
  console.log("  → " + r.ing.newCount + " tin mới");
  console.log("Triage" + (r.tri.dryRun ? " (dry-run, rule — KHÔNG phải model thật)" : " (mistral)") + ":");
  for (const b of r.tri.batches) {
    console.log(
      "  batch " + b.batchIndex + ": " + b.items + " tin | " + b.status + " | " + b.model +
      " | " + b.latencyMs + " ms | token " + b.usage.prompt + "/" + b.usage.completion +
      " | ~$" + b.estCostUsd + (b.error ? " — " + b.error : "")
    );
  }
  if (!r.tri.batches.length) console.log("  (không có tin mới để phân loại)");
  const t = tally(r.tri.rows);
  const cat = Object.keys(t.byCat).sort().map((k) => k + " " + t.byCat[k]).join(", ") || "—";
  const imp = ["A", "B", "C"].map((k) => k + " " + (t.byImp[k] || 0)).join(" | ");
  console.log("  độ quan trọng: " + imp);
  console.log("  category: " + cat);
  console.log("Chờ triage: " + r.tri.untriaged + " | cần chạy lại: " + r.needsRetry + " | lỗi: " + (r.ing.errorCount + r.tri.errorCount));
  console.log("Dữ liệu: " + r.dataDir);
  console.log("Thời gian: " + r.elapsedMs + " ms");
}

async function main(argv) {
  const a = parseArgs(argv);
  if (a.eval) {
    const golden = triageFn.loadGolden();
    const res = await triageFn.evalGolden(golden, { dryRun: a.dryRun, batchSize: a.batchSize });
    console.log("Eval golden set (" + golden.length + " tin) — " + (res.dryRun ? "DRY-RUN (rule, KHÔNG phải model thật)" : "model thật"));
    console.log("  category đúng: " + (res.categoryAccuracy * 100).toFixed(1) + "% | importance đúng: " + (res.importanceAccuracy * 100).toFixed(1) + "%");
    console.log("  token " + res.usage.prompt + "/" + res.usage.completion + " | ~$" + res.estCostUsd + " | " + res.latencyMs + " ms");
    for (const m of res.misses.slice(0, 10)) console.log("  ✗ " + m.field + ": muốn " + m.want + " / được " + m.got + " — " + m.title.slice(0, 70));
    return 0;
  }

  const opts = { dryRun: a.dryRun, dataDir: a.dataDir, limit: a.limit, batchSize: a.batchSize };
  if (a.dryRun) {
    opts.fetchText = ingestFn.fixtureFetcher(a.fixtures);
    if (!a.dataDir) opts.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "news-dryrun-"));
  }

  const r = await runOnce(opts);
  printReport(r, opts);
  return r.partial ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
}

module.exports = { runOnce, printReport, tally, parseArgs, main };
