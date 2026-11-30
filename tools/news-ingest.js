/* ============================================================
 * Trade.2026 — News Fusion Agent / Wave 1: ingest RSS
 * Poll 4 nguồn (CoinDesk, Cointelegraph, Bloomberg markets),
 * dedupe theo URL đã chuẩn hoá (sha256), ghi data/news-feed.jsonl.
 * Mỗi dòng 1 JSON, đúng 5 trường: {ts, source, title, url, summary}.
 * State (feed nào lấy lúc nào, đã thấy URL nào) → data/news-state.json,
 * ghi atomic (tmp + rename) để restart không ăn trùng và không đọc file rách.
 *
 * Feed verification 2026-11-30 (curl thật, UA riêng):
 *   coindesk            308 → 200, 25 item, RSS 2.0, title CDATA   (PHẢI đi theo redirect)
 *   cointelegraph       200, 30 item, <link> bọc CDATA kèm utm_*
 *   bloomberg-markets   200, 20 item (markets/macro, không riêng crypto)
 *   bloomberg-crypto    200 nhưng channel rỗng, 0 item  → TẮT
 *   reuters-business    DNS feeds.reuters.com không phân giải  → TẮT
 *
 * Wave 1 KHÔNG bắn tín hiệu: chỉ đọc và ghi log.
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ROOT } = require("../exception/paths.js");
const { appendJsonl, readJsonl, readJson, atomicWriteJson } = require("../exception/log.js");

const UA = "Trade2026-NewsBot/1.0 (+https://github.com/hayhahen-ui/Trade.2026)";
const SUMMARY_MAX = 300;
const SEEN_MAX = 5000;
const STATE_VERSION = 1;

const FEEDS = [
  {
    id: "coindesk",
    name: "CoinDesk",
    url: "https://www.coindesk.com/arc/outboundfeeds/rss/",
    enabled: true,
    note: "308 redirect → 200; verified 2026-11-30: 25 item",
  },
  {
    id: "cointelegraph",
    name: "Cointelegraph",
    url: "https://cointelegraph.com/rss",
    enabled: true,
    note: "verified 2026-11-30: 200, 30 item",
  },
  {
    id: "bloomberg-markets",
    name: "Bloomberg Markets",
    url: "https://www.bloomberg.com/feeds/markets/news.rss",
    enabled: true,
    note: "markets/macro (không riêng crypto); verified 2026-11-30: 200, 20 item",
  },
  {
    id: "bloomberg-crypto",
    name: "Bloomberg Crypto",
    url: "https://www.bloomberg.com/feeds/crypto/news.rss",
    enabled: false,
    note: "CHẾT — 200 nhưng channel rỗng, 0 item (verified 2026-11-30); đã thay bằng bloomberg-markets",
  },
  {
    id: "reuters",
    name: "Reuters Business",
    url: "https://feeds.reuters.com/reuters/businessNews",
    enabled: false,
    note: "CHẾT — DNS feeds.reuters.com không phân giải (verified 2026-11-30)",
  },
];

/* ---------------- text helpers ---------------- */

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘",
  ldquo: "“", rdquo: "”", eacute: "é", egrave: "è", agrave: "à",
  copy: "©", reg: "®", trade: "™", deg: "°", middot: "·", bull: "•",
};

/* Một lượt giải mã duy nhất (không giải mã lặp → &amp;lt; thành &lt;, không thành <). */
function decodeEntities(s) {
  return String(s == null ? "" : s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, body) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return all;
      try { return String.fromCodePoint(code); } catch { return all; }
    }
    const key = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : all;
  });
}

function stripHtml(s) {
  return String(s == null ? "" : s)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/* CDATA hoặc entity → text sạch. */
function cleanText(s) {
  if (s == null) return "";
  let v = String(s);
  const cdata = v.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  v = cdata ? cdata[1] : v;
  return stripHtml(decodeEntities(v));
}

function truncate(s, max) {
  const str = String(s == null ? "" : s);
  return str.length > max ? str.slice(0, max - 1).trimEnd() + "…" : str;
}

/* Lấy text của <tag ...>...</tag> đầu tiên. Không khớp thẻ tự đóng (<content:encoded/>). */
function tagText(body, tag) {
  const re = new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i");
  const m = String(body).match(re);
  return m ? m[1] : null;
}

/* RFC-822 ("Sun, 29 Nov 2026 22:37:00 +0000") và bạn bè. Sai/ngoài 2000–2100 → null. */
function parseDate(str) {
  if (!str) return null;
  const t = Date.parse(String(str).trim());
  if (!Number.isFinite(t)) return null;
  const y = new Date(t).getUTCFullYear();
  if (y < 2000 || y > 2100) return null;
  return t;
}

/* ---------------- URL ---------------- */

const TRACKING_PARAMS = /^(utm_.*|fbclid|gclid|igshid|mc_cid|mc_eid|ref_src|s_cid)$/i;

/* Bỏ fragment, tham số utm/tracking, sort query, bỏ "/" cuối, lowercase scheme+host. */
function normalizeUrl(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
    }
    u.searchParams.sort();
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    const p = u.pathname.replace(/\/+$/, "");
    u.pathname = p || "/";
    const qs = u.searchParams.toString();
    return u.origin + u.pathname + (qs ? "?" + qs : "");
  } catch {
    return s.replace(/#.*$/, "").toLowerCase();
  }
}

function urlHash(url) {
  return crypto.createHash("sha256").update(normalizeUrl(url)).digest("hex");
}

/* ---------------- RSS parse (RSS 2.0) ---------------- */

/* Trả [{title, url, summary, publishedMs}]. Feed rỗng/hỏng → [] (không ném). */
function parseRss(xml) {
  if (typeof xml !== "string" || xml.indexOf("<item") < 0) return [];
  const out = [];
  const re = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const body = m[1];
    const title = cleanText(tagText(body, "title"));
    let link = cleanText(tagText(body, "link"));
    if (!/^https?:\/\//i.test(link)) {
      const guid = cleanText(tagText(body, "guid"));
      if (/^https?:\/\//i.test(guid)) link = guid;
    }
    if (!title || !/^https?:\/\//i.test(link)) continue; // thiếu title/URL → bỏ, không ghi rác
    out.push({
      title,
      url: link.trim(),
      summary: truncate(cleanText(tagText(body, "description")), SUMMARY_MAX),
      publishedMs: parseDate(cleanText(tagText(body, "pubDate"))),
    });
  }
  return out;
}

/* ---------------- paths / state ---------------- */

function resolveDataDir(dir) {
  if (!dir) return path.join(ROOT, "data");
  return path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
}

function feedPathOf(dataDir) { return path.join(dataDir, "news-feed.jsonl"); }
function statePathOf(dataDir) { return path.join(dataDir, "news-state.json"); }

function emptyState() {
  return { version: STATE_VERSION, updatedAt: null, feeds: {}, seen: {} };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== "object") return emptyState();
  return {
    version: STATE_VERSION,
    updatedAt: raw.updatedAt || null,
    feeds: raw.feeds && typeof raw.feeds === "object" ? raw.feeds : {},
    seen: raw.seen && typeof raw.seen === "object" ? raw.seen : {},
  };
}

/* Giữ SEEN_MAX hash mới nhất theo ts (tránh file state phình vô hạn). */
function pruneSeen(seen, max) {
  const keys = Object.keys(seen);
  if (keys.length <= max) return seen;
  const sorted = keys.sort((a, b) => (Number(seen[a]) || 0) - (Number(seen[b]) || 0));
  for (let i = 0; i < keys.length - max; i++) delete seen[sorted[i]];
  return seen;
}

/* ---------------- fetch ---------------- */

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* Timeout 15s, theo redirect, retry 1 lần (lỗi mạng / 429 / 5xx). */
async function fetchFeedText(feed, opts = {}) {
  const timeoutMs = opts.timeoutMs || 15000;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(feed.url, {
        redirect: "follow",
        headers: { "user-agent": UA, accept: "application/rss+xml, application/xml;q=0.9, */*;q=0.8" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const err = new Error("HTTP " + res.status);
        err.status = res.status;
        if (res.status === 429 || res.status >= 500) {
          lastErr = err;
          await sleep(1000 * (attempt + 1));
          continue;
        }
        throw err;
      }
      return await res.text();
    } catch (e) {
      lastErr = e;
      if (e && e.status && e.status !== 429 && e.status < 500) throw e;
      if (attempt === 0) await sleep(1000);
    }
  }
  throw lastErr || new Error("fetch failed");
}

/* Dry-run: đọc fixture đã lưu (không mạng). Thiếu fixture → lỗi feed, không ném. */
function fixtureFetcher(dir, opts = {}) {
  return async (feed) => {
    const p = path.join(dir || path.join(ROOT, "tools/testdata/news"), feed.id + ".rss.xml");
    if (!fs.existsSync(p)) {
      const err = new Error("no fixture " + path.basename(p));
      err.status = 404;
      throw err;
    }
    return fs.readFileSync(p, "utf8");
  };
}

/* ---------------- ingest 1 vòng ---------------- */

/* opts: {dataDir, feeds, fetchText(feed), now, timeoutMs, maxItemsPerFeed, seenMax}
 * Trả {newItems, newCount, perFeed, feedPath, statePath, errorCount}. */
async function ingest(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const dataDir = resolveDataDir(opts.dataDir);
  const feedPath = feedPathOf(dataDir);
  const statePath = statePathOf(dataDir);
  const maxItems = opts.maxItemsPerFeed || 50;

  const state = normalizeState(readJson(statePath, null));
  const seen = new Set(Object.keys(state.seen));
  for (const rec of readJsonl(feedPath)) {
    if (rec && typeof rec.url === "string") seen.add(urlHash(rec.url));
  }

  const feeds = (opts.feeds || FEEDS).filter((f) => f.enabled !== false);
  const fetchText = opts.fetchText || ((feed) => fetchFeedText(feed, opts));
  const newItems = [];
  const perFeed = [];
  let errorCount = 0;

  for (const feed of feeds) {
    const st = state.feeds[feed.id] || (state.feeds[feed.id] = {});
    st.lastFetchAt = now;
    let added = 0;
    let itemCount = 0;
    try {
      const xml = await fetchText(feed);
      const parsed = parseRss(xml);
      itemCount = parsed.length;
      st.httpStatus = 200;
      st.lastError = null;
      st.itemCount = itemCount;
      // Feed trả mới nhất trước → duyệt ngược để log theo thứ tự thời gian.
      for (let i = parsed.length - 1; i >= 0; i--) {
        if (added >= maxItems) break;
        const it = parsed[i];
        const h = urlHash(it.url);
        if (seen.has(h)) continue;
        seen.add(h);
        state.seen[h] = it.publishedMs || now;
        const rec = {
          ts: it.publishedMs || now,
          source: feed.name,
          title: it.title,
          url: it.url,
          summary: it.summary,
        };
        newItems.push(rec);
        added++;
      }
    } catch (e) {
      st.lastError = String((e && e.message) || e);
      st.itemCount = 0;
      if (e && e.status) st.httpStatus = e.status;
      errorCount++;
    }
    const isOk = st.lastError == null;
    if (isOk) st.lastOkAt = now;
    perFeed.push({
      id: feed.id,
      name: feed.name,
      ok: isOk,
      added,
      items: itemCount,
      error: st.lastError || null,
    });
  }

  if (newItems.length) {
    for (const rec of newItems) appendJsonl(feedPath, rec);
  }
  pruneSeen(state.seen, opts.seenMax || SEEN_MAX);
  state.version = STATE_VERSION;
  state.updatedAt = now;
  atomicWriteJson(statePath, state);

  return { newItems, newCount: newItems.length, perFeed, feedPath, statePath, errorCount };
}

/* ---------------- CLI ---------------- */

function parseArgs(argv) {
  const a = { dryRun: false, dataDir: null, fixtures: null };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--dry-run") a.dryRun = true;
    else if (v === "--data-dir") a.dataDir = argv[++i];
    else if (v === "--fixtures") a.fixtures = argv[++i];
  }
  return a;
}

async function main(argv) {
  const a = parseArgs(argv);
  const opts = { dataDir: a.dataDir };
  if (a.dryRun) opts.fetchText = fixtureFetcher(a.fixtures);
  const r = await ingest(opts);
  for (const f of r.perFeed) {
    console.log(
      (f.ok ? "  OK   " : "  FAIL ") + f.id.padEnd(20) +
      " +" + String(f.added).padStart(2) + " mới / " + f.items + " item" +
      (f.error ? "  — " + f.error : "")
    );
  }
  console.log("Tổng: " + r.newCount + " tin mới → " + r.feedPath);
  return r.errorCount > 0 && r.newCount === 0 ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
}

module.exports = {
  FEEDS,
  SUMMARY_MAX,
  SEEN_MAX,
  UA,
  decodeEntities,
  stripHtml,
  cleanText,
  truncate,
  tagText,
  parseDate,
  normalizeUrl,
  urlHash,
  parseRss,
  resolveDataDir,
  feedPathOf,
  statePathOf,
  normalizeState,
  pruneSeen,
  fixtureFetcher,
  fetchFeedText,
  ingest,
  main,
};
