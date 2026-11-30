/* ============================================================
 * Trade.2026 — News Fusion Agent / Wave 1: triage bằng Mistral
 * Đọc data/news-feed.jsonl → gom batch 8 tin → gọi Mistral
 * (mistral-small-latest, temperature 0, response_format json_object)
 * → ghi data/news-triage.jsonl. Meta từng batch (model, token, độ trễ,
 * chi phí ước tính) → data/news-triage-meta.jsonl.
 *
 * Key CHỈ đọc từ process.env.MISTRAL_API_KEY. Không log key.
 * Không có key hoặc TRIAGE_DRY=1 → chế độ dry-run: rule từ khoá,
 * mọi dòng gắn model:"dry-run" để không ai nhầm là kết quả model thật.
 * Kết quả sai/thiếu → giữ dòng với parse:"fallback", needsRetry:true (không bỏ tin).
 *
 * Wave 1 chỉ log, KHÔNG bắn tín hiệu.
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const { ROOT } = require("../exception/paths.js");
const { appendJsonl, readJsonl, readJson, atomicWriteJson } = require("../exception/log.js");
const ingest = require("./news-ingest.js");

const DEFAULT_MODEL = "mistral-small-latest";
const BATCH_SIZE = 8;
const SUMMARY_IN_PROMPT = 200;
const TITLE_IN_PROMPT = 200;
const MAX_TOKENS = 700;
const MAX_BATCHES_PER_RUN = 20; // 160 tin/vòng là quá đủ cho 1 phút/lần

const CATEGORIES = ["macro_fed", "etf", "geopolitics", "exchange_hack", "regulation", "influencer", "noise"];
const IMPORTANCES = ["A", "B", "C"];

const CATEGORY_GUIDE =
  "macro_fed (Fed, CPI, PCE, GDP, việc làm, lãi suất, trái phiếu), " +
  "etf (ETF, dòng tiền vào/ra, BlackRock/Grayscale/Fidelity), " +
  "geopolitics (chiến sự, thuế quan, trừng phạt, bầu cử), " +
  "exchange_hack (sàn/bridge bị hack, mất tiền, rug pull), " +
  "regulation (SEC/CFTC/DOJ, kiện, cấm, giấy phép, luật), " +
  "influencer (phát ngôn cá nhân lớn: Musk, Saylor, Trump...), " +
  "noise (còn lại).";

const IMPORTANCE_GUIDE =
  "A = đủ sức làm crypto chạy >1% trong 1 giờ (Fed/CPI/PCE sốc, hack sàn lớn, " +
  "ETF rút ròng kỷ lục, chiến sự lớn, lệnh cấm lớn). " +
  "B = đáng chú ý, thường chưa đủ mạnh. C = nhiễu.";

/* ---------------- prompt ---------------- */

function clip(s, max) {
  const str = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return str.length > max ? str.slice(0, max - 1).trimEnd() + "…" : str;
}

/* batch: [{i, source, title, summary}] → {system, user}. Ngắn, ít token. */
function buildPrompt(batch) {
  const system =
    "Bạn là bộ phân loại tin tức thị trường crypto cho bot cảnh báo giá. " +
    "Chỉ trả về một JSON hợp lệ, không thêm chữ nào khác.";
  const lines = [
    "Phân loại từng tin. Trả đúng dạng:",
    '{"items":[{"i":<số>,"category":"<category>","importance":"A|B|C","reason":"<=12 từ"}]}',
    "",
    "category: " + CATEGORY_GUIDE,
    "importance: " + IMPORTANCE_GUIDE,
    "",
    "Tin:",
  ];
  for (const it of batch) {
    const head = "[" + (it.source || "?") + "] " + clip(it.title, TITLE_IN_PROMPT);
    const tail = it.summary ? " — " + clip(it.summary, SUMMARY_IN_PROMPT) : "";
    lines.push(it.i + ". " + head + tail);
  }
  return { system, user: lines.join("\n") };
}

/* ---------------- parse kết quả model ---------------- */

/* Chấp nhận {"items":[...]} hoặc mảng trần; JSON hỏng/thiếu index → fallback từng tin. */
function parseClassification(text, batch) {
  let obj = null;
  const raw = String(text == null ? "" : text);
  try { obj = JSON.parse(raw); } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch { obj = null; } }
  }
  const arr = Array.isArray(obj) ? obj : (obj && Array.isArray(obj.items) ? obj.items : []);
  const byI = new Map();
  for (const r of arr) {
    const i = Number(r && r.i);
    if (Number.isInteger(i)) byI.set(i, r);
  }
  return batch.map((it) => {
    const r = byI.get(it.i) || null;
    const category = r && CATEGORIES.includes(r.category) ? r.category : null;
    const importance = r && IMPORTANCES.includes(String(r.importance || "").toUpperCase())
      ? String(r.importance).toUpperCase()
      : null;
    const ok = Boolean(category && importance);
    return {
      i: it.i,
      category: ok ? category : "noise",
      importance: ok ? importance : "C",
      reason: clip(r && r.reason, 160),
      parse: ok ? "ok" : "fallback",
      needsRetry: !ok,
    };
  });
}

/* ---------------- rule từ khoá (dry-run / cứu hộ khi lỗi API) ---------------- */

const RULES = [
  { category: "exchange_hack", importance: "A", re: /\b(hack(ed|er|s)?|exploit(ed)?|breach(ed)?|stolen|drained|compromised|rug ?pull(ed)?)\b/i },
  { category: "geopolitics", importance: "A", re: /\b(war|strikes?|missiles?|invasion|military|sanctions?|tariffs?|embargo|election)\b/i },
  { category: "macro_fed", importance: "A", re: /\b(fed|fomc|rate (cut|hike|decision)|cpi|pce|inflation|gdp|payrolls?|jobs report|recession|treasury|beige book|interest rates?)\b/i },
  { category: "etf", importance: "B", re: /\b(etfs?|inflows?|outflows?|blackrock|fidelity|grayscale)\b/i },
  { category: "regulation", importance: "B", re: /\b(sec|cftc|doj|lawsuit|sues?|regulat\w*|bans?|banned|licen[cs]e|court|congress)\b/i },
  { category: "influencer", importance: "C", re: /\b(musk|saylor|trump|kiyosaki|tweet(s|ed)?|posted on x)\b/i },
];

/* Thuần, tất định — dùng cho dry-run và làm lưới an toàn khi API lỗi. */
function dryClassify(item) {
  const text = (String(item && item.title ? item.title : "") + " " + String(item && item.summary ? item.summary : "")).trim();
  for (const rule of RULES) {
    if (rule.re.test(text)) {
      return { category: rule.category, importance: rule.importance, reason: "rule:" + rule.category, parse: "rule", needsRetry: true };
    }
  }
  return { category: "noise", importance: "C", reason: "rule:no-match", parse: "rule", needsRetry: true };
}

/* ---------------- Mistral ---------------- */

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function priceIn() { return Number(process.env.NEWS_PRICE_IN_USD_PER_MTOK || 0.1); }
function priceOut() { return Number(process.env.NEWS_PRICE_OUT_USD_PER_MTOK || 0.3); }

/* Giá tham chiếu, cấu hình bằng env — KHÔNG phải hoá đơn thật. */
function estCost(usage) {
  const inTok = Number((usage && usage.prompt) || 0);
  const outTok = Number((usage && usage.completion) || 0);
  return Number(((inTok * priceIn() + outTok * priceOut()) / 1e6).toFixed(8));
}

async function callMistral(messages, opts = {}) {
  const key = opts.apiKey || process.env.MISTRAL_API_KEY;
  if (!key) { const e = new Error("MISSING_KEY"); e.code = "MISSING_KEY"; throw e; }
  const payload = {
    model: opts.model || DEFAULT_MODEL,
    temperature: 0,
    max_tokens: opts.maxTokens || MAX_TOKENS,
    response_format: { type: "json_object" },
    messages,
  };
  const url = (opts.baseUrl || "https://api.mistral.ai") + "/v1/chat/completions";
  const attempts = opts.attempts || 3;
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(opts.timeoutMs || 20000),
      });
      const bodyText = await res.text();
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error("HTTP " + res.status);
        lastErr.status = res.status;
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        const err = new Error("HTTP " + res.status + " " + bodyText.slice(0, 200));
        err.status = res.status;
        throw err;
      }
      const json = JSON.parse(bodyText);
      const content = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || "";
      const usage = json.usage || {};
      return {
        content,
        usage: { prompt: Number(usage.prompt_tokens || 0), completion: Number(usage.completion_tokens || 0) },
      };
    } catch (e) {
      lastErr = e;
      if (e && e.status && e.status !== 429 && e.status < 500) throw e;
      if (attempt < attempts - 1) await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr || new Error("mistral failed");
}

/* ---------------- classify 1 batch ---------------- */

async function classifyBatch(batch, opts = {}) {
  const started = Date.now();
  if (opts.dryRun) {
    return {
      rows: batch.map((it) => ({ i: it.i, ...dryClassify(it) })),
      meta: { model: "dry-run", latencyMs: 0, usage: { prompt: 0, completion: 0 }, estCostUsd: 0, status: "dry-run" },
    };
  }
  const { system, user } = buildPrompt(batch);
  const r = await callMistral(
    [{ role: "system", content: system }, { role: "user", content: user }],
    opts
  );
  return {
    rows: parseClassification(r.content, batch),
    meta: {
      model: opts.model || DEFAULT_MODEL,
      latencyMs: Date.now() - started,
      usage: r.usage,
      estCostUsd: estCost(r.usage),
      status: "ok",
    },
  };
}

/* ---------------- paths ---------------- */

function triagePathOf(dataDir) { return path.join(dataDir, "news-triage.jsonl"); }
function metaPathOf(dataDir) { return path.join(dataDir, "news-triage-meta.jsonl"); }

/* ---------------- triage 1 vòng ---------------- */

/* opts: {dataDir, limit, batchSize, dryRun, apiKey, model, fetchText, now, maxBatches}
 * Trả {rows, batches, newCount, errorCount, untriaged, triagePath}. */
async function triage(opts = {}) {
  const dataDir = ingest.resolveDataDir(opts.dataDir);
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const batchSize = opts.batchSize || BATCH_SIZE;
  const maxBatches = opts.maxBatches || MAX_BATCHES_PER_RUN;
  const dryRun = opts.dryRun === true || (!opts.apiKey && !process.env.MISTRAL_API_KEY);

  const feedRows = readJsonl(ingest.feedPathOf(dataDir));
  // Chỉ tin đã được chấm DỨT ĐIỂM mới bị bỏ qua; dòng rule/fallback được chấm lại vòng sau.
  const triaged = new Set();
  for (const r of readJsonl(triagePathOf(dataDir))) {
    if (r && r.id && r.needsRetry !== true) triaged.add(r.id);
  }

  const pending = [];
  for (const r of feedRows) {
    if (!r || typeof r.url !== "string") continue;
    const id = ingest.urlHash(r.url);
    if (triaged.has(id)) continue;
    pending.push({ ...r, id });
  }
  const limit = Number.isFinite(opts.limit) ? opts.limit : pending.length;
  const queue = pending.slice(0, limit);

  const rows = [];
  const batches = [];
  let errorCount = 0;

  for (let b = 0; b < Math.min(Math.ceil(queue.length / batchSize), maxBatches); b++) {
    const chunk = queue.slice(b * batchSize, (b + 1) * batchSize);
    const batch = chunk.map((r, i) => ({ i, source: r.source, title: r.title, summary: r.summary }));
    let out;
    try {
      out = await classifyBatch(batch, { ...opts, dryRun });
    } catch (e) {
      // API lỗi: vẫn giữ tin, phân loại bằng rule, đánh dấu để chạy lại.
      errorCount++;
      out = {
        rows: batch.map((it) => ({ i: it.i, ...dryClassify(it) })),
        meta: { model: "rule-fallback", latencyMs: 0, usage: { prompt: 0, completion: 0 }, estCostUsd: 0, status: "error", error: String((e && e.message) || e) },
      };
    }
    const meta = { kind: "batch", ts: now, batchIndex: b, items: chunk.length, ...out.meta };
    batches.push(meta);
    for (let i = 0; i < chunk.length; i++) {
      const src = chunk[i];
      const res = out.rows[i] || { category: "noise", importance: "C", reason: "", parse: "fallback", needsRetry: true };
      rows.push({
        ts: now,
        id: src.id,
        url: src.url,
        source: src.source,
        title: src.title,
        category: res.category,
        importance: res.importance,
        reason: res.reason,
        model: meta.model,
        parse: res.parse,
        needsRetry: res.needsRetry === true,
      });
    }
  }

  for (const r of rows) appendJsonl(triagePathOf(dataDir), r);
  for (const m of batches) appendJsonl(metaPathOf(dataDir), m);

  return {
    rows,
    batches,
    newCount: rows.length,
    errorCount,
    untriaged: pending.length - rows.length,
    triagePath: triagePathOf(dataDir),
    dryRun,
  };
}

/* ---------------- eval (golden set) ---------------- */

/* golden: [{title, summary, source, category, importance}] → accuracy thật của model. */
async function evalGolden(golden, opts = {}) {
  const dryRun = opts.dryRun === true || (!opts.apiKey && !process.env.MISTRAL_API_KEY);
  let catOk = 0, impOk = 0, rows = 0;
  let usage = { prompt: 0, completion: 0 };
  let cost = 0;
  let latency = 0;
  const batchSize = opts.batchSize || BATCH_SIZE;
  const misses = [];
  for (let b = 0; b < Math.ceil(golden.length / batchSize); b++) {
    const chunk = golden.slice(b * batchSize, (b + 1) * batchSize);
    const batch = chunk.map((g, i) => ({ i, source: g.source, title: g.title, summary: g.summary }));
    const out = await classifyBatch(batch, { ...opts, dryRun });
    latency += out.meta.latencyMs;
    usage.prompt += out.meta.usage.prompt;
    usage.completion += out.meta.usage.completion;
    cost += out.meta.estCostUsd;
    for (let i = 0; i < chunk.length; i++) {
      const got = out.rows[i];
      rows++;
      if (got.category === chunk[i].category) catOk++;
      else misses.push({ title: chunk[i].title, field: "category", want: chunk[i].category, got: got.category });
      if (got.importance === chunk[i].importance) impOk++;
      else misses.push({ title: chunk[i].title, field: "importance", want: chunk[i].importance, got: got.importance });
    }
  }
  return {
    dryRun,
    rows,
    categoryAccuracy: rows ? Number((catOk / rows).toFixed(3)) : 0,
    importanceAccuracy: rows ? Number((impOk / rows).toFixed(3)) : 0,
    usage,
    estCostUsd: Number(cost.toFixed(8)),
    latencyMs: latency,
    misses,
  };
}

/* ---------------- CLI ---------------- */

function parseArgs(argv) {
  const a = { dryRun: false, dataDir: null, limit: null, batchSize: null, eval: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--dry-run") a.dryRun = true;
    else if (v === "--eval") a.eval = true;
    else if (v === "--data-dir") a.dataDir = argv[++i];
    else if (v === "--limit") a.limit = parseInt(argv[++i], 10);
    else if (v === "--batch-size") a.batchSize = parseInt(argv[++i], 10);
  }
  return a;
}

function loadGolden(file) {
  const p = file || path.join(ROOT, "tools/testdata/news/golden.jsonl");
  return readJsonl(p);
}

async function main(argv) {
  const a = parseArgs(argv);
  const opts = { dataDir: a.dataDir, dryRun: a.dryRun };
  if (Number.isFinite(a.limit)) opts.limit = a.limit;
  if (Number.isFinite(a.batchSize)) opts.batchSize = a.batchSize;

  if (a.eval) {
    const golden = loadGolden(a.golden);
    const r = await evalGolden(golden, opts);
    console.log("Eval golden set — " + (r.dryRun ? "DRY-RUN (rule từ khoá, KHÔNG phải model thật)" : "model thật"));
    console.log("  Tin: " + r.rows + " | category đúng: " + (r.categoryAccuracy * 100).toFixed(1) + "% | importance đúng: " + (r.importanceAccuracy * 100).toFixed(1) + "%");
    console.log("  token: " + r.usage.prompt + " vào / " + r.usage.completion + " ra | chi phí ước tính: $" + r.estCostUsd + " | độ trễ: " + r.latencyMs + " ms");
    for (const m of r.misses.slice(0, 10)) console.log("  ✗ " + m.field + ": muốn " + m.want + " / được " + m.got + " — " + m.title.slice(0, 70));
    return 0;
  }

  const r = await triage(opts);
  console.log("Triage: " + r.newCount + " tin mới" + (r.dryRun ? " (dry-run, rule)" : " (" + (r.batches[0] ? r.batches[0].model : DEFAULT_MODEL) + ")"));
  for (const b of r.batches) {
    console.log(
      "  batch " + b.batchIndex + ": " + b.items + " tin | " + b.status + " | " + b.model +
      " | " + b.latencyMs + " ms | token " + b.usage.prompt + "/" + b.usage.completion +
      " | ~$" + b.estCostUsd + (b.error ? " — " + b.error : "")
    );
  }
  console.log("Còn chờ: " + r.untriaged + " | lỗi: " + r.errorCount + " → " + r.triagePath);
  return r.errorCount > 0 && r.newCount === 0 ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
}

module.exports = {
  DEFAULT_MODEL,
  BATCH_SIZE,
  CATEGORIES,
  IMPORTANCES,
  SUMMARY_IN_PROMPT,
  buildPrompt,
  parseClassification,
  dryClassify,
  estCost,
  callMistral,
  classifyBatch,
  triage,
  evalGolden,
  triagePathOf,
  metaPathOf,
  loadGolden,
  main,
};
