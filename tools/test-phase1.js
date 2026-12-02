"use strict";
/* Phase 1 regression tests — B-01/B-03/B-04/B-05/B-07/B-09.
 * Plain Node script with its own ok() counter (same pattern as
 * tools/test-p0-kaizen.js — repo has no node:test / jest / vitest).
 * Run: node tools/test-phase1.js  (exit 0 = all pass, 1 = any fail)
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

let pass = 0, fail = 0;
function ok(cond, ten) {
  if (cond) { pass++; console.log("  ok - " + ten); }
  else { fail++; console.log("  FAIL - " + ten); }
}
function eq(a, b, ten) { ok(a === b, ten + " (got " + JSON.stringify(a) + ", want " + JSON.stringify(b) + ")"); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================= B-04 + B-09: tools/flow-collector.js ================= */
async function testFlowCollector() {
  console.log("== B-04/B-09: flow-collector (okxTrades) ==");
  const fc = require("./flow-collector.js");
  const fetchGoc = global.fetch;

  // --- B-09: paging — 150 trade/coin (100 + 50), không bỏ sót sau trang 1 ---
  let calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    const u = String(url);
    if (u.includes("market/trades")) {
      const after = /after=(\d+)/.exec(u);
      const start = after ? Number(after[1]) - 1 : 1000;
      const end = after ? start - 50 : start - 100;
      const data = [];
      for (let tid = start; tid > end; tid--) {
        data.push({ tradeId: String(tid), px: "50000", sz: "3", side: "buy", ts: String(1700000000000 + tid) });
      }
      return { ok: true, status: 200, json: async () => ({ data }) };
    }
    if (u.includes("liquidation-orders")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
    if (u.includes("hyperliquid")) return { ok: true, status: 200, json: async () => [] };
    throw new Error("unexpected fetch: " + u.slice(0, 80));
  };
  try {
    const st = { last: {}, whales: [], liqs: [] };
    const moi = await fc.okxTrades(st);
    const btc = st.whales.filter((r) => r.coin === "BTC");
    eq(moi, 900, "B-09: 6 coin x 150 trade = 900 dòng mới");
    eq(btc.length, 150, "B-09: BTC có 150 trade (100 trang 1 + 50 trang 2)");
    eq(btc[0] && btc[0].id, "okx-BTC-851", "B-09: dòng đầu BTC là trade cũ nhất (851) sau reverse()");
    eq(btc[149] && btc[149].id, "okx-BTC-1000", "B-09: dòng cuối BTC là trade mới nhất (1000)");
    eq(st.last["okxTBTC"], 1000, "B-09: st.last okxTBTC = 1000 (số, max)");
    eq(calls.filter((u) => u.includes("instId=BTC-USDT-SWAP")).length, 2, "B-09: BTC fetch đúng 2 trang (không fetch trang 3)");
  } finally { global.fetch = fetchGoc; }

  // --- B-04: so tradeId bằng SỐ — "9" < "10" < "100" (chuỗi thì "9" lớn nhất) ---
  let b04ids = ["9", "10", "100"];
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("market/trades")) {
      const data = b04ids.map((tid) => ({ tradeId: tid, px: "50000", sz: "3", side: "buy", ts: String(1700000000000 + Number(tid)) }));
      return { ok: true, status: 200, json: async () => ({ data }) };
    }
    throw new Error("unexpected fetch: " + u.slice(0, 80));
  };
  try {
    const st = { last: {}, whales: [], liqs: [] };
    const moi1 = await fc.okxTrades(st);
    const btc1 = st.whales.filter((r) => r.coin === "BTC");
    eq(moi1, 18, "B-04: vòng 1: 6 coin x 3 trade = 18");
    eq(btc1.length, 3, "B-04: vòng 1: BTC có 3 trade");
    eq(st.last["okxTBTC"], 100, "B-04: vòng 1: st.last okxTBTC = 100 (số; chuỗi sẽ ra '9')");
    b04ids = ["9", "10", "100", "101"];
    const moi2 = await fc.okxTrades(st);
    const btc2 = st.whales.filter((r) => r.coin === "BTC" && r.id === "okx-BTC-101");
    eq(moi2, 6, "B-04: vòng 2: mỗi coin chỉ thêm 1 trade (101)");
    eq(btc2.length, 1, "B-04: vòng 2: trade 101 không bị bỏ (chuỗi sẽ bỏ vì '101' <= '9')");
    eq(st.last["okxTBTC"], 101, "B-04: vòng 2: st.last okxTBTC = 101");
  } finally { global.fetch = fetchGoc; }
}

/* ================= B-01 + B-03: assets/js/flowdb.js (vm + memBackend) ================= */
async function testFlowDB() {
  console.log("== B-01/B-03: flowdb (vm + memBackend) ==");
  const src = fs.readFileSync(path.join(__dirname, "..", "assets", "js", "flowdb.js"), "utf8");
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, Object, Array, Map, Set, Error,
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(src, ctx, { filename: "flowdb.js" });
  const FlowDB = vm.runInContext("FlowDB", ctx);
  const FDB_IDS = vm.runInContext("__FDB_IDS__", ctx);
  const row = (id, coin) => ({ id, coin, price: 50000, qty: 3, usd: 150000, san: "OKX", side: "BUY", ts: Date.now() });

  // --- B-01: id có prefix coin ---
  FlowDB._useBackend(FlowDB._memBackend());
  FDB_IDS._reset();
  let r = await FlowDB.mergeTram({ whales: [row("okx-BTC-123456", "BTC"), row("okx-ETH-123456", "ETH")], liqs: [] });
  eq(r.whales, 2, "B-01a: okx-BTC-123456 + okx-ETH-123456 đều được merge (khác coin)");
  eq(await FlowDB._be.count("whales"), 2, "B-01a: kho có 2 whale");
  r = await FlowDB.mergeTram({ whales: [row("okx-BTC-123456", "BTC"), row("okx-ETH-123456", "ETH")], liqs: [] });
  eq(r.whales, 0, "B-01a: merge lại lần 2 → 0 (khử trùng theo id mới)");
  eq(await FlowDB._be.count("whales"), 2, "B-01a: kho vẫn 2 whale");

  FDB_IDS._reset();
  FDB_IDS.add("okx-999"); // id bare từ trước nâng cấp
  r = await FlowDB.mergeTram({ whales: [row("okx-BTC-999", "BTC")], liqs: [] });
  eq(r.whales, 0, "B-01b: okx-BTC-999 bị chặn vì tập còn id bare okx-999 (idCu)");

  FDB_IDS._reset();
  FDB_IDS.add("okx-BTC-888"); // live (mới) đã thấy
  r = await FlowDB.mergeTram({ whales: [row("okx-888", "BTC")], liqs: [] });
  eq(r.whales, 0, "B-01c: id bare okx-888 chuẩn hóa → okx-BTC-888 → bị chặn");

  r = await FlowDB.mergeTram({ whales: [row("okx-SOL-123456", "SOL")], liqs: [] });
  eq(r.whales, 1, "B-01d: okx-SOL-123456 (coin khác) vẫn được merge");
  eq(await FlowDB._be.count("whales"), 3, "B-01d: kho có 3 whale (2 + 1)");

  // --- B-03: cờ tràn alert tách khỏi cờ dừng ghi flow ---
  FlowDB._useBackend(FlowDB._memBackend());
  FDB_IDS._reset();
  for (let i = 0; i < 601; i++) await FlowDB._pushAlert("burst", "BTC", "alert-" + i);
  eq(await FlowDB._be.count("alerts"), 601, "B-03: 601 alert đã ghi");
  ok(FlowDB._hetAlert === true, "B-03: _hetAlert bật khi alert > 600");
  ok(!FlowDB._hetBoNho, "B-03: _hetBoNho KHÔNG bị alert làm bật (bug cũ)");
  FlowDB.trackWhale(row("okx-BTC-777001", "BTC"));
  FlowDB.trackLiq({ id: "okxl-1700000000000-BTC-1", coin: "BTC", price: 50000, qty: 1, usd: 50000, san: "OKX", huong: "LONG", ts: Date.now() });
  await FlowDB._flushBuf();
  eq(await FlowDB._be.count("whales"), 1, "B-03: trackWhale vẫn ghi sau 601 alert");
  eq(await FlowDB._be.count("liqs"), 1, "B-03: trackLiq vẫn ghi sau 601 alert");
  const a602 = await FlowDB._pushAlert("burst", "BTC", "alert-602");
  eq(a602, null, "B-03: alert thứ 602 bị chặn (chỉ dừng ghi alert)");
  eq(await FlowDB._be.count("alerts"), 601, "B-03: số alert vẫn 601");
  await FlowDB.donDep(0);
  ok(FlowDB._hetAlert === false, "B-03: donDep reset _hetAlert");
  const aSau = await FlowDB._pushAlert("burst", "BTC", "alert-sau-don");
  ok(aSau !== null, "B-03: ghi alert lại được sau donDep");
}

/* ================= B-05: assets/js/datahub.js (vm) ================= */
async function testDataHub() {
  console.log("== B-05: datahub.taiLichSu12h retry ==");
  const base = path.join(__dirname, "..", "assets", "js");
  const load = (f) => fs.readFileSync(path.join(base, f), "utf8");
  const frames = [
    { coin: "BTC", w: "2026-12-01T12:00", whaleMua: 100, whaleBan: 50, takerMua: null, takerBan: null, liqLong: 0, liqShort: 0 },
    { coin: "BTC", w: "2026-12-01T00:00", whaleMua: 60, whaleBan: 40, takerMua: null, takerBan: null, liqLong: 0, liqShort: 0 },
  ];
  let fetchN = 0;
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, Object, Array, Map, Set, Error,
    AbortSignal, AbortController, URL,
    fetch: async (url) => {
      fetchN++;
      if (fetchN === 1) throw new Error("mang loi (gia lap)");
      return { ok: true, status: 200, json: async () => ({ data: frames, meta: { capNhat: "2026-12-02T00:00:00Z" } }) };
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext("var LIQ_CONTRARIAN = true;", ctx);
  vm.runInContext(load("datahub.config.js"), ctx, { filename: "datahub.config.js" });
  vm.runInContext("window.DH_CONFIG = DH_CONFIG;", ctx);
  vm.runInContext(load("datahub.js"), ctx, { filename: "datahub.js" });
  const DataHub = vm.runInContext("DataHub", ctx);

  const r1 = await DataHub.taiLichSu12h();
  eq(Array.isArray(r1) && r1.length, 0, "B-05: lần 1 fetch lỗi → []");
  eq(fetchN, 1, "B-05: lần 1 fetch 1 lần");
  const r1b = await DataHub.taiLichSu12h();
  eq(r1b.length, 0, "B-05: gọi lại trong 3s → [] (cooldown, không fetch dồn)");
  eq(fetchN, 1, "B-05: gọi lại trong 3s không fetch thêm");
  await sleep(3500);
  const r2 = await DataHub.taiLichSu12h();
  eq(r2.length, 2, "B-05: sau 3.5s thử lại → 2 khung");
  eq(fetchN, 2, "B-05: tổng 2 fetch (1 lỗi + 1 thử lại)");
  const r3 = await DataHub.taiLichSu12h();
  eq(r3.length, 2, "B-05: gọi tiếp dùng cache");
  eq(fetchN, 2, "B-05: dùng cache không fetch thêm");
  const fs12 = DataHub.flowScore12h("BTC", 2);
  eq(fs12 && fs12.score, 14, "B-05: flowScore12h(BTC,2).score = 14 ((160-90)/250*50)");
  eq(fs12 && fs12.soKhung, 2, "B-05: flowScore12h soKhung = 2");
}

/* ================= B-07: exception/watcher.js + exception/gate.js ================= */
function testWatcherGate() {
  console.log("== B-07: watcher + gate (per-coin) ==");
  const gate = require("../exception/gate.js");
  const watcher = require("../exception/watcher.js");
  const T0 = 1764720000; // 2026-12-02 00:00:00 UTC, mốc 15m
  const nen = (ts, open, close, vol) => ({ ts, open, high: Math.max(open, close), low: Math.min(open, close), close, vol: vol || 10 });
  const cfgGate = { minCoins: 2, chgPct: 1.0, volSpikeX: 3.0, volMedianWindow: 1, requireVolSpike: false, minSpikeCoins: 1 };
  const cfgW = {
    EXCEPTION_ENABLED: true,
    gate: { minCoins: 2, chg15mPct: 1.0, chg1mPctFast: 0.6, volSpikeX: 3.0, volMedianWindow: 1, requireVolSpike: false, minSpikeCoins: 1, newsWindowMin: 60, cooldownMin: 45 },
    watcher: { forwardMarksMin: [15, 60, 240] },
  };
  const nowMs = (T0 + 900) * 1000 + 5000;

  // gate trực tiếp: BTC nến cũ hơn 1 mốc, ETH/SOL cùng mốc và cùng tăng
  const cutStale = {
    BTC: [nen(T0 - 1800, 100, 100), nen(T0 - 900, 100, 100)],
    ETH: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)],
    SOL: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)],
  };
  const rGate = gate.evaluateSync(cutStale, cfgGate);
  ok(rGate.fire === true, "B-07 gate: BTC nến cũ vẫn fire (ETH+SOL cùng mốc)");
  eq(rGate.direction, "UP", "B-07 gate: direction UP");
  eq((rGate.excluded || []).join(","), "BTC", "B-07 gate: excluded = [BTC]");
  eq(rGate.coins.map((c) => c.coin).sort().join(","), "ETH,SOL", "B-07 gate: coins = ETH,SOL");

  // gate trực tiếp: 3 coin 3 mốc khác nhau, minCoins 2 → misaligned-bars
  const cutSplit = {
    BTC: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)],
    ETH: [nen(T0 - 1800, 100, 100), nen(T0 - 900, 100, 102)],
    SOL: [nen(T0 - 2700, 100, 100), nen(T0 - 1800, 100, 102)],
  };
  const rSplit = gate.evaluateSync(cutSplit, cfgGate);
  ok(rSplit.fire === false && rSplit.reason === "misaligned-bars", "B-07 gate: 3 mốc khác nhau, <2 cùng mốc → misaligned-bars");

  // watcher: BTC series rỗng, ETH/SOL tăng → fire
  const sEmpty = { BTC: [], ETH: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)], SOL: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)] };
  const out1 = watcher.processTick(watcher.freshState(nowMs), sEmpty, null, cfgW, { nowMs, cal: null });
  eq(out1.alerts.length, 1, "B-07 watcher: BTC rỗng + ETH/SOL tăng → 1 alert");
  eq(out1.alerts[0] && out1.alerts[0].direction, "UP", "B-07 watcher: alert direction UP");
  eq(out1.alerts[0] && out1.alerts[0].totalTracked, 2, "B-07 watcher: BTC rỗng → totalTracked = 2 (BTC không có history)");
  eq(out1.alerts[0] && out1.alerts[0].coins.map((c) => c.coin).sort().join(","), "ETH,SOL", "B-07 watcher: alert coins = ETH,SOL");

  // watcher: BTC nến cũ hơn 1 mốc, ETH/SOL tăng → fire
  const sStale = { BTC: [nen(T0 - 1800, 100, 100), nen(T0 - 900, 100, 100)], ETH: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)], SOL: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)] };
  const out2 = watcher.processTick(watcher.freshState(nowMs), sStale, null, cfgW, { nowMs, cal: null });
  eq(out2.alerts.length, 1, "B-07 watcher: BTC nến cũ + ETH/SOL tăng → 1 alert");
  eq(out2.alerts[0] && out2.alerts[0].coins.map((c) => c.coin).sort().join(","), "ETH,SOL", "B-07 watcher: alert chỉ gồm ETH,SOL");
  eq(out2.alerts[0] && out2.alerts[0].totalTracked, 3, "B-07 watcher: BTC nến cũ → totalTracked = 3");

  // watcher control: cả 3 cùng mốc và cùng tăng → fire (hành vi cũ giữ nguyên)
  const sAll = { BTC: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)], ETH: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)], SOL: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)] };
  const out3 = watcher.processTick(watcher.freshState(nowMs), sAll, null, cfgW, { nowMs, cal: null });
  eq(out3.alerts.length, 1, "B-07 watcher control: cả 3 cùng tăng → 1 alert");

  // watcher control: chỉ 1 coin tăng → không fire
  const sOne = { BTC: [nen(T0 - 900, 100, 100), nen(T0, 100, 100)], ETH: [nen(T0 - 900, 100, 100), nen(T0, 100, 102)], SOL: [nen(T0 - 900, 100, 100), nen(T0, 100, 100)] };
  const out4 = watcher.processTick(watcher.freshState(nowMs), sOne, null, cfgW, { nowMs, cal: null });
  eq(out4.alerts.length, 0, "B-07 watcher control: chỉ ETH tăng → 0 alert");
}

async function main() {
  console.log("Phase 1 regression tests (B-01/B-03/B-04/B-05/B-07/B-09)");
  await testFlowCollector();
  await testFlowDB();
  await testDataHub();
  testWatcherGate();
  console.log("\nPhase 1 tests: " + pass + " pass, " + fail + " fail");
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error("FAIL (crash):", e); process.exit(1); });
