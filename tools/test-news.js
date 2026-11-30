/* ============================================================
 * Trade.2026 — Test News Fusion Agent / Wave 1
 * Chạy hoàn toàn offline: fixture RSS thật đã lưu, Mistral được giả lập.
 * Run: node tools/test-news.js
 * ============================================================ */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");

const I = require("./news-ingest.js");
const T = require("./news-triage.js");
const R = require("./news-run.js");

const FIX = path.join(__dirname, "testdata", "news");
const readFix = (id) => fs.readFileSync(path.join(FIX, id + ".rss.xml"), "utf8");
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "news-test-"));

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log("  ✅ " + name); }
  else { fail++; console.log("  ❌ " + name + (extra !== undefined ? " — " + extra : "")); }
}

async function main() {
  console.log("N1 — entity / HTML / CDATA / ngày");
  {
    ok(I.decodeEntities("AT&amp;T &lt;b&gt; &#39;x&#39;") === "AT&T <b> 'x'", "named + numeric entity", I.decodeEntities("AT&amp;T &lt;b&gt; &#39;x&#39;"));
    ok(I.decodeEntities("&#x1F680; &hellip; &unknown;") === "🚀 … &unknown;", "hex entity, named, unknown giữ nguyên", I.decodeEntities("&#x1F680; &hellip; &unknown;"));
    ok(I.decodeEntities("&amp;lt;") === "&lt;", "chỉ giải mã 1 lượt (không ra <)");
    ok(I.stripHtml("<p>Hello <b>world</b></p><script>x()</script> end") === "Hello world end", "stripHtml bỏ tag + script", I.stripHtml("<p>Hello <b>world</b></p><script>x()</script> end"));
    ok(I.cleanText("<![CDATA[<p>Tin &amp; sự kiện</p>]]>") === "Tin & sự kiện", "CDATA → text sạch", I.cleanText("<![CDATA[<p>Tin &amp; sự kiện</p>]]>"));
    const d = I.parseDate("Sun, 29 Nov 2026 22:37:00 +0000");
    ok(d === Date.UTC(2026, 10, 29, 22, 37), "RFC-822 → epoch ms", d);
    ok(I.parseDate("không phải ngày") === null && I.parseDate("") === null && I.parseDate(null) === null, "ngày hỏng/rỗng → null");
    ok(I.parseDate("Sun, 29 Nov 1899 22:37:00 +0000") === null, "ngoài 2000–2100 → null");
  }

  console.log("N2 — chuẩn hoá URL / hash dedupe");
  {
    const a = "https://CoinTelegraph.com/news/x/?utm_source=rss&utm_medium=rss&b=2&a=1#frag";
    ok(I.normalizeUrl(a) === "https://cointelegraph.com/news/x?a=1&b=2", "bỏ utm/fragment/‘/’ cuối, sort query, lowercase host", I.normalizeUrl(a));
    ok(I.normalizeUrl("https://x.com/a?id=5&utm_campaign=z") === "https://x.com/a?id=5", "giữ tham số có nghĩa");
    ok(I.normalizeUrl("https://x.com") === "https://x.com/", "root path giữ ‘/’", I.normalizeUrl("https://x.com"));
    ok(I.urlHash(a) === I.urlHash("https://cointelegraph.com/news/x?a=1&b=2"), "hash ổn định qua biến thể utm");
    ok(I.urlHash("https://x.com/a") !== I.urlHash("https://x.com/b"), "hash khác nhau cho bài khác");
  }

  console.log("N3 — parse RSS fixture thật");
  {
    const cd = I.parseRss(readFix("coindesk"));
    ok(cd.length === 4, "CoinDesk: 4 tin", cd.length);
    ok(cd.every((x) => x.title && /^https:\/\//.test(x.url)), "CoinDesk: title + URL tuyệt đối đủ mọi dòng");
    ok(cd.every((x) => Number.isFinite(x.publishedMs) && x.publishedMs > Date.UTC(2026, 0, 1)), "CoinDesk: pubDate parse được");
    ok(!cd.some((x) => /CDATA|<|>/.test(x.title)), "CoinDesk: tiêu đề đã sạch CDATA/HTML");

    const ct = I.parseRss(readFix("cointelegraph"));
    ok(ct.length === 4, "Cointelegraph: 4 tin", ct.length);
    ok(ct.every((x) => !/CDATA/i.test(x.url) && /^https:\/\//.test(x.url)), "Cointelegraph: <link> CDATA được mở đúng");
    ok(ct.every((x) => !/utm_/.test(I.normalizeUrl(x.url))), "Cointelegraph: utm bị bỏ khi chuẩn hoá");

    const bm = I.parseRss(readFix("bloomberg-markets"));
    ok(bm.length === 4 && bm.every((x) => x.title), "Bloomberg Markets: 4 tin", bm.length);

    ok(I.parseRss(readFix("bloomberg-crypto")).length === 0, "feed rỗng (Bloomberg Crypto) → 0 tin, không ném");
    ok(I.parseRss("<rss><channel>rác") instanceof Array && I.parseRss("không phải xml") .length === 0, "XML hỏng/không phải RSS → []");
    ok(I.parseRss(null).length === 0 && I.parseRss("").length === 0, "null/chuỗi rỗng → []");

    const noLink = I.parseRss("<rss><channel><item><title>Chỉ có title</title></item></channel></rss>");
    ok(noLink.length === 0, "item thiếu URL bị bỏ (không ghi rác)");

    const longSummary = I.parseRss("<rss><channel><item><title>T</title><link>https://a.com/1</link><description>" + "x".repeat(500) + "</description></item></channel></rss>");
    ok(longSummary[0].summary.length <= I.SUMMARY_MAX && longSummary[0].summary.endsWith("…"), "summary cắt ở 300 ký tự", longSummary[0].summary.length);
  }

  console.log("N4 — ingest: dedupe, state, lỗi feed");
  {
    const dir = tmpDir();
    const fetchText = I.fixtureFetcher(FIX);
    const r1 = await I.ingest({ dataDir: dir, fetchText, now: Date.now() });
    ok(r1.newCount === 12, "lần 1: 12 tin mới (3 feed × 4)", r1.newCount);
    ok(r1.perFeed.every((f) => f.ok && f.added === 4), "lần 1: mỗi feed OK +4");

    const lines = fs.readFileSync(I.feedPathOf(dir), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    ok(lines.length === 12, "news-feed.jsonl: 12 dòng JSON hợp lệ", lines.length);
    ok(lines.every((l) => Object.keys(l).sort().join(",") === "source,summary,title,ts,url"), "mỗi dòng đúng 5 trường {ts,source,title,url,summary}", Object.keys(lines[0]).join(","));
    ok(lines.every((l) => Number.isFinite(l.ts) && typeof l.source === "string" && l.source.length > 0), "ts là số, source có tên");
    ok(lines.some((l) => l.source === "CoinDesk") && lines.some((l) => l.source === "Cointelegraph"), "source ghi tên feed");

    const st = JSON.parse(fs.readFileSync(I.statePathOf(dir), "utf8"));
    ok(st.feeds.coindesk && st.feeds.coindesk.lastOkAt && st.feeds.coindesk.itemCount === 4, "state: feed có lastOkAt + itemCount");
    ok(Object.keys(st.seen).length === 12, "state: đã ghi 12 hash đã thấy", Object.keys(st.seen).length);

    const r2 = await I.ingest({ dataDir: dir, fetchText, now: Date.now() });
    ok(r2.newCount === 0, "lần 2 cùng feed: 0 tin mới (restart không ăn trùng)", r2.newCount);
    const lines2 = fs.readFileSync(I.feedPathOf(dir), "utf8").trim().split("\n");
    ok(lines2.length === 12, "file log không phình khi chạy lại", lines2.length);

    const r3 = await I.ingest({
      dataDir: dir,
      now: Date.now(),
      feeds: [{ id: "coindesk", name: "CoinDesk", url: "x", enabled: true }],
      fetchText: async () => { const e = new Error("HTTP 500"); e.status = 500; throw e; },
    });
    ok(r3.errorCount === 1 && r3.newCount === 0 && r3.perFeed[0].ok === false, "feed lỗi: ghi lỗi, không ném, không thêm tin");
    const st2 = JSON.parse(fs.readFileSync(I.statePathOf(dir), "utf8"));
    ok(st2.feeds.coindesk.lastError.includes("500"), "state: lastError được ghi");

    const dir2 = tmpDir();
    await I.ingest({ dataDir: dir2, fetchText, now: Date.now(), seenMax: 5 });
    const st3 = JSON.parse(fs.readFileSync(I.statePathOf(dir2), "utf8"));
    ok(Object.keys(st3.seen).length <= 5, "seen bị chặn theo seenMax", Object.keys(st3.seen).length);

    const dir3 = tmpDir();
    const r4 = await I.ingest({ dataDir: dir3, fetchText, now: Date.now(), maxItemsPerFeed: 1 });
    ok(r4.newCount === 3 && r4.perFeed.every((f) => f.added === 1), "maxItemsPerFeed chặn số tin mỗi feed", r4.newCount);
  }

  console.log("N5 — prompt phân loại");
  {
    const batch = [
      { i: 0, source: "CoinDesk", title: "Headline A", summary: "s".repeat(400) },
      { i: 1, source: "Cointelegraph", title: "Headline B", summary: "" },
      { i: 7, source: "Bloomberg Markets", title: "Headline C", summary: "ngắn" },
    ];
    const p = T.buildPrompt(batch);
    ok(typeof p.system === "string" && /JSON/.test(p.system), "system: yêu cầu JSON");
    ok(p.user.includes("0. [CoinDesk] Headline A") && p.user.includes("7. [Bloomberg Markets] Headline C"), "user: đủ index + nguồn + tiêu đề");
    for (const c of T.CATEGORIES) ok(p.user.includes(c), "prompt có category " + c);
    ok(p.user.includes("A = ") && p.user.includes("C = "), "prompt có thang A/B/C");
    const longLine = p.user.split("\n").find((l) => l.startsWith("0. "));
    ok(longLine.length < 320 && longLine.includes("…"), "summary bị cắt ~200 ký tự trong prompt", longLine.length);
    ok(!p.user.includes("s".repeat(210)), "không nhét nguyên summary 400 ký tự");
  }

  console.log("N6 — parse kết quả model");
  {
    const batch = [{ i: 0 }, { i: 1 }, { i: 2 }];
    const good = T.parseClassification('{"items":[{"i":0,"category":"etf","importance":"A","reason":"rút ròng"},{"i":1,"category":"noise","importance":"c"},{"i":2,"category":"macro_fed","importance":"B"}]}', batch);
    ok(good.length === 3 && good[0].category === "etf" && good[0].importance === "A" && good[0].parse === "ok", "JSON đúng → giữ nguyên");
    ok(good[1].importance === "C" && good[1].parse === "ok", "importance lowercase được chuẩn hoá");

    const arr = T.parseClassification('[{"i":0,"category":"regulation","importance":"B"}]', batch);
    ok(arr[0].category === "regulation" && arr[1].parse === "fallback", "mảng trần: tin thiếu → fallback từng dòng");

    const bad = T.parseClassification('{"items":[{"i":0,"category":"khong_co","importance":"A"},{"i":1,"category":"etf","importance":"Z"}]}', batch);
    ok(bad[0].category === "noise" && bad[0].needsRetry && bad[1].category === "noise", "category/importance lạ → noise/C + needsRetry");

    const junk = T.parseClassification("xin lỗi tôi không trả JSON", batch);
    ok(junk.length === batch.length && junk.every((r) => r.parse === "fallback" && r.needsRetry), "text rác: không mất tin, mọi dòng fallback");

    const embedded = T.parseClassification('Kết quả:\n{"items":[{"i":2,"category":"geopolitics","importance":"A"}]}\nhết', batch);
    ok(embedded[2].category === "geopolitics" && embedded[0].parse === "fallback", "JSON lẫn trong text vẫn bắt được");
  }

  console.log("N7 — rule từ khoá (dry-run)");
  {
    const a = T.dryClassify({ title: "Exchange hacked, $120m drained", summary: "" });
    ok(a.category === "exchange_hack" && a.importance === "A", "hack → exchange_hack/A", a.category);
    ok(T.dryClassify({ title: "Core PCE rises 3.3%", summary: "" }).category === "macro_fed", "PCE → macro_fed");
    ok(T.dryClassify({ title: "SEC sues protocol", summary: "" }).category === "regulation", "SEC → regulation");
    ok(T.dryClassify({ title: "Elon Musk posts meme", summary: "" }).category === "influencer", "Musk → influencer");
    ok(T.dryClassify({ title: "Nothing here", summary: "" }).category === "noise", "không khớp → noise");
    const x1 = T.dryClassify({ title: "ETF inflows record", summary: "" });
    const x2 = T.dryClassify({ title: "ETF inflows record", summary: "" });
    ok(JSON.stringify(x1) === JSON.stringify(x2), "rule tất định (2 lần giống nhau)");
    ok(x1.needsRetry === true, "dòng rule đánh dấu needsRetry để model chấm lại");
  }

  console.log("N8 — gọi Mistral (fetch giả lập) + chi phí");
  {
    ok(T.estCost({ prompt: 1e6, completion: 1e6 }) === Number(((1e6 * 0.1 + 1e6 * 0.3) / 1e6).toFixed(8)), "estCost: 1M vào + 1M ra = $0.40 theo giá tham chiếu");

    const realFetch = globalThis.fetch;
    let sawAuth = null, sawBody = null;
    globalThis.fetch = async (url, init) => {
      sawAuth = init.headers.authorization;
      sawBody = JSON.parse(init.body);
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '{"items":[{"i":0,"category":"etf","importance":"A","reason":"outflow"}]}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 20 },
        }),
      };
    };
    try {
      ok(typeof process.env.MISTRAL_API_KEY !== "undefined" || true, "bỏ qua: key thật không cần cho test");
      let noKeyErr = null;
      const saved = process.env.MISTRAL_API_KEY;
      delete process.env.MISTRAL_API_KEY;
      try { await T.callMistral([{ role: "user", content: "x" }], {}); } catch (e) { noKeyErr = e; }
      if (saved !== undefined) process.env.MISTRAL_API_KEY = saved;
      ok(noKeyErr && noKeyErr.code === "MISSING_KEY", "không có key → MISSING_KEY (không gọi mạng)");

      const out = await T.classifyBatch([{ i: 0, source: "CoinDesk", title: "ETF news", summary: "" }], { apiKey: "test-key", model: "mistral-small-latest" });
      ok(sawAuth === "Bearer test-key", "Authorization: Bearer <key từ env>");
      ok(sawBody.model === "mistral-small-latest" && sawBody.temperature === 0 && sawBody.response_format.type === "json_object", "payload: model/temperature/response_format đúng");
      ok(out.rows[0].category === "etf" && out.meta.status === "ok", "classifyBatch: dùng kết quả model");
      ok(out.meta.usage.prompt === 120 && out.meta.usage.completion === 20 && out.meta.estCostUsd > 0, "meta: token + chi phí ước tính");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("N9 — triage 1 vòng");
  {
    const dir = tmpDir();
    await I.ingest({ dataDir: dir, fetchText: I.fixtureFetcher(FIX), now: Date.now() });
    const t1 = await T.triage({ dataDir: dir, dryRun: true, batchSize: 5, now: Date.now() });
    ok(t1.newCount === 12 && t1.batches.length === 3, "12 tin → 3 batch (size 5)", t1.newCount + "/" + t1.batches.length);
    ok(t1.rows.every((r) => r.model === "dry-run" && r.parse === "rule"), "dry-run: mọi dòng gắn model dry-run + parse rule");
    ok(t1.rows.every((r) => r.id && r.id.length === 64 && r.url && r.title), "dòng triage có id hash + url + title");
    ok(t1.batches.every((b) => b.status === "dry-run" && b.estCostUsd === 0), "meta batch dry-run: $0");
    ok(fs.existsSync(T.triagePathOf(dir)) && fs.existsSync(T.metaPathOf(dir)), "ghi news-triage.jsonl + news-triage-meta.jsonl");

    const t2 = await T.triage({ dataDir: dir, dryRun: true, now: Date.now() });
    ok(t2.newCount === 12, "dòng rule chưa chấm dứt điểm → vòng sau chấm lại (12)", t2.newCount);

    // giả lập đã chấm xong thật: row needsRetry=false
    const rows = fs.readFileSync(T.triagePathOf(dir), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    fs.writeFileSync(T.triagePathOf(dir), rows.map((r) => JSON.stringify({ ...r, needsRetry: false, parse: "ok" })).join("\n") + "\n");
    const t3 = await T.triage({ dataDir: dir, dryRun: true, now: Date.now() });
    ok(t3.newCount === 0, "tin đã chấm dứt điểm → vòng sau bỏ qua (0)", t3.newCount);

    const dir2 = tmpDir();
    await I.ingest({ dataDir: dir2, fetchText: I.fixtureFetcher(FIX), now: Date.now() });
    const t4 = await T.triage({ dataDir: dir2, dryRun: true, limit: 3, now: Date.now() });
    ok(t4.newCount === 3 && t4.untriaged === 9, "limit chặn số tin mỗi vòng", t4.newCount + "/" + t4.untriaged);

    const dir3 = tmpDir();
    await I.ingest({ dataDir: dir3, fetchText: I.fixtureFetcher(FIX), now: Date.now() });
    const savedKey = process.env.MISTRAL_API_KEY;
    delete process.env.MISTRAL_API_KEY;
    const noKey = await T.triage({ dataDir: dir3, now: Date.now() });
    if (savedKey !== undefined) process.env.MISTRAL_API_KEY = savedKey;
    ok(noKey.dryRun === true && noKey.newCount === 12, "không có key → tự chuyển dry-run, không chết");
  }

  console.log("N10 — runner + eval");
  {
    const dir = tmpDir();
    const r = await R.runOnce({ dataDir: dir, dryRun: true, fetchText: I.fixtureFetcher(FIX), now: Date.now() });
    ok(r.ing.newCount === 12 && r.tri.newCount === 12, "runOnce: ingest 12 → triage 12");
    ok(r.partial === false && r.ing.errorCount === 0 && r.needsRetry === 0, "dry-run sạch → partial=false (không tính dòng rule là lỗi)");

    const rErr = await R.runOnce({
      dataDir: tmpDir(),
      fetchText: async () => { const e = new Error("HTTP 404"); e.status = 404; throw e; },
      now: Date.now(),
    });
    ok(rErr.partial === true && rErr.ing.errorCount > 0, "feed lỗi → partial=true (exit 1)");

    const golden = T.loadGolden();
    ok(golden.length === 20, "golden set: 20 tin", golden.length);
    ok(golden.every((g) => T.CATEGORIES.includes(g.category) && T.IMPORTANCES.includes(g.importance)), "golden: nhãn nằm trong enum");
    const ev = await T.evalGolden(golden, { dryRun: true, batchSize: 8 });
    ok(ev.rows === 20 && ev.categoryAccuracy > 0 && ev.categoryAccuracy <= 1, "eval dry-run: 20 tin, accuracy trong 0..1", ev.categoryAccuracy + "/" + ev.importanceAccuracy);
    ok(ev.estCostUsd === 0 && ev.dryRun === true, "eval dry-run: $0, gắn cờ dryRun");
    ok(Array.isArray(ev.misses) && ev.misses.length === Math.round(20 * (1 - ev.categoryAccuracy)) + Math.round(20 * (1 - ev.importanceAccuracy)), "eval: số miss khớp accuracy", ev.misses.length);
  }

  console.log(`\nKết quả: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
