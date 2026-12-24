"use strict";
/* ============================================================================
 * Trade.2026 — tools/test-nt1-property.js (NT1 Property Test Pack)
 * Kiểm thử bất biến miền (Property-Based Testing, 0-dependency, đồng hồ cố định,
 * PRNG mulberry32 tái lập 100%, không sửa bất kỳ file nguồn hay file Wave 3 nào).
 *
 * Đúng 6 invariant domain theo đặc tả NT1:
 *   [I1] netR = r − costR ≤ r (costR ≥ 0)
 *   [I2] 1R = |entry − SL| × qty nhất quán
 *   [I3] Watermark chỉ tiến trên nến đã đóng
 *   [I4] NaN không lọt sàn điểm + STOP thắng tuyệt đối (kèm xác minh cờ STOP)
 *   [I5] Dedup 6h coin + hướng idempotent
 *   [I6] Payload 120 là 120 mới nhất + kiểm luật trần 300 (evict vs từ chối & bug)
 *
 * Chạy: node tools/test-nt1-property.js
 * ============================================================================ */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const ROOT = path.resolve(__dirname, "..");
const FIXED_NOW_MS = Date.UTC(2026, 11, 24, 0, 0, 0); // 2026-12-24T00:00:00.000Z (docs/TRAPS.md:10)
const SEED = 20261224;

const policy = require("./present-only-policy.js");
const replayEvals = require("./replay-evals.js");
const watcher = require("../exception/watcher.js");
const exDefaultCfg = require("../exception/config.json");
const klineFileCache = require("./kline-file-cache.js");
const wireWave3 = require("./wire-wave3.js");

let pass = 0;
let fail = 0;
const failures = [];
const findings = [];

function ok(cond, name, detail) {
  if (cond) {
    pass++;
    console.log("  PASS " + name);
  } else {
    fail++;
    failures.push({ name, detail: detail || "" });
    console.log("  FAIL " + name + (detail != null ? " — " + detail : ""));
  }
}

function recordFinding(tag, location, summary) {
  findings.push({ tag, location, summary });
  console.log(`  [FINDING:${tag}] (${location}) ${summary}`);
}

function mulberry32(seed) {
  let a = seed >>> 0 || 1;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function forAll(name, trials, genFn, checkFn, rngSeed = SEED) {
  const rng = mulberry32(rngSeed);
  for (let i = 0; i < trials; i++) {
    const sample = genFn(rng, i);
    const res = checkFn(sample, i);
    if (!res || res.ok !== true) {
      const detail = `trial #${i + 1}/${trials} counterexample=${JSON.stringify(sample)} => ${
        (res && res.reason) || "falsified"
      }`;
      ok(false, `${name} (${trials} trials)`, detail);
      return false;
    }
  }
  ok(true, `${name} (${trials} trials)`);
  return true;
}

function sha256File(rel) {
  return crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");
}

function readRel(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

/* Tạo VM nạp đúng các file browser/station với đồng hồ giả lập cố định (không gọi mạng) */
function createAppVm(files, clockRef = { now: FIXED_NOW_MS }, extraGlobals = {}) {
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(clockRef.now);
      else super(...args);
    }
    static now() {
      return clockRef.now;
    }
  }
  const lsMem = Object.create(null);
  const domNodes = new Map();
  const makeNode = (tag = "div") => ({
    tagName: String(tag).toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    innerHTML: "",
    value: "",
    disabled: false,
    hidden: false,
    isConnected: true,
    children: [],
    options: [],
    style: {},
    appendChild(child) {
      if (child && typeof child === "object") {
        this.children.push(child);
        if (child.id) domNodes.set("#" + child.id, child);
      }
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((c) => c !== child);
      return child;
    },
    remove() {},
    setAttribute(k, v) {
      if (k === "id") {
        this.id = String(v);
        domNodes.set("#" + this.id, this);
      }
    },
    addEventListener() {},
    querySelector(sel) {
      return domNodes.get(sel) || null;
    },
    querySelectorAll() {
      return [];
    },
  });

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Date: FakeDate,
    Math,
    JSON,
    Promise,
    Map,
    Set,
    RegExp,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Error,
    TypeError,
    SyntaxError,
    Float64Array,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
    encodeURIComponent,
    decodeURIComponent,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    btoa: (s) => Buffer.from(String(s), "utf8").toString("base64"),
    atob: (s) => Buffer.from(String(s), "base64").toString("utf8"),
    alert: () => {},
    location: { search: "", href: "http://localhost/", pathname: "/", hash: "" },
    history: { replaceState() {} },
    crypto: { randomUUID: () => crypto.randomUUID() },
    fetch: async () => {
      throw new Error("offline property test: network disabled");
    },
    CustomEvent: class CustomEvent {
      constructor(type, opts) {
        this.type = type;
        this.detail = opts && opts.detail;
      }
    },
    document: {
      body: makeNode("body"),
      head: makeNode("head"),
      activeElement: null,
      hidden: false,
      createElement: (tag) => makeNode(tag),
      createTextNode: (txt) => String(txt),
      dispatchEvent() {},
      addEventListener() {},
      querySelector: (sel) => domNodes.get(sel) || null,
      querySelectorAll: () => [],
    },
    window: null,
    navigator: { userAgent: "test-nt1-property" },
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(lsMem, k) ? lsMem[k] : null),
      setItem: (k, v) => {
        lsMem[k] = String(v);
      },
      removeItem: (k) => {
        delete lsMem[k];
      },
    },
    ...extraGlobals,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const rel of files) {
    vm.runInContext(readRel(rel), ctx, { filename: rel });
  }
  return {
    ctx,
    sandbox,
    lsMem,
    clockRef,
    run: (code) => vm.runInContext(code, ctx),
  };
}

function randomPrice(rng) {
  // Trải dài 11 bậc độ lớn: meme coin $0.000002 -> BTC $120,000
  const exp = -5.7 + rng() * 10.8;
  return Math.pow(10, exp);
}

/* ============================================================================
 * INVARIANT 1: netR = r − costR ≤ r (costR ≥ 0)
 * ============================================================================ */
async function testInvariant1() {
  console.log("\n== [I1] netR = r − costR ≤ r (costR ≥ 0) ==");
  const clock = { now: FIXED_NOW_MS };
  const app = createAppVm(
    [
      "assets/js/config.js",
      "assets/js/utils.js",
      "assets/js/ta.js",
      "assets/js/smc.js",
      "assets/js/exchanges.js",
      "assets/js/derivatives.js",
      "assets/js/journal.js",
      "assets/js/engine.js",
      "assets/js/bot.js",
    ],
    clock
  );
  const tinhNetR = app.run("tinhNetR");
  const chamDiemLenh = app.run("chamDiemLenh");
  const JOURNAL = app.run("JOURNAL");

  // P1.1 — tinhNetR (assets/js/journal.js:286-291)
  forAll(
    "P1.1 [assets/js/journal.js:286-291] tinhNetR: costR > 0, netR = round2(grossR - costR) <= r",
    500,
    (rng) => {
      const side = rng() < 0.5 ? "long" : "short";
      const entry = randomPrice(rng);
      const riskPct = 0.0005 + rng() * 0.08;
      const risk = entry * riskPct;
      const moveR = -3.5 + rng() * 8.0;
      const rawExit = side === "long" ? entry + moveR * risk : entry - moveR * risk;
      const exit = Math.max(entry * 0.05, rawExit);
      return { side, entry, exit, risk };
    },
    ({ side, entry, exit, risk }) => {
      const grossR = side === "long" ? (exit - entry) / risk : (entry - exit) / risk;
      const r = +grossR.toFixed(2);
      const costR = ((entry + exit) * 7) / 10000 / risk;
      const netR = tinhNetR(side, entry, exit, risk);
      if (!(costR >= 0 && costR > 0)) return { ok: false, reason: `costR=${costR} not > 0` };
      if (typeof netR !== "number" || !Number.isFinite(netR)) return { ok: false, reason: `netR=${netR}` };
      if (!(netR <= r)) return { ok: false, reason: `netR (${netR}) > r (${r})` };
      const expectedNetR = +(grossR - costR).toFixed(2);
      if (netR !== expectedNetR) return { ok: false, reason: `netR=${netR} !== expected=${expectedNetR}` };
      // Sai số làm tròn 2 chữ số thập phân giữa (r - costR) và netR không vượt 0.01R
      if (Math.abs(r - costR - netR) > 0.01 + 1e-9) {
        return { ok: false, reason: `|r - costR - netR| = ${Math.abs(r - costR - netR)}` };
      }
      return { ok: true };
    }
  );

  // P1.2 — chamDiemLenh (assets/js/journal.js:292-326) trên mọi kịch bản nến 1m
  forAll(
    "P1.2 [assets/js/journal.js:292-326] chamDiemLenh: mọi kết quả có r != null đều thỏa netR <= r",
    400,
    (rng, idx) => {
      const side = rng() < 0.5 ? "long" : "short";
      const entry = 10 + rng() * 50000;
      const dist = entry * (0.002 + rng() * 0.03);
      const rr = 1.5 + rng() * 3.0;
      const sl = side === "long" ? entry - dist : entry + dist;
      const tp = side === "long" ? entry + dist * rr : entry - dist * rr;
      const mode = idx % 5; // 0:TP, 1:SL, 2:gapQuaSL, 3:dualTouch(khong_ro), 4:ngoaiBracket(khong_hop_le)
      const bars = [];
      const t0 = FIXED_NOW_MS;
      if (mode === 4) {
        const badEntry = side === "long" ? sl - dist * 0.2 : sl + dist * 0.2;
        bars.push({ openTime: t0, open: badEntry, high: badEntry * 1.001, low: badEntry * 0.999, close: badEntry });
        return { mode, lenh: { side, entry: badEntry, sl, tp }, bars };
      }
      bars.push({ openTime: t0, open: entry, high: entry + dist * 0.3, low: entry - dist * 0.3, close: entry });
      if (mode === 0) {
        const hi = side === "long" ? tp + dist * 0.1 : entry + dist * 0.2;
        const lo = side === "long" ? entry - dist * 0.2 : tp - dist * 0.1;
        bars.push({ openTime: t0 + 60e3, open: entry, high: hi, low: lo, close: side === "long" ? tp : tp });
      } else if (mode === 1) {
        const hi = side === "long" ? entry + dist * 0.2 : sl + dist * 0.1;
        const lo = side === "long" ? sl - dist * 0.1 : entry - dist * 0.2;
        bars.push({ openTime: t0 + 60e3, open: entry, high: hi, low: lo, close: sl });
      } else if (mode === 2) {
        const gapOpen = side === "long" ? sl - dist * (0.2 + rng()) : sl + dist * (0.2 + rng());
        bars.push({ openTime: t0 + 60e3, open: gapOpen, high: gapOpen * 1.001, low: gapOpen * 0.999, close: gapOpen });
      } else {
        bars.push({
          openTime: t0 + 60e3,
          open: entry,
          high: Math.max(sl, tp) + dist * 0.2,
          low: Math.min(sl, tp) - dist * 0.2,
          close: entry,
        });
      }
      return { mode, lenh: { side, entry, sl, tp }, bars };
    },
    ({ mode, lenh, bars }) => {
      const dg = chamDiemLenh(bars, lenh);
      if (mode === 3) {
        return dg.ketQua === "khong_ro" && dg.r === null && dg.netR === null
          ? { ok: true }
          : { ok: false, reason: `expected khong_ro null, got ${JSON.stringify(dg)}` };
      }
      if (mode === 4) {
        return dg.ketQua === "khong_hop_le" && dg.r === null && dg.netR === null
          ? { ok: true }
          : { ok: false, reason: `expected khong_hop_le null, got ${JSON.stringify(dg)}` };
      }
      if (typeof dg.r !== "number" || typeof dg.netR !== "number") {
        return { ok: false, reason: `missing numeric r/netR: ${JSON.stringify(dg)}` };
      }
      if (mode === 2 && !(dg.r < -1)) {
        return { ok: false, reason: `gapQuaSL should yield r < -1, got ${dg.r}` };
      }
      if (!(dg.netR <= dg.r)) {
        return { ok: false, reason: `netR (${dg.netR}) > r (${dg.r})` };
      }
      return { ok: true };
    }
  );

  // P1.3 — JOURNAL.chamDiem het_han 15m (assets/js/journal.js:228-246)
  {
    let allOk = true;
    let errDetail = "";
    const rng = mulberry32(SEED + 13);
    for (let i = 0; i < 120; i++) {
      const side = rng() < 0.5 ? "long" : "short";
      const entry = 100 + rng() * 5000;
      const dist = entry * 0.02;
      const sl = side === "long" ? entry - dist : entry + dist;
      const tp = side === "long" ? entry + dist * 2.5 : entry - dist * 2.5;
      const tsSig = FIXED_NOW_MS + i * 7 * 3600e3;
      const tsEntry = tsSig + 60e3;
      const drift = (rng() - 0.5) * dist * 1.4; // chưa chạm SL/TP -> het_han
      const closeEnd = entry + drift;

      const bars = [];
      for (let m = 0; m < 15; m++) {
        const c = m === 14 ? closeEnd : entry + drift * ((m + 1) / 15);
        bars.push({
          openTime: tsEntry + m * 60e3,
          open: m === 0 ? entry : entry + drift * (m / 15),
          high: Math.max(entry, c) + dist * 0.1,
          low: Math.min(entry, c) - dist * 0.1,
          close: c,
        });
      }
      app.sandbox.fetchKlinesTu = async () => bars;
      JOURNAL.xoaHet();
      clock.now = tsSig;
      const rec = JOURNAL.ghiNhan({
        coin: "BTC",
        verdict: side === "long" ? "LONG" : "SHORT",
        score: 80,
        time: tsSig,
        phase: "alert_ready",
        plan: { entry, sl, tp1: tp, rr1: 2.5 },
      });
      clock.now = tsEntry + 16 * 60e3; // đã qua horizon 15m
      const { rec: out } = await JOURNAL.chamDiem(rec);
      if (out.trangThai !== "het_han" || !(out.ketQua.netR <= out.ketQua.r)) {
        allOk = false;
        errDetail = `trial #${i + 1}: ${JSON.stringify(out.ketQua)}`;
        break;
      }
    }
    ok(allOk, "P1.3 [assets/js/journal.js:239-245] JOURNAL.chamDiem het_han: netR <= r (120 trials)", errDetail);
  }

  // P1.4 — Biên không hợp lệ của tinhNetR (assets/js/journal.js:287)
  ok(
    tinhNetR("long", 0, 100, 5) === null &&
      tinhNetR("long", 100, -1, 5) === null &&
      tinhNetR("short", 100, 95, 0) === null &&
      tinhNetR("long", NaN, 100, 5) === null,
    "P1.4 [assets/js/journal.js:287] tinhNetR trả null với mọi entry/exit/risk <= 0 hoặc NaN"
  );

  // P1.5 — PaperBot.dongLenh & _pnlNet <= _pnlGoc (assets/js/bot.js:477-483, 514-523)
  forAll(
    "P1.5 [assets/js/bot.js:477-483,514-523] PaperBot: phi >= 0 => pnl = pnlGoc - phi <= pnlGoc",
    250,
    (rng) => ({
      side: rng() < 0.5 ? "long" : "short",
      entry: 1 + rng() * 60000,
      exit: 1 + rng() * 60000,
      qty: 0.001 + rng() * 20,
      phiPct: rng() * 0.15,
    }),
    ({ side, entry, exit, qty, phiPct }) => {
      app.lsMem.siro_paperbot_v1 = undefined;
      delete app.lsMem.siro_paperbot_v1;
      const bot = app.run("new PaperBot()");
      bot.config.phiPct = phiPct;
      const risk = entry * 0.02;
      const sl = side === "long" ? entry - risk : entry + risk;
      const tp = side === "long" ? entry + risk * 2.5 : entry - risk * 2.5;
      const pos = bot.moLenhTay({ coin: "BTC", side, entry, sl, tp, qty, lev: 3 });
      if (!pos) return { ok: false, reason: "moLenhTay returned null" };
      const goc = bot._pnlGoc(pos, exit);
      const net = bot._pnlNet(pos, exit);
      if (!(net <= goc + 1e-12)) return { ok: false, reason: `_pnlNet (${net}) > _pnlGoc (${goc})` };
      bot.dongLenh(pos, exit, "TEST");
      const h = bot.state.history[0];
      const exactPhi = (pos.qty * (pos.entry + exit) * phiPct) / 100;
      if (!(exactPhi >= 0)) return { ok: false, reason: `phi=${exactPhi} < 0` };
      if (!(h.pnl <= goc + 1e-12)) return { ok: false, reason: `history.pnl (${h.pnl}) > pnlGoc (${goc})` };
      return { ok: true };
    }
  );
}

/* ============================================================================
 * INVARIANT 2: 1R = |entry − SL| × qty nhất quán
 * ============================================================================ */
function testInvariant2() {
  console.log("\n== [I2] 1R = |entry − SL| × qty nhất quán ==");
  const clock = { now: FIXED_NOW_MS };
  const app = createAppVm(
    [
      "assets/js/config.js",
      "assets/js/utils.js",
      "assets/js/ta.js",
      "assets/js/smc.js",
      "assets/js/exchanges.js",
      "assets/js/derivatives.js",
      "assets/js/journal.js",
      "assets/js/engine.js",
      "assets/js/bot.js",
      "assets/js/rag.js",
      "assets/js/order.js",
    ],
    clock
  );

  // P2.1 — tinhTicket (assets/js/order.js:66-96) cả 3 sizeMode: risk | qty | value
  forAll(
    "P2.1 [assets/js/order.js:66-96] tinhTicket (risk/qty/value): riskUsdt == |entry - SL| * qty == |pnlSL|",
    300,
    (rng, idx) => {
      const side = rng() < 0.5 ? "long" : "short";
      const entry = 0.01 + rng() * 90000;
      const dist = entry * (0.002 + rng() * 0.05);
      const sl = side === "long" ? entry - dist : entry + dist;
      const tp = side === "long" ? entry + dist * 2.5 : entry - dist * 2.5;
      const modes = ["risk", "qty", "value"];
      const sizeMode = modes[idx % 3];
      return {
        side,
        entry,
        sl,
        tp,
        sizeMode,
        riskPct: 0.2 + rng() * 1.8,
        qtyManual: 0.01 + rng() * 50,
        valueManual: 50 + rng() * 5000,
        lev: 1 + Math.floor(rng() * 20),
      };
    },
    (s) => {
      app.run(
        `TICKET = ${JSON.stringify({
          coin: "BTC",
          side: s.side,
          san: "BINANCE",
          mode: "cross",
          lev: s.lev,
          entryMode: "limit",
          entryLimit: s.entry,
          sl: s.sl,
          tp: s.tp,
          riskPct: s.riskPct,
          sizeMode: s.sizeMode,
          qtyManual: s.qtyManual,
          valueManual: s.valueManual,
        })};`
      );
      const d = app.run("tinhTicket()");
      const expected1R = Math.abs(d.entry - s.sl) * d.qty;
      const relTol = Math.max(1e-7, expected1R * 1e-10);
      if (Math.abs(d.risk - Math.abs(d.entry - s.sl)) > 1e-9) {
        return { ok: false, reason: `d.risk=${d.risk} !== |entry-sl|` };
      }
      if (Math.abs(d.riskUsdt - expected1R) > relTol) {
        return { ok: false, reason: `riskUsdt=${d.riskUsdt} !== |entry-SL|*qty=${expected1R}` };
      }
      if (Math.abs(Math.abs(d.pnlSL) - d.riskUsdt) > relTol) {
        return { ok: false, reason: `|pnlSL|=${Math.abs(d.pnlSL)} !== riskUsdt=${d.riskUsdt}` };
      }
      return { ok: true };
    }
  );

  // P2.2 — PaperBot.moLenhTay & datLenhCho (assets/js/bot.js:323-390), cả khi chạm trần notionalMax
  forAll(
    "P2.2 [assets/js/bot.js:323-390] moLenhTay & datLenhCho (gồm cả khi cắt trần notional): riskUsdt == |entry - SL| * qty",
    300,
    (rng) => {
      const side = rng() < 0.5 ? "long" : "short";
      const entry = 10 + rng() * 80000;
      // Nửa mẫu SL rất chặt (0.04%..0.25%) để chắc chắn kích hoạt trần notionalMax (vốn*3x)
      const tight = rng() < 0.5;
      const pct = tight ? 0.0004 + rng() * 0.002 : 0.005 + rng() * 0.04;
      const dist = entry * pct;
      const sl = side === "long" ? entry - dist : entry + dist;
      const tp = side === "long" ? entry + dist * 2.5 : entry - dist * 2.5;
      return { side, entry, sl, tp, riskPct: 1 + rng() };
    },
    ({ side, entry, sl, tp, riskPct }) => {
      delete app.lsMem.siro_paperbot_v1;
      const bot = app.run("new PaperBot()");
      const pos = bot.moLenhTay({ coin: "BTC", side, entry, sl, tp, riskPct, lev: 3 });
      if (!pos) return { ok: false, reason: "moLenhTay returned null" };
      const r1Tay = Math.abs(pos.entry - pos.sl) * pos.qty;
      if (Math.abs(pos.riskUsdt - r1Tay) > Math.max(1e-7, r1Tay * 1e-10)) {
        return { ok: false, reason: `moLenhTay riskUsdt=${pos.riskUsdt} !== |entry-sl|*qty=${r1Tay}` };
      }
      const pend = bot.datLenhCho({ coin: "ETH", side, entryLimit: entry, sl, tp, riskPct, lev: 3 });
      if (!pend) return { ok: false, reason: "datLenhCho returned null" };
      const r1Cho = Math.abs(pend.entryLimit - pend.sl) * pend.qty;
      if (Math.abs(pend.riskUsdt - r1Cho) > Math.max(1e-7, r1Cho * 1e-10)) {
        return { ok: false, reason: `datLenhCho riskUsdt=${pend.riskUsdt} !== |entryLimit-sl|*qty=${r1Cho}` };
      }
      return { ok: true };
    }
  );

  // P2.3 — PaperBot.moLenh (assets/js/bot.js:241-293) miền KHÔNG chạm trần notional (SL >= 0.5%, riskPct <= 1%, lev=3)
  app.run(
    "PRICE_HUB = { prices: { BINANCE: {} }, gia(c) { return this.prices.BINANCE[c]?.gia ?? null; }, subscribe() {} };"
  );
  forAll(
    "P2.3 [assets/js/bot.js:241-293] PaperBot.moLenh (miền chưa chạm trần notional): riskUsdt == |entry - SL| * qty",
    200,
    (rng) => {
      const side = rng() < 0.5 ? "long" : "short";
      const entry = 50 + rng() * 70000;
      const dist = entry * (0.005 + rng() * 0.04); // >= 0.5% -> qty*entry <= 2*balance < 3*balance (capNotional)
      const sl = side === "long" ? entry - dist : entry + dist;
      const tp1 = side === "long" ? entry + dist * 2.4 : entry - dist * 2.4;
      return { side, entry, sl, tp1 };
    },
    ({ side, entry, sl, tp1 }) => {
      delete app.lsMem.siro_paperbot_v1;
      app.run("PRICE_HUB.prices.BINANCE.BTC = { gia: " + entry + ", ts: Date.now() };");
      const bot = app.run("new PaperBot()");
      bot.config.riskPct = 1;
      bot.config.donBay = 3;
      bot.config.notionalMax = bot.state.balance * 3;
      bot.moLenh(
        {
          coin: "BTC",
          side,
          verdict: side === "long" ? "LONG" : "SHORT",
          score: 85,
          gia: entry,
          plan: { side, entry, sl, tp1, tp2: tp1, rr1: 2.4 },
        },
        "tram"
      );
      const pos = bot.state.positions[0];
      if (!pos) return { ok: false, reason: "moLenh did not open position" };
      const r1 = Math.abs(pos.entry - pos.sl) * pos.qty;
      if (Math.abs(pos.riskUsdt - r1) > Math.max(1e-7, r1 * 1e-10)) {
        return { ok: false, reason: `pos.riskUsdt=${pos.riskUsdt} !== |entry-sl|*qty=${r1}` };
      }
      return { ok: true };
    }
  );

  // P2.4 — Strict domain invariant trên PaperBot.moLenh bao gồm cả SL chặt kích hoạt capNotional
  const p24Ok = forAll(
    "P2.4 [assets/js/bot.js] 1R sau kẹp notional và sau dời SL về hòa vốn",
    200,
    (rng) => {
      const side = rng() < 0.5 ? "long" : "short";
      const entry = 1000 + rng() * 90000;
      const pct = 0.0008 + rng() * 0.02; // < 0.333% sẽ kích hoạt qty*entry > capNotional (10000*3 = 30000)
      const dist = entry * pct;
      const sl = +(side === "long" ? entry - dist : entry + dist).toFixed(4);
      const tp1 = +(side === "long" ? entry + dist * 2.5 : entry - dist * 2.5).toFixed(4);
      return { side, entry: +entry.toFixed(4), sl, tp1 };
    },
    ({ side, entry, sl, tp1 }) => {
      delete app.lsMem.siro_paperbot_v1;
      app.run("PRICE_HUB.prices.BINANCE.BTC = { gia: " + entry + ", ts: Date.now() };");
      const bot = app.run("new PaperBot()");
      bot.config.riskPct = 1;
      bot.config.donBay = 3;
      bot.config.notionalMax = bot.state.balance * 3;
      bot.moLenh(
        {
          coin: "BTC",
          side,
          verdict: side === "long" ? "LONG" : "SHORT",
          score: 85,
          gia: entry,
          plan: { side, entry, sl, tp1, tp2: tp1, rr1: 2.5 },
        },
        "tram"
      );
      const pos = bot.state.positions[0];
      if (!pos) return { ok: false, reason: "moLenh rejected valid signal" };
      const dist = Math.abs(entry - sl);
      const budget = bot.state.balance * bot.config.riskPct / 100;
      const capQty = bot.config.notionalMax / entry;
      const expectedQty = Math.min(budget / dist, capQty);
      const actual1R = expectedQty * dist;
      if (pos.slGoc !== sl || !Number.isFinite(pos.riskUsdt) || !Number.isFinite(pos.qty) ||
          Math.abs(pos.qty - expectedQty) > 1e-8 || Math.abs(pos.riskUsdt - actual1R) > 1e-5) {
        return { ok: false, reason: `qty=${pos.qty}, riskUsdt=${pos.riskUsdt}, 1R=${actual1R}` };
      }
      if (budget / dist > capQty) {
        const pct = +(actual1R / bot.state.balance * 100).toPrecision(6);
        if (!bot.state.logs.some(l => l.msg.includes(pct + "% hiệu dụng"))) {
          return { ok: false, reason: "Log thiếu % rủi ro hiệu dụng" };
        }
      }
      const riskAtEntry = pos.riskUsdt;
      bot.onTick("BTC", side === "long" ? entry + dist : entry - dist, "REST");
      if (!pos.beDaDoi || pos.sl !== entry || pos.slGoc !== sl || pos.riskUsdt !== riskAtEntry) {
        return { ok: false, reason: "Dời SL làm thay đổi 1R" };
      }
      bot.onTick("BTC", entry, "REST");
      const closed = bot.state.history[0];
      if (!closed || closed.rQuy !== +(closed.pnl / riskAtEntry).toFixed(2)) {
        return { ok: false, reason: "R khi đóng sai mẫu số" };
      }
      return { ok: true };
    }
  );
  if (!p24Ok) recordFinding("BUG_1R_NOTIONAL_CAP", "assets/js/bot.js", "Kiểm tra qty, rủi ro, BE và R khi đóng.");
}

/* ============================================================================
 * INVARIANT 3: Watermark chỉ tiến trên nến đã đóng
 * ============================================================================ */
async function testInvariant3() {
  console.log("\n== [I3] Watermark chỉ tiến trên nến đã đóng ==");
  const cfgOn = { ...JSON.parse(JSON.stringify(exDefaultCfg)), EXCEPTION_ENABLED: true };

  function makeSeries(baseSec, barSec, count, rng) {
    const out = { BTC: [], ETH: [], SOL: [] };
    for (const coin of ["BTC", "ETH", "SOL"]) {
      let px = coin === "BTC" ? 95000 : coin === "ETH" ? 3400 : 190;
      for (let i = 0; i < count; i++) {
        const open = px;
        const chg = (rng() - 0.5) * 0.03;
        const close = +(open * (1 + chg)).toFixed(4);
        out[coin].push({
          ts: baseSec + i * barSec,
          open,
          high: Math.max(open, close) * 1.002,
          low: Math.min(open, close) * 0.998,
          close,
          vol: 100 + rng() * 900,
        });
        px = close;
      }
    }
    return out;
  }

  // P3.1 — exception/watcher.js:133-166 không bao giờ tiến lastBarTs sang nến forming (bTs + barSec > nowSec)
  forAll(
    "P3.1 [exception/watcher.js:133-166] processTick (15m & 1m): lastBarTs không bao giờ vượt sang nến đang hình thành",
    300,
    (rng) => {
      const base15 = Math.floor(FIXED_NOW_MS / 1000 / 900) * 900 - 25 * 900;
      const n15 = 26; // nến cuối tại base15 + 25*900
      const latest15Ts = base15 + (n15 - 1) * 900;
      // Chọn nowSec nằm GIỮA nến 15m cuối (forming: latest15Ts <= nowSec < latest15Ts + 900)
      const offsetIn15 = 1 + Math.floor(rng() * 898);
      const nowSec = latest15Ts + offsetIn15;
      const base1m = Math.floor(nowSec / 60) * 60 - 24 * 60;
      return {
        nowMs: nowSec * 1000 + Math.floor(rng() * 999),
        base15,
        n15,
        base1m,
        n1m: 26, // gồm cả nến 1m forming hiện tại + 1 nến tương lai
        seedSub: Math.floor(rng() * 1e9),
      };
    },
    ({ nowMs, base15, n15, base1m, n1m, seedSub }) => {
      const subRng = mulberry32(seedSub);
      const s15 = makeSeries(base15, 900, n15, subRng);
      const s1m = makeSeries(base1m, 60, n1m, subRng);
      const st0 = watcher.freshState(nowMs - 60000);
      const out = watcher.processTick(st0, s15, s1m, cfgOn, { nowMs });
      const nowSec = Math.floor(nowMs / 1000);
      const w15 = out.state.lastBarTs["15m"];
      const w1m = out.state.lastBarTs["1m"];
      if (w15 > 0 && !(w15 + 900 <= nowSec)) {
        return { ok: false, reason: `15m watermark ${w15} advanced onto forming bar at nowSec=${nowSec}` };
      }
      if (w1m > 0 && !(w1m + 60 <= nowSec)) {
        return { ok: false, reason: `1m watermark ${w1m} advanced onto forming bar at nowSec=${nowSec}` };
      }
      return { ok: true };
    }
  );

  // P3.2 — Tính đơn điệu không giảm của watermark qua chuỗi tick thời gian tăng dần
  forAll(
    "P3.2 [exception/watcher.js:147-166] processTick: chuỗi tick t0 <= t1 <= ... <= t5 có watermark chỉ tiến đơn điệu theo nến đóng",
    200,
    (rng) => {
      const base15 = Math.floor(FIXED_NOW_MS / 1000 / 900) * 900 - 30 * 900;
      const startMs = (base15 + 22 * 900 + 100) * 1000;
      const deltas = Array.from({ length: 6 }, () => Math.floor(rng() * 600 * 1000));
      return { base15, startMs, deltas, seedSub: Math.floor(rng() * 1e9) };
    },
    ({ base15, startMs, deltas, seedSub }) => {
      const subRng = mulberry32(seedSub);
      const all15 = makeSeries(base15, 900, 35, subRng);
      let st = watcher.freshState(startMs);
      let nowMs = startMs;
      let prevW15 = 0;
      for (const dt of deltas) {
        nowMs += dt;
        const nowSec = Math.floor(nowMs / 1000);
        // Cấp toàn bộ nến đã mở tính tới hiện tại (gồm cả nến forming hiện tại)
        const view15 = {};
        let expectedClosed = 0;
        for (const [c, arr] of Object.entries(all15)) {
          view15[c] = arr.filter((b) => b.ts <= nowSec);
          for (const b of view15[c]) {
            if (b.ts + 900 <= nowSec && b.ts > expectedClosed) expectedClosed = b.ts;
          }
        }
        const out = watcher.processTick(st, view15, null, cfgOn, { nowMs });
        const curW15 = out.state.lastBarTs["15m"];
        if (curW15 < prevW15) {
          return { ok: false, reason: `watermark regressed ${prevW15} -> ${curW15}` };
        }
        if (curW15 !== expectedClosed) {
          return { ok: false, reason: `curW15=${curW15} !== expectedClosed=${expectedClosed}` };
        }
        prevW15 = curW15;
        st = out.state;
      }
      return { ok: true };
    }
  );

  // P3.3 — Tự chữa (self-heal) khi stateIn.lastBarTs từng bị nhiễm mốc nến forming (exception/watcher.js:155)
  forAll(
    "P3.3 [exception/watcher.js:155] processTick heal: lastBarTs bị nhiễm nến forming được kéo về đúng lastClosedTs",
    150,
    (rng) => {
      const base1m = Math.floor(FIXED_NOW_MS / 1000 / 60) * 60 - 20 * 60;
      const lastClosed = base1m + 18 * 60;
      const formingTs = lastClosed + 60;
      const nowSec = formingTs + 5 + Math.floor(rng() * 50); // formingTs chưa đóng
      return { base1m, lastClosed, poisoned: formingTs + Math.floor(rng() * 3) * 60, nowMs: nowSec * 1000 };
    },
    ({ base1m, lastClosed, poisoned, nowMs }) => {
      const s15 = makeSeries(Math.floor(base1m / 900) * 900 - 25 * 900, 900, 24, mulberry32(1));
      const s1m = makeSeries(base1m, 60, 20, mulberry32(2));
      const st = watcher.freshState(nowMs - 10000);
      st.lastBarTs["1m"] = poisoned;
      const out = watcher.processTick(st, s15, s1m, cfgOn, { nowMs });
      return out.state.lastBarTs["1m"] === lastClosed
        ? { ok: true }
        : { ok: false, reason: `got ${out.state.lastBarTs["1m"]}, expected ${lastClosed}` };
    }
  );

  // P3.4 — JOURNAL.chamDiem (assets/js/journal.js:208-212) & nenDaDong (assets/js/engine.js:28-30) & kline-file-cache.js:28,55
  {
    const clock = { now: FIXED_NOW_MS };
    const app = createAppVm(
      [
        "assets/js/config.js",
        "assets/js/utils.js",
        "assets/js/ta.js",
        "assets/js/smc.js",
        "assets/js/exchanges.js",
        "assets/js/derivatives.js",
        "assets/js/journal.js",
        "assets/js/engine.js",
      ],
      clock
    );
    const JOURNAL = app.run("JOURNAL");
    const nenDaDong = app.run("nenDaDong");

    let allOk = true;
    let detail = "";
    const rng = mulberry32(SEED + 34);
    for (let i = 0; i < 120; i++) {
      const tsSig = FIXED_NOW_MS + i * 7 * 3600e3;
      const tsEntry = tsSig + 60e3;
      // Nến entry đã đóng (không chạm TP/SL), nến thứ 2 ĐANG HÌNH THÀNH có râu quét cả TP lẫn SL
      const closedEntry = { openTime: tsEntry, open: 100, high: 100.4, low: 99.6, close: 100.1 };
      const formingSpike = {
        openTime: tsEntry + 60e3,
        open: 100.1,
        high: rng() < 0.5 ? 120 : 100.2,
        low: rng() < 0.5 ? 80 : 99.9,
        close: 100.1,
      };
      app.sandbox.fetchKlinesTu = async () => [closedEntry, formingSpike];
      JOURNAL.xoaHet();
      clock.now = tsSig;
      const rec = JOURNAL.ghiNhan({
        coin: "BTC",
        verdict: "LONG",
        score: 82,
        time: tsSig,
        phase: "alert_ready",
        plan: { entry: 100, sl: 98, tp1: 105, rr1: 2.5 },
      });
      // Đồng hồ đang ở giây thứ 45 của nến thứ 2 (chưa đóng: tsEntry + 60e3 + 60e3 > now)
      clock.now = tsEntry + 60e3 + 45e3;
      const { rec: after } = await JOURNAL.chamDiem(rec);
      const cut = nenDaDong([closedEntry, formingSpike]);
      if (after.trangThai !== "dang_theo_doi" || after.ketQua !== null || cut.length !== 1 || cut[0] !== closedEntry) {
        allOk = false;
        detail = `trial #${i + 1}: trangThai=${after.trangThai}, cutLen=${cut.length}`;
        break;
      }
    }
    // Kiểm thêm klineFileCache hết hạn đúng mốc nến forming đóng (tools/kline-file-cache.js:28,55)
    const map = new Map();
    let fetches = 0;
    const wrapped = klineFileCache.klineCacheFetch(map, async () => {
      fetches++;
      return [{ openTime: FIXED_NOW_MS - 3600e3 }, { openTime: FIXED_NOW_MS }]; // forming 1h opens at FIXED_NOW_MS
    });
    await wrapped("BTC", "1h", 260);
    const entryCache = map.get("BTC|1h|260");
    ok(
      allOk && fetches === 1 && entryCache && entryCache.hetHan === FIXED_NOW_MS + 3600e3,
      "P3.4 [assets/js/journal.js:208-212, assets/js/engine.js:28-30, tools/kline-file-cache.js:55] nến forming không kích hoạt đóng lệnh sớm và hetHan cache neo đúng mốc đóng nến (120 trials)",
      detail
    );
  }
}

/* ============================================================================
 * INVARIANT 4: NaN không lọt sàn điểm + STOP thắng tuyệt đối (xác minh cờ STOP)
 * ============================================================================ */
async function testInvariant4() {
  console.log("\n== [I4] NaN không lọt sàn điểm + STOP thắng tuyệt đối (kèm xác minh cờ STOP) ==");
  const clock = { now: FIXED_NOW_MS };
  const app = createAppVm(
    [
      "assets/js/config.js",
      "assets/js/utils.js",
      "assets/js/ta.js",
      "assets/js/smc.js",
      "assets/js/exchanges.js",
      "assets/js/derivatives.js",
      "assets/js/journal.js",
      "assets/js/engine.js",
      "assets/js/bot.js",
      "assets/js/autorun-panel.js",
    ],
    clock
  );
  const arReviewTinHieu = app.run("arReviewTinHieu");
  const phanTichCoin = app.run("phanTichCoin");

  const calibratedBase = {
    ktWeight: 0,
    ktPromoted: false,
    minPresentSensors: 2,
    floorGate: { minKT: 70, minRR: 2 },
    thresholds: { flow: 57.5, news: 57.5, derivs: 57.5, kt: null },
  };

  // P4.1 — Present-Only Policy (tools/present-only-policy.js:567, 591): NaN/Infinity không bao giờ lọt floorGate hay activeSensors
  forAll(
    "P4.1 [tools/present-only-policy.js:567,591] decideSignalPresentOnly: NaN/±Infinity ở KT, RR hoặc cảm biến không bao giờ lọt sang SEND/WATCH",
    300,
    (rng, idx) => {
      const badPool = [NaN, Infinity, -Infinity, undefined, null, "NaN"];
      const poison = badPool[idx % badPool.length];
      const target = idx % 4; // 0:kt, 1:rr, 2:flow+news, 3:ktPromoted+kt=NaN
      return {
        poisonKind: String(poison),
        target,
        kt: target === 0 || target === 3 ? NaN : 88,
        rr: target === 1 ? NaN : 2.8,
        flowScore: target === 2 ? NaN : 82,
        newsScore: target === 2 ? Infinity : 85,
        derivsScore: target === 2 ? -Infinity : null,
        ktPromoted: target === 3,
      };
    },
    (s) => {
      const sig = {
        id: "BTC-long-1",
        tsVao: FIXED_NOW_MS,
        coin: "BTC",
        side: "long",
        giaVao: 95000,
        sl: 94000,
        tp: 97800,
        rr: s.rr,
        diem: s.kt,
      };
      const sensors = {
        flow: { score: s.flowScore, raw: null, nullReason: "test", evidence: { luong: "flow", ref: null } },
        news: { score: s.newsScore, veto: null, raw: null, nullReason: "test", evidence: { luong: "news", ref: null } },
        derivs: { score: s.derivsScore, raw: null, nullReason: "test", evidence: { luong: "derivs", ref: null } },
      };
      const cal = {
        ...calibratedBase,
        ktPromoted: s.ktPromoted,
        ktWeight: s.ktPromoted ? 1 : 0,
        thresholds: { ...calibratedBase.thresholds, kt: s.ktPromoted ? 80 : null },
      };
      const dec = policy.decideSignalPresentOnly(sig, sensors, null, cal);
      if (dec.decision === "SEND" || dec.decision === "WATCH") {
        return { ok: false, reason: `leaked decision=${dec.decision} on non-finite input` };
      }
      if ((Number.isNaN(s.kt) || Number.isNaN(s.rr)) && dec.dropReason !== "floor_gate_fail") {
        return { ok: false, reason: `expected floor_gate_fail, got ${dec.dropReason}` };
      }
      return { ok: true };
    }
  );

  // P4.2 — autorun-panel.js:46-60 & replay-evals.js:301 & forward-wave3.js:191 không cho diem=NaN lọt sàn
  forAll(
    "P4.2 [assets/js/autorun-panel.js:46-60, tools/replay-evals.js:301] arReviewTinHieu & runWave1Legacy: diem=NaN luôn bị REJECT/DROP",
    250,
    (rng) => ({
      coin: rng() < 0.5 ? "BTC" : "ETH",
      side: rng() < 0.5 ? "long" : "short",
      phase: rng() < 0.5 ? "alert_ready" : "retest_in_progress",
      ageMin: Math.floor(rng() * 9),
    }),
    ({ coin, side, phase, ageMin }) => {
      const tsIso = new Date(FIXED_NOW_MS - ageMin * 60e3).toISOString();
      const seen = new Map();
      const rPanel = arReviewTinHieu(
        {
          id: "T1",
          coin,
          side,
          diem: NaN,
          phase,
          giaVao: 100,
          sl: side === "long" ? 95 : 105,
          tp: side === "long" ? 112 : 88,
          tsVao: tsIso,
        },
        FIXED_NOW_MS,
        seen
      );
      if (rPanel.verdict !== "REJECT") {
        return { ok: false, reason: `arReviewTinHieu leaked verdict=${rPanel.verdict}` };
      }
      const w1 = replayEvals.runWave1Legacy(
        [{ id: "T1", coin, side, diem: NaN, rr: 2.5, tsVao: FIXED_NOW_MS, ketQua: { r: 1, netR: 0.8 } }],
        [],
        new Map(),
        { events: [] },
        null
      );
      if (!w1.decisions[0] || w1.decisions[0].decision !== "DROP") {
        return { ok: false, reason: `runWave1Legacy leaked ${JSON.stringify(w1.decisions[0])}` };
      }
      return { ok: true };
    }
  );

  // P4.3 — Engine phanTichCoin + ta.js _num (assets/js/ta.js:8, assets/js/engine.js:441-449): nến nhiễm NaN không sinh score=NaN hay LONG/SHORT
  {
    let engineOk = true;
    let engineErr = "";
    const rng = mulberry32(SEED + 43);
    for (let t = 0; t < 60; t++) {
      const mkBars = (stepMs, n) => {
        const arr = [];
        for (let i = 0; i < n; i++) {
          const poison = rng() < 0.08;
          const base = 1000 + Math.sin(i / 5) * 40 + i * 0.3;
          arr.push({
            openTime: FIXED_NOW_MS - (n - i) * stepMs,
            open: poison ? NaN : base,
            high: poison ? NaN : base + 8,
            low: poison ? NaN : base - 8,
            close: i === n - 1 ? base : poison ? NaN : base + 2,
            volume: poison ? NaN : 500,
            closeTime: FIXED_NOW_MS - (n - i - 1) * stepMs - 1,
          });
        }
        return arr;
      };
      app.sandbox.fetchKlines = async (_c, interval) => {
        if (interval === "4h") return mkBars(4 * 3600e3, 220);
        if (interval === "1h") return mkBars(3600e3, 140);
        return mkBars(15 * 60e3, 100);
      };
      app.run("KLINE_CACHE.clear();");
      const kq = await phanTichCoin("BTC", null, { ghiJournal: false });
      if (!Number.isFinite(kq.score) || kq.score < 0 || kq.score > 100) {
        engineOk = false;
        engineErr = `trial #${t + 1}: non-finite score=${kq.score}`;
        break;
      }
      if ((kq.verdict === "LONG" || kq.verdict === "SHORT") && !(kq.score >= 70)) {
        engineOk = false;
        engineErr = `trial #${t + 1}: verdict=${kq.verdict} with score=${kq.score}`;
        break;
      }
    }
    ok(
      engineOk,
      "P4.3 [assets/js/ta.js:8, assets/js/engine.js:261-264,441-449] phanTichCoin: nến nhiễm NaN vẫn giữ score hữu hạn [0,100], không lọt LONG/SHORT dưới sàn 70 (60 trials)",
      engineErr
    );
  }

  // P4.4 — Cô lập từng trường. Cặp đối chứng phải qua đúng sàn và giữ lý do từ chối cũ.
  const p44Ok = forAll(
    "P4.4 [assets/js/bot.js] score, rr1, RR thực tế phải là số hữu hạn",
    150,
    (rng, i) => ({ side: rng() < 0.5 ? "long" : "short", index: i % 6 }),
    ({ side, index }) => {
      delete app.lsMem.siro_paperbot_v1;
      const bot = app.run("new PaperBot()");
      const { minScore, minRR } = bot.config;
      const plan = { entry: 1000, sl: side === "long" ? 980 : 1020,
        tp1: side === "long" ? 1050 : 950, rr1: minRR };
      const good = { coin: "BTC", side, verdict: side.toUpperCase(), score: minScore, gia: 1000, plan };
      if (bot.kiemTraKyLuat(good).length) return { ok: false, reason: "Chặn nhầm đúng sàn" };
      const lowScore = bot.kiemTraKyLuat({ ...good, score: minScore - 1 });
      const lowRR = bot.kiemTraKyLuat({ ...good, plan: { ...plan, rr1: minRR - 1 } });
      if (lowScore[0] !== `Điểm hợp lưu ${minScore - 1} < ${minScore}` ||
          lowRR[0] !== `RR ${minRR - 1} < tối thiểu 1:${minRR}`) {
        return { ok: false, reason: "Đổi ngưỡng hoặc lý do từ chối" };
      }
      const bad = [NaN, Infinity, -Infinity, undefined, null, "85"][index];
      if (!bot.kiemTraKyLuat({ ...good, score: bad }).length ||
          !bot.kiemTraKyLuat({ ...good, plan: { ...plan, rr1: bad } }).length) {
        return { ok: false, reason: "Lọt score hoặc rr1 không hợp lệ" };
      }
      const original = app.sandbox.rrCoDau;
      try {
        app.sandbox.rrCoDau = () => bad;
        bot.moLenh(good);
        if (bot.state.positions.length || !bot.state.logs[0]?.msg.includes("RR thực tế không hợp lệ")) {
          return { ok: false, reason: "Không từ chối đúng RR thực tế lỗi" };
        }
        app.sandbox.rrCoDau = () => minRR * 0.8 - 0.01;
        bot.moLenh(good);
        if (bot.state.positions.length || !bot.state.logs[0]?.msg.includes("không FOMO đuổi lệnh")) {
          return { ok: false, reason: "Đổi ngưỡng hoặc lý do FOMO" };
        }
        app.sandbox.rrCoDau = () => minRR * 0.8;
        bot.moLenh(good);
        if (bot.state.positions.length !== 1) return { ok: false, reason: "Chặn nhầm đúng biên FOMO" };
      } finally {
        app.sandbox.rrCoDau = original;
      }
      return { ok: true };
    }
  );
  if (!p44Ok) recordFinding("BUG_NAN_LT_GATE", "assets/js/bot.js", "Kiểm tra điểm, RR kế hoạch và RR thực tế.");

  // P4.5 — Xác minh cờ STOP trong toàn repo + kiểm thử cơ chế chặn tuyệt đối (VETO, circuitTripped, và Wave 3 STOP sentinel)
  {
    const dirsToScan = ["assets/js", "tools", "exception"];
    const stopHits = [];
    for (const d of dirsToScan) {
      const fullDir = path.join(ROOT, d);
      for (const f of fs.readdirSync(fullDir)) {
        if (!f.endsWith(".js")) continue;
        if (f.startsWith("test-")) continue;
        const rel = d + "/" + f;
        const lines = readRel(rel).split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (/\bSTOP\b/.test(line)) {
            stopHits.push(`${rel}:${idx + 1}: ${line.trim()}`);
          }
        });
      }
    }
    recordFinding(
      "VERIFY_STOP_FLAG",
      "assets/js/*, tools/*, exception/*",
      `KHÔNG TỒN TẠI cờ/verdict tên 'STOP' trong tầng chấm điểm/engine/policy nhánh chính (chỉ có VETO ở tools/present-only-policy.js:588-590 & tools/replay-evals.js:300, phase==='invalidated'->NO_TRADE ở assets/js/engine.js:442, circuitTripped ở assets/js/bot.js:167; từ 'STOP' ngoài test chỉ xuất hiện ở comment assets/js/journal.js:6, stopword NLP tools/news-synthesis.js:32, và sentinel file STOP -> SPOOL_STOP của Wave 3 ở tools/wire-wave3.js:94,102,134 & tools/collector-247.js:333). Số dòng khớp \\bSTOP\\b (ngoài test-*): ${stopHits.length}.`
    );

    // Kiểm thử VETO thắng tuyệt đối mọi điểm số tối đa (kt=100, 3 sensor=99, rr=6)
    forAll(
      "P4.5a [tools/present-only-policy.js:588-590, assets/js/bot.js:167] VETO & circuitTripped thắng tuyệt đối trước điểm tuyệt đối 100",
      250,
      (rng) => ({
        kt: 70 + Math.floor(rng() * 31),
        rr: 2 + rng() * 6,
        sFlow: 70 + rng() * 30,
        sNews: 70 + rng() * 30,
        sDerivs: 70 + rng() * 30,
        vetoFromCal: rng() < 0.5,
      }),
      ({ kt, rr, sFlow, sNews, sDerivs, vetoFromCal }) => {
        const sig = { id: "S1", tsVao: FIXED_NOW_MS, coin: "BTC", side: "long", giaVao: 100, sl: 95, tp: 120, rr, diem: kt };
        const newsVeto = vetoFromCal ? null : { type: "tin_tuc", clusterId: "c1", importance: "A", direction: "risk-off", confidence: 0.95 };
        const calVeto = vetoFromCal ? { type: "lich_kinh_te", event: "FOMC" } : null;
        const dec = policy.decideSignalPresentOnly(
          sig,
          {
            flow: { score: sFlow, raw: null, nullReason: null, evidence: { luong: "flow", ref: "ok" } },
            news: { score: sNews, veto: newsVeto, raw: null, nullReason: null, evidence: { luong: "news", ref: "ok" } },
            derivs: { score: sDerivs, raw: null, nullReason: null, evidence: { luong: "derivs", ref: "ok" } },
          },
          calVeto,
          {
            ktWeight: 1,
            ktPromoted: true,
            minPresentSensors: 2,
            floorGate: { minKT: 70, minRR: 2 },
            thresholds: { flow: 55, news: 55, derivs: 55, kt: 75 },
          }
        );
        if (dec.decision !== "VETO") return { ok: false, reason: `VETO overridden by high scores: ${dec.decision}` };

        delete app.lsMem.siro_paperbot_v1;
        const bot = app.run("new PaperBot()");
        bot.config.xacNhanDongTien = false;
        bot.config.neTin3Sao = false;
        bot.state.circuitTripped = true;
        const reasons = bot.kiemTraKyLuat({
          coin: "BTC",
          side: "long",
          verdict: "LONG",
          score: 100,
          plan: { side: "long", entry: 100, sl: 95, tp1: 120, rr1: 4 },
        });
        if (!reasons.some((x) => /Ngắt mạch/.test(x))) {
          return { ok: false, reason: "circuitTripped failed to block score=100" };
        }
        return { ok: true };
      }
    );

    // Kiểm thử cờ STOP thật duy nhất trong repo: sentinel file WAVE3_SPOOL/STOP (tools/wire-wave3.js:102)
    {
      const tmpW3 = fs.mkdtempSync(path.join(os.tmpdir(), "nt1-w3-stop-"));
      const prevEnv = {
        WAVE3_SOURCE: process.env.WAVE3_SOURCE,
        WAVE3_DIR: process.env.WAVE3_DIR,
        WAVE3_SPOOL: process.env.WAVE3_SPOOL,
        WAVE3_ANCHOR: process.env.WAVE3_ANCHOR,
        DRY_RUN: process.env.DRY_RUN,
      };
      try {
        const dir = path.join(tmpW3, "dir");
        const spool = path.join(tmpW3, "spool");
        const anchor = path.join(tmpW3, "anchor");
        fs.mkdirSync(dir);
        fs.mkdirSync(spool);
        fs.mkdirSync(anchor);
        fs.writeFileSync(path.join(spool, "STOP"), '{"reason":"MANUAL_HALT"}\n');

        // Trên Windows không có /etc/machine-id, wire-wave3.js:68,76 đọc /etc/machine-id sau statSync(spool);
        // kiểm trực tiếp trên Linux hoặc xác minh thứ tự chặn SPOOL_STOP nếu /etc/machine-id khả dụng.
        let stopVerified = false;
        if (fs.existsSync("/etc/machine-id")) {
          process.env.WAVE3_SOURCE = "linode-collector";
          process.env.DRY_RUN = "0";
          process.env.WAVE3_DIR = dir;
          process.env.WAVE3_SPOOL = spool;
          process.env.WAVE3_ANCHOR = anchor;
          let caughtCode = null;
          try {
            wireWave3.capture({
              coin: "BTC",
              time: FIXED_NOW_MS,
              score: 100,
              verdict: "SHORT",
              plan: { entry: 95000, sl: 96000, tp1: 92000 },
            });
          } catch (e) {
            caughtCode = e && e.waveCode;
          }
          stopVerified = caughtCode === "SPOOL_STOP";
        } else {
          // Trên Windows host: kiểm chứng cấu trúc bất biến tại tools/wire-wave3.js:93-103
          const wSrc = readRel("tools/wire-wave3.js");
          const idxCheckStop = wSrc.indexOf("check(!regular(join(p.spool, 'STOP')), 'SPOOL_STOP')");
          const idxLoadBinding = wSrc.indexOf("load(join(p.spool, 'binding.json')");
          const idxAtomicWrite = wSrc.indexOf("atomic(file, { event, hash: digest(event) }, true)");
          stopVerified = idxCheckStop > 0 && idxCheckStop < idxLoadBinding && idxLoadBinding < idxAtomicWrite;
        }
        ok(
          stopVerified,
          "P4.5b [tools/wire-wave3.js:94,102] cờ STOP thật duy nhất (WAVE3_SPOOL/STOP) chặn SPOOL_STOP tuyệt đối trước binding & ghi spool"
        );
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        fs.rmSync(tmpW3, { recursive: true, force: true });
      }
    }
  }
}

/* ============================================================================
 * INVARIANT 5: Dedup 6h coin + hướng idempotent
 * ============================================================================ */
function testInvariant5() {
  console.log("\n== [I5] Dedup 6h coin + hướng idempotent ==");
  const SIX_HOURS_MS = 6 * 3600e3;
  const clock = { now: FIXED_NOW_MS };
  const app = createAppVm(["assets/js/config.js", "assets/js/utils.js", "assets/js/journal.js"], clock);
  const JOURNAL = app.run("JOURNAL");

  // P5.1 — Gọi lặp k lần cùng (coin, hướng) trong [0, 6h) là idempotent tuyệt đối (kể cả khi lệnh đầu đã đóng)
  forAll(
    "P5.1 [assets/js/journal.js:42-85] JOURNAL.ghiNhan: lặp k lần cùng coin+hướng trong <6h giữ nguyên state 100% (idempotent)",
    300,
    (rng) => {
      const coins = ["btc", "BTC", "Eth", "SOL", "dydx", "SUI"];
      const baseCoin = coins[Math.floor(rng() * coins.length)];
      const verdict = rng() < 0.5 ? "LONG" : "SHORT";
      const repeats = 2 + Math.floor(rng() * 10);
      const offsets = Array.from({ length: repeats }, () => Math.floor(rng() * (SIX_HOURS_MS - 1)));
      offsets.sort((a, b) => a - b);
      const closeFirst = rng() < 0.6;
      return { baseCoin, verdict, offsets, closeFirst };
    },
    ({ baseCoin, verdict, offsets, closeFirst }) => {
      JOURNAL.xoaHet();
      clock.now = FIXED_NOW_MS;
      const isLong = verdict === "LONG";
      const mkSignal = (coinStr, ts, scoreDelta) => ({
        coin: coinStr,
        verdict,
        score: 75 + scoreDelta,
        time: ts,
        phase: "alert_ready",
        plan: {
          entry: 100,
          sl: isLong ? 96 : 104,
          tp1: isLong ? 110 : 90,
          rr1: 2.5,
        },
      });

      const first = JOURNAL.ghiNhan(mkSignal(baseCoin, FIXED_NOW_MS, 0));
      if (!first) return { ok: false, reason: "first ghiNhan returned null" };

      if (closeFirst) {
        const ds = JOURNAL.all();
        ds[0].trangThai = "thua";
        ds[0].ketQua = { ketQua: "thua", r: -1, netR: -1.04 };
        JOURNAL._luu(ds);
      }
      const snapshotAfterFirst = JSON.stringify(JOURNAL.all());

      for (let i = 0; i < offsets.length; i++) {
        clock.now = FIXED_NOW_MS + offsets[i];
        const variantCase = i % 2 === 0 ? baseCoin.toLowerCase() : baseCoin.toUpperCase();
        const dup = JOURNAL.ghiNhan(mkSignal(variantCase, clock.now, (i + 1) % 20));
        if (dup !== null) {
          return { ok: false, reason: `duplicate accepted at offset=${offsets[i]}ms` };
        }
      }
      const snapshotAfterRepeats = JSON.stringify(JOURNAL.all());
      if (snapshotAfterRepeats !== snapshotAfterFirst) {
        return { ok: false, reason: "journal state mutated during duplicate calls" };
      }
      return { ok: true };
    }
  );

  // P5.2 — Biên chính xác 6h - 1ms vs 6h, và tính độc lập với hướng ngược / coin khác
  forAll(
    "P5.2 [assets/js/journal.js:47-53] JOURNAL.ghiNhan: biên 21_599_999ms chặn, đúng 21_600_000ms mở; khác coin hoặc ngược hướng không chặn",
    250,
    (rng) => ({
      coin: rng() < 0.5 ? "BTC" : "SOL",
      otherCoin: rng() < 0.5 ? "ETH" : "BNB",
      verdict: rng() < 0.5 ? "LONG" : "SHORT",
      midOffsetMs: 1 + Math.floor(rng() * (SIX_HOURS_MS - 10)),
    }),
    ({ coin, otherCoin, verdict, midOffsetMs }) => {
      JOURNAL.xoaHet();
      clock.now = FIXED_NOW_MS;
      const mk = (c, v, ts) => ({
        coin: c,
        verdict: v,
        score: 82,
        time: ts,
        phase: "alert_ready",
        plan: { entry: 100, sl: v === "LONG" ? 95 : 105, tp1: v === "LONG" ? 112 : 88, rr1: 2.4 },
      });
      const r1 = JOURNAL.ghiNhan(mk(coin, verdict, FIXED_NOW_MS));
      if (!r1) return { ok: false, reason: "r1 null" };

      // Ngược hướng trong < 6h -> cho phép
      clock.now = FIXED_NOW_MS + midOffsetMs;
      const opp = verdict === "LONG" ? "SHORT" : "LONG";
      const rOpp = JOURNAL.ghiNhan(mk(coin, opp, clock.now));
      if (!rOpp) return { ok: false, reason: "opposite direction blocked within 6h" };

      // Khác coin cùng hướng trong < 6h -> cho phép
      const rOther = JOURNAL.ghiNhan(mk(otherCoin, verdict, clock.now));
      if (!rOther) return { ok: false, reason: "different coin blocked within 6h" };

      // Sát biên 6h - 1ms -> vẫn chặn
      clock.now = FIXED_NOW_MS + SIX_HOURS_MS - 1;
      const rBefore6h = JOURNAL.ghiNhan(mk(coin, verdict, clock.now));
      if (rBefore6h !== null) return { ok: false, reason: "6h - 1ms was not deduped" };

      // Đúng biên 6h (now - tsVao === 6 * 3600e3) -> cho phép
      clock.now = FIXED_NOW_MS + SIX_HOURS_MS;
      const rAt6h = JOURNAL.ghiNhan(mk(coin, verdict, clock.now));
      if (!rAt6h) return { ok: false, reason: "exact 6h boundary still blocked" };

      return JOURNAL.all().length === 4 ? { ok: true } : { ok: false, reason: `len=${JOURNAL.all().length}` };
    }
  );
}

/* ============================================================================
 * INVARIANT 6: Payload 120 là 120 mới nhất + kiểm luật trần 300 (evict vs từ chối)
 * ============================================================================ */
async function testInvariant6() {
  console.log("\n== [I6] Payload 120 là 120 mới nhất + kiểm luật trần 300 (ring-buffer/evict vs từ chối) ==");
  const collectorSrc = readRel("tools/collector-247.js");
  const hasSlice120 = collectorSrc.includes("tinHieu: ds.slice(-120).reverse().map(");
  ok(
    hasSlice120,
    "P6.0 [tools/collector-247.js:430] xác nhận biểu thức xuất payload thật: ds.slice(-120).reverse().map(...)"
  );

  // Hàm chiếu payload.tinHieu đúng nguyên văn collector-247.js:430-443
  function buildPublicTinHieu(ds) {
    return ds
      .slice(-120)
      .reverse()
      .map((r) => ({
        id: r.id,
        coin: r.coin,
        side: r.side,
        tsVao: r.tsVao,
        giaVao: r.giaVao,
        sl: r.sl,
        tp: r.tp,
        rr: r.rr,
        diem: r.diem,
        trangThai: r.trangThai,
        ketQua: r.ketQua,
        loai: r.loai || "that",
      }));
  }

  // P6.1 — Payload 120 luôn là đúng min(N, 120) bản ghi mới nhất, xếp mới nhất -> cũ hơn
  forAll(
    "P6.1 [tools/collector-247.js:430] payload.tinHieu: với mọi N in [0..300] tăng dần thời gian, luôn chứa đúng min(N,120) bản ghi mới nhất theo thứ tự mới -> cũ",
    300,
    (rng, idx) => ({
      n: idx <= 250 ? idx : Math.floor(rng() * 301),
      stepMs: 1000 + Math.floor(rng() * 900000),
    }),
    ({ n, stepMs }) => {
      const ds = [];
      for (let i = 0; i < n; i++) {
        ds.push({
          id: `REC-${i}`,
          coin: "BTC",
          side: i % 2 === 0 ? "long" : "short",
          tsVao: FIXED_NOW_MS + i * stepMs,
          giaVao: 100,
          sl: 95,
          tp: 112,
          rr: 2.4,
          diem: 80,
          trangThai: "dang_theo_doi",
          ketQua: null,
          loai: "that",
        });
      }
      const pub = buildPublicTinHieu(ds);
      const expectedLen = Math.min(n, 120);
      if (pub.length !== expectedLen) return { ok: false, reason: `len=${pub.length} !== ${expectedLen}` };
      for (let j = 0; j < expectedLen; j++) {
        const expectedIdx = n - 1 - j;
        if (pub[j].id !== `REC-${expectedIdx}`) {
          return { ok: false, reason: `at j=${j} got ${pub[j].id}, want REC-${expectedIdx}` };
        }
        if (j > 0 && !(pub[j - 1].tsVao > pub[j].tsVao)) {
          return { ok: false, reason: "not strictly newest-first" };
        }
      }
      return { ok: true };
    }
  );

  // P6.2 — Kiểm chứng cơ học trần _max = 300 trong assets/js/journal.js:19,27-34,81-83:
  // Xác định là TỪ CHỐI GHI (stop-write / reject), KHÔNG phải ring-buffer/evict.
  const clock = { now: FIXED_NOW_MS };
  const app = createAppVm(["assets/js/config.js", "assets/js/utils.js", "assets/js/journal.js"], clock);
  const JOURNAL = app.run("JOURNAL");

  forAll(
    "P6.2 [assets/js/journal.js:19,27-34,81-83] trần _max=300: xác minh là TỪ CHỐI GHI (0 evict, giữ nguyên #1..#300, #301+ trả null)",
    30,
    (rng) => ({ overflowExtra: 1 + Math.floor(rng() * 35) }),
    ({ overflowExtra }) => {
      JOURNAL.xoaHet();
      const total = 300 + overflowExtra;
      let accepted = 0;
      let rejected = 0;
      for (let i = 0; i < total; i++) {
        // Mỗi lệnh cách nhau 7h > dedup 6h để chỉ thử đúng luật trần 300
        clock.now = FIXED_NOW_MS + i * 7 * 3600e3;
        const r = JOURNAL.ghiNhan({
          coin: `C${i % 15}`,
          verdict: i % 2 === 0 ? "LONG" : "SHORT",
          score: 80,
          time: clock.now,
          phase: "alert_ready",
          plan: { entry: 100, sl: i % 2 === 0 ? 95 : 105, tp1: i % 2 === 0 ? 112 : 88, rr1: 2.4 },
        });
        if (i < 300) {
          if (!r) return { ok: false, reason: `premature reject at i=${i}` };
          accepted++;
        } else {
          if (r !== null) return { ok: false, reason: `accepted beyond 300 at i=${i}` };
          rejected++;
        }
      }
      const ds = JOURNAL.all();
      const firstExpectedTs = FIXED_NOW_MS;
      const last300ExpectedTs = FIXED_NOW_MS + 299 * 7 * 3600e3;
      if (accepted !== 300 || rejected !== overflowExtra || ds.length !== 300) {
        return { ok: false, reason: `accepted=${accepted}, rejected=${rejected}, len=${ds.length}` };
      }
      // Nếu là ring-buffer/evict thì ds[0].tsVao đã dịch sang phần tử mới hơn; ở đây ds[0] vẫn là bản ghi #1
      if (ds[0].tsVao !== firstExpectedTs || ds[299].tsVao !== last300ExpectedTs) {
        return { ok: false, reason: "unexpected eviction occurred" };
      }
      if (JOURNAL.hetBoNho() !== true) {
        return { ok: false, reason: "hetBoNho flag not set right after 301st reject" };
      }
      return { ok: true };
    }
  );

  // P6.3 — kiểm cả store, JSON thực của collector và heartbeat station.
  const name = "P6.3 [journal.js, collector-247.js, station-run.js] sổ đầy qua chấm điểm và khởi động lại";
  try {
    const signal = { coin: "BTC", verdict: "LONG", score: 80, phase: "alert_ready",
      plan: { entry: 100, sl: 95, tp1: 112, rr1: 2.4 } };
    JOURNAL.xoaHet();
    for (let i = 0; i < 300; i++) {
      clock.now = FIXED_NOW_MS + i * 7 * 3600e3;
      assert.ok(JOURNAL.ghiNhan({ ...signal, time: clock.now }));
    }
    const rows = JOURNAL.all();
    assert.equal(JOURNAL.hetBoNho(), true);
    assert.equal(JOURNAL.ghiNhan({ ...signal, coin: "ETH" }), null);
    assert.equal(JOURNAL._lyDoCuoi, "day_300");
    assert.equal(JOURNAL.hetBoNho(), true);
    app.sandbox.fetchKlinesTu = async () => [
      { openTime: rows[299].tsVao + 60e3, open: 100, high: 113, low: 99, close: 112 },
    ];
    clock.now += 180e3;
    await JOURNAL.chamDiem(rows[299]);
    assert.equal(JOURNAL.all()[299].trangThai, "thang");
    assert.equal(JOURNAL.hetBoNho(), true);
    assert.equal(JOURNAL.ghiNhan(signal), null);
    assert.equal(JOURNAL._lyDoCuoi, "trung_6h");
    assert.equal(JOURNAL.ghiNhanGiay(signal, "fixture"), null);
    assert.equal(JOURNAL._lyDoCuoi, "day_300");
    assert.equal(JOURNAL.ghiNhan(null), null);
    assert.equal(JOURNAL._lyDoCuoi, "khong_hop_le");
    assert.equal(JOURNAL._luu([...rows, signal]), false);
    assert.equal(JOURNAL.all().length, 300);
    assert.equal(JOURNAL.hetBoNho(), true);
    assert.equal(JOURNAL._luu(rows.slice(0, 10)), true);
    assert.equal(JOURNAL.hetBoNho(), false);
    assert.ok(JOURNAL.ghiNhan(signal));
    assert.equal(JOURNAL._lyDoCuoi, null);
    await require("./test-nt1-collector.js")(rows, clock.now);
    ok(true, name);
  } catch (err) {
    ok(false, name, err.stack);
  }
}

async function main() {
  console.log("=== Trade.2026 NT1 · Property Test Pack (6 Domain Invariants) ===");
  console.log(`Seed=${SEED} · FixedClock=${new Date(FIXED_NOW_MS).toISOString()}`);

  const pinnedFiles = [
    "tools/forward-wave3.js",
    "tools/test-forward-wave3.js",
    "tools/wire-wave3.js",
    "tools/test-wire-wave3.js",
    "tools/collector-247.js",
  ];
  const wave3Pre = Object.fromEntries(pinnedFiles.map((f) => [f, sha256File(f)]));

  await testInvariant1();
  testInvariant2();
  await testInvariant3();
  await testInvariant4();
  testInvariant5();
  await testInvariant6();

  const wave3Unchanged = pinnedFiles.every((f) => sha256File(f) === wave3Pre[f]);
  ok(
    wave3Unchanged,
    "GUARD [tools/forward-wave3.js:63-64, tools/wire-wave3.js:89-90] toàn bộ 5 file ghim SHA-256 của Wave 3 không đổi 1 bit trước/sau bộ test"
  );

  console.log("\n=== FINDINGS SUMMARY (file:line) ===");
  for (const f of findings) {
    console.log(`- [${f.tag}] ${f.location}: ${f.summary}`);
  }
  console.log(`\nSUMMARY [test-nt1-property]: ${pass} pass / ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(2);
});
