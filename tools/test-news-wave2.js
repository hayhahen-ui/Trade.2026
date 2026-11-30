/* ============================================================
 * Trade.2026 — Test Wave 2 (synthesis + fusion shadow)
 * Offline 100%: không mạng, không key. Fixture ở tools/testdata/news2/.
 *   node tools/test-news-wave2.js        → in "N pass, M fail", exit 0/1
 * ============================================================ */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const synth = require("./news-synthesis.js");
const fusion = require("./news-fusion.js");
const runner = require("./news-run-wave2.js");
const ingest = require("./news-ingest.js");

const FIX = path.join(__dirname, "testdata", "news2");
const readLines = (f) => fs.readFileSync(path.join(FIX, f), "utf8").trim().split("\n").map((l) => JSON.parse(l));

const TRIAGE = readLines("triage.jsonl");
const FEED = readLines("feed.jsonl");
const T0 = Date.parse("2026-11-30T01:00:00Z");

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  ✅ " + name); }
  else { fail++; console.log("  ❌ " + name + (extra !== undefined ? " — " + extra : "")); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) + " ≠ " + JSON.stringify(b));

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "news2-test-"));
  fs.copyFileSync(path.join(FIX, "feed.jsonl"), path.join(d, "news-feed.jsonl"));
  fs.copyFileSync(path.join(FIX, "triage.jsonl"), path.join(d, "news-triage.jsonl"));
  return d;
}

(async function main() {
  /* ---------- gom cụm ---------- */
  console.log("\n[1] Gom cụm (cửa sổ 30 phút, Jaccard ≥ 0.35)");
  const clusters = synth.buildClusters(TRIAGE, FEED, { now: T0 });
  eq("8 dòng triage → 3 cụm (loại decoy noise/C)", clusters.length, 3);

  const byCat = (c, i) => clusters.filter((x) => x.category === c && x.importance === i);
  ok("cụm etf/A gộp 3 tin cùng vụ", byCat("etf", "A").length === 1 && byCat("etf", "A")[0].items.length === 3,
    byCat("etf", "A").map((c) => c.items.length));
  ok("cụm geopolitics/A gộp 2 tin", byCat("geopolitics", "A").length === 1 && byCat("geopolitics", "A")[0].items.length === 2);
  ok("tin SOL (B) tách khỏi cụm ETF bitcoin", byCat("etf", "B").length === 1 && byCat("etf", "B")[0].items.length === 2,
    byCat("etf", "B").map((c) => c.items.map((i) => i.title)));
  ok("decoy noise/C không vào cụm nào", !clusters.some((c) => c.items.some((i) => /meme/i.test(i.title))));

  const ids = clusters.map((c) => c.clusterId);
  ok("clusterId 12 hex, khác nhau, tất định", ids.every((x) => /^[0-9a-f]{12}$/.test(x)) && new Set(ids).size === 3 &&
    synth.buildClusters(TRIAGE, FEED, { now: T0 }).map((c) => c.clusterId).join() === ids.join());

  const joined = clusters.flatMap((c) => c.items).every((i) => typeof i.summary === "string");
  ok("join feed lấy summary (triage không có summary)", joined && clusters.some((c) => c.items.some((i) => i.summary.length > 10)));
  ok("nguồn từng nhận định giữ url gốc", clusters.every((c) => c.sources.length === c.items.length && c.sources.every((s) => /^https:\/\//.test(s.url))));

  // biên cửa sổ: tin 35 phút trước bị loại, 25 phút vẫn vào
  const shifted = TRIAGE.map((r) => ({ ...r, ts: T0 - 35 * 60000 - (T0 - r.ts) })).filter((r) => r.category === "etf");
  const at35 = synth.buildClusters(shifted, FEED, { now: T0 });
  ok("tin cũ hơn 30 phút bị loại khỏi cửa sổ", at35.length === 0, at35.length);

  // hai tiêu đề khác vụ trong cùng category không gộp
  const two = [
    { ts: T0 - 5 * 60000, id: "a", url: "https://x.test/a", source: "s", title: "Solana ETF filing lands", category: "etf", importance: "B" },
    { ts: T0 - 4 * 60000, id: "b", url: "https://x.test/b", source: "s", title: "Ethereum staking yields climb", category: "etf", importance: "B" },
  ];
  eq("tiêu đề khác vụ (Jaccard < 0.35) → 2 cụm", synth.buildClusters(two, [], { now: T0 }).length, 2);

  /* ---------- prompt ---------- */
  console.log("\n[2] Prompt phân loại");
  const c0 = clusters[0];
  const p = synth.buildPrompt(c0);
  ok("prompt có schema JSON + category + mọi tiêu đề", /"direction"/.test(p.user) && /"magnitude"/.test(p.user) &&
    p.user.includes(c0.category) && c0.items.every((i) => p.user.includes(i.title.slice(0, 40))));
  ok("prompt system nói chỉ trả JSON", /JSON/.test(p.system));
  const longTitle = "word ".repeat(80);
  const bigPrompt = synth.buildPrompt({ category: "etf", importance: "A", items: [{ title: longTitle, summary: longTitle }] }).user;
  const bullet = bigPrompt.split("\n").find((l) => l.startsWith("- [")) || "";
  const shownTitle = bullet.replace(/^- \[[^\]]*\] /, "").split(" — ")[0];
  ok("tiêu đề dài bị cắt còn ≤ 160 ký tự", shownTitle.length <= 160 && shownTitle.endsWith("…"), shownTitle.length);

  /* ---------- parse ---------- */
  console.log("\n[3] Parse nhận định");
  const pOk = synth.parseAssessment('{"direction":"risk-on","magnitude":0.7,"confidence":0.8,"horizon":"4h","summary_vi":"ok"}');
  ok("JSON trần → parse ok", pOk.parse === "ok" && pOk.direction === "risk-on" && pOk.horizon === "4h" && !pOk.needsRetry);
  const pFence = synth.parseAssessment('```json\n{"direction":"risk-off","magnitude":0.3,"confidence":0.5,"horizon":"1h","summary_vi":"x"}\n```');
  ok("fenced ```json → parse ok", pFence.parse === "ok" && pFence.direction === "risk-off");
  const pBad = synth.parseAssessment("model trả lời bằng văn xuôi");
  ok("hỏng → fallback + needsRetry", pBad.parse === "fallback" && pBad.needsRetry === true);
  const pClamp = synth.parseAssessment('{"direction":"RISK-ON","magnitude":1.7,"confidence":-0.2,"horizon":"1D","summary_vi":"y"}');
  ok("clamp magnitude/confidence về 0..1, chuẩn hoá chữ hoa", pClamp.magnitude === 1 && pClamp.confidence === 0 &&
    pClamp.direction === "risk-on" && pClamp.horizon === "1d");

  /* ---------- dry-run rule ---------- */
  console.log("\n[4] Dry-run bằng rule (không key)");
  const off = synth.dryAssess({ category: "geopolitics", items: [{ title: "Exchange hacked, $40M drained", summary: "" }] });
  ok("từ khoá xấu → risk-off, confidence ≤ 0.4", off.direction === "risk-off" && off.confidence <= synth.CONF_DRY_MAX && off.parse === "rule");
  const on = synth.dryAssess({ category: "etf", items: [{ title: "Spot ETF inflows hit record", summary: "approval expected" }] });
  ok("từ khoá tốt → risk-on", on.direction === "risk-on");

  const dir = tmpDir();
  const r1 = await synth.synthesize({ dataDir: dir, now: T0, dryRun: true });
  eq("synthesize dry-run chấm đúng 3 cụm", r1.rows.length, 3);
  ok("mọi dòng dryRun:true, model dry-run, không agentId", r1.rows.every((x) => x.dryRun === true && x.model === "dry-run" && x.agentId === null));
  ok("dòng nhận định đủ trường bắt buộc", r1.rows.every((x) => ["ts", "clusterId", "direction", "magnitude", "confidence", "horizon", "sources", "summary_vi"].every((k) => x[k] !== undefined)));
  ok("chi phí dry-run = 0", r1.estCostUsd === 0);
  const r2 = await synth.synthesize({ dataDir: dir, now: T0, dryRun: true });
  ok("chạy lại không chấm trùng cụm đã chấm", r2.rows.length === 0 && r2.skipped === 3, JSON.stringify({ rows: r2.rows.length, skipped: r2.skipped }));
  ok("meta ghi đủ token/độ trễ/chi phí", fs.readFileSync(synth.metaPathOf(dir), "utf8").trim().split("\n").length === 3 &&
    JSON.parse(fs.readFileSync(synth.metaPathOf(dir), "utf8").trim().split("\n")[0]).usage !== undefined);

  /* ---------- drift ---------- */
  console.log("\n[5] Drift kỹ thuật 2h");
  eq("closes [100,100,101.51] → +1.51%", fusion.computeDriftPct([100, 100, 101.51]), 1.51);
  eq("closes [100,100,98.49] → −1.51%", fusion.computeDriftPct([100, 100, 98.49]), -1.51);
  ok("thiếu nến → null (không bịa số)", fusion.computeDriftPct([100, 101]) === null);
  ok("drift đọc từ file fixture", fusion.readDriftFile(path.join(FIX, "drift-scenario.json")).coins.BTC === -1.62);

  /* ---------- fusion heads-up ---------- */
  console.log("\n[6] Fusion heads-up (tin + kỹ thuật cùng chiều)");
  const aOff = { ts: T0 - 10 * 60000, clusterId: "c-off", category: "geopolitics", importance: "A", direction: "risk-off", magnitude: 0.6, confidence: 0.7, horizon: "1h", summary_vi: "tariffs" };
  const aOn = { ts: T0 - 10 * 60000, clusterId: "c-on", category: "etf", importance: "A", direction: "risk-on", magnitude: 0.6, confidence: 0.7, horizon: "1h", summary_vi: "inflows" };
  const st = fusion.emptyState();

  const fire = fusion.buildHeadsUpNews({ assessments: [aOff], drift: { BTC: -1.51 }, now: T0, state: st });
  ok("drift −1.51% cùng chiều risk-off → kích", fire.rows.length === 1 && fire.rows[0].coin === "BTC" && fire.rows[0].direction === "DOWN");
  const noFire = fusion.buildHeadsUpNews({ assessments: [aOff], drift: { BTC: -1.49 }, now: T0, state: fusion.emptyState() });
  ok("drift −1.49% (< 1.5) → không kích", noFire.rows.length === 0);
  const wrongWay = fusion.buildHeadsUpNews({ assessments: [aOff], drift: { BTC: 1.9 }, now: T0, state: fusion.emptyState() });
  ok("drift ngược chiều → không kích", wrongWay.rows.length === 0);
  const onFire = fusion.buildHeadsUpNews({ assessments: [aOn], drift: { ETH: 1.6 }, now: T0, state: fusion.emptyState() });
  ok("risk-on + drift +1.6% → kích UP", onFire.rows.length === 1 && onFire.rows[0].direction === "UP");

  const st2 = fusion.emptyState();
  fusion.buildHeadsUpNews({ assessments: [aOff], drift: { BTC: -1.8 }, now: T0, state: st2 });
  const again = fusion.buildHeadsUpNews({ assessments: [aOff], drift: { BTC: -1.8 }, now: T0 + 10 * 60000, state: st2 });
  ok("cooldown 45 phút chặn kích lặp", again.rows.length === 0 && again.suppressed === 1, JSON.stringify(again.suppressed));
  const afterCd = fusion.buildHeadsUpNews({ assessments: [{ ...aOff, ts: T0 + 50 * 60000 }], drift: { BTC: -1.8 }, now: T0 + 50 * 60000, state: st2 });
  ok("hết cooldown → kích lại", afterCd.rows.length === 1);

  ok("importance B / C không bao giờ kích", fusion.buildHeadsUpNews({
    assessments: [{ ...aOff, importance: "B" }, { ...aOff, importance: "C", clusterId: "c-c" }],
    drift: { BTC: -2.5 }, now: T0, state: fusion.emptyState(),
  }).rows.length === 0);
  ok("tin cũ hơn cửa sổ 60 phút không kích", fusion.buildHeadsUpNews({
    assessments: [{ ...aOff, ts: T0 - 61 * 60000 }], drift: { BTC: -2.5 }, now: T0, state: fusion.emptyState(),
  }).rows.length === 0);

  const h = fire.rows[0];
  ok("SHADOW: shadow:true, sent:false, channels:[]", h.shadow === true && h.sent === false && Array.isArray(h.channels) && h.channels.length === 0);
  ok("heads-up giữ nguồn + clusterId + cửa sổ drift", h.clusterId === "c-off" && Array.isArray(h.sources) && h.driftWindowMin === 120);

  /* ---------- explain ---------- */
  console.log("\n[7] Explain (cảnh báo thật ← tin gần nhất cùng chiều)");
  const alerts = readLines("heads-up.jsonl");
  const ex = fusion.attachExplain(alerts, [{ ...aOff, ts: T0 - 21 * 60000 }], { state: fusion.emptyState() });
  ok("cảnh báo cách tin 6 phút cùng chiều → explain", ex.length === 1 && ex[0].alertId === "fix-alert-1" && ex[0].matchMin === 6);
  ok("cảnh báo 180 phút trước → không explain", !ex.some((e) => e.alertId === "fix-alert-old"));
  const exWrong = fusion.attachExplain(alerts, [{ ...aOn, ts: T0 - 21 * 60000 }], { state: fusion.emptyState() });
  ok("khác chiều → không explain", exWrong.length === 0);
  const st3 = fusion.emptyState();
  fusion.attachExplain(alerts, [{ ...aOff, ts: T0 - 21 * 60000 }], { state: st3 });
  const exDup = fusion.attachExplain(alerts, [{ ...aOff, ts: T0 - 21 * 60000 }], { state: st3 });
  ok("explain không lặp sau khi đã gắn", exDup.length === 0);
  ok("explain cũng shadow (không gửi)", ex.every((e) => e.shadow === true && e.sent === false && e.channels.length === 0));

  /* ---------- runFusion ghi đúng chỗ ---------- */
  console.log("\n[8] runFusion (chỉ ghi trong data dir)");
  const fdir = tmpDir();
  fs.copyFileSync(path.join(FIX, "drift-scenario.json"), fusion.driftPathOf(fdir));
  fs.copyFileSync(path.join(FIX, "heads-up.jsonl"), path.join(fdir, "heads-up.jsonl"));
  await synth.synthesize({ dataDir: fdir, now: T0, dryRun: true });
  const fr = await fusion.runFusion({ dataDir: fdir, now: T0, headsUpLog: path.join(fdir, "heads-up.jsonl") });
  eq("1 heads-up (BTC −1.62%)", fr.headsUp.length, 1);
  eq("1 explain", fr.explains.length, 1);
  ok("file fusion + state nằm trong data dir", fs.existsSync(fusion.fusionPathOf(fdir)) && fs.existsSync(fusion.statePathOf(fdir)));
  ok("không có file nào ngoài data dir bị ghi", fs.readdirSync(fdir).sort().join(",") ===
    ["drift-2h.json", "exception-news.jsonl", "heads-up.jsonl", "news-assessment-meta.jsonl", "news-assessment.jsonl", "news-feed.jsonl", "news-triage.jsonl", "news2-state.json"].join(","),
  fs.readdirSync(fdir).sort().join(","));

  /* ---------- runner ---------- */
  console.log("\n[9] Runner Wave 2");
  const dry = await runner.runOnce({ mode: "dry", dryRun: true, dataDir: runner.fixtureDataDir(FIX), fetch: null });
  eq("dry-run: 3 nhận định", dry.syn.rows.length, 3);
  eq("dry-run: 1 heads-up", dry.fus.headsUp.length, 1);
  eq("dry-run: 1 explain", dry.fus.explains.length, 1);
  ok("dry-run sạch → partial=false", dry.partial === false);

  const code = await runner.main(["--dry-run"]);
  eq("runner --dry-run exit 0", code, 0);

  // --since lọc theo thời gian
  const sdir = tmpDir();
  const sinceRows = await runner.runOnce({ mode: "replay", dryRun: true, dataDir: sdir, since: T0 - 12 * 60000, fetch: null });
  ok("--since chỉ chấm cụm còn tin trong mốc", sinceRows.syn.clusters < 3 && sinceRows.syn.clusters >= 1, sinceRows.syn.clusters);

  console.log("\n" + pass + " pass, " + fail + " fail");
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("FATAL:", e && e.stack ? e.stack : e);
  process.exit(2);
});
