/* Trade.2026 — node tools/test-chart-ta.js. DOM, đồng hồ và dữ liệu giả lập. */
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");
const M = 900000, T = Date.UTC(2026, 1, 1, 16, 45);
const flush = () => new Promise(resolve => setImmediate(resolve));

function data(coin = "BTC", time = T) {
  const m = Math.floor(time / M) * M;
  return {
    coin, time, gia: 100, side: "short", verdict: "SHORT", score: 86, phaseLabel: "Pha thử",
    plan: { side: "short", entry: 101, sl: 110, tp1: 83, tp2: 74 },
    htf: { bias: "bearish", ema50: 106, ema200: 9999 },
    mtf: { poc: 96, eq: { eqh: [{ gia: 104 }], eql: [{ gia: 91 }] } },
    ltf: { rsi: { rsi: 43, zone: "neutral" }, atr: 2,
      sweep: { index: 200, time: m - M, wick: 97, phia: "long", mucQuet: 98 },
      choch: { index: 201, time: m, mucPhaVo: 102 } },
    cauTruc: { htf: "GIẢM", mtf: "TĂNG", ltf: "GIẢM" },
    ob15: [{ zone: [100, 102] }], fvg15: [{ zone: [99, 100] }], poi: { zone: [98, 101] },
    candles15: [2, 1, 0].map(i => ({ openTime: m - i * M, open: 99, high: 103,
      low: 97, close: 100, volume: i + 1 })),
  };
}

// Chạy mã thật với đồng hồ chủ động, không mở mạng hay khởi động bot.
function fixture() {
  const draws = [], intervals = new Map(), waits = new Map(), calls = [];
  const ctx = new Proxy({ measureText: s => ({ width: s.length * 6 }) }, {
    get: (o, k) => o[k] ?? ((...args) => draws.push([k, ...args])),
  });
  class Events {
    handlers = new Map();
    addEventListener(name, fn) { this.handlers.set(name, fn); }
    removeEventListener(name, fn) { if (this.handlers.get(name) === fn) this.handlers.delete(name); }
    fire(name, evt = {}) { this.handlers.get(name)?.(evt); }
  }
  class Element extends Events {
    constructor(tag) {
      super();
      Object.assign(this, { tag, children: [], style: {}, dataset: {}, text: "",
        clientWidth: 757, clientHeight: 513, hidden: false });
    }
    setAttribute(k, v) { this[k] = k === "disabled" ? true : v; }
    get textContent() { return this.text + this.children.map(c => c.textContent).join(""); }
    set textContent(s) { this.replaceChildren(); this.text = String(s); }
    set innerHTML(v) { assert.equal(v, ""); this.replaceChildren(); }
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
    append(...cs) { cs.forEach(c => this.appendChild(c)); }
    replaceChildren(...cs) {
      for (const c of this.children) c.parentElement = null;
      this.children = []; this.text = ""; this.append(...cs);
    }
    remove() { this.parentElement.children = this.parentElement.children.filter(c => c !== this); this.parentElement = null; }
    after(c) { this.parentElement.appendChild(c); }
    all() { return [this, ...this.children.flatMap(c => c.all())]; }
    contains(c) { return this.all().includes(c); }
    get isConnected() { return body.contains(this); }
    getContext() { return ctx; }
    getBoundingClientRect() { return { left: 0, top: 0 }; }
  }
  const body = new Element("body"), main = body.appendChild(new Element("main"));
  const find = sel => body.all().find(n => sel.startsWith("#") ? n.id === sel.slice(1)
    : n.className?.split(" ").includes(sel.slice(1))) || null;
  const document = Object.assign(new Events(), { body, hidden: false, querySelector: find,
    getElementById: id => find("#" + id), createElement: tag => new Element(tag),
    createTextNode: s => Object.assign(new Element("text"), { text: s }) });
  const window = Object.assign(new Events(), { devicePixelRatio: 2 });
  let now = T + 1234, seq = 0;
  const cache = new Map();
  const sandbox = vm.createContext({
    window, document, main, console: { warn() {} }, SCREEN_HIENTAI: "bieudo",
    Date: class extends Date { static now() { return now; } },
    setInterval(fn, ms) { assert.equal(ms, 250); intervals.set(++seq, fn); return seq; },
    clearInterval: id => intervals.delete(id),
    setTimeout(fn) { waits.set(++seq, fn); return seq; }, clearTimeout: id => waits.delete(id),
    ResizeObserver: class { constructor(cb) { this.cb = cb; } observe(n) { this.node = n; } disconnect() { this.node = null; } },
    SETTINGS: { watchlist: ["BTC"], risk: { donBay: 3, riskPct: 1, vonBanDau: 1000, minRR: 2 } },
    PAPER_BOT: null, PRICE_HUB: { gia: () => 100 }, KILLZONES_UTC: [], RAG: { runs: new Map() },
    WHALE_CACHE: new Map(), SIGNAL_CACHE: cache, verdictLabel: v => v, napDropdownCoinBinance: async () => {},
    analyze: coin => data(coin, now),
    async phanTichCoin(coin) {
      calls.push([coin, now]);
      const kq = await sandbox.analyze(coin);
      if (kq) cache.set(coin, kq);
      return kq;
    },
  });
  const run = code => vm.runInContext(code, sandbox);
  for (const file of ["utils", "screens", "order"]) run(read("assets/js/" + file + ".js"));
  const app = read("assets/js/app.js");
  run(app.slice(app.indexOf("let DANG_QUET"), app.indexOf("/* ---------- Tự động chấm")));
  const render = (coin = "BTC") => sandbox.renderBieuDo(main, { coin });
  const mount = (kq = data()) => { cache.set(kq.coin, kq); render(kq.coin); };
  const tick = () => [...intervals.values()].forEach(fn => fn());
  const settle = async () => {
    for (const [id, fn] of [...waits]) { waits.delete(id); fn(); }
    await flush();
  };
  const button = label => body.all().find(n => n.tag === "button" && n.textContent === label).fire("click");
  return { run, sandbox, window, document, cache, intervals, waits, calls, find, main, draws,
    render, mount, tick, settle, button, at: ms => { now = ms; }, view: () => run("CHART_VIEW"),
    ticket: () => run("TICKET"), banner: () => find("#chart-order-warning") };
}

test("15m · ceil giây, ngưỡng màu, tiến độ, nửa đêm VN và đúng mốc", () => {
  const clock = fixture().sandbox.demNguoc15;
  for (const [ms, text, color] of [[60001, "01:01", "thuong"], [60000, "01:00", "vang"],
    [59999, "01:00", "vang"], [10001, "00:11", "vang"], [10000, "00:10", "do"],
    [9999, "00:10", "do"], [1, "00:01", "do"], [0, "15:00", "thuong"]]) {
    const c = clock(T + M - ms);
    assert.deepEqual([c.con, c.muc, c.gio, c.closeAt], [text, color, ms ? "00:00" : "00:15", T + (ms ? M : 2 * M)]);
  }
  assert.equal(clock(T + M / 2).pct, 50);
  assert.equal(clock(T + M).pct, 0);
});

test("Render lại, đổi coin, rời màn và mất DOM đều thu hồi timer, timeout và observer", async () => {
  const f = fixture();
  f.mount();
  const first = f.view();
  f.render();
  assert.equal(first.observer.node, null);
  assert.equal(f.intervals.size, 1);
  f.at(T + M); f.tick();
  assert.equal(f.waits.size, 1);
  f.mount(data("ETH", T + M));
  assert.equal(f.intervals.size, 1);
  assert.equal(f.waits.size, 0);
  f.at(T + 2 * M); f.tick();
  f.sandbox.SCREEN_HIENTAI = "heatmap";
  f.window.fire("hashchange");
  assert.equal(f.waits.size + f.intervals.size + f.window.handlers.size + f.document.handlers.size, 0);
  f.sandbox.SCREEN_HIENTAI = "bieudo";
  f.mount(data("BTC", T + 2 * M));
  f.main.replaceChildren(); f.tick();
  await f.settle();
  assert.equal(f.view(), null);
  assert.equal(f.intervals.size + f.calls.length, 0);
});

test("Tick giá, đồng hồ, vòng 60s và quét tất cả cùng mốc chỉ chạy một lần", async () => {
  const f = fixture();
  f.mount();
  f.at(T + M);
  f.sandbox.capNhatChartTick("BTC", 111);
  f.tick(); f.tick();
  assert.equal(f.waits.size, 1);
  assert.match(f.find("#smc-live").textContent, /CŨ/);
  assert.equal(f.view().kq, null);
  assert.doesNotMatch(f.find("#smc-panel").textContent, /Entry/);
  await Promise.all([f.sandbox.quetCoin("BTC", true), f.sandbox.quetTatCa()]);
  await f.settle(); f.tick();
  assert.deepEqual(f.calls, [["BTC", T + M]]);
  assert.equal(f.view().kq.time, T + M);
  f.at(T + 2 * M);
  await f.sandbox.quetCoin("BTC", true);
  f.tick(); await f.settle();
  assert.equal(f.calls.length, 2);
});

test("Tab nền bỏ các mốc cũ, cập nhật duy nhất mốc mới nhất cả khi timeout bị treo", async () => {
  const f = fixture(); f.mount();
  f.at(T + M); f.tick();
  f.document.hidden = true;
  f.at(T + 4 * M); f.tick(); await f.settle();
  assert.equal(f.calls.length, 0);
  f.document.hidden = false;
  f.document.fire("visibilitychange"); f.tick();
  f.at(T + 6 * M); await f.settle(); await f.settle();
  assert.deepEqual(f.calls, [["BTC", T + 6 * M]]);
});

test("Lỗi tải không tự gọi đôi, có thể thử lại bằng tay", async () => {
  const f = fixture(); f.mount();
  f.sandbox.analyze = () => { throw Error("offline"); };
  f.at(T + M); f.tick(); await f.settle();
  f.tick(); f.sandbox.capNhatChartTick("BTC", 102);
  await f.sandbox.quetTatCa(); await f.settle();
  assert.equal(f.calls.length, 1);
  assert.match(f.find("#chart-ta-state").textContent, /Lỗi/);
  f.sandbox.analyze = () => data("BTC", T + M);
  f.button("Phân tích lại"); await f.settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.find("#chart-ta-state").hidden, true);
});

test("Đổi coin khi còn promise và hover cũ, không ghi đè nhãn hoặc kế hoạch mới", async () => {
  const f = fixture();
  let done;
  f.sandbox.analyze = () => new Promise(resolve => { done = resolve; });
  f.mount(data("BTC", T - M));
  assert.match(f.find("#smc-live").textContent, /CŨ/);
  assert.equal(f.calls.length, 1);
  f.run("CHART_HOVER = {x:1,y:1}");
  f.mount({ ...data("ETH"), plan: null, score: 12 });
  assert.equal(f.run("CHART_HOVER"), null);
  assert.equal(f.run("CHART_REFETCH_LUC"), null);
  done(data()); await f.settle();
  assert.equal(f.view().kq.coin, "ETH");
  assert.match(f.find("#chart-ta-info").textContent, /12\/100/);
  assert.doesNotMatch(f.main.textContent, /Kế hoạch SHORT|BTC\/USDT/);
});

test("Loading, mất nến, OHLC hỏng và thiếu trường phụ", async () => {
  const f = fixture();
  f.sandbox.analyze = () => ({ ...data(), candles15: [] });
  f.render();
  assert.match(f.find("#smc-live").textContent, /TẢI/);
  await f.settle();
  assert.match(f.find("#smc-live").textContent, /THIẾU/);
  assert.equal(f.find("#chart-ta-state").hidden, false);
  f.mount({ coin: "BTC", time: T, candles15: data().candles15 });
  assert.equal(f.find("#chart-ta-state").hidden, true);
  f.mount({ ...data(), candles15: [{ openTime: T, low: 2, high: 1 }] });
  assert.equal(f.view().kq, null);
  await f.settle();
});

test("Hai mốc nối tiếp, quét cũ chưa xong và render lại, không chạy song song cùng coin", async () => {
  const f = fixture();
  let done;
  f.sandbox.analyze = () => new Promise(resolve => { done = resolve; });
  f.render(); f.at(T + M); f.tick(); await f.settle(); f.render();
  assert.equal(f.calls.length, 1);
  f.sandbox.analyze = () => data("BTC", T + M);
  done(data()); await f.settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.view().kq.time, T + M);
  assert.equal(f.intervals.size, 1);
});

test("DPR theo container, ResizeObserver và fallback resize, crosshair, một canvas", () => {
  const f = fixture(); f.mount();
  const c = f.view().canvas;
  assert.deepEqual([c.width, c.height], [1514, 1026]);
  assert.equal(f.main.all().filter(n => n.tag === "canvas").length, 1);
  assert.equal(f.main.all().filter(n => n.tag === "select").length, 1);
  assert.equal(f.main.all().some(n => n.tag === "iframe"), false);
  c.clientHeight = 318; c.clientWidth = 333; f.window.devicePixelRatio = 3;
  f.view().observer.cb();
  assert.deepEqual([c.width, c.height], [999, 954]);
  c.fire("mousemove", { clientX: 24, clientY: 65 });
  assert.equal(f.run("CHART_HOVER.x"), 24);
  assert.ok(f.draws.some(([k, a]) => k === "setLineDash" && String(a) === "4,4"));
  c.fire("mouseleave"); assert.equal(f.run("CHART_HOVER"), null);
  f.sandbox.ResizeObserver = undefined; f.render();
  const small = f.view().canvas;
  small.clientWidth = 333; small.clientHeight = 277;
  f.window.fire("resize");
  assert.deepEqual([small.width, small.height], [999, 831]);
});

test("Nến forming + volume, tick chỉ đổi bản vẽ và giữ cache phân tích", () => {
  const f = fixture(), kq = data();
  Object.freeze(kq.candles15.at(-1));
  f.mount(kq);
  assert.equal(f.view().kq.candles15.at(-1).openTime, T);
  assert.ok(f.draws.filter(([k, x, y]) => k === "fillRect" && x < 649 && y > 422).length >= 3);
  f.sandbox.capNhatChartTick("ETH", 77);
  f.sandbox.capNhatChartTick("BTC", 109);
  const last = f.view().kq.candles15.at(-1);
  assert.deepEqual([last.high, last.close, last.low], [109, 109, 97]);
  assert.equal(kq.candles15.at(-1).close, 100);
});

test("Nhãn TA, marker theo openTime, EMA ngoài thang không ép giá, thang gồm SL và TP2 SHORT", () => {
  const f = fixture(), kq = data(); f.mount(kq);
  const info = f.find("#chart-ta-info").textContent;
  for (const s of ["SHORT", "86/100", "Pha thử", "Bias 4H", "4H GIẢM", "1H TĂNG", "15m GIẢM",
    "RSI 15m 43.0 neutral", "EMA200 4H 9,999.0"]) assert.ok(info.includes(s), s);
  const texts = () => f.draws.filter(([k]) => k === "fillText").map(a => a[1]);
  const labels = texts();
  for (const s of ["Sweep", "CHoCH", "OB", "POI", "FVG", "EQH", "EQL", "POC", "ENTRY", "SL", "TP1", "TP2", "EMA50"])
    assert.ok(labels.some(t => t.startsWith(s)), s);
  assert.ok(!labels.some(s => s.includes("EMA200")));
  f.draws.length = 0;
  f.mount({ ...kq, htf: { ...kq.htf, ema200: null } });
  assert.deepEqual(texts(), labels);
  const c = f.view().canvas;
  c.clientHeight = 270; c.clientWidth = 364;
  f.draws.length = 0; f.window.fire("resize");
  const ys = ["SL", "EMA50", "EQH", "ENTRY", "POC", "EQL", "TP1", "TP2"].map(
    key => f.draws.find(([op, label]) => op === "fillText" && label.startsWith(key))?.[3]);
  assert.ok(ys.every((y, i) => Number.isFinite(y) && (!i || y - ys[i - 1] >= 15)));
});

test("Bố cục chỉ ở Biểu đồ, Heatmap vẫn dùng height auto", () => {
  const css = read("assets/css/style.css");
  assert.match(css, /\.main:has\(\.chart-ta\) \{ padding-inline: 12px;/);
  assert.match(css, /\.chart-ta \.chart-grid .*minmax\(0, 1fr\) 340px; gap: 12px/);
  assert.ok(css.includes("clamp(620px, calc(100vh - 168px), 880px)"));
  assert.match(css, /\.chart-ta \.smc-panel \{ overflow-y: auto/);
  assert.match(css, /max-width: 1080px[\s\S]*?--chart-height: 520px;[\s\S]*?max-width: 760px[\s\S]*?--chart-height: 440px;/);
  assert.match(css, /\.chart-ta #smc-canvas \{ position: absolute;.*height: 100%/);
  assert.deepEqual(css.match(/^\.smc-canvas[^{]*\{[^}]*\}/gm), [
    ".smc-canvas { width: 100%; height: auto; background: hsla(216,50%,8%,.6); border-radius: 8px; }",
  ]);
  assert.match(read("assets/js/heatmap.js"), /id: "hm-canvas", class: "smc-canvas"/);
});

for (const verdict of ["WAIT_CONFIRM", "PREPARE", "NO_TRADE", "SHORT", "LONG"]) {
  test("Phiếu Biểu đồ · " + verdict + " · prefill chính xác, chỉ cảnh báo", () => {
    const f = fixture(), kq = { ...data(), verdict };
    if (verdict === "LONG") {
      kq.side = "long";
      kq.plan = { side: "long", entry: 98, sl: 95, tp1: 105, tp2: 110 };
    }
    f.mount(kq); f.button("Đặt lệnh");
    const t = f.ticket(), p = kq.plan;
    assert.deepEqual([t.side, t.entryMode, t.entryLimit, t.sl, t.tp], [p.side, "limit", p.entry, p.sl, p.tp1]);
    assert.ok(Object.isFrozen(t.chartSnapshot));
    assert.deepEqual({ ...t.chartSnapshot }, { ...p, coin: "BTC", time: T, score: 86, verdict });
    const warn = !["SHORT", "LONG"].includes(verdict);
    assert.equal(f.banner().hidden, !warn);
    if (warn) assert.ok(f.banner().textContent.includes(verdict));
    f.button("🛡️ Bước 1 — Kiểm tra an toàn");
    assert.ok(f.find("#btn-xacnhan"));
    assert.ok(!f.find("#btn-xacnhan").disabled);
  });
}

test("Đổi hướng, cache mới không thay snapshot, khôi phục đúng plan ban đầu", () => {
  const f = fixture(), kq = data();
  f.mount(kq); f.button("Đặt lệnh");
  kq.plan.entry = 88; kq.verdict = "LONG";
  f.cache.set("BTC", { ...data(), plan: null });
  f.button("🟢 LONG");
  assert.match(f.banner().textContent, /Ngược hướng kế hoạch SHORT/);
  assert.match(f.banner().textContent, /Ngược hướng tín hiệu SHORT/);
  f.button("🔴 SHORT");
  assert.equal(f.ticket().entryLimit, 101);
  assert.equal(f.banner().hidden, true);
});

test("Lệch Entry, SL, TP theo bước lamTron và Market dù bằng giá Limit", () => {
  const f = fixture(); f.mount(); f.button("Đặt lệnh");
  const t = f.ticket();
  t.entryLimit += 0.00004;
  f.sandbox.veTicket();
  assert.equal(f.banner().hidden, true);
  t.entryLimit += 0.00002; t.sl += 1; t.tp -= 2;
  f.sandbox.veTicket();
  assert.match(f.banner().textContent, /Entry, SL, TP lệch/);
  f.button("🔴 SHORT");
  f.sandbox.PRICE_HUB.gia = () => 101;
  f.button("Market (live)");
  assert.match(f.banner().textContent, /Market.*Limit/);
  assert.doesNotMatch(f.banner().textContent, /Entry lệch/);
  f.sandbox.PRICE_HUB.gia = () => 103;
  f.sandbox.capNhatTicketGia("BINANCE", "BTC");
  assert.match(f.banner().textContent, /Entry lệch/);
});

test("Thiếu plan, ngược verdict và plan vừa hết hạn trước tick không dùng lại giá cũ", () => {
  const f = fixture(); f.mount({ ...data(), plan: null });
  f.button("Đặt lệnh");
  assert.match(f.banner().textContent, /thủ công ngoài kế hoạch hệ thống.*live.*ATR/);
  assert.match(f.banner().textContent, /Ngược hướng tín hiệu SHORT/);
  const t = f.ticket();
  assert.deepEqual([t.entryMode, t.entryLimit, t.sl, t.tp], ["market", 100, 97, 106]);
  f.mount(); f.at(T + M); f.button("Đặt lệnh");
  assert.equal(f.ticket().chartSnapshot.entry, null);
  assert.match(f.banner().textContent, /Thiếu kế hoạch/);
});

test("SL/TP sai phía và SL ngoài thanh lý vẫn vào kiểm tra an toàn", () => {
  const f = fixture(); f.mount(); f.button("Đặt lệnh");
  const t = f.ticket();
  t.tp = 105; t.sl = 155;
  f.button("🛡️ Bước 1 — Kiểm tra an toàn");
  for (const ten of ["SL/TP đúng phía", "SL trước thanh lý"])
    assert.equal(t.safety.items.find(i => i.muc === ten).trangThai, "bad");
  assert.equal(f.find("#btn-xacnhan").disabled, true);
});

test("Phiếu ngoài Biểu đồ và prefill Advisor giữ hành vi cũ", () => {
  const f = fixture(); f.mount();
  f.sandbox.moDatLenh({ coin: "BTC" });
  const t = f.ticket();
  assert.deepEqual([t.side, t.entryMode, t.entryLimit], ["long", "market", 100]);
  assert.equal(t.chartSnapshot, undefined);
  assert.equal(f.banner(), null);
  f.sandbox.moDatLenh({ coin: "BTC", prefill: { entry: 86, sl: 80, tp: 110 } });
  const a = f.ticket();
  assert.deepEqual([a.tuAdvisor, a.entryLimit, a.sl, a.tp], [true, 86, 80, 110]);
  assert.equal(f.banner(), null);
});

test("Phiên bản 2.17.7 đồng bộ và dist khớp nguồn", () => {
  const html = read("index.html");
  assert.equal((html.match(/Trade\.2026 v2\.17\.7/g) || []).length, 2);
  assert.equal((html.match(/<script defer src="assets\/dist\/[^"]+\.js\?v=2\.17\.7"/g) || []).length, 30);
  assert.equal((html.match(/\.css\?v=2\.17\.7"/g) || []).length, 2);
  assert.match(read("assets/js/config.js"), /APP_VERSION = "2\.17\.7"/);
  const r = spawnSync(process.execPath, ["tools/build-dist.js", "--check"], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
