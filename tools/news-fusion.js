/* ============================================================
 * Trade.2026 — News Fusion Agent / Wave 2: fusion tin ↔ kỹ thuật (SHADOW)
 * KHÔNG sửa cổng cũ (exception/gate.js), KHÔNG gọi notify.js, KHÔNG gửi gì.
 * Hai việc:
 *  (a) heads-up sớm: tin importance A + drift kỹ thuật đang tích luỹ cùng chiều
 *      (2h close |Δ| ≥ 1.5%) → ghi data/exception-news.jsonl,
 *      kind:"heads-up-news", shadow:true, channels:[].
 *  (b) explain: đọc cảnh báo thật trong exception/logs/heads-up.jsonl, gắn
 *      nhận định tin gần nhất (±60 phút, cùng chiều) → kind:"explain".
 * Dedupe + cooldown theo từng (cụm, coin, chiều) → data/news2-state.json.
 * Chỉ ghi trong data/. Ngưỡng đọc từ env, mặc định ở dưới.
 * ============================================================ */
"use strict";
const path = require("path");
const { ROOT } = require("../exception/paths.js");
const { appendJsonl, readJsonl, readJson, atomicWriteJson } = require("../exception/log.js");
const ingest = require("./news-ingest.js");

const DRIFT_2H_PCT = () => Number(process.env.NEWS_FUSION_DRIFT_2H_PCT || 1.5);
const DRIFT_WINDOW_MIN = () => Number(process.env.NEWS_FUSION_DRIFT_WINDOW_MIN || 120);
const NEWS_WINDOW_MIN = () => Number(process.env.NEWS_FUSION_NEWS_WINDOW_MIN || 60);
const COOLDOWN_MIN = () => Number(process.env.NEWS_FUSION_COOLDOWN_MIN || 45);
const EXPLAIN_WINDOW_MIN = 60;
const DEFAULT_COINS = ["BTC", "ETH", "SOL"];

/* risk-off → giá xuống, risk-on → giá lên. */
function directionToSign(direction) {
  if (direction === "risk-off") return -1;
  if (direction === "risk-on") return 1;
  return 0;
}

/* Nến 1h đã đóng, sắp tăng dần: drift 2h = (close cuối / close cách 2 nến) − 1. */
function computeDriftPct(closes) {
  const arr = (closes || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (arr.length < 3) return null;
  const last = arr[arr.length - 1];
  const base = arr[arr.length - 3];
  if (!(base > 0)) return null;
  return Number((((last - base) / base) * 100).toFixed(4));
}

/* Replay/offline: đọc drift đã tính sẵn {coins:{BTC:1.51}, at: epochMs} hoặc {BTC:1.51}. */
function readDriftFile(file) {
  const raw = readJson(file, null);
  if (!raw || typeof raw !== "object") return { coins: {}, at: null };
  if (raw.coins && typeof raw.coins === "object") return { coins: raw.coins, at: Number(raw.at) || null };
  const coins = {};
  for (const k of Object.keys(raw)) {
    if (typeof raw[k] === "number") coins[k] = raw[k];
  }
  return { coins, at: Number(raw.at) || null };
}

function driftPathOf(dataDir) { return path.join(dataDir, "drift-2h.json"); }

async function fetchDrift(coins, opts = {}) {
  const f = opts.fetch || fetch;
  const base = opts.baseUrl || "https://www.okx.com";
  const out = {};
  for (const coin of coins || DEFAULT_COINS) {
    try {
      const res = await f(base + "/api/v5/market/candles?instId=" + coin + "-USDT&bar=1H&limit=10",
        { signal: AbortSignal.timeout(opts.timeoutMs || 8000) });
      const j = await res.json();
      const rows = Array.isArray(j && j.data) ? j.data : [];
      // OKX trả mới nhất trước: đảo lại và chỉ lấy nến đã đóng.
      const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
      const closed = rows
        .filter((r) => Number(r[6]) < nowMs)
        .map((r) => ({ ts: Number(r[0]), close: Number(r[4]) }))
        .sort((a, b) => a.ts - b.ts);
      const pct = computeDriftPct(closed.map((c) => c.close));
      if (pct !== null) out[coin] = pct;
    } catch { /* coin lỗi → bỏ, không làm hỏng vòng */ }
  }
  return out;
}

function statePathOf(dataDir) { return path.join(dataDir, "news2-state.json"); }
function fusionPathOf(dataDir) { return path.join(dataDir, "exception-news.jsonl"); }
function headsUpPathOf(dataDir) {
  return process.env.NEWS2_HEADSUP_LOG || path.join(ROOT, "exception", "logs", "heads-up.jsonl");
}

function emptyState() {
  return { version: 1, updatedAt: null, sent: {}, explains: {} };
}

function pruneState(state, now, cooldownMs) {
  for (const k of Object.keys(state.sent)) {
    if (!(now - Number(state.sent[k]) < cooldownMs)) delete state.sent[k];
  }
  const keep = 500;
  const keys = Object.keys(state.explains);
  if (keys.length > keep) {
    keys.sort((a, b) => Number(state.explains[a]) - Number(state.explains[b]))
      .slice(0, keys.length - keep)
      .forEach((k) => { delete state.explains[k]; });
  }
}

/* (a) heads-up tin + kỹ thuật cùng chiều. Trả {rows, suppressed, checked}. */
function buildHeadsUpNews(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const state = opts.state || emptyState();
  const assessments = opts.assessments || [];
  const drift = opts.drift || {};
  const coins = opts.coins || DEFAULT_COINS;
  const driftPctMin = Number.isFinite(opts.driftPctMin) ? opts.driftPctMin : DRIFT_2H_PCT();
  const newsWindowMs = (Number.isFinite(opts.newsWindowMin) ? opts.newsWindowMin : NEWS_WINDOW_MIN()) * 60000;
  const cooldownMs = (Number.isFinite(opts.cooldownMin) ? opts.cooldownMin : COOLDOWN_MIN()) * 60000;

  const rows = [];
  let suppressed = 0;
  let checked = 0;
  for (const a of assessments) {
    if (!a || a.importance !== "A" || a.needsRetry === true) continue;
    const sign = directionToSign(a.direction);
    if (!sign) continue;
    const ts = Number(a.ts);
    if (!Number.isFinite(ts) || now - ts > newsWindowMs) continue;
    checked++;
    for (const coin of coins) {
      const pct = Number(drift[coin]);
      if (!Number.isFinite(pct)) continue;
      if (Math.abs(pct) < driftPctMin) continue;
      if (Math.sign(pct) !== sign) continue;
      const key = a.clusterId + "|" + coin + "|" + (sign > 0 ? "up" : "down");
      if (state.sent[key] && now - Number(state.sent[key]) < cooldownMs) { suppressed++; continue; }
      state.sent[key] = now;
      rows.push({
        kind: "heads-up-news",
        ts: now,
        alertId: "news-" + a.clusterId + "-" + coin,
        coin,
        direction: sign > 0 ? "UP" : "DOWN",
        pct: Number(pct.toFixed(2)),
        driftPct: Number(pct.toFixed(2)),
        driftWindowMin: DRIFT_WINDOW_MIN(),
        newsTs: ts,
        clusterId: a.clusterId,
        category: a.category,
        importance: a.importance,
        confidence: a.confidence,
        magnitude: a.magnitude,
        horizon: a.horizon,
        summary_vi: a.summary_vi,
        sources: Array.isArray(a.sources) ? a.sources.slice(0, 5) : [],
        dryRun: a.dryRun === true,
        shadow: true,
        sent: false,
        channels: [],
      });
    }
  }
  return { rows, suppressed, checked };
}

/* (b) explain: cảnh báo thật ← nhận định tin gần nhất cùng chiều (±60 phút). */
function attachExplain(headsUpRows, assessments, opts = {}) {
  const state = opts.state || emptyState();
  const windowMs = (Number.isFinite(opts.windowMin) ? opts.windowMin : EXPLAIN_WINDOW_MIN) * 60000;
  const rows = [];
  for (const h of headsUpRows || []) {
    if (!h || h.kind !== "alert") continue;
    const sign = h.direction === "UP" ? 1 : h.direction === "DOWN" ? -1 : 0;
    if (!sign) continue;
    const ts = Number(h.ts);
    if (!Number.isFinite(ts)) continue;
    let best = null;
    let bestGap = Infinity;
    for (const a of assessments || []) {
      if (!a || directionToSign(a.direction) !== sign) continue;
      const gap = Math.abs(Number(a.ts) - ts);
      if (gap <= windowMs && gap < bestGap) { best = a; bestGap = gap; }
    }
    if (!best) continue;
    const key = (h.alertId || "") + "|" + best.clusterId;
    if (state.explains[key]) continue;
    state.explains[key] = ts;
    rows.push({
      kind: "explain",
      ts,
      alertId: h.alertId || null,
      trigger: h.trigger || null,
      coin: h.coin || (Array.isArray(h.coins) ? (h.coins[0] || {}).coin : null),
      direction: h.direction,
      pct: h.pct,
      clusterId: best.clusterId,
      category: best.category,
      importance: best.importance,
      confidence: best.confidence,
      horizon: best.horizon,
      summary_vi: best.summary_vi,
      matchMin: Number((bestGap / 60000).toFixed(1)),
      sources: Array.isArray(best.sources) ? best.sources.slice(0, 3) : [],
      shadow: true,
      sent: false,
      channels: [],
    });
  }
  return rows;
}

/* 1 vòng fusion. opts: {dataDir, now, assessments, drift, driftFile, headsUpLog, coins, fetch} */
async function runFusion(opts = {}) {
  const dataDir = ingest.resolveDataDir(opts.dataDir);
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const state = readJson(statePathOf(dataDir), null) || emptyState();
  state.sent = state.sent || {};
  state.explains = state.explains || {};

  const assessments = opts.assessments || readJsonl(path.join(dataDir, "news-assessment.jsonl"));

  let drift = opts.drift;
  if (!drift) {
    const file = opts.driftFile || driftPathOf(dataDir);
    const fromFile = readDriftFile(file);
    drift = Object.keys(fromFile.coins).length ? fromFile.coins
      : (opts.fetch === null ? {} : await fetchDrift(opts.coins || DEFAULT_COINS, { ...opts, now }));
  }

  const heads = buildHeadsUpNews({ assessments, drift, now, state, coins: opts.coins, driftPctMin: opts.driftPctMin, newsWindowMin: opts.newsWindowMin, cooldownMin: opts.cooldownMin });
  const logs = readJsonl(opts.headsUpLog || headsUpPathOf(dataDir));
  const explains = attachExplain(logs, assessments, { state, windowMin: opts.explainWindowMin });

  const probe = [];
  for (const r of heads.rows) { appendJsonl(fusionPathOf(dataDir), r); probe.push(r); }
  for (const r of explains) { appendJsonl(fusionPathOf(dataDir), r); probe.push(r); }

  pruneState(state, now, COOLDOWN_MIN() * 60000);
  state.updatedAt = now;
  atomicWriteJson(statePathOf(dataDir), state);

  return {
    headsUp: heads.rows,
    explains,
    suppressed: heads.suppressed,
    checked: heads.checked,
    drift,
    rows: probe,
    fusionPath: fusionPathOf(dataDir),
  };
}

/* ---------------- CLI ---------------- */

function parseArgs(argv) {
  const a = { dataDir: null, now: null, driftFile: null, headsUpLog: null };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--data-dir") a.dataDir = argv[++i];
    else if (v === "--now") a.now = Date.parse(argv[++i]);
    else if (v === "--drift-file") a.driftFile = argv[++i];
    else if (v === "--heads-up-log") a.headsUpLog = argv[++i];
  }
  return a;
}

async function main(argv) {
  const a = parseArgs(argv);
  const r = await runFusion({ dataDir: a.dataDir, now: Number.isFinite(a.now) ? a.now : undefined, driftFile: a.driftFile, headsUpLog: a.headsUpLog });
  console.log("Fusion (shadow): " + r.headsUp.length + " heads-up tin+kỹ thuật | " + r.explains.length + " explain | chặn cooldown " + r.suppressed);
  console.log("Drift 2h: " + Object.keys(r.drift).map((k) => k + " " + Number(r.drift[k]).toFixed(2) + "%").join(" | "));
  for (const h of r.headsUp) console.log("  ⚡ " + h.coin + " " + h.direction + " " + h.pct + "% — tin: " + String(h.summary_vi).slice(0, 80));
  for (const e of r.explains) console.log("  ↳ explain " + (e.alertId || "?") + " ← " + e.clusterId + " (" + e.matchMin + " phút)");
  console.log("→ " + r.fusionPath + " (shadow, không gửi kênh nào)");
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
}

module.exports = {
  EXPLAIN_WINDOW_MIN,
  DEFAULT_COINS,
  directionToSign,
  computeDriftPct,
  readDriftFile,
  fetchDrift,
  driftPathOf,
  statePathOf,
  fusionPathOf,
  headsUpPathOf,
  emptyState,
  buildHeadsUpNews,
  attachExplain,
  runFusion,
  parseArgs,
  main,
};
