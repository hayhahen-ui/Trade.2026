/* ============================================================
 * Trade.2026 — News Fusion Agent / Wave 2: synthesis bằng Mistral Agents API
 * Đọc data/news-triage.jsonl (giữ dòng A/B, category ≠ noise) → gom cụm theo
 * vụ trong cửa sổ 30 phút → gọi agent (mistral-large-latest + web_search)
 * → ghi data/news-assessment.jsonl.
 *
 * SHADOW: chỉ log, KHÔNG bắn tín hiệu, không import notify.js.
 * Key + agent id CHỈ đọc từ process.env.MISTRAL_API_KEY / MISTRAL_NEWS_AGENT_ID.
 * Không có key (hoặc SYNTH_DRY=1) → dry-run bằng rule từ khoá, mọi dòng gắn
 * dryRun:true + model:"dry-run", confidence ≤ 0.4 để không ai nhầm là model thật.
 * Meta từng lần gọi (model, token, độ trễ, chi phí ước tính) →
 * data/news-assessment-meta.jsonl (cùng dạng với Wave 1).
 * ============================================================ */
"use strict";
const crypto = require("crypto");
const path = require("path");
const { ROOT } = require("../exception/paths.js");
const { appendJsonl, readJsonl } = require("../exception/log.js");
const ingest = require("./news-ingest.js");

const DEFAULT_MODEL = "mistral-large-latest";
const WINDOW_MIN = 30;            // cửa sổ gom cụm (phút)
const JACCARD_MIN = 0.35;         // ngưỡng giống tiêu đề
const MAX_CLUSTERS_PER_RUN = 5;   // trần chi phí mỗi vòng
const MAX_TOKENS = 900;
const SUMMARY_IN_PROMPT = 200;
const TITLE_IN_PROMPT = 160;
const CONF_DRY_MAX = 0.4;
const DIRECTIONS = ["risk-on", "risk-off"];
const HORIZONS = ["1h", "4h", "1d"];

const STOP = new Set((
  "the a an and or of to in on for at by with from as is are was were be been " +
  "its it this that these those after before over under new says said say will " +
  "could would may might amid into about than then them their has have had not " +
  "crypto bitcoin btc price prices market markets today"
).split(/\s+/));

/* ---------------- gom cụm ---------------- */

/* Gộp biến thể thô: inflows≈inflow, threaten≈threat, filing≈fil. Đủ cho tiêu đề tin. */
function stem(w) {
  let x = w;
  if (x.length > 3 && x.endsWith("s") && !x.endsWith("ss")) x = x.slice(0, -1);
  if (x.length > 5 && x.endsWith("ing")) x = x.slice(0, -3);
  else if (x.length > 4 && x.endsWith("ed")) x = x.slice(0, -2);
  else if (x.length > 5 && x.endsWith("en")) x = x.slice(0, -2);
  return x;
}

function titleTokens(s) {
  const out = new Set();
  for (const raw of String(s == null ? "" : s).toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length <= 2 || STOP.has(raw)) continue;
    const w = stem(raw);
    if (w.length > 2 && !STOP.has(w)) out.add(w);
  }
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function clusterIdOf(ids) {
  return crypto.createHash("sha256").update([...ids].sort().join("|")).digest("hex").slice(0, 12);
}

/* feed: [{ts,source,title,url,summary}] — triage không mang summary, phải join theo id/url. */
function feedIndex(feedRows) {
  const byId = new Map();
  for (const r of feedRows || []) {
    if (!r || typeof r.url !== "string") continue;
    byId.set(ingest.urlHash(r.url), r);
  }
  return byId;
}

function eligible(t) {
  return t && t.importance !== "C" && t.category && t.category !== "noise";
}

/* Cụm = cùng category + tiêu đề Jaccard ≥ 0.35 + nằm trong cửa sổ WINDOW_MIN của mốc now.
 * Trả [{clusterId, category, importance, firstTs, lastTs, items[], sources[]}] */
function buildClusters(triageRows, feedRows, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : null;
  const windowMs = (Number.isFinite(opts.windowMin) ? opts.windowMin : WINDOW_MIN) * 60000;
  const jMin = Number.isFinite(opts.jaccardMin) ? opts.jaccardMin : JACCARD_MIN;
  const feed = feedIndex(feedRows);

  const rows = (triageRows || [])
    .filter((t) => eligible(t) && typeof t.url === "string")
    .filter((t) => {
      if (now === null) return true;
      const ts = Number(t.ts);
      return Number.isFinite(ts) && now - ts <= windowMs && ts <= now;
    })
    .sort((a, b) => Number(a.ts) - Number(b.ts));

  const clusters = [];
  for (const t of rows) {
    const tok = titleTokens(t.title);
    let hit = null;
    for (const c of clusters) {
      if (c.category !== t.category) continue;
      let best = 0;
      for (const it of c.items) best = Math.max(best, jaccard(tok, it.tok));
      if (best >= jMin) { hit = c; break; }
    }
    const item = {
      id: t.id || ingest.urlHash(t.url),
      url: t.url,
      source: t.source || "",
      title: t.title || "",
      ts: Number(t.ts) || 0,
      category: t.category,
      importance: t.importance,
      summary: (feed.get(t.id) || {}).summary || "",
      tok,
    };
    if (hit) {
      hit.items.push(item);
      hit.lastTs = Math.max(hit.lastTs, item.ts);
      if (item.importance === "A") hit.importance = "A";
    } else {
      clusters.push({ category: t.category, importance: t.importance, firstTs: item.ts, lastTs: item.ts, items: [item] });
    }
  }

  return clusters.map((c) => {
    const ids = c.items.map((i) => i.id);
    const sources = [];
    for (const it of c.items) {
      sources.push({ source: it.source, title: it.title, url: it.url });
    }
    return {
      clusterId: clusterIdOf(ids),
      category: c.category,
      importance: c.importance,
      firstTs: c.firstTs,
      lastTs: c.lastTs,
      items: c.items.map(({ tok, ...rest }) => rest),
      sources,
    };
  }).sort((a, b) => (a.importance === b.importance ? b.lastTs - a.lastTs : a.importance < b.importance ? -1 : 1));
}

/* ---------------- prompt ---------------- */

function clip(s, max) {
  const str = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return str.length > max ? str.slice(0, max - 1).trimEnd() + "…" : str;
}

function buildPrompt(cluster) {
  const system =
    "Bạn là bộ tổng hợp tin tức cho bot cảnh báo giá crypto. " +
    "Đánh giá tác động NGẮN HẠN của cụm tin lên giá crypto (BTC/ETH/SOL). " +
    "Chỉ trả về một JSON hợp lệ, không thêm chữ nào khác.";
  const lines = [
    'Trả đúng dạng: {"direction":"risk-on|risk-off","magnitude":0..1,"confidence":0..1,"horizon":"1h|4h|1d","summary_vi":"<=40 từ"}',
    "",
    "direction: risk-on = tin đẩy giá lên, risk-off = tin đẩy giá xuống.",
    "magnitude: độ lớn tác động dự kiến (0 = không đáng kể, 1 = rất lớn).",
    "confidence: độ tin của bạn theo mức khớp và số nguồn (nhiều nguồn uy tín cùng chiều = cao hơn).",
    "horizon: khung thời gian tác động chính.",
    "summary_vi: một câu tiếng Việt nói tin gì và vì sao đẩy giá chiều đó.",
    "",
    "Cụm tin [" + cluster.category + ", importance " + cluster.importance + "]:",
  ];
  for (const it of cluster.items) {
    lines.push("- [" + (it.source || "?") + "] " + clip(it.title, TITLE_IN_PROMPT) +
      (it.summary ? " — " + clip(it.summary, SUMMARY_IN_PROMPT) : ""));
  }
  return { system, user: lines.join("\n") };
}

/* ---------------- parse kết quả ---------------- */

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  return Math.min(1, Math.max(0, v));
}

/* Chấp nhận JSON trần, {"items":...}-less, hoặc fenced ```json. Hỏng → fallback + needsRetry. */
function parseAssessment(text, opts = {}) {
  const raw = String(text == null ? "" : text);
  let obj = null;
  try { obj = JSON.parse(raw); } catch {
    const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const src = fence ? fence[1] : (raw.match(/\{[\s\S]*\}/) || [])[0];
    if (src) { try { obj = JSON.parse(src); } catch { obj = null; } }
  }
  if (Array.isArray(obj)) obj = obj[0] || null;
  if (obj && !obj.direction && Array.isArray(obj.items)) obj = obj.items[0] || null;

  const direction = obj && DIRECTIONS.includes(String(obj.direction || "").toLowerCase())
    ? String(obj.direction).toLowerCase()
    : null;
  const horizon = obj && HORIZONS.includes(String(obj.horizon || "").toLowerCase())
    ? String(obj.horizon).toLowerCase()
    : null;
  const magnitude = obj ? clamp01(obj.magnitude) : null;
  const confidence = obj ? clamp01(obj.confidence) : null;
  const ok = Boolean(direction && horizon && magnitude !== null && confidence !== null);

  if (!ok) {
    return {
      direction: direction || "risk-off",
      magnitude: magnitude === null ? 0 : magnitude,
      confidence: confidence === null ? 0 : confidence,
      horizon: horizon || "1h",
      summary_vi: clip(obj && obj.summary_vi, 300),
      parse: "fallback",
      needsRetry: true,
    };
  }
  return {
    direction,
    magnitude,
    confidence,
    horizon,
    summary_vi: clip(obj.summary_vi, 300),
    parse: "ok",
    needsRetry: false,
  };
}

/* ---------------- rule từ khoá (dry-run) ---------------- */

const RISK_OFF = /\b(hack(ed|er|s)?|exploit(ed)?|breach(ed)?|stolen|drained|rug ?pull(ed)?|ban(s|ned)?|lawsuit|sues?|indict\w*|tariffs?|sanctions?|war|strikes?|invasion|default|bankrupt\w*|liquidation|outflows?|sell-?off|plunge[ds]?|crash\w*|dump(s|ed)?|halt(s|ed)?|delist\w*)\b/i;
const RISK_ON = /\b(etf inflow|inflows?|rate cut|dovish|approv\w*|adoption|partnership|rally|surge[ds]?|soar\w*|record high|all-time high|accumulat\w*|buyback|treasury (buy|purchase)\w*)\b/i;

/* Thuần, tất định — dry-run và lưới an toàn khi API lỗi. */
function dryAssess(cluster) {
  const text = (cluster.items || []).map((i) => (i.title || "") + " " + (i.summary || "")).join(" \n ");
  const off = (text.match(RISK_OFF) || []).length;
  const on = (text.match(RISK_ON) || []).length;
  const direction = on > off ? "risk-on" : "risk-off";
  const hits = Math.max(on, off);
  const magnitude = Number(Math.min(0.6, 0.2 + 0.1 * hits).toFixed(2));
  const n = (cluster.items || []).length;
  const confidence = Number(Math.min(CONF_DRY_MAX, 0.15 + 0.05 * n).toFixed(2));
  return {
    direction,
    magnitude,
    confidence,
    horizon: "1h",
    summary_vi: "rule:" + direction + " (" + (cluster.category || "?") + ", " + n + " tin)",
    parse: "rule",
    needsRetry: false,
  };
}

/* ---------------- Mistral Agents API ---------------- */

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function priceIn() { return Number(process.env.NEWS2_PRICE_IN_USD_PER_MTOK || 2.0); }
function priceOut() { return Number(process.env.NEWS2_PRICE_OUT_USD_PER_MTOK || 6.0); }

/* Giá tham chiếu, cấu hình bằng env — KHÔNG phải hoá đơn thật. */
function estCost(usage) {
  const inTok = Number((usage && usage.prompt) || 0);
  const outTok = Number((usage && usage.completion) || 0);
  return Number(((inTok * priceIn() + outTok * priceOut()) / 1e6).toFixed(8));
}

/* Text + nguồn từ outputs của Conversations API (content có thể là string hoặc mảng chunk). */
function readOutputs(json) {
  const outs = (json && Array.isArray(json.outputs)) ? json.outputs : [];
  let text = "";
  const sources = [];
  for (const o of outs) {
    const isAssistant = !o.role || o.role === "assistant";
    const content = o.content;
    if (typeof content === "string") { if (isAssistant) text += content; continue; }
    if (!Array.isArray(content)) continue;
    for (const ch of content) {
      if (!ch || typeof ch !== "object") continue;
      if (ch.type === "text" && isAssistant) text += String(ch.text || "");
      else if (ch.type === "tool_reference") sources.push({ source: ch.source || "web_search", title: ch.title || "", url: ch.url || "" });
    }
  }
  const u = (json && json.usage) || {};
  return {
    text,
    sources,
    usage: {
      prompt: Number(u.prompt_tokens || u.input_tokens || 0),
      completion: Number(u.completion_tokens || u.output_tokens || 0),
    },
  };
}

async function callAgent(cluster, opts = {}) {
  const key = opts.apiKey || process.env.MISTRAL_API_KEY;
  const agentId = opts.agentId || process.env.MISTRAL_NEWS_AGENT_ID;
  if (!key) { const e = new Error("MISSING_KEY"); e.code = "MISSING_KEY"; throw e; }
  if (!agentId) { const e = new Error("MISSING_AGENT_ID"); e.code = "MISSING_AGENT_ID"; throw e; }
  const { system, user } = buildPrompt(cluster);
  const payload = {
    agent_id: agentId,
    inputs: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    stream: false,
    completion_args: { temperature: 0, max_tokens: opts.maxTokens || MAX_TOKENS },
  };
  const url = (opts.baseUrl || "https://api.mistral.ai") + "/v1/conversations";
  const attempts = opts.attempts || 3;
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(opts.timeoutMs || 60000),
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
      return readOutputs(JSON.parse(bodyText));
    } catch (e) {
      lastErr = e;
      if (e && e.status && e.status !== 429 && e.status < 500) throw e;
      if (attempt < attempts - 1) await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr || new Error("mistral agents failed");
}

/* ---------------- assess 1 cụm ---------------- */

async function assessCluster(cluster, opts = {}) {
  const started = Date.now();
  if (opts.dryRun) {
    return {
      row: dryAssess(cluster),
      meta: { model: "dry-run", latencyMs: 0, usage: { prompt: 0, completion: 0 }, estCostUsd: 0, status: "dry-run" },
    };
  }
  const r = await callAgent(cluster, opts);
  const parsed = parseAssessment(r.text);
  return {
    row: parsed,
    sources: r.sources,
    meta: {
      model: opts.model || DEFAULT_MODEL,
      latencyMs: Date.now() - started,
      usage: r.usage,
      estCostUsd: estCost(r.usage),
      status: parsed.parse === "ok" ? "ok" : "parse-fallback",
    },
  };
}

/* ---------------- paths ---------------- */

function assessmentPathOf(dataDir) { return path.join(dataDir, "news-assessment.jsonl"); }
function metaPathOf(dataDir) { return path.join(dataDir, "news-assessment-meta.jsonl"); }

/* ---------------- 1 vòng synthesis ---------------- */

/* opts: {dataDir, now, dryRun, apiKey, agentId, maxClusters, windowMin}
 * Trả {rows, calls, skipped, dryRun, estCostUsd, assessmentPath}. */
async function synthesize(opts = {}) {
  const dataDir = ingest.resolveDataDir(opts.dataDir);
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const dryRun = opts.dryRun === true || (!opts.apiKey && !process.env.MISTRAL_API_KEY) ||
    (!opts.agentId && !process.env.MISTRAL_NEWS_AGENT_ID);

  const triageRows = readJsonl(path.join(dataDir, "news-triage.jsonl"));
  const feedRows = readJsonl(ingest.feedPathOf(dataDir));
  const clusters = buildClusters(triageRows, feedRows, { now, windowMin: opts.windowMin });

  // Đã chấm dứt điểm (parse ok) thì bỏ qua; cụm chấm lỗi được chấm lại vòng sau.
  const done = new Set();
  for (const r of readJsonl(assessmentPathOf(dataDir))) {
    if (r && r.clusterId && r.needsRetry !== true) done.add(r.clusterId);
  }
  const pending = clusters.filter((c) => !done.has(c.clusterId));
  const cap = Number.isFinite(opts.maxClusters) ? opts.maxClusters : MAX_CLUSTERS_PER_RUN;
  const queue = pending.slice(0, cap);

  const rows = [];
  const calls = [];
  let cost = 0;
  for (const c of queue) {
    let out;
    try {
      out = await assessCluster(c, { ...opts, dryRun });
    } catch (e) {
      out = {
        row: dryAssess(c),
        meta: { model: "rule-fallback", latencyMs: 0, usage: { prompt: 0, completion: 0 }, estCostUsd: 0, status: "error", error: String((e && e.message) || e) },
      };
    }
    const sources = (out.sources && out.sources.length ? out.sources : c.sources).slice(0, 8);
    const row = {
      ts: now,
      clusterId: c.clusterId,
      category: c.category,
      importance: c.importance,
      direction: out.row.direction,
      magnitude: out.row.magnitude,
      confidence: out.row.confidence,
      horizon: out.row.horizon,
      sources,
      summary_vi: out.row.summary_vi,
      dryRun: dryRun || out.meta.model === "dry-run",
      model: out.meta.model,
      parse: out.row.parse,
      needsRetry: out.row.needsRetry === true,
      agentId: dryRun ? null : (opts.agentId || process.env.MISTRAL_NEWS_AGENT_ID || null),
      cluster: { items: c.items.length, firstTs: c.firstTs, lastTs: c.lastTs, titles: c.items.map((i) => i.title).slice(0, 5) },
    };
    rows.push(row);
    cost += out.meta.estCostUsd || 0;
    calls.push({ kind: "cluster", ts: now, clusterId: c.clusterId, items: c.items.length, ...out.meta });
  }

  for (const r of rows) appendJsonl(assessmentPathOf(dataDir), r);
  for (const m of calls) appendJsonl(metaPathOf(dataDir), m);

  return {
    rows,
    calls,
    clusters: clusters.length,
    skipped: clusters.length - pending.length,
    capped: pending.length - queue.length,
    dryRun,
    estCostUsd: Number(cost.toFixed(8)),
    assessmentPath: assessmentPathOf(dataDir),
  };
}

/* ---------------- CLI ---------------- */

function parseArgs(argv) {
  const a = { dryRun: false, dataDir: null, since: null, maxClusters: null };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--dry-run") a.dryRun = true;
    else if (v === "--data-dir") a.dataDir = argv[++i];
    else if (v === "--since") a.since = argv[++i];
    else if (v === "--max-clusters") a.maxClusters = parseInt(argv[++i], 10);
  }
  return a;
}

async function main(argv) {
  const a = parseArgs(argv);
  const r = await synthesize({ dataDir: a.dataDir, dryRun: a.dryRun, maxClusters: a.maxClusters });
  console.log("Synthesis: " + r.clusters + " cụm" + (r.dryRun ? " (dry-run, rule — KHÔNG phải model thật)" : " (agents)") +
    " | chấm " + r.rows.length + " | bỏ qua " + r.skipped + " | vượt trần " + r.capped);
  for (const c of r.calls) {
    console.log("  " + c.clusterId + ": " + c.status + " | " + c.model + " | " + c.latencyMs + " ms | token " +
      c.usage.prompt + "/" + c.usage.completion + " | ~$" + c.estCostUsd + (c.error ? " — " + c.error : ""));
  }
  console.log("Chi phí ước tính vòng này: ~$" + r.estCostUsd + " → " + r.assessmentPath);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
}

module.exports = {
  DEFAULT_MODEL,
  WINDOW_MIN,
  JACCARD_MIN,
  MAX_CLUSTERS_PER_RUN,
  CONF_DRY_MAX,
  DIRECTIONS,
  HORIZONS,
  titleTokens,
  jaccard,
  clusterIdOf,
  feedIndex,
  buildClusters,
  buildPrompt,
  parseAssessment,
  dryAssess,
  estCost,
  readOutputs,
  callAgent,
  assessCluster,
  synthesize,
  assessmentPathOf,
  metaPathOf,
  parseArgs,
  main,
  ROOT,
};
