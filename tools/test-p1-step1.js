"use strict";
/* tools/test-p1-step1.js - hoi quy P1 buoc 1 (cache-bust + gop cache flow-history-12h).
   Chay: node tools/test-p1-step1.js (khong can server, khong ghi file)
   Nap assets/js/datahub.js vao vm voi fetch gia (dem so lan goi), giong tools/harness_v2.js. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, ten, chiTiet) {
  if (cond) { pass++; console.log("  PASS " + ten); }
  else { fail++; failures.push(ten); console.log("  FAIL " + ten + (chiTiet != null ? " - " + chiTiet : "")); }
}

const FIXTURE = {
  meta: { capNhat: "2026-12-02T00:00:00Z", moTa: "fixture P1-1" },
  data: [
    { coin: "BTC", w: 3, whaleMua: 100, whaleBan: 50, takerMua: 10, takerBan: 20, liqLong: 5, liqShort: 15 },
    { coin: "BTC", w: 1, whaleMua: 50, whaleBan: 50, takerMua: 30, takerBan: 10, liqLong: 15, liqShort: 5 },
    { coin: "ETH", w: 9, whaleMua: 1000, whaleBan: 0, takerMua: null, takerBan: null, liqLong: 0, liqShort: 0 },
    { coin: "BTC", w: 2, whaleMua: 0, whaleBan: 0, takerMua: null, takerBan: null, liqLong: 0, liqShort: 0 },
  ],
};

function loadDataHub(fetchStub) {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fetchStub,
    AbortSignal, AbortController,
    DH_CONFIG: {
      coins: ["BTC", "ETH"], sources: {}, endpoints: {},
      whale: { minUsd: 0, keep: 10, windowMin: 60 },
      liq: { minUsd: 0, keep: 10 },
      poly: { minUsd: 0, keep: 10 }, news: { keep: 10 },
      ws: { staleMs: 30000, retryBaseMs: 1000, retryMaxMs: 30000 },
    },
  });
  ctx.window = ctx; // datahub.js la IIFE (function (global) {...})(window)
  vm.runInContext(read("assets/js/datahub.js"), ctx, { filename: "datahub.js" });
  return ctx.DataHub;
}

(async () => {
  console.log("[P1-1] loader dung chung flow-history-12h (1 fetch/phien, URL on dinh)");
  const urls = [];
  const DataHub = loadDataHub(async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(FIXTURE)) };
  });
  ok(typeof DataHub.taiLichSu12h === "function", "DataHub export taiLichSu12h");
  ok(typeof DataHub.lichSu12hMeta === "function", "DataHub export lichSu12hMeta (moi, cho UI)");
  const p1 = DataHub.taiLichSu12h();
  const p2 = DataHub.taiLichSu12h();
  const [d1, d2] = await Promise.all([p1, p2]);
  ok(urls.length === 1, "2 lan goi dong thoi -> chi 1 fetch", "fetch=" + urls.length);
  ok(urls[0] && urls[0].indexOf("?") === -1, "URL fetch khong con query cache-bust", urls[0]);
  ok(d1 === d2, "2 lan goi tra ve cung 1 mang cache");
  ok(Array.isArray(d1) && d1.map((r) => r.w).join(",") === "9,3,2,1", "du lieu sort theo w giam dan", d1.map((r) => r.w).join(","));
  const d3 = await DataHub.taiLichSu12h();
  ok(urls.length === 1 && d3 === d1, "goi lan 3 sau khi nap xong -> khong fetch them (cache RAM)");
  const meta = DataHub.lichSu12hMeta();
  ok(meta && meta.capNhat === "2026-12-02T00:00:00Z" && meta.moTa === "fixture P1-1", "lichSu12hMeta tra dung meta");
  const btc = DataHub.flowScore12h("BTC");
  ok(btc && btc.score === 14 && btc.soKhung === 3, "flowScore12h BTC doc tu cache chung", JSON.stringify(btc));
  ok(urls.length === 1, "flowScore12h khong fetch them");
  const eth = DataHub.flowScore12h("ETH");
  ok(eth && eth.score === 50 && eth.soKhung === 1, "flowScore12h ETH loc dung coin", JSON.stringify(eth));
  const urlsErr = [];
  const DataHubErr = loadDataHub(async (url) => {
    urlsErr.push(String(url));
    return { ok: false, status: 500, json: async () => ({}) };
  });
  const de = await DataHubErr.taiLichSu12h();
  ok(Array.isArray(de) && de.length === 0, "fetch loi HTTP -> tra [] (khong throw)");
  ok(DataHubErr.lichSu12hMeta() && Object.keys(DataHubErr.lichSu12hMeta()).length === 0, "fetch loi -> meta {}");
  await DataHubErr.taiLichSu12h();
  ok(urlsErr.length === 1, "sau loi khong fetch lai (giu hanh vi cu)", "fetch=" + urlsErr.length);

  console.log(`\nP1-1: ${pass} pass, ${fail} fail${fail ? " - " + failures.join("; ") : ""}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("P1-1 crash:", e); process.exit(1); });
