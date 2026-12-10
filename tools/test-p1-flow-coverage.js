"use strict";
/* ============================================================
 * Trade.2026 — tools/test-p1-flow-coverage.js
 * P1 (10/12/2026): coverage kho flow TẠI LÚC tín hiệu sinh.
 *
 * Kiểm thử:
 *  1. tinhFlowCoverage: tracked/untracked, đếm whale/liq + USD trong cửa sổ 30',
 *     không lọc ngưỡng USD, feedDead (kho rỗng/lỗi), stale > 45', funding="not_collected".
 *  2. Paritas số học với flowScore của replay-evals (cùng sự kiện → cùng điểm).
 *  3. journal.ghiNhan / ghiNhanGiay: copy trường + null-safe.
 *  4. Eval dùng coverage đã ghi: map feedDead/stale/untracked/no-event + điểm flow
 *     đúng công thức, và tín hiệu cũ (không có trường) đi đường file-based như cũ.
 *  5. Supabase: mapSignal -> flow_coverage -> rowToRecord -> flowCoverage (round-trip JSON).
 *
 * Chạy: node tools/test-p1-flow-coverage.js   (không ghi file vào repo; fixture ở tmpdir)
 * ============================================================ */

const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const collector = require("./collector-247.js");
const replay = require("./replay-evals.js");
const policy = require("./present-only-policy.js");
const writer = require("./supabase-writer.js");
const station = require("./station-run.js");

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, ten, chiTiet) {
  if (cond) { pass++; console.log("  PASS " + ten); }
  else { fail++; failures.push(ten); console.log("  FAIL " + ten + (chiTiet != null ? " — " + chiTiet : "")); }
}
function eq(actual, expected, ten) {
  ok(actual === expected, ten, `got=${JSON.stringify(actual)} want=${JSON.stringify(expected)}`);
}
function deep(actual, expected, ten) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  ok(a === b, ten, `got=${a} want=${b}`);
}

const T = 1796500000000; // tsVao cố định (17/12/2026 VN) — mốc mọi fixture
const P30 = 30 * 60e3;
const P45 = 45 * 60e3;
const P5 = 5 * 60e3;

/* ---------- 0. Fixture kho flow (đúng shape docKhoFlow: {last, whales, liqs}) ---------- */
function fixtureKho() {
  return {
    last: { okx: T - P5 },
    whales: [
      // BTC: 3 lệnh trong cửa sổ (w3 chỉ $9 — KHÔNG được lọc theo ngưỡng), 1 lệnh ngoài cửa sổ
      { id: "w1", san: "okx", coin: "BTC", price: 60000, qty: 2, usd: 120000, side: "BUY", ts: T - P5 },
      { id: "w2", san: "okx", coin: "BTC", price: 60000, qty: 1.33, usd: 80000.5, side: "SELL", ts: T - 20 * 60e3 },
      { id: "w3", san: "okx", coin: "BTC", price: 60000, qty: 0.00015, usd: 9, side: "BUY", ts: T - 29 * 60e3 },
      { id: "w4", san: "hl", coin: "BTC", price: 60000, qty: 8.3, usd: 500000, side: "BUY", ts: T - P30 - 60e3 },
      // ETH: 1 lệnh trong cửa sổ
      { id: "w5", san: "hl", coin: "ETH", price: 3000, qty: 16.6, usd: 50000, side: "BUY", ts: T - 60e3 },
      // XRP: chỉ có sự kiện 40' trước → coin có theo dõi nhưng 0 sự kiện trong cửa sổ
      { id: "w6", san: "okx", coin: "XRP", price: 2, qty: 5000, usd: 10000, side: "SELL", ts: T - 40 * 60e3 },
      // ADA: đúng biên cửa sổ (T và T-30') phải đếm; T-30'-1ms không đếm
      { id: "w7", san: "okx", coin: "ADA", price: 1, qty: 150000, usd: 150000, side: "BUY", ts: T },
      { id: "w8", san: "okx", coin: "ADA", price: 1, qty: 100000, usd: 100000, side: "BUY", ts: T - P30 },
      { id: "w9", san: "okx", coin: "ADA", price: 1, qty: 90000, usd: 90000, side: "BUY", ts: T - P30 - 1 },
    ],
    liqs: [
      { id: "l1", san: "okx", coin: "BTC", price: 60000, qty: 0.5, usd: 30000, huong: "LONG", ts: T - 10 * 60e3 },
      { id: "l2", san: "okx", coin: "BTC", price: 60000, qty: 0.16, usd: 10000.25, huong: "SHORT", ts: T - 25 * 60e3 },
      { id: "l3", san: "okx", coin: "BTC", price: 60000, qty: 16, usd: 999999, huong: "SHORT", ts: T + 1 }, // tương lai → ngoài
    ],
  };
}

/* byCoin giống loadFlow (chỉ để đối chiếu flowScore) */
function byCoinFrom(kho) {
  const m = new Map();
  for (const w of kho.whales) {
    const c = String(w.coin).toUpperCase();
    if (!m.has(c)) m.set(c, { w: [], l: [] });
    m.get(c).w.push(w);
  }
  for (const l of kho.liqs) {
    const c = String(l.coin).toUpperCase();
    if (!m.has(c)) m.set(c, { w: [], l: [] });
    m.get(c).l.push(l);
  }
  for (const g of m.values()) { g.w.sort((a, b) => a.ts - b.ts); g.l.sort((a, b) => a.ts - b.ts); }
  return m;
}

console.log("[1] tinhFlowCoverage — đếm đúng sự kiện trong cửa sổ 30'");
{
  const kho = fixtureKho();
  const btc = collector.tinhFlowCoverage(kho, "BTC", T);
  eq(btc.at, T, "at = tsVao");
  eq(btc.windowMin, 30, "windowMin = 30");
  eq(btc.coinTracked, true, "BTC: coinTracked = true");
  eq(btc.feedDead, false, "BTC: feedDead = false");
  eq(btc.stale, false, "BTC: stale = false (có sự kiện mới)");
  eq(btc.funding, "not_collected", "BTC: funding = not_collected (pipeline live không có funding)");
  eq(btc.nWhales, 3, "BTC: nWhales = 3 (đếm cả lệnh $9, không lọc ngưỡng)");
  eq(btc.whaleBuyUsd, 120009, "BTC: whaleBuyUsd = 120009 (gồm lệnh $9)");
  eq(btc.whaleSellUsd, 80000.5, "BTC: whaleSellUsd = 80000.5");
  eq(btc.nLiqs, 2, "BTC: nLiqs = 2 (bỏ thanh lý tương lai)");
  eq(btc.liqLongUsd, 30000, "BTC: liqLongUsd = 30000");
  eq(btc.liqShortUsd, 10000.25, "BTC: liqShortUsd = 10000.25");

  const eth = collector.tinhFlowCoverage(kho, "ETH", T);
  eq(eth.nWhales, 1, "ETH: nWhales = 1");
  eq(eth.whaleBuyUsd, 50000, "ETH: whaleBuyUsd = 50000");
  eq(eth.nLiqs, 0, "ETH: nLiqs = 0");
  eq(eth.coinTracked, true, "ETH: coinTracked = true");

  const xrp = collector.tinhFlowCoverage(kho, "XRP", T);
  eq(xrp.coinTracked, true, "XRP: coinTracked = true (có trong kho)");
  eq(xrp.nWhales, 0, "XRP: nWhales = 0 (sự kiện 40' trước nằm ngoài cửa sổ)");
  eq(xrp.feedDead, false, "XRP: feedDead = false");
  eq(xrp.stale, false, "XRP: stale = false (sự kiện mới nhất 40' < 45')");

  const sol = collector.tinhFlowCoverage(kho, "SOL", T);
  eq(sol.coinTracked, false, "SOL: coinTracked = false (không có trong kho)");
  eq(sol.nWhales, 0, "SOL: nWhales = 0");
  eq(sol.nLiqs, 0, "SOL: nLiqs = 0");

  const ada = collector.tinhFlowCoverage(kho, "ADA", T);
  eq(ada.nWhales, 2, "ADA: đếm đúng biên (T và T-30'), bỏ T-30'-1ms");
  eq(ada.whaleBuyUsd, 250000, "ADA: whaleBuyUsd = 250000");
}

console.log("[1b] tinhFlowCoverage — feedDead / stale / fail-soft");
{
  const rong = collector.tinhFlowCoverage({ last: {}, whales: [], liqs: [] }, "BTC", T);
  eq(rong.feedDead, true, "kho rỗng → feedDead = true");
  eq(rong.stale, false, "kho rỗng → stale = false (không có sự kiện nào)");
  eq(rong.nWhales, 0, "kho rỗng → nWhales = 0");
  eq(rong.funding, "not_collected", "kho rỗng → vẫn ghi funding = not_collected");

  const loi = collector.tinhFlowCoverage(null, "BTC", T);
  eq(loi.feedDead, true, "kho đọc lỗi (null) → feedDead = true");
  eq(loi.nWhales + loi.nLiqs, 0, "kho đọc lỗi → counts 0");

  const hong = collector.tinhFlowCoverage({ last: {} }, "BTC", T);
  eq(hong.feedDead, true, "kho sai shape (thiếu whales/liqs) → feedDead = true");
  const chiRac = { whales: [{ coin: "BTC", ts: null, usd: 1 }, { ts: T }], liqs: [] };
  deep(collector.tinhFlowCoverage(chiRac, "BTC", T), rong, "kho chỉ có dòng hỏng → cùng coverage với kho rỗng");

  // Rác trong kho không được ném lỗi (fail-soft: vòng quét phải chạy tiếp)
  const rac = collector.tinhFlowCoverage({
    whales: [null, "x", 7, { coin: null, ts: "abc", usd: "zz", side: "BUY" }, { coin: "BTC", ts: T, usd: "10", side: "BUY" }],
    liqs: [undefined, { coin: "BTC", huong: "LONG", ts: T, usd: "5" }],
  }, "BTC", T);
  eq(rac.nWhales, 1, "kho có dòng rác → vẫn đếm đúng 1 lệnh lớn hợp lệ");
  eq(rac.nLiqs, 1, "kho có dòng rác → vẫn đếm đúng 1 thanh lý hợp lệ");
  eq(rac.whaleBuyUsd, 10, "dòng rác: usd không phải số → 0");
  eq(rac.feedDead, false, "kho có dòng hợp lệ → feedDead = false");

  // Không có tsVao → at = now, không crash
  const khongTs = collector.tinhFlowCoverage(fixtureKho(), "BTC", null);
  ok(Number.isFinite(khongTs.at) && khongTs.at > 0, "tsVao null → at = Date.now(), không crash");
  eq(khongTs.windowMin, 30, "tsVao null → windowMin vẫn 30");

  const cu = fixtureKho();
  cu.whales = [{ id: "old1", san: "okx", coin: "BTC", usd: 1000, side: "BUY", ts: T - 50 * 60e3 }];
  cu.liqs = [];
  const stale50 = collector.tinhFlowCoverage(cu, "BTC", T);
  eq(stale50.stale, true, "sự kiện mới nhất 50' trước → stale = true");
  cu.whales.push({ coin: "ETH", ts: T + 1, usd: 1, side: "BUY" });
  eq(collector.tinhFlowCoverage(cu, "BTC", T).stale, true, "sự kiện tương lai không làm mới feed tại T");

  cu.whales = [{ id: "old2", san: "okx", coin: "BTC", usd: 1000, side: "BUY", ts: T - 44 * 60e3 }];
  const stale44 = collector.tinhFlowCoverage(cu, "BTC", T);
  eq(stale44.stale, false, "sự kiện mới nhất 44' trước → stale = false");
}

console.log("[2] Paritas: coverage → điểm flow == flowScore trên cùng sự kiện");
{
  const kho = fixtureKho();
  const bc = byCoinFrom(kho);
  for (const coin of ["BTC", "ETH", "XRP", "ADA", "SOL"]) {
    const cov = collector.tinhFlowCoverage(kho, coin, T);
    const a = replay.flowScore(bc, coin, T);
    const b = replay.coverageToFlowScore(cov);
    eq(b.score, a.score, `${coin}: score khớp flowScore`);
    eq(b.hasData, a.hasData, `${coin}: hasData khớp flowScore`);
    eq(b.coinTracked, a.coinTracked, `${coin}: coinTracked khớp flowScore`);
    eq(b.nWhales, a.nWhales, `${coin}: nWhales khớp flowScore`);
    eq(b.nLiqs, a.nLiqs, `${coin}: nLiqs khớp flowScore`);
  }
  eq(replay.coverageToFlowScore(collector.tinhFlowCoverage(kho, "BTC", T)).nWhales, 3,
    "lệnh $9 vẫn được đếm — giống flowScore, không lọc ngưỡng USD");

  eq(replay.docCoverageHopLe({ at: T }), false, "chỉ có at → thiếu dữ liệu coverage");
  eq(replay.docCoverageHopLe(null), false, "coverage null → không hợp lệ");
  eq(replay.docCoverageHopLe({}), false, "coverage thiếu at → không hợp lệ");
  eq(replay.docCoverageHopLe({ at: "abc" }), false, "coverage at không phải số → không hợp lệ");
}

/* ---------- Hàm nạp JOURNAL vào vm (giống tools/test-p0-kaizen.js) ---------- */
function makeStore() {
  const mem = new Map();
  return {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
  };
}
function loadJournal() {
  const ls = makeStore();
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: ls,
    btoa: (s) => Buffer.from(String(s), "utf8").toString("base64"),
    atob: (s) => Buffer.from(String(s), "base64").toString("utf8"),
  });
  vm.runInContext(read("assets/js/utils.js"), ctx, { filename: "utils.js" });
  vm.runInContext(read("assets/js/journal.js"), ctx, { filename: "journal.js" });
  vm.runInContext("globalThis.__P1__ = { JOURNAL };", ctx);
  return ctx.__P1__;
}

function kqMau(extra) {
  return Object.assign({
    verdict: "LONG", side: "long", coin: "BTC", score: 80, time: T,
    plan: { entry: 100, sl: 99, tp1: 102, rr1: 2 },
    killzone: { ten: "us" }, htf: { bias: "long" }, checklist: [{ id: "bias", dat: true }],
  }, extra || {});
}

console.log("[3] journal.g_Nhan / ghiNhanGiay — copy trường, null-safe");
{
  const cov = collector.tinhFlowCoverage(fixtureKho(), "BTC", T);

  {
    const { JOURNAL } = loadJournal();
    const rec = JOURNAL.ghiNhan(kqMau({ flowCoverage: cov }));
    ok(rec != null, "ghiNhan: tạo được bản ghi");
    deep(rec.flowCoverage, cov, "ghiNhan: flowCoverage copy nguyên vẹn");
  }
  {
    const { JOURNAL } = loadJournal();
    const rec = JOURNAL.ghiNhan(kqMau());
    ok(rec != null, "ghiNhan: tín hiệu không có coverage vẫn ghi");
    eq(rec.flowCoverage, null, "ghiNhan: thiếu trường → flowCoverage = null");
  }
  {
    const { JOURNAL } = loadJournal();
    const rec = JOURNAL.ghiNhan(kqMau({ flowCoverage: undefined }));
    ok(rec != null, "ghiNhan: flowCoverage undefined không crash");
    eq(rec.flowCoverage, null, "ghiNhan: undefined → null");
  }
  {
    const { JOURNAL } = loadJournal();
    const rec = JOURNAL.ghiNhanGiay(kqMau({ flowCoverage: cov, verdict: "WAIT_CONFIRM" }), "2026-12-10");
    ok(rec != null, "ghiNhanGiay: tạo được tín hiệu giấy");
    eq(rec.loai, "giay", "ghiNhanGiay: loai = giay");
    deep(rec.flowCoverage, cov, "ghiNhanGiay: flowCoverage lấy từ lúc setup");
  }
  {
    const { JOURNAL } = loadJournal();
    const rec = JOURNAL.ghiNhanGiay(kqMau({ verdict: "WAIT_CONFIRM" }), "2026-12-10");
    ok(rec != null, "ghiNhanGiay: không có coverage vẫn ghi");
    eq(rec.flowCoverage, null, "ghiNhanGiay: thiếu trường → null");
  }
  {
    const { JOURNAL } = loadJournal();
    const rec = JOURNAL.ghiNhanGiay(kqMau({ verdict: "WAIT_CONFIRM", flowCoverage: undefined }), "2026-12-11");
    ok(rec != null, "ghiNhanGiay: undefined không crash");
    eq(rec.flowCoverage, null, "ghiNhanGiay: undefined → null");
  }
}

console.log("[4] Eval: coverage đã ghi → nullReason + điểm đúng, không đọc file");
{
  const kho = fixtureKho();
  const sig = (coin, tsVao) => ({ coin, side: "long", tsVao: tsVao || T });
  const cham = (cov, coin, tsVao) => policy.evaluateFlowSensor(sig(coin, tsVao), replay.flowCtxFromCoverage(cov, coin));

  const btcCov = collector.tinhFlowCoverage(kho, "BTC", T);
  const btc = cham(btcCov, "BTC");
  eq(btc.nullReason, null, "BTC có dữ liệu → nullReason = null");
  const diemMongDoi = policy.round(50 + replay.coverageToFlowScore(btcCov).score / 2, 2);
  eq(btc.score, diemMongDoi, "BTC điểm flow = 50 + score/2 đúng công thức");
  eq(btc.raw.nWhales, 3, "BTC: raw.nWhales = 3");
  eq(btc.raw.nLiqs, 2, "BTC: raw.nLiqs = 2");

  const shortSig = { coin: "BTC", side: "short", tsVao: T };
  const btcShort = policy.evaluateFlowSensor(shortSig, replay.flowCtxFromCoverage(btcCov, "BTC"));
  eq(btcShort.score, policy.round(50 - replay.coverageToFlowScore(btcCov).score / 2, 2),
    "SHORT: điểm flow = 50 - score/2");

  const rongCov = collector.tinhFlowCoverage({ last: {}, whales: [], liqs: [] }, "BTC", T);
  eq(cham(rongCov, "BTC").nullReason, policy.NULL_REASONS.FEED_DEAD, "coverage feedDead → feed_dead");

  const cuKho = fixtureKho();
  cuKho.whales = [{ id: "c1", san: "okx", coin: "BTC", usd: 1000, side: "BUY", ts: T - 50 * 60e3 }];
  cuKho.liqs = [];
  const staleCov = collector.tinhFlowCoverage(cuKho, "BTC", T);
  eq(staleCov.stale, true, "fixture stale: stale = true");
  eq(cham(staleCov, "BTC").nullReason, policy.NULL_REASONS.STALE_SOURCE, "coverage stale → stale_source");

  const solCov = collector.tinhFlowCoverage(kho, "SOL", T);
  eq(cham(solCov, "SOL").nullReason, policy.NULL_REASONS.COIN_UNTRACKED, "coin không có trong kho → coin_untracked");

  const xrpCov = collector.tinhFlowCoverage(kho, "XRP", T);
  eq(cham(xrpCov, "XRP").nullReason, policy.NULL_REASONS.NO_EVENT_30M_GT_100K,
    "coin có theo dõi nhưng 0 sự kiện trong 30' → no_event_30m_gt_100k");
}

/* ---------- 5. RunReplay end-to-end trên dataDir tạm ---------- */
function mkDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t26-p1-"));
  // JSONL: dòng last + sự kiện (đúng định dạng kho live)
  const lines = [
    JSON.stringify({ t: "last", last: { okx: T - P5 } }),
    JSON.stringify({ t: "w", id: "w1", san: "okx", coin: "BTC", price: 60000, qty: 2, usd: 120000, side: "BUY", ts: T - P5 }),
    JSON.stringify({ t: "w", id: "w2", san: "okx", coin: "BTC", price: 60000, qty: 0.5, usd: 30000, side: "SELL", ts: T - 12 * 60e3 }),
    JSON.stringify({ t: "l", id: "l1", san: "okx", coin: "BTC", price: 60000, qty: 0.5, usd: 30000, huong: "LONG", ts: T - 8 * 60e3 }),
  ];
  fs.writeFileSync(path.join(dir, ".flow-247-store.json"), lines.join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "economic_calendar_data.json"), JSON.stringify({ generatedAt: "2026-12-10T00:00:00Z", sheets: {} }));
  return dir;
}

function ghiJournal(dir, arr) {
  fs.writeFileSync(path.join(dir, ".journal-247-store.json"), JSON.stringify({ trade2026_signal_journal: JSON.stringify(arr) }));
}

function recMau(i, coin, side, tsVao, extra) {
  return Object.assign({
    id: `T${i}`, coin, side, loai: "that", tsVao,
    giaVao: 100, sl: side === "long" ? 99 : 101, tp: side === "long" ? 102 : 98, rr: 2,
    diem: 80, phase: "demo", phien: "us", nguon: "tram",
    ketQua: { r: 1.1, netR: 1.0, ketQua: "thang" },
    trangThai: "thang", daDanhGiaDen: tsVao + 60 * 60e3,
  }, extra || {});
}

async function runReplayFixture() {
  const covBTC = collector.tinhFlowCoverage(fixtureKho(), "BTC", T);
  const covDead = collector.tinhFlowCoverage({ last: {}, whales: [], liqs: [] }, "ETH", T + 60e3);
  const covLac = collector.tinhFlowCoverage(fixtureKho(), "SOL", T + 120e3);

  // 5 tín hiệu dùng file (thiếu coverage, thiếu trường hoặc sai thời điểm), rồi 3 có coverage.
  const goc = [
    recMau(1, "BTC", "long", T - 9 * 60 * 60e3, { flowCoverage: covBTC }),
    recMau(2, "DOGE", "long", T - 8 * 60 * 60e3),
    recMau(3, "BTC", "short", T - 7 * 60 * 60e3, { flowCoverage: { at: T - 7 * 60 * 60e3 } }),
    recMau(4, "XRP", "short", T - 6 * 60 * 60e3),
    recMau(5, "ADA", "long", T - 5 * 60 * 60e3),
    recMau(6, "BTC", "long", covBTC.at, { flowCoverage: covBTC }),
    recMau(7, "ETH", "long", covDead.at, { flowCoverage: covDead }),
    recMau(8, "SOL", "short", covLac.at, { flowCoverage: covLac }),
  ];
  const khongCov = goc.map((r) => { const c = Object.assign({}, r); delete c.flowCoverage; return c; });

  const dirA = mkDataDir();
  const dirB = mkDataDir();
  ghiJournal(dirA, goc);
  ghiJournal(dirB, khongCov);

  const A = await replay.runReplay({ dataDir: dirA, freeze: "none" });
  const B = await replay.runReplay({ dataDir: dirB, freeze: "none" });
  fs.rmSync(dirA, { recursive: true, force: true });
  fs.rmSync(dirB, { recursive: true, force: true });
  return { A, B, goc, covBTC, covDead, covLac };
}

(async () => {
  console.log("[5] RunReplay end-to-end: stored vs legacy (legacy không đổi kết quả)");
  {
    const { A, B, goc, covBTC, covDead, covLac } = await runReplayFixture();
    eq(A.decisionsV1.length, goc.length, "A: chấm đủ 8 tín hiệu");
    eq(B.decisionsV1.length, goc.length, "B: chấm đủ 8 tín hiệu");

    const byTs = (res) => new Map(res.decisionsV1.map((d) => [d.ts, d]));
    const dA = byTs(A), dB = byTs(B);

    // Tín hiệu 1..5: thiếu coverage hợp lệ → nhãn legacy_imputed; kết quả y hệt khi
    // bỏ hẳn trường (đường file-based không đổi).
    for (const r of goc.slice(0, 5)) {
      const a = dA.get(r.tsVao), b = dB.get(r.tsVao);
      eq(a.flowCoverageSource, "legacy_imputed", `${r.coin}/${r.side}: nhãn legacy_imputed`);
      deep(a, b, `${r.coin}/${r.side} @${r.tsVao}: legacy A == B (bỏ trường không đổi gì)`);
    }

    // Coverage feedDead → feed_dead, KHÔNG bị đổi thành legacy_imputed
    const eth = A.decisionsV1.find((d) => d.coin === "ETH");
    eq(eth.flowCoverageSource, "stored", "ETH (có coverage): nhãn stored");
    eq(eth.nullReasons.flow, policy.NULL_REASONS.FEED_DEAD, "ETH coverage feedDead → nullReason flow_dead (giữ nguyên, không legacy)");

    // Coverage coin lạ → coin_untracked
    const sol = A.decisionsV1.find((d) => d.coin === "SOL");
    eq(sol.flowCoverageSource, "stored", "SOL (có coverage): nhãn stored");
    eq(sol.nullReasons.flow, policy.NULL_REASONS.COIN_UNTRACKED, "SOL coverage untracked → coin_untracked");

    // Coverage có dữ liệu → flow present, đúng số của coverage (không phải file)
    const btcCovD = A.decisionsV1.filter((d) => d.coin === "BTC").find((d) => d.flowCoverageSource === "stored");
    ok(btcCovD != null, "BTC: có quyết định dùng coverage");
    eq(btcCovD.scores.flow != null, true, "BTC coverage: flow có mặt (score != null)");
    eq(btcCovD.scores.flow, policy.round(50 + replay.coverageToFlowScore(covBTC).score / 2, 2),
      "BTC coverage: điểm flow = 50 + score/2 từ số đã ghi");
    eq(btcCovD.flowRaw.nWhales, 3, "BTC coverage: flowRaw.nWhales = 3 (từ coverage)");
    eq(btcCovD.nullReasons.flow, undefined, "BTC coverage: không có nullReason cho flow");

    // B (không coverage ở mọi tín hiệu): tín hiệu BTC đó phải đi đường file, nhãn legacy
    const btcLegacyB = B.decisionsV1.filter((d) => d.coin === "BTC").find((d) => d.flowCoverageSource === "legacy_imputed");
    ok(btcLegacyB != null, "B: BTC dùng đường file → legacy_imputed");

    // Tổng hợp: mọi nullReason flow của tín hiệu cũ đều bị gom vào legacy_imputed
    const legacyNulls = A.decisionsV1.filter((d) => d.flowCoverageSource === "legacy_imputed" && d.nullReasons.flow);
    ok(legacyNulls.length > 0, "A: có tín hiệu cũ thiếu flow (có nullReason để đếm)");
    ok(legacyNulls.every((d) => d.nullReasons.flow === "legacy_imputed"), "A: nullReason flow của tín hiệu cũ = legacy_imputed");
    eq(A.summary.fullSampleV1Stats.nullReasonCounts.flow.legacy_imputed, legacyNulls.length,
      "A: nullReasonCounts.flow.legacy_imputed đếm đúng số tín hiệu cũ thiếu flow");
    eq(A.summary.fullSampleV1Stats.nullReasonCounts.flow.feed_dead, 1,
      "A: feed_dead vẫn được đếm riêng cho tín hiệu có coverage");
    eq(A.summary.fullSampleV1Stats.nullReasonCounts.flow.coin_untracked, 1,
      "A: coin_untracked vẫn được đếm riêng cho tín hiệu có coverage");
  }

  console.log("[6] Supabase: mapSignal -> rowToRecord round-trip flowCoverage");
  {
    const cov = collector.tinhFlowCoverage(fixtureKho(), "BTC", T);
    const rec = recMau(1, "BTC", "long", T, { flowCoverage: cov, ketQua: null });
    const row = writer.mapSignal(rec);
    ok(row != null, "mapSignal: map được bản ghi");
    deep(row.flow_coverage, cov, "mapSignal: flow_coverage là object JSONB");
    deep(station.rowToRecord({ ...row, flow_coverage: JSON.stringify(cov) }).flowCoverage, cov,
      "rowToRecord: vẫn đọc được coverage đã lưu dạng chuỗi");
    eq(row.flow_coverage !== null, true, "mapSignal: flow_coverage có giá trị");

    const back = station.rowToRecord(row, {});
    deep(back.flowCoverage, cov, "rowToRecord: flowCoverage khôi phục nguyên vẹn");

    const recKhong = recMau(2, "ETH", "short", T, { ketQua: null });
    const rowKhong = writer.mapSignal(recKhong);
    eq(rowKhong.flow_coverage, null, "mapSignal: thiếu flowCoverage → null");
    eq(station.rowToRecord(rowKhong, {}).flowCoverage, null, "rowToRecord: null → null (tín hiệu cũ)");
    const rowCu = Object.assign({}, rowKhong);
    delete rowCu.flow_coverage;
    const cu = station.rowToRecord(rowCu);
    ok(cu != null, "rowToRecord: dòng cũ (chưa có cột) vẫn map được");
    eq(cu.flowCoverage, null, "rowToRecord: thiếu cột flow_coverage → null, không crash");
    eq(station.rowToRecord({}), null, "rowToRecord: dòng hỏng (không có ts_vao) → null");
  }

  console.log(`\nKết quả P1 flowCoverage: ${pass} pass, ${fail} fail`);
  if (fail > 0) {
    console.error("Các mục FAIL:", failures);
    process.exit(1);
  }
})().catch((e) => {
  console.error("TEST FAILED:", e && e.stack ? e.stack : e);
  process.exit(1);
});
