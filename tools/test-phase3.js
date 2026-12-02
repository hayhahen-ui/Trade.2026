/* ============================================================
 * Trade.2026 — Test Phase 3 (nhóm bug đúng đắn: B-06/B-15/B-08)
 * Chạy: node tools/test-phase3.js
 * Script Node thuần, bộ đếm ok() riêng (repo KHÔNG dùng node:test).
 * [B-06] engine: đầu vào cấu trúc chỉ dùng nến ĐÃ ĐÓNG (bỏ nến forming).
 * [B-15] engine: rr1 tính từ giá ĐÃ làm tròn (lamTron), như journal.
 * [B-08] watcher: alert mang cờ forming (true = từ nến forming).
 * Báo cáo A của Phase 3 (base 3c93b7b). Báo cáo B bổ sung B-14/INV-11/
 * B-10/B-11/B-12 + B-13 vào file này.
 * ============================================================ */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const ROOT = path.join(__dirname, "..");
const TD = path.join(__dirname, "testdata");
const watcher = require(ROOT + "/exception/watcher.js");
const CFG0 = JSON.parse(fs.readFileSync(path.join(ROOT, "exception/config.json"), "utf8"));
const COINS = CFG0.coins;
const cfgOn = { ...CFG0, EXCEPTION_ENABLED: true };

let pass = 0, fail = 0;
function ok(cond, ten, chiTiet) {
  if (cond) { pass++; console.log("  ✓ " + ten); }
  else { fail++; console.log("  ✗ " + ten + (chiTiet ? " — " + chiTiet : "")); }
}

const KHO_TMP = path.join(os.tmpdir(), "phase3-kho-" + process.pid + ".json");
fs.writeFileSync(KHO_TMP, JSON.stringify({ whales: [], liqs: [] }));

/* ---- vm loader (copy từ tools/test-liq-feed.js) ---- */
function loadKlines(tf) {
  const raw = JSON.parse(fs.readFileSync(path.join(TD, "btc-2026-11-20-klines-" + tf + ".json"), "utf8"));
  return raw.map((k) => ({ openTime: +k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], closeTime: +k[6] }));
}
const KL = { "4h": loadKlines("4h"), "1h": loadKlines("1h"), "15m": loadKlines("15m") };

function makeCtx({ khoPath }) {
  const RealDate = Date;
  const lsMem = {};
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Math, JSON, Promise, Map, Set, RegExp, Object, Array,
    Number, String, Boolean, Error, TypeError, SyntaxError,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    fetch: (...a) => fetch(...a),
    AbortController,
    Date: RealDate,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    document: { dispatchEvent() {}, addEventListener() {} },
    window: {},
    navigator: { userAgent: "test-phase3" },
    localStorage: {
      getItem: (k) => (k in lsMem ? lsMem[k] : null),
      setItem: (k, v) => { lsMem[k] = String(v); },
      removeItem: (k) => { delete lsMem[k]; },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.__docKhoFlow = () => JSON.parse(fs.readFileSync(khoPath, "utf8"));
  const ctx = vm.createContext(sandbox);
  const load = (rel) => vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  const get = (name) => vm.runInContext(name, ctx);
  const run = (code) => vm.runInContext(code, ctx);
  return { sandbox, ctx, load, get, run };
}

/* ctx kiểu "trình duyệt thật": window chính là global (sandbox) — cần cho
 * flowdb.js/datahub.js (IIFE gán global.FlowDB/global.DataHub qua window). */
function makeCtxWin(opts) {
  const c = makeCtx(opts);
  c.sandbox.window = c.sandbox;
  return c;
}

function loadEngine(c, stubKlines) {
  ["assets/js/config.js", "assets/js/utils.js", "assets/js/ta.js", "assets/js/smc.js",
   "assets/js/exchanges.js", "assets/js/derivatives.js", "assets/js/journal.js",
   "assets/js/neural.js", "assets/js/engine.js", "assets/js/liq-feed.js"].forEach(c.load);
  try {
    const NN = c.get("NN");
    const wPath = path.join(ROOT, "assets/nn-weights.json");
    if (fs.existsSync(wPath)) NN.napTrongSo(JSON.parse(fs.readFileSync(wPath, "utf8")));
  } catch (e) {}
  // Không mạng trong test: phanTichPhaiSinh fetch funding/OI sẽ reject ngay
  // (được engine try/catch); rr1/ema/rsi/atr không phụ thuộc phaiSinh.
  c.sandbox.fetch = () => Promise.reject(new Error("no-net (test-phase3)"));
  c.sandbox.__stubFetchKlines = stubKlines;
  c.run("fetchKlines = __stubFetchKlines;");
  c.run("JOURNAL.ghiNhan = function(){};");
}

function loadFlowdb(c) {
  ["assets/js/config.js", "assets/js/utils.js", "assets/js/flowdb.js"].forEach(c.load);
  c.run("FlowDB._useBackend(FlowDB._memBackend());");
}

function loadDataHub(c, stubFetch) {
  c.sandbox.fetch = stubFetch;
  c.run("var LIQ_CONTRARIAN = true;");
  c.load("assets/js/datahub.config.js");
  c.run("window.DH_CONFIG = DH_CONFIG;");
  c.load("assets/js/datahub.js");
}

/* ---------------- [B-06] engine bỏ nến forming ---------------- */
async function testB06() {
  console.log("[B-06] engine — đầu vào cấu trúc bỏ nến forming");
  const NOW = Date.now();
  const N = 210;
  const BAR_MS = { "4h": 4 * 3600e3, "1h": 3600e3, "15m": 15 * 60e3 };
  function lamNen(barMs) {
    const arr = [];
    for (let i = 0; i < N; i++) {
      const close = 100 + ((i % 7) - 3) * 0.1;
      arr.push({ openTime: NOW - (N - i) * barMs, open: close, high: close + 0.3, low: close - 0.3, close, volume: 10, closeTime: NOW - (N - i - 1) * barMs });
    }
    return arr;
  }
  function boNen(doiCuoi) {
    const s = {};
    for (const tf of ["4h", "1h", "15m"]) {
      s[tf] = lamNen(BAR_MS[tf]);
      if (doiCuoi) {
        const last = s[tf][N - 1];
        last.close = +(last.close * 1.05).toFixed(4);
        last.high = +(last.close + 0.3).toFixed(4);
        last.low = +(last.close - 0.3).toFixed(4);
      }
    }
    return s;
  }
  const A = boNen(false); // nến cuối đã đóng, giá phẳng (răng cưa ±0,3)
  const B = boNen(true);  // nến cuối = nến forming, close nhảy +5%
  // Fixture tự kiểm: 2 bộ chỉ khác nhau ở nến cuối cùng.
  let chiKhacCuoi = true;
  for (const tf of ["4h", "1h", "15m"]) {
    for (let i = 0; i < N - 1; i++) if (A[tf][i].close !== B[tf][i].close) chiKhacCuoi = false;
    if (A[tf][N - 1].close === B[tf][N - 1].close) chiKhacCuoi = false;
  }
  ok(chiKhacCuoi, "fixture: 2 bộ nến chỉ khác nhau ở nến cuối (+5%)");
  const c = makeCtx({ khoPath: KHO_TMP });
  loadEngine(c, async (coin, interval, limit = 260) => A[interval].slice(-limit));
  let coNenDaDong = false;
  try { coNenDaDong = typeof c.get("nenDaDong") === "function"; } catch (e) {}
  ok(coNenDaDong, "guard: nenDaDong tồn tại (fix B-06 đã áp)");
  const kqA = await c.get("phanTichCoin")("BTC");
  c.sandbox.__stubFetchKlines = async (coin, interval, limit = 260) => B[interval].slice(-limit);
  c.run("fetchKlines = __stubFetchKlines;");
  const kqB = await c.get("phanTichCoin")("BTC");
  ok(kqA && kqB, "phanTichCoin chạy được cả 2 bộ nến");
  if (!kqA || !kqB) return;
  ok(kqA.htf.ema200 === kqB.htf.ema200, "ema200_4h không đổi khi nến forming nhảy +5%", "A=" + kqA.htf.ema200 + " B=" + kqB.htf.ema200);
  ok(kqA.htf.ema50 === kqB.htf.ema50, "ema50_4h không đổi khi nến forming nhảy +5%", "A=" + kqA.htf.ema50 + " B=" + kqB.htf.ema50);
  ok(JSON.stringify(kqA.ltf.rsi) === JSON.stringify(kqB.ltf.rsi), "rsi15 không đổi khi nến forming nhảy +5%", JSON.stringify(kqA.ltf.rsi) + " vs " + JSON.stringify(kqB.ltf.rsi));
  ok(kqA.ltf.atr === kqB.ltf.atr, "atr15 không đổi khi nến forming nhảy +5%", "A=" + kqA.ltf.atr + " B=" + kqB.ltf.atr);
  ok(JSON.stringify(kqA.cauTruc) === JSON.stringify(kqB.cauTruc), "cauTruc 3 khung không đổi khi nến forming nhảy +5%");
  ok(JSON.stringify(kqA.ltf.choch) === JSON.stringify(kqB.ltf.choch), "choch không đổi khi nến forming nhảy +5%");
}

/* ---------------- [B-15] rr1 từ giá đã làm tròn ---------------- */
async function testB15() {
  console.log("[B-15] engine — rr1 tính từ giá đã làm tròn");
  const TY_LE = 1e-11; // BTC ~97.000 -> ~9,7e-7 (cỡ giá PEPE): lamTron 8dp mới lệch RR
  let cpMs = 0;
  const c = makeCtx({ khoPath: KHO_TMP });
  loadEngine(c, async (coin, interval, limit = 260) =>
    KL[interval].filter((k) => k.openTime <= cpMs).slice(-limit)
      .map((k) => ({ ...k, open: k.open * TY_LE, high: k.high * TY_LE, low: k.low * TY_LE, close: k.close * TY_LE })));
  const lamTron = c.get("lamTron");
  ok(typeof lamTron === "function", "guard: lamTron nạp được");
  // Công thức journal: rr1 từ giá ĐÃ làm tròn (guard riskR=0 -> rr1=0, như engine).
  function rr1LamTron(plan) {
    const eR = lamTron(plan.entry), sR = lamTron(plan.sl), tR = lamTron(plan.tp1);
    const riskR = Math.abs(eR - sR);
    return riskR > 0 ? +(Math.abs(tR - eR) / riskR).toFixed(2) : 0;
  }
  const plans = [];
  let loiDau = null;
  for (const bar of KL["15m"]) {
    cpMs = bar.openTime;
    let kq = null;
    try { kq = await c.get("phanTichCoin")("BTC"); }
    catch (e) { if (!loiDau) loiDau = String((e && e.message) || e); continue; }
    // Bỏ qua plan suy biến (rr1=0: entry/sl làm tròn trùng nhau, rrOk=false theo thiết kế B-15) — chỉ kiểm rr1 trên plan không suy biến.
    if (kq && kq.plan && kq.plan.rr1 > 0) { plans.push(kq.plan); if (plans.length >= 2) break; }
  }
  ok(plans.length >= 2, "scan fixture 20/11 (scale ×1e-11): tìm được ≥2 checkpoint có plan", "tìm được " + plans.length + (loiDau ? ", lỗi đầu: " + loiDau : ""));
  if (plans.length >= 1) {
    ok(plans[0].rr1 === rr1LamTron(plans[0]), "plan 1: rr1 == công thức từ giá đã làm tròn", "rr1=" + plans[0].rr1 + " lamTron=" + rr1LamTron(plans[0]));
    ok(Number.isFinite(plans[0].rr1) && plans[0].entry !== plans[0].sl, "plan 1: rr1 hữu hạn, entry ≠ sl", "rr1=" + plans[0].rr1);
  }
  if (plans.length >= 2) {
    ok(plans[1].rr1 === rr1LamTron(plans[1]), "plan 2: rr1 == công thức từ giá đã làm tròn", "rr1=" + plans[1].rr1 + " lamTron=" + rr1LamTron(plans[1]));
  }
}

/* ---------------- [B-08] cờ forming trên alert ---------------- */
function testB08() {
  console.log("[B-08] watcher — alert mang cờ forming");
  const T = 1795800000;
  const mkSyn = (mult) => {
    const s = {};
    for (const c of COINS) {
      s[c] = Array.from({ length: 21 }, (_, i) => ({
        ts: T - (20 - i) * 900, open: 100, close: i === 20 ? 100 * mult : 100, high: 101, low: 99, vol: i === 20 ? 40 : 10,
      }));
    }
    return s;
  };
  const mk1m = (close) => {
    const s = {};
    for (const c of COINS) {
      s[c] = Array.from({ length: 21 }, (_, i) => ({
        ts: 1795700000 + i * 60, open: 100, close: i === 20 ? close : 100,
        high: Math.max(100, close), low: Math.min(100, close), vol: i === 20 ? 40 : 10,
      }));
    }
    return s;
  };
  const FA = 1795791600;
  const mkForm15 = (bClose, bVol) => {
    const s = {};
    for (const c of COINS) {
      const arr = Array.from({ length: 21 }, (_, i) => ({
        ts: FA - (20 - i) * 900, open: 100, close: 100, high: 100, low: 100, vol: 10,
      }));
      arr[20] = { ts: FA - 900, open: 100, close: 98.05, high: 100, low: 98, vol: 135 };
      arr.push({ ts: FA, open: 98.05, close: bClose, high: 98.05, low: Math.min(98.05, bClose), vol: bVol });
      s[c] = arr;
    }
    return s;
  };
  const s1 = watcher.processTick(watcher.freshState(T * 1000), mkSyn(0.985), undefined, cfgOn, { nowMs: T * 1000 + 1000, cal: null });
  ok(s1.alerts.length === 1 && s1.alerts[0].forming === true, "15m forming −1,5%: 1 alert, forming=true", JSON.stringify(s1.alerts.map((a) => a.forming)));
  const tf = watcher.processTick(watcher.freshState(0), {}, mk1m(100.7), cfgOn, { nowMs: (1795700000 + 20 * 60) * 1000 + 1000, cal: null });
  ok(tf.alerts.length === 1 && tf.alerts[0].forming === true, "1m forming +0,7%: 1 alert 1m-fast, forming=true", JSON.stringify(tf.alerts.map((a) => a.forming)));
  const f1 = watcher.processTick(watcher.freshState((FA + 240) * 1000), mkForm15(97.9, 20), undefined, cfgOn, { nowMs: (FA + 240) * 1000, cal: null });
  ok(f1.alerts.length === 1 && f1.alerts[0].forming === false, "15m nến A đã đóng −1,95%: 1 alert, forming=false", JSON.stringify(f1.alerts.map((a) => a.forming)));
  ok(s1.alerts[0] && tf.alerts[0] && f1.alerts[0] && typeof s1.alerts[0].forming === "boolean" && typeof tf.alerts[0].forming === "boolean" && typeof f1.alerts[0].forming === "boolean", "forming là boolean trên cả 3 alert");
  ok(f1.state.lastBarTs["15m"] === FA - 900, "watermark không đổi: lastBarTs dừng ở A (không tiến qua nến B)", String(f1.state.lastBarTs["15m"]));
}

/* ---------------- [B-14/INV-11] journal: tbGioDenTP/SL + bucket het_han ---------------- */
async function testB14Inv11() {
  console.log("[B-14/INV-11] journal — tbGioDenTP/SL chỉ tính chạm TP/SL thật; het_han thiếu r tính thua");
  const c = makeCtx({ khoPath: KHO_TMP });
  loadEngine(c, async () => []);
  const thongKeJournal = c.get("thongKeJournal");
  // INV-11: het_han thiếu r (D) phải rơi vào thua, không "rơi khỏi" cả 2 bucket.
  const dsInv = [
    { coin: "BTC", side: "long", trangThai: "thang", diem: 70, phien: "Phiên Á", ketQua: { r: 2 } },
    { coin: "BTC", side: "short", trangThai: "thua", diem: 70, phien: "Phiên Á", ketQua: { r: -1 } },
    { coin: "ETH", side: "long", trangThai: "het_han", diem: 70, phien: "Phiên Á", ketQua: { r: 1.5 } },
    { coin: "ETH", side: "short", trangThai: "het_han", diem: 70, phien: "Phiên Á" },
    { coin: "SOL", side: "long", trangThai: "het_han", diem: 70, phien: "Phiên Á", ketQua: { r: -0.5 } },
    { coin: "SOL", side: "short", trangThai: "dang_theo_doi", diem: 70, phien: "Phiên Á" },
  ];
  const stInv = thongKeJournal(dsInv);
  ok(stInv.xong === 5, "INV-11: xong=5 (dang_theo_doi không tính)", "xong=" + stInv.xong);
  ok(stInv.thang === 2, "INV-11: thang=2 (thang R>0 + het_han R>0)", "thang=" + stInv.thang);
  ok(stInv.thua === 3, "INV-11: thua=3 (thua R<0 + het_han R<0 + het_han thiếu r)", "thua=" + stInv.thua);
  ok(stInv.thang + stInv.thua === stInv.xong, "INV-11: thang+thua === xong (mọi bản ghi ngã ngũ đều có bucket)", stInv.thang + "+" + stInv.thua + " vs " + stInv.xong);
  // B-14: het_han mang gioDenKQ = chân trời cố định 0,25h, không phải giờ chạm TP/SL.
  const ds14 = [
    { coin: "BTC", side: "long", trangThai: "thang", diem: 70, phien: "Phiên Á", ketQua: { r: 2, gioDenKQ: 6 } },
    { coin: "BTC", side: "long", trangThai: "thang", diem: 70, phien: "Phiên Á", ketQua: { r: 3, gioDenKQ: 8 } },
    { coin: "ETH", side: "long", trangThai: "het_han", diem: 70, phien: "Phiên Á", ketQua: { r: 1.5, gioDenKQ: 0.25 } },
    { coin: "ETH", side: "short", trangThai: "thua", diem: 70, phien: "Phiên Á", ketQua: { r: -1, gioDenKQ: 3 } },
    { coin: "SOL", side: "short", trangThai: "het_han", diem: 70, phien: "Phiên Á", ketQua: { r: -0.5, gioDenKQ: 0.25 } },
  ];
  const st14 = thongKeJournal(ds14);
  ok(st14.tbGioDenTP === 7, "B-14: tbGioDenTP=7 (chỉ 2 lần chạm TP thật 6h+8h; cũ: 4.8 vì lẫn het_han 0,25h)", "tbGioDenTP=" + st14.tbGioDenTP);
  ok(st14.tbGioDenSL === 3, "B-14: tbGioDenSL=3 (chỉ 1 lần chạm SL thật 3h; cũ: 1.6 vì lẫn het_han 0,25h)", "tbGioDenSL=" + st14.tbGioDenSL);
}

/* ---------------- [B-10] flowdb: mergeTram gom bucket như live ---------------- */
async function testB10() {
  console.log("[B-10] flowdb — mergeTram cập nhật bucket như live");
  const c = makeCtxWin({ khoPath: KHO_TMP });
  loadFlowdb(c);
  const FlowDB = c.get("FlowDB");
  const T = Date.now() - 2 * 60000; // 2 phút trước (bucket phút đã qua)
  // Live: trackWhale gom bucket.
  FlowDB.trackWhale({ id: "bn-BTC-1", coin: "BTC", side: "BUY", usd: 100, price: 50000, qty: 0.002, ts: T });
  // Trạm: mergeTram phải gom bucket cho whale đã merge (B-10); liq không gom.
  const m = await FlowDB.mergeTram({
    whales: [{ id: "bn-BTC-2", coin: "BTC", side: "BUY", usd: 200, price: 50000, qty: 0.004, ts: T }],
    liqs: [{ id: "bnl-BTC-1", coin: "BTC", huong: "LONG", usd: 500, price: 50000, qty: 0.01, ts: T }],
  });
  ok(m.whales === 1 && m.liqs === 1, "mergeTram nhận 1 whale + 1 liq", JSON.stringify(m));
  const bk = [];
  FlowDB._bk.forEach((b) => { if (b.coin === "BTC") bk.push(b); });
  ok(bk.length === 1, "bucket BTC có đúng 1 phút (live + merge cùng phút)", "buckets=" + bk.length);
  ok(bk[0] && bk[0].buy === 300 && bk[0].sell === 0 && bk[0].n === 2, "bucket BTC: buy=300 (100 live + 200 merge), sell=0, n=2", JSON.stringify(bk[0]));
  // Merge lại cùng dữ liệu: dedup chặn, bucket KHÔNG tăng gấp đôi.
  const m2 = await FlowDB.mergeTram({
    whales: [{ id: "bn-BTC-2", coin: "BTC", side: "BUY", usd: 200, price: 50000, qty: 0.004, ts: T }],
    liqs: [{ id: "bnl-BTC-1", coin: "BTC", huong: "LONG", usd: 500, price: 50000, qty: 0.01, ts: T }],
  });
  ok(m2.whales === 0 && m2.liqs === 0, "merge lại: dedup chặn (0 whale + 0 liq)", JSON.stringify(m2));
  const bk2 = [];
  FlowDB._bk.forEach((b) => { if (b.coin === "BTC") bk2.push(b); });
  ok(bk2.length === 1 && bk2[0].buy === 300 && bk2[0].n === 2, "merge lại: bucket không tăng gấp đôi", JSON.stringify(bk2[0]));
}

/* ---------------- [B-11] flowdb: recentWhales/recentLiqs lọc coin trước limit ---------------- */
async function testB11() {
  console.log("[B-11] flowdb — recentWhales/recentLiqs lọc coin trước rồi mới lấy limit");
  const c = makeCtxWin({ khoPath: KHO_TMP });
  loadFlowdb(c);
  const FlowDB = c.get("FlowDB");
  const T0 = Date.now();
  // Gieo 150 whale: 50 BTC cũ hơn + 100 ETH mới hơn (BTC ngoài top 100 toàn cục).
  const jobs = [];
  for (let i = 0; i < 50; i++) jobs.push(FlowDB._be.put("whales", { id: "bn-BTC-" + (1000 + i), coin: "BTC", side: "BUY", usd: 10, ts: T0 - 100000 + i }));
  for (let i = 0; i < 100; i++) jobs.push(FlowDB._be.put("whales", { id: "bn-ETH-" + (2000 + i), coin: "ETH", side: "BUY", usd: 10, ts: T0 - 50000 + i }));
  await Promise.all(jobs);
  const wBtc = await FlowDB.recentWhales({ coin: "btc", limit: 10 });
  ok(wBtc.length === 10, "recentWhales({coin:'btc', limit:10}) trả đủ 10 BTC dù BTC ngoài top 100 toàn cục (cũ: [])", "length=" + wBtc.length);
  ok(wBtc.every((x) => x.coin === "BTC"), "10 hàng đều là BTC");
  ok(wBtc[0].ts > wBtc[9].ts, "vẫn desc theo ts (mới nhất trước)", "ts0=" + wBtc[0].ts + " ts9=" + wBtc[9].ts);
  const wAll = await FlowDB.recentWhales({ limit: 10 });
  ok(wAll.length === 10 && wAll[0].coin === "ETH", "không coin: giữ nguyên đường cũ (10 mới nhất toàn cục)", "length=" + wAll.length + " coin0=" + (wAll[0] && wAll[0].coin));
  // recentLiqs tương tự (gieo 150 liq: 50 BTC cũ + 100 SOL mới).
  const jobsL = [];
  for (let i = 0; i < 50; i++) jobsL.push(FlowDB._be.put("liqs", { id: "bnl-BTC-" + (3000 + i), coin: "BTC", huong: "LONG", usd: 10, ts: T0 - 100000 + i }));
  for (let i = 0; i < 100; i++) jobsL.push(FlowDB._be.put("liqs", { id: "bnl-SOL-" + (4000 + i), coin: "SOL", huong: "SHORT", usd: 10, ts: T0 - 50000 + i }));
  await Promise.all(jobsL);
  const lBtc = await FlowDB.recentLiqs({ coin: "btc", limit: 10 });
  ok(lBtc.length === 10 && lBtc.every((x) => x.coin === "BTC"), "recentLiqs({coin:'btc', limit:10}) trả đủ 10 BTC", "length=" + lBtc.length);
}

/* ---------------- [B-12] datahub: derivs song song + in-flight guard ---------------- */
function sleep(ms) { return new Promise((res) => setTimeout(res, ms)); }
async function testB12() {
  console.log("[B-12] datahub — derivs song song 6 coin + guard chống double-push OI");
  const DELAY = 150; // ms mỗi fetch stub (đủ chậm để đo song song/bảo vệ)
  function taoStub() {
    let dangChay = 0, caoNhat = 0, demDerivs = 0;
    const fetchStub = async (url) => {
      const u = decodeURIComponent(String(url));
      const laDerivs = u.includes("premiumIndex") || u.includes("openInterest");
      if (!laDerivs) {
        // fng (Fear&Greed) — trả ngay, không tính vào đếm derivs.
        return { ok: true, status: 200, json: async () => ({ data: [{ value: "50", value_classification: "Neutral", timestamp: "1700000000" }] }) };
      }
      demDerivs++;
      dangChay++;
      if (dangChay > caoNhat) caoNhat = dangChay;
      await sleep(DELAY);
      dangChay--;
      if (u.includes("premiumIndex")) return { ok: true, status: 200, json: async () => ({ lastFundingRate: "0.0001", markPrice: "50000", nextFundingTime: 1700000000000 }) };
      return { ok: true, status: 200, json: async () => ({ openInterest: "123456", time: 1700000000000 }) };
    };
    return { fetchStub, lay: () => ({ demDerivs, caoNhat }) };
  }
  function loadDH(stub) {
    const c = makeCtxWin({ khoPath: KHO_TMP });
    loadDataHub(c, stub.fetchStub);
    const DataHub = c.get("DataHub");
    DataHub.config.sources = { macro: true }; // chỉ chạy adapter macro
    return DataHub;
  }
  // (P) Song song: 1 vòng derivs — 6 coin cùng lúc, xong trong ~2*DELAY.
  {
    const stub = taoStub();
    const DataHub = loadDH(stub);
    const t0 = Date.now();
    DataHub.start();
    let xong = false, elapsed = 0;
    for (let i = 0; i < 60; i++) {
      await sleep(50);
      const hist = DataHub.oiHist();
      if (Object.keys(hist).length === 6 && Object.values(hist).every((h) => h.length >= 1)) { xong = true; elapsed = Date.now() - t0; break; }
    }
    const s = stub.lay();
    DataHub.stop();
    ok(xong, "song song: 1 vòng derivs xong, 6 coin đều có OI snapshot", "coins=" + Object.keys(DataHub.oiHist()).length);
    ok(elapsed < 1000, "song song: 1 vòng xong trong <1000ms (nối tiếp cũ: ~1800ms)", "elapsed=" + elapsed + "ms");
    ok(s.caoNhat >= 3, "song song: đỉnh fetch đồng thời >= 3 (nối tiếp cũ: 1)", "caoNhat=" + s.caoNhat);
    ok(s.demDerivs === 12, "song song: đúng 12 fetch derivs (6 coin x funding+OI)", "dem=" + s.demDerivs);
  }
  // (G) Guard: start -> stop -> start ngay (vòng 1 còn chạy) — vòng 2 phải bị chặn.
  {
    const stub = taoStub();
    const DataHub = loadDH(stub);
    DataHub.start();
    DataHub.stop();
    DataHub.start();
    // Đợi số fetch ổn định (vòng 1 xong; vòng 2 bị chặn thì không tăng thêm).
    let truoc = -1, onDinh = 0;
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const dem = stub.lay().demDerivs;
      if (dem === truoc) { onDinh++; if (onDinh >= 3 && i >= 5) break; }
      else { onDinh = 0; truoc = dem; }
    }
    const s = stub.lay();
    const hist = DataHub.oiHist();
    const soMau = Object.values(hist).map((h) => h.length);
    DataHub.stop();
    ok(s.demDerivs === 12, "guard: 2 lần start chồng nhau chỉ fetch 12 lần (cũ: 24 — double-push)", "dem=" + s.demDerivs);
    ok(Object.keys(hist).length === 6 && soMau.every((n) => n === 1), "guard: mỗi coin đúng 1 mẫu OI (cũ: 2 mẫu/coin)", "mau=" + soMau.join(","));
  }
}

/* ---------------- run ---------------- */
(async () => {
  try {
    await testB06();
    await testB15();
    testB08();
    await testB14Inv11();
    await testB10();
    await testB11();
    await testB12();
  } catch (e) {
    fail++;
    console.log("  ✗ lỗi chạy test: " + ((e && e.stack) || e));
  }
  try { fs.rmSync(KHO_TMP, { force: true }); } catch { /* best-effort */ }
  console.log("\nKết quả: " + pass + " pass, " + fail + " fail");
  process.exit(fail ? 1 : 0);
})();
