"use strict";
// Phase 4 — H2 (cache universe file 4h), H3 (cache nến 4h/1h: RAM engine + file trạm),
// H7 (flowWindow/flowScore 1 lần/vòng), H8 (dist minified), H9 (hist12 LS + delta).
// Script Node thuần, bộ đếm ok() riêng (repo KHÔNG dùng node:test).
const fs = require("fs");
const path = require("path");
const os = require("os");
const vm = require("vm");
const crypto = require("crypto");
const ROOT = path.join(__dirname, "..");
let pass = 0, fail = 0;
function ok(cond, ten, chiTiet) {
  if (cond) { pass++; console.log("  PASS " + ten); }
  else { fail++; console.log("  FAIL " + ten + (chiTiet != null ? " — " + chiTiet : "")); }
}
function doc(rel) { return fs.readFileSync(path.join(ROOT, rel), "utf8"); }
function trichHam(src, ten) { // brace-matching (như test-p1-step2)
  const i = src.indexOf("function " + ten + "(");
  let j = src.indexOf("{", i), d = 0;
  for (; j < src.length; j++) { if (src[j] === "{") d++; else if (src[j] === "}") { d--; if (!d) break; } }
  return src.slice(i, j + 1);
}
function trichConst(src, ten) { return src.match(new RegExp("const " + ten + " = [^;]+;"))[0]; }
function lamNen(khungMs, now, limit) { // nến tổng hợp, close sawtooth theo openTime
  const out = [];
  const cuoi = Math.floor(now / khungMs) * khungMs;
  for (let i = limit - 1; i >= 0; i--) {
    const ot = cuoi - i * khungMs;
    const close = 100 + ((ot / khungMs) % 20) * 0.05;
    out.push({ openTime: ot, open: close - 0.05, high: close + 0.3, low: close - 0.3, close, volume: 10, closeTime: ot + khungMs - 1 });
  }
  return out;
}
function subsetKq(k) { // phần ổn định của kết quả (bỏ time: Date.now())
  return JSON.stringify({ verdict: k.verdict, score: k.score, side: k.side, phase: k.phase, plan: k.plan });
}
function makeCtxWin(extraLS, nowRef) {
  const lsMem = extraLS || {};
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, Map, Set, RegExp, Object, Array,
    Number, String, Boolean, Error, TypeError, SyntaxError,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    fetch: async () => { throw new Error("no net"); },
    AbortController, CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    document: { dispatchEvent() {}, addEventListener() {} },
    window: {}, navigator: { userAgent: "test-phase4" },
    localStorage: { getItem: (k) => (k in lsMem ? lsMem[k] : null), setItem: (k, v) => { lsMem[k] = String(v); }, removeItem: (k) => { delete lsMem[k]; } },
  };
  sandbox.globalThis = sandbox; sandbox.window = sandbox;
  if (nowRef) { // đồng hồ giả: Date.now()/new Date() trong vm đi theo nowRef (để test hết hạn cache)
    sandbox.Date = class extends Date {
      static now() { return nowRef.now; }
      constructor(...a) { super(...(a.length ? a : [nowRef.now])); }
    };
  }
  const ctx = vm.createContext(sandbox);
  const load = (rel) => vm.runInContext(doc(rel), ctx, { filename: rel });
  const get = (name) => vm.runInContext(name, ctx);
  const run = (code) => vm.runInContext(code, ctx);
  return { sandbox, ctx, load, get, run, lsMem };
}

// ---------- H2: cache universe ----------
async function testH2() {
  console.log("[H2] cache universe file 4h");
  const mod = require("./universe-cache.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "p4-h2-"));
  const f = path.join(tmp, ".universe-cache.json");
  ok(mod.docUniverseCache(f) === null, "H2-1 chưa có file cache: null");
  fs.writeFileSync(f, "khong-phai-json{");
  ok(mod.docUniverseCache(f) === null, "H2-2 file cache hỏng: null");
  const T0 = Date.now();
  ok(mod.luuUniverseCache(f, ["BTC", "ETH"]) === true, "H2-3 ghi cache file được");
  const d = mod.docUniverseCache(f);
  ok(d && d.coins[0] === "BTC" && typeof d.at === "number", "H2-4 đọc lại cache: đúng coins + at");

  // layUniverseTuDong thật (trích từ collector) + fetch stub + file cache thật
  const src = doc("tools/collector-247.js");
  const tickers = [
    { symbol: "BTCUSDT", quoteVolume: "100" }, { symbol: "ETHUSDT", quoteVolume: "90" },
    { symbol: "SOLUSDT", quoteVolume: "80" }, { symbol: "USDTUSDT", quoteVolume: "999" },
  ];
  async function chay({ cacheAt, cacheCoins, fetchOk }) {
    const f2 = path.join(tmp, ".uc2.json");
    if (cacheCoins) fs.writeFileSync(f2, JSON.stringify({ at: cacheAt, coins: cacheCoins }));
    else { try { fs.unlinkSync(f2); } catch {} }
    let fetchN = 0;
    const sb = {
      console, Date, Math, JSON, Promise, Map, Set, RegExp, Object, Array,
      Number, String, Boolean, Error, TypeError, SyntaxError,
      fetch: async () => { fetchN++; if (!fetchOk) throw new Error("mạng lỗi"); return { ok: true, json: async () => tickers }; },
      docUniverseCache: mod.docUniverseCache, luuUniverseCache: mod.luuUniverseCache,
      UNIVERSE_CACHE_TTL_MS: mod.UNIVERSE_CACHE_TTL_MS, UNIVERSE_CACHE_PATH: f2,
    };
    sb.globalThis = sb;
    const ctx = vm.createContext(sb);
    const code = trichConst(src, "UNIVERSE_TOP_N") + trichConst(src, "COINS_DU_PHONG") +
      src.match(/const STABLE_LOAI = new Set\(\[[^\]]+\]\);/)[0] +
      trichHam(src, "chonUniverse") + "async " + trichHam(src, "layUniverseTuDong");
    vm.runInContext(code, ctx);
    const uni = await vm.runInContext("layUniverseTuDong()", ctx);
    return { uni, fetchN, f2 };
  }
  const r1 = await chay({ cacheCoins: null, fetchOk: true });
  ok(r1.fetchN === 1 && JSON.stringify(r1.uni) === '["BTC","ETH","SOL","BNB","DOGE","DYDX","SUI"]', "H2-5 cache lạnh: fetch 1, top 3 + 4 dự phòng mới (3 coin đã trùng top)", "fetch=" + r1.fetchN + " n=" + r1.uni.length);
  ok(fs.existsSync(r1.f2) && JSON.parse(fs.readFileSync(r1.f2, "utf8")).coins[0] === "BTC", "H2-6 cache lạnh: ghi file cache");
  const r2 = await chay({ cacheAt: T0, cacheCoins: ["BTC", "ETH"], fetchOk: true });
  ok(r2.fetchN === 0 && JSON.stringify(r2.uni) === '["BTC","ETH"]', "H2-7 cache tươi (<4h): 0 fetch, trả đúng cache");
  const r3 = await chay({ cacheAt: T0 - 5 * 3600e3, cacheCoins: ["BTC", "ETH"], fetchOk: true });
  ok(r3.fetchN === 1 && r3.uni[0] === "BTC", "H2-8 cache hết hạn (>4h): fetch lại");
  const r4 = await chay({ cacheAt: T0 - 5 * 3600e3, cacheCoins: ["BTC", "ETH", "SOL"], fetchOk: false });
  ok(r4.fetchN === 1 && JSON.stringify(r4.uni) === '["BTC","ETH","SOL"]', "H2-9 fetch lỗi + cache cũ: trả cache cũ");
  const r5 = await chay({ cacheCoins: null, fetchOk: false });
  ok(r5.fetchN === 1 && JSON.stringify(r5.uni) === '["BTC","ETH","SOL","BNB","DOGE","DYDX","SUI"]', "H2-10 fetch lỗi + không cache: fallback 7 coin");
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------- H3a: cache nến RAM trong engine ----------
function loadEngine(c, nowRef, calls) {
  ["assets/js/config.js", "assets/js/utils.js", "assets/js/ta.js", "assets/js/smc.js",
   "assets/js/exchanges.js", "assets/js/derivatives.js", "assets/js/journal.js",
   "assets/js/neural.js", "assets/js/engine.js"].forEach(c.load);
  c.sandbox.__stubFetchKlines = async (coin, interval, limit = 260) => {
    calls.push({ coin, interval, limit });
    const ms = interval === "4h" ? 4 * 3600e3 : interval === "1h" ? 3600e3 : 15 * 60e3;
    return lamNen(ms, nowRef.now, limit);
  };
  c.run("fetchKlines = __stubFetchKlines;");
  c.run("JOURNAL.ghiNhan = function(){};");
}
async function testH3a() {
  console.log("[H3a] cache nến 4h/1h trong RAM (engine)");
  // Neo đồng hồ mô phỏng về 10:00 VN 01/12/2026 (= 03:00 UTC) thay vì
  // Date.now(): timeline 10:00 -> 10:03 -> 15:03 -> 15:18 không vượt
  // mốc giờ chẵn nào, nên cache 1h/4h (hetHan = openTime + khung) không
  // hết hạn giữa chừng. Dùng giờ thật thì H3a-7 flaky theo giờ chạy:
  // 10:44 VN 07/12 mô phỏng tới 16:02, vượt mốc 16:00 -> fetch thêm
  // 1h -> callsA.length = 2, FAIL dù code đúng (đã tái hiện y hệt
  // trên code trước merge; máy Antigravity pass vì giờ của nó không
  // vượt mốc giờ).
  const nowRef = { now: Date.UTC(2026, 11, 1, 3, 0, 0) };
  const callsA = [];
  const cA = makeCtxWin(undefined, nowRef); loadEngine(cA, nowRef, callsA);
  const kA1 = await cA.run("phanTichCoin('BTC')");
  ok(kA1 && kA1.coin === "BTC", "H3a-1 lần 1 (cache lạnh): phanTichCoin trả kết quả");
  ok(callsA.length === 3 && callsA.every((x) => x.limit === 260), "H3a-2 lần 1: 3 fetch limit 260", "calls=" + JSON.stringify(callsA.map((x) => x.interval + ":" + x.limit)));
  ok(cA.run("KLINE_CACHE.size") === 2, "H3a-3 cache có đúng 2 mục (4h + 1h, 15m không cache)", "size=" + cA.run("KLINE_CACHE.size"));
  callsA.length = 0;
  nowRef.now += 180e3; // +3 phút: chưa đóng nến 1h/4h mới
  const kA2 = await cA.run("phanTichCoin('BTC')");
  ok(callsA.length === 1 && callsA[0].interval === "15m", "H3a-4 lần 2 (+3'): chỉ fetch 15m, 4h/1h dùng cache", "calls=" + JSON.stringify(callsA.map((x) => x.interval + ":" + x.limit)));
  const callsB = [];
  const cB = makeCtxWin(undefined, nowRef); loadEngine(cB, nowRef, callsB);
  const kB = await cB.run("phanTichCoin('BTC')");
  ok(subsetKq(kA2) === subsetKq(kB), "H3a-5 kết quả lần 2 (cache ấm) giống hệt lần quét cache-lạnh cùng thời điểm");
  callsA.length = 0;
  nowRef.now += 5 * 3600e3; // +5h: quá hạn cache 4h/1h
  await cA.run("phanTichCoin('BTC')");
  const lim = {};
  callsA.forEach((x) => { lim[x.interval] = x.limit; });
  ok(lim["4h"] === 260 && lim["1h"] === 260 && lim["15m"] === 260, "H3a-6 sau 5h: 4h/1h fetch đủ limit 260 lại", "calls=" + JSON.stringify(callsA.map((x) => x.interval + ":" + x.limit)));
  const gTruoc = kA2.gia;
  callsA.length = 0;
  nowRef.now += 15 * 60e3; // +15': nến 15m mới đóng, 4h/1h vẫn trong hạn
  const kA3 = await cA.run("phanTichCoin('BTC')");
  ok(callsA.length === 1 && callsA[0].interval === "15m" && kA3.gia !== gTruoc, "H3a-7 15m luôn tươi: chỉ fetch 15m, gia đổi theo nến mới", "gia " + gTruoc + " → " + kA3.gia);
}

// ---------- H3b: cache nến file cho trạm ----------
async function testH3b() {
  console.log("[H3b] cache nến 4h/1h trên file (trạm)");
  const mod = require("./kline-file-cache.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "p4-h3b-"));
  const f = path.join(tmp, ".kline-cache.json");
  let fetchN = 0;
  const fetchGoc = async (coin, interval, limit = 260) => {
    fetchN++;
    const ms = interval === "4h" ? 4 * 3600e3 : interval === "1h" ? 3600e3 : 15 * 60e3;
    return lamNen(ms, Date.now(), limit);
  };
  const map = mod.napKlineCache(f);
  ok(map.size === 0, "H3b-1 chưa có file cache: map rỗng");
  const wrapped = mod.klineCacheFetch(map, fetchGoc);
  const n1 = await wrapped("BTC", "4h", 260);
  ok(fetchN === 1 && n1.length === 260, "H3b-2 cache lạnh: fetch 1 lần, đủ 260 nến");
  await wrapped("BTC", "4h", 260);
  ok(fetchN === 1, "H3b-3 cache ấm (cùng map): 0 fetch thêm");
  ok(mod.luuKlineCache(f, map) === true && fs.existsSync(f), "H3b-4 ghi file cache được");
  const map2 = mod.napKlineCache(f);
  const wrapped2 = mod.klineCacheFetch(map2, fetchGoc);
  await wrapped2("BTC", "4h", 260);
  ok(fetchN === 1, "H3b-5 nạp lại từ file: vẫn hit, 0 fetch thêm");
  await wrapped2("BTC", "15m", 260);
  await wrapped2("BTC", "15m", 260);
  ok(fetchN === 3, "H3b-6 15m không cache: fetch đủ 2 lần");
  // nến cũ: hetHan đã qua → fetch lại
  const fetchCu = async () => { fetchN++; return lamNen(4 * 3600e3, Date.now() - 5 * 3600e3, 260); };
  const map3 = new Map();
  const wrapped3 = mod.klineCacheFetch(map3, fetchCu);
  await wrapped3("ETH", "4h", 260);
  const nTruoc = fetchN;
  await wrapped3("ETH", "4h", 260);
  ok(fetchN === nTruoc + 1, "H3b-7 nến cũ (hetHan qua): fetch lại");
  fs.writeFileSync(f, "hong{");
  ok(mod.napKlineCache(f).size === 0, "H3b-8 file cache hỏng: map rỗng, fetch lại như thường");
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------- H7: flowWindow/flowScore 1 lần/vòng ----------
async function testH7() {
  console.log("[H7] flowWindow(30) + flowScore 1 lần/vòng quét");
  // (a) flowdb thật: flowScore(coin, fw30) không chạy flowWindow lại
  const cF = makeCtxWin();
  cF.run("var LIQ_CONTRARIAN = true;");
  cF.load("assets/js/flowdb.js");
  cF.run("FlowDB._useBackend(FlowDB._memBackend());");
  const now = Date.now();
  for (let i = 0; i < 5; i++) cF.run(`FlowDB.trackWhale({ id: "w${i}", coin: "BTC", side: "BUY", usd: 100000, ts: ${now - 60e3}, price: 100, qty: 1 });`);
  cF.run("FlowDB._flushBuf();");
  cF.run("var demFW = 0; const _fwGoc = FlowDB.flowWindow.bind(FlowDB); FlowDB.flowWindow = function(m){ demFW++; return _fwGoc(m); };");
  const fw30 = await cF.run("FlowDB.flowWindow(30)");
  cF.sandbox.fw30 = fw30; // đưa kết quả vào vm để gọi tiếp flowScore('BTC', fw30)
  const demSau1 = await cF.run("demFW");
  const s1 = await cF.run("FlowDB.flowScore('BTC', fw30)");
  const demSau2 = await cF.run("demFW");
  ok(demSau1 === 1 && demSau2 === 1, "H7-1 flowScore(coin, fw30): không chạy flowWindow thêm", "dem=" + demSau1 + "→" + demSau2);
  const s2 = await cF.run("FlowDB.flowScore('BTC')");
  const demSau3 = await cF.run("demFW");
  ok(demSau3 === 2 && s1 === s2, "H7-2 flowScore(coin) không fw30: tự chạy flowWindow 1 lần, điểm giống nhau", "dem=" + demSau3 + " s=" + s1 + "/" + s2);
  // (b) engine: ctx có fw30+stats → 0 lần flowWindow/stats; không ctx → 1 lần mỗi thứ
  const cE = makeCtxWin(); loadEngine(cE, { now: Date.now() }, []);
  cE.run(`window.FlowDB = { init: async () => {}, flowWindow: async (m) => { demE++; return { perCoin: { BTC: { count: 5, buy: 100, sell: 0 } }, liqPerCoin: {} }; }, flowScore: async (c, fw) => { demFS++; return 42; } };
    window.DataHub = { isRunning: () => true, flowScore: () => 0, stats: () => { demST++; return { coinStats: { BTC: { count: 1, buy: 1, sell: 0 } } }; }, prices: () => ({}) };
    var demE = 0, demFS = 0, demST = 0;`);
  const fwCtx = await cE.run("({ perCoin: { BTC: { count: 5, buy: 100, sell: 0 } }, liqPerCoin: {} })");
  const stCtx = await cE.run("({ coinStats: { BTC: { count: 1, buy: 1, sell: 0 } } })");
  const k1 = await cE.run(`phanTichCoin('BTC', { fw30: ${JSON.stringify(fwCtx)}, stats: ${JSON.stringify(stCtx)} })`);
  ok((await cE.run("demE")) === 0 && (await cE.run("demST")) === 0 && (await cE.run("demFS")) === 1, "H7-3 engine có ctx: 0 flowWindow, 0 stats, 1 flowScore");
  const k2 = await cE.run("phanTichCoin('BTC')");
  ok((await cE.run("demE")) === 1 && (await cE.run("demST")) === 1 && (await cE.run("demFS")) === 2, "H7-4 engine không ctx: 1 flowWindow, 1 stats, flowScore 1 lần");
  ok(subsetKq(k1) === subsetKq(k2), "H7-5 kết quả có/không ctx giống hệt nhau");
}

// ---------- H9: hist12 localStorage + delta ----------
function loadDataHub(c, fetchStub, lsMem) {
  const base = path.join(ROOT, "assets", "js");
  const load = (f) => fs.readFileSync(path.join(base, f), "utf8");
  c.sandbox.fetch = fetchStub;
  c.sandbox.AbortSignal = AbortSignal;
  c.run("var LIQ_CONTRARIAN = true;");
  vm.runInContext(load("datahub.config.js"), c.ctx, { filename: "datahub.config.js" });
  vm.runInContext("window.DH_CONFIG = DH_CONFIG;", c.ctx);
  vm.runInContext(load("datahub.js"), c.ctx, { filename: "datahub.js" });
  return vm.runInContext("DataHub", c.ctx);
}
async function testH9() {
  console.log("[H9] hist12 localStorage + delta");
  const W1 = 1796000000000, W2 = W1 + 12 * 3600e3, W3 = W2 + 12 * 3600e3;
  const row = (coin, w, mua, ban) => ({ coin, w, whaleMua: mua, whaleBan: ban, takerMua: null, takerBan: null, liqLong: 0, liqShort: 0 });
  const fullRows = [row("BTC", W2, 100, 50), row("ETH", W2, 80, 20), row("BTC", W1, 60, 40)];
  const deltaRows = [row("BTC", W3, 200, 100)];
  async function chay({ lsSeed, lsRaw, deltaOk, deltaSince }) {
    const lsMem = {};
    if (lsSeed) lsMem["dh_hist12_v1"] = JSON.stringify(lsSeed);
    if (lsRaw !== undefined) lsMem["dh_hist12_v1"] = lsRaw;
    const c = makeCtxWin(lsMem);
    let nFull = 0, nDelta = 0;
    const fetchStub = async (url) => {
      if (String(url).includes("delta")) {
        nDelta++;
        if (!deltaOk) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ meta: { since: deltaSince }, data: deltaRows }) };
      }
      nFull++;
      return { ok: true, status: 200, json: async () => ({ data: fullRows, meta: { capNhat: "2026-12-02" } }) };
    };
    const DH = loadDataHub(c, fetchStub, lsMem);
    const data = await DH.taiLichSu12h();
    return { data, nFull, nDelta, lsMem };
  }
  const r1 = await chay({ lsSeed: null, deltaOk: true, deltaSince: W1 });
  ok(r1.nFull === 1 && r1.nDelta === 0 && r1.data.length === 3, "H9-1 không cache LS: tải full 1 lần, 3 khung", "full=" + r1.nFull + " delta=" + r1.nDelta);
  const ls1 = JSON.parse(r1.lsMem["dh_hist12_v1"]);
  ok(ls1 && ls1.maxW === W2 && ls1.data.length === 3, "H9-2 sau tải full: LS lưu đủ 3 khung, maxW đúng");
  const r2 = await chay({ lsSeed: { v: 1, maxW: W2, data: fullRows }, deltaOk: true, deltaSince: W1 });
  ok(r2.nFull === 0 && r2.nDelta === 1 && r2.data.length === 4, "H9-3 LS tới mốc since: chỉ tải delta, gộp 3+1=4 khung", "full=" + r2.nFull + " delta=" + r2.nDelta);
  ok(r2.data[0].w === W3 && r2.data.filter((x) => x.coin === "BTC" && x.w === W2).length === 1, "H9-4 gộp đúng: mới nhất đầu, không trùng bản ghi cũ");
  const r3 = await chay({ lsSeed: { v: 1, maxW: W1, data: [fullRows[2]] }, deltaOk: true, deltaSince: W2 });
  ok(r3.nFull === 1 && r3.data.length === 3, "H9-5 LS cũ hơn mốc since: tải full lại");
  const r4 = await chay({ lsSeed: { v: 1, maxW: W2, data: fullRows }, deltaOk: false, deltaSince: W1 });
  ok(r4.nFull === 1 && r4.nDelta === 1 && r4.data.length === 3, "H9-6 delta 404: rơi về tải full");
  const r5 = await chay({ lsRaw: "hong{", deltaOk: true, deltaSince: W1 });
  ok(r5.nFull === 1 && r5.data.length === 3, "H9-7 LS hỏng: tải full như thường");
}

// ---------- H8: dist minified ----------
async function testH8() {
  console.log("[H8] dist minified + defer");
  const idx = doc("index.html");
  const distFiles = [...idx.matchAll(/<script defer src="assets\/dist\/([^"]+?)\.js\?v=2\.17\.7"><\/script>/g)].map((m) => m[1] + ".js");
  ok(distFiles.length === 30, "H8-1 index.html nạp đủ 30 file dist với defer + ?v=2.17.7", "n=" + distFiles.length);
  let parseLoi = [];
  for (const name of distFiles) {
    try { new vm.Script(doc("assets/dist/" + name), { filename: name }); }
    catch (e) { parseLoi.push(name); }
  }
  ok(parseLoi.length === 0, "H8-2 cả 30 file dist parse được (node --check tương đương)", parseLoi.join(","));
  let stale = [];
  for (const name of distFiles) {
    const h = (doc("assets/dist/" + name).match(/sha256=([0-9a-f]{64})/) || [])[1] || "";
    if (h !== crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, "assets", "js", name))).digest("hex")) stale.push(name);
  }
  ok(stale.length === 0, "H8-3 header sha256 của dist khớp src (chạy node tools/build-dist.js nếu lỗi thời)", stale.join(","));
  // Hành vi: engine dist chạy giống hệt engine src trên cùng nến
  const nowRef = { now: Date.now() };
  const callsS = [];
  const cS = makeCtxWin(); loadEngine(cS, nowRef, callsS);
  const kS = await cS.run("phanTichCoin('BTC')");
  const callsD = [];
  const cD = makeCtxWin();
  ["config", "utils", "ta", "smc", "exchanges", "derivatives", "journal", "neural", "engine"].forEach((n) => {
    vm.runInContext(doc("assets/dist/" + n + ".js"), cD.ctx, { filename: "dist/" + n + ".js" });
  });
  cD.sandbox.__stubFetchKlines = async (coin, interval, limit = 260) => {
    callsD.push({ coin, interval, limit });
    const ms = interval === "4h" ? 4 * 3600e3 : interval === "1h" ? 3600e3 : 15 * 60e3;
    return lamNen(ms, nowRef.now, limit);
  };
  cD.run("fetchKlines = __stubFetchKlines;");
  cD.run("JOURNAL.ghiNhan = function(){};");
  const kD = await cD.run("phanTichCoin('BTC')");
  ok(subsetKq(kS) === subsetKq(kD), "H8-4 engine dist cho kết quả giống hệt engine src");
}

(async () => {
  try {
    await testH2();
    await testH3a();
    await testH3b();
    await testH7();
    await testH9();
    await testH8();
  } catch (e) {
    fail++;
    console.log("  FAIL lỗi chạy test: " + (e && e.stack || e));
  }
  console.log(`\nKết quả: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
