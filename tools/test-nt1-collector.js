"use strict";

// P6.3. Chạy main của collector và station trong VM riêng. Chỉ ghi vào thư mục
// tạm. Dùng journal, chấm điểm, đóng gói JSON và dựng heartbeat của production.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

module.exports = async function checkCollector(rows, now) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nt1-collector-"));
  const data = path.join(root, "data");
  const store = path.join(data, ".journal-247-store.json");
  const output = path.join(data, "journal-247.json");
  const key = "trade2026_signal_journal";
  const logs = [], hooks = [];
  const info = msg => logs.push(String(msg));
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const run = (script, deps) => {
    const imports = { fs, path, vm, "./flow-store": { docKhoFlow: () => null }, "./journal-archive.js": require("./journal-archive.js"), ...deps };
    const code = fs.readFileSync(path.join(__dirname, script), "utf8");
    return vm.runInNewContext(code + "\nmain()", {
      __dirname: path.join(root, "tools"), module: { exports: {} },
      require(id) { assert.ok(Object.hasOwn(imports, id), id); return imports[id]; },
      console: { log: info, warn: info, error: info }, Date: Clock, Buffer,
      process: { env: {}, on() {}, exit(n) { throw new Error("exit " + n); } },
      setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
      TextEncoder, TextDecoder, AbortController
    }, { filename: script });
  };
  const seed = ds => fs.writeFileSync(store, JSON.stringify({ [key]: JSON.stringify(ds) }));
  const readRows = () => JSON.parse(JSON.parse(fs.readFileSync(store, "utf8"))[key]);
  const collect = async coins => {
    const tram = {
      bot: { config: {}, state: { positions: [] } },
      apDungConfig() {}, danhGiaViThe: () => ({ dong: 0 }),
      sauTinHieu({ coin }) { hooks.push(coin); return { daMo: false }; },
      chot: () => null
    };
    await run("collector-247.js", {
      "./universe-cache": { docUniverseCache: () => ({ at: now, coins }), UNIVERSE_CACHE_TTL_MS: 1000 },
      "./kline-file-cache": { napKlineCache() {}, luuKlineCache() {}, klineCacheFetch: (_, fn) => fn },
      "./paperbot-store-lock": { layKhoa: () => ({ ok: true, lamMoi() {}, giaiPhong() {} }) },
      "./paperbot-station": { khoiTao: () => tram }
    });
    return JSON.parse(fs.readFileSync(output, "utf8"));
  };

  try {
    fs.mkdirSync(data);
    const js = path.join(root, "assets", "js");
    fs.mkdirSync(js, { recursive: true });
    for (const name of ["config", "utils", "ta", "smc", "exchanges", "derivatives", "journal", "neural", "liq-feed"]) {
      fs.copyFileSync(path.join(__dirname, "../assets/js", name + ".js"), path.join(js, name + ".js"));
    }
    // Tín hiệu và nến đầu vào cố định. VM không có kết nối ra ngoài.
    fs.writeFileSync(path.join(js, "engine.js"), `
      async function phanTichCoin(coin) {
        return { coin, side: "long", verdict: "LONG", score: 80, time: Date.now(),
          plan: { entry: 100, sl: 95, tp1: 112, rr1: 2.4 } };
      }
      fetchKlinesTu = async (_, __, ts) => [
        { openTime: ts + 60000, open: 100, high: 113, low: 99, close: 112 }
      ];
    `);
    const old = rows.slice(0, 299).map(r => ({ ...r, trangThai: "khong_ro" }));
    seed(old);
    const ready = await collect([]);
    assert.equal(ready.meta.hetBoNho, false);
    assert.equal(ready.meta.lyDo, null);
    const full = await collect(["BTC"]);
    assert.equal(full.meta.banGhi, 300);
    assert.equal(full.meta.hetBoNho, true);
    assert.equal(full.meta.lyDo, "day_300");
    const ids = readRows().map(r => r.id);
    now += 180000;
    const rejected = await collect(["ETH", "BTC"]);
    assert.deepEqual(hooks, ["BTC", "ETH", "BTC"]);
    assert.ok(logs.some(s => s.includes("bỏ qua ETH LONG") && s.includes("day_300")));
    assert.ok(logs.some(s => s.includes("bỏ qua BTC LONG") && s.includes("trung_6h")));
    assert.deepEqual(readRows().map(r => r.id), ids);
    assert.equal(rejected.tinHieu[0].trangThai, "thang");
    assert.deepEqual(rejected.tinHieu.map(r => r.id), ids.slice(-120).reverse());
    for (const result of [rejected, await collect([])]) {
      assert.equal(result.meta.hetBoNho, true);
      assert.equal(result.meta.lyDo, "day_300");
      assert.equal(result.meta.banGhi, 300);
    }

    // Cấp đúng store và JSON vừa ghi cho station, chỉ thay tiến trình con và Supabase.
    const saved = fs.readFileSync(store);
    const heartbeats = new Map();
    const writer = {
      readSignals: () => [], readHeartbeat: () => null, readLatest: () => [],
      writeSignals(ds) { assert.deepEqual(Array.from(ds, r => r.id), ids); },
      writeWhales() {}, writeLiquidations() {},
      writeHeartbeat(name, meta) { heartbeats.set(name, meta); }
    };
    await run("station-run.js", {
      "./supabase-writer.js": { createFromEnv: () => writer },
      child_process: { spawnSync(_, args) {
        if (path.basename(args[0]) === "collector-247.js") fs.writeFileSync(store, saved);
        return { status: 0 };
      } }
    });
    const hb = heartbeats.get("collector-247");
    assert.equal(hb.ban_ghi, 300);
    assert.equal(hb.hetBoNho, true);
    assert.equal(hb.lyDo, "day_300");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
