"use strict";
/* P1 Step 4 — watcher fetch song song (3 coin × 2 khung/tick).
 * Chạy: node tools/test-p1-step4.js (stub global.fetch có delay;
 * không mạng thật, không đụng state/log thật — mọi path đều tmp).
 * 15m luôn phẳng (nến spike 15m chỉ kích trong 5' sau mỗi mốc 15'
 * do cửa sổ stale 20' — test dùng nến 1m để kích alert ổn định). */
const fs = require("fs");
const os = require("os");
const path = require("path");

let pass = 0, fail = 0;
function ok(cond, ten, chiTiet) {
  if (cond) { pass++; console.log(`  ✅ ${ten}`); }
  else { fail++; console.log(`  ❌ ${ten}${chiTiet ? " — " + chiTiet : ""}`); }
}
const ROOT = path.join(__dirname, "..");
const watcher = require(ROOT + "/exception/watcher.js");
const CFG0 = JSON.parse(fs.readFileSync(path.join(ROOT, "exception/config.json"), "utf8"));

function lamCfg(tmpd) {
  const cfg = JSON.parse(JSON.stringify(CFG0));
  cfg.EXCEPTION_ENABLED = true;
  cfg.channels.telegram.enabled = false;
  cfg.channels.whatsapp.enabled = false;
  cfg.channels.tradewatch.enabled = false;
  cfg.paths.stateFile = path.join(tmpd, "watcher-state.json");
  cfg.paths.headsUpLog = path.join(tmpd, "heads-up.jsonl");
  return cfg;
}

const GIA = { BTC: 67000, ETH: 3500, SOL: 200 };
/* 21 nến Binance [openTime, o, h, l, c, vol, closeTime] — chỉ nến đã đóng. */
function lamKlines(coin, bar, nowSec, spike) {
  const giay = bar === "15m" ? 900 : 60;
  const tCuoi = Math.floor((nowSec - giay) / giay) * giay; // nến đóng mới nhất
  const gia = GIA[coin];
  const rows = [];
  for (let i = 20; i >= 0; i--) {
    const ts = tCuoi - i * giay;
    const laSpike = spike && bar === "1m" && i === 0;
    const close = laSpike ? gia * 1.01 : gia;
    rows.push([ts * 1000, gia, Math.max(gia, close), Math.min(gia, close), close, laSpike ? 100 : 10, (ts + giay) * 1000 - 1]);
  }
  return rows;
}

/* Stub global.fetch: trả klines đã build sẵn sau delay; đếm đồng thời. */
function lamStub(duLieu, delayMs, failCoins) {
  let dangChay = 0, dinh = 0, goi = 0;
  const fetchStub = async (url) => {
    goi++;
    const u = String(url);
    const m = u.match(/symbol=([A-Z]+)USDT&interval=(15m|1m)/) || u.match(/instId=([A-Z]+)-USDT&bar=(15m|1m)/);
    const coin = m && m[1], bar = m && m[2];
    dangChay++; if (dangChay > dinh) dinh = dangChay;
    try {
      await new Promise((r) => setTimeout(r, delayMs));
      if (failCoins && failCoins.has(coin)) throw new Error("stub fail " + coin);
      const rows = duLieu[coin + "|" + bar] || [];
      if (u.includes("okx.com")) return { json: async () => ({ code: "0", data: rows.map((r) => [String(r[0]), String(r[1]), String(r[2]), String(r[3]), String(r[4]), String(r[5])]) }) };
      return { json: async () => rows };
    } finally { dangChay--; }
  };
  return { fetchStub, thongKe: () => ({ goi, dinh }) };
}

function lamDuLieu(nowSec, spike) {
  const d = {};
  for (const coin of CFG0.coins) {
    d[coin + "|15m"] = lamKlines(coin, "15m", nowSec, false);
    d[coin + "|1m"] = lamKlines(coin, "1m", nowSec, spike);
  }
  return d;
}

function khoiPhuc(fetchCu, tmpd) {
  global.fetch = fetchCu;
  fs.rmSync(tmpd, { recursive: true, force: true });
}

async function main() {
  const fetchCu = global.fetch;
  // [0] wiring: tick được export + tick dùng allSettled
  ok(typeof watcher.tick === "function", "watcher.tick được export (để test được)");
  const src = fs.readFileSync(path.join(ROOT, "exception/watcher.js"), "utf8");
  ok(src.includes("Promise.allSettled(cfg.coins.map((coin) => fetchCoinBoth(coin, cfg)))"), "tick dùng Promise.allSettled cho cả 6 fetch");

  // [1] 6 fetch chạy song song
  {
    const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-ss-"));
    const cfg = lamCfg(tmpd);
    const stub = lamStub(lamDuLieu(Math.floor(Date.now() / 1000), false), 120, null);
    global.fetch = stub.fetchStub;
    try {
      const mem = { cal: null, series15: {}, series1m: {} };
      const t0 = Date.now();
      const stateSau = await watcher.tick(cfg, mem, watcher.freshState(), []);
      const mat = Date.now() - t0;
      const tk = stub.thongKe();
      ok(mat < 400, `tick song song: ${mat}ms < 400ms (tuần tự 6×120ms = 720ms)`, String(mat));
      ok(tk.dinh === 6, "đỉnh đồng thời = 6 fetch", String(tk.dinh));
      ok(tk.goi === 6, "đúng 6 lần fetch (primary đủ, không fallback)", String(tk.goi));
      ok(cfg.coins.every((c) => mem.series15[c].length === 21 && mem.series1m[c].length === 21), "cả 3 coin merge đủ 21 nến × 2 khung");
      ok(stateSau.counters.fetchErrors === 0 && stateSau.counters.polls === 1, "không lỗi fetch, polls = 1");
    } finally { khoiPhuc(fetchCu, tmpd); }
  }

  // [2] 1 coin lỗi → đúng 1 fetchErrors, các coin còn lại merge đủ
  {
    const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-ss-"));
    const cfg = lamCfg(tmpd);
    const stub = lamStub(lamDuLieu(Math.floor(Date.now() / 1000), false), 60, new Set(["ETH"]));
    global.fetch = stub.fetchStub;
    try {
      const mem = { cal: null, series15: {}, series1m: {} };
      const log = [];
      const stateSau = await watcher.tick(cfg, mem, watcher.freshState(), log);
      ok(stateSau.counters.fetchErrors === 1, "ETH lỗi → fetchErrors = 1 (không phải 2)", String(stateSau.counters.fetchErrors));
      ok(mem.series15.BTC.length === 21 && mem.series1m.BTC.length === 21, "BTC merge đủ 2 khung");
      ok(mem.series15.SOL.length === 21 && mem.series1m.SOL.length === 21, "SOL merge đủ 2 khung");
      ok(mem.series15.ETH === undefined && mem.series1m.ETH === undefined, "ETH lỗi → không merge khung nào (all-or-nothing)");
      ok(stub.thongKe().goi === 8, "8 lần fetch: BTC/SOL 2 + ETH 4 (primary+fallback × 2 khung)", String(stub.thongKe().goi));
      ok(log.length === 0 && stateSau.counters.alerts === 0, "chỉ 2 coin có nến → gate minCoins 3, không alert");
    } finally { khoiPhuc(fetchCu, tmpd); }
  }

  // [3] alert/đánh giá giống hệt bản tuần tự với cùng dữ liệu stub
  {
    const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-ss-"));
    const cfg = lamCfg(tmpd);
    const nowSec = Math.floor(Date.now() / 1000);
    const duLieu = lamDuLieu(nowSec, true); // 1m spike +1% cả 3 coin
    const stub = lamStub(duLieu, 30, null);
    global.fetch = stub.fetchStub;
    try {
      const memA = { cal: null, series15: {}, series1m: {} };
      const logA = [];
      const stateA = await watcher.tick(cfg, memA, watcher.freshState(), logA);
      const memB = { cal: null, series15: {}, series1m: {} };
      const stateB0 = watcher.freshState();
      for (const coin of cfg.coins) { // vòng tuần tự cũ, viết lại y hệt
        try {
          const c15 = await watcher.fetchCoinBar(coin, "15m", cfg);
          const c1m = await watcher.fetchCoinBar(coin, "1m", cfg);
          memB.series15[coin] = watcher.mergeCandles(memB.series15[coin], c15, 120);
          memB.series1m[coin] = watcher.mergeCandles(memB.series1m[coin], c1m, 120);
        } catch { stateB0.counters.fetchErrors++; }
      }
      const rB = watcher.processTick(stateB0, memB.series15, memB.series1m, cfg, { nowMs: Date.now(), cal: null });
      ok(JSON.stringify(memA.series15) === JSON.stringify(memB.series15), "series15 song song == tuần tự");
      ok(JSON.stringify(memA.series1m) === JSON.stringify(memB.series1m), "series1m song song == tuần tự");
      // Sửa của Muse: tick() ghi alert vào heads-up log rồi XÓA log array
      // (watcher.js:324 `log.length = 0`) nên logA rỗng sau tick — bản ML AI
      // đọc alert từ logA nên luôn 0. Đọc lại từ file heads-up tmp.
      let alertsA = [];
      try {
        alertsA = fs.readFileSync(cfg.paths.headsUpLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === "alert");
      } catch { alertsA = []; }
      ok(alertsA.length === 1 && rB.alerts.length === 1, "cả 2 đều đúng 1 alert", `${alertsA.length}/${rB.alerts.length}`);
      const a = alertsA[0], b = rB.alerts[0];
      ok(a && b && a.id === b.id && a.trigger === b.trigger && a.direction === b.direction, "alert id/trigger/direction giống hệt", a && a.id);
      ok(a && b && Math.abs(a.pct - b.pct) < 1e-9 && a.spikeCount === b.spikeCount && a.syncCount === b.syncCount && a.totalTracked === b.totalTracked, "alert pct/spike/sync/tracked giống hệt");
      ok(a && b && JSON.stringify(a.coins) === JSON.stringify(b.coins), "alert coins giống hệt");
      ok(stateA.lastBarTs["15m"] === rB.state.lastBarTs["15m"] && stateA.lastBarTs["1m"] === rB.state.lastBarTs["1m"], "watermark lastBarTs giống hệt");
      ok(stateA.counters.alerts === rB.state.counters.alerts && stateA.counters.fetchErrors === rB.state.counters.fetchErrors, "counters alerts/fetchErrors giống hệt");
      ok(JSON.stringify(stateA.lastFire) === JSON.stringify(rB.state.lastFire), "lastFire giống hệt");
      ok(JSON.stringify(stateA.pendingForward) === JSON.stringify(rB.state.pendingForward), "pendingForward giống hệt (3 coin × 3 mark = 9)");
    } finally { khoiPhuc(fetchCu, tmpd); }
  }

  console.log(`\nKết quả: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
