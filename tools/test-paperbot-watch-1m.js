/* ============================================================
 * Trade.2026 — Test watcher thoát lệnh 1 phút (offline, không mạng, không key)
 * Chạy: node tools/test-paperbot-watch-1m.js
 *
 * Chứng minh đúng 4 điều spec yêu cầu:
 *   1. Không có vị thế mở → thoát sớm, KHÔNG gọi giá, KHÔNG ghi file.
 *   2. Có vị thế chạm ngưỡng cắt $ → đóng đúng, ghi store + data/paper-bot.json,
 *      đẩy file lên nhánh `data` đúng 1 lần.
 *   3. Khóa store đang bị tiến trình khác giữ → bỏ lượt, không ghi gì.
 *   4. Khóa stale (> 10 phút) → lấy lại được và chạy bình thường.
 * Cộng thêm: cấu hình đọc từ Supabase được áp khi chấm thoát lệnh.
 * ============================================================ */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const PBT = require("./paperbot-station");
const W = require("./paperbot-watch-1m");

const ROOT = path.join(__dirname, "..");
const BOT_KEY = PBT.BOT_KEY;

let pass = 0, fail = 0;
const ok = (ten, dieuKien, chiTiet = "") => {
  if (dieuKien) { pass++; console.log(`  ✓ ${ten}`); }
  else { fail++; console.log(`  ✗ ${ten}${chiTiet ? " — " + chiTiet : ""}`); }
};

/* ---------- Sandbox y hệt collector-247 (9 file + bot.js) để DỰNG fixture ---------- */
function dungTramDayDu({ giaGia = {}, docCfg } = {}) {
  const lsMem = {};
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, Map, Set, RegExp, Object, Array,
    Number, String, Boolean, Error, TypeError, SyntaxError,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    fetch: async () => { throw new Error("test offline: không gọi mạng"); },
    AbortController,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    document: { dispatchEvent() {}, addEventListener() {} },
    window: {},
    navigator: { userAgent: "test-paperbot-watch-1m" },
    localStorage: {
      getItem: (k) => (k in lsMem ? lsMem[k] : null),
      setItem: (k, v) => { lsMem[k] = String(v); },
      removeItem: (k) => { delete lsMem[k]; },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const load = (rel) => vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  const run = (code) => vm.runInContext(code, ctx);
  ["assets/js/config.js", "assets/js/utils.js", "assets/js/ta.js", "assets/js/smc.js",
   "assets/js/exchanges.js", "assets/js/derivatives.js", "assets/js/journal.js",
   "assets/js/neural.js", "assets/js/engine.js"].forEach(load);
  const tram = PBT.khoiTao({
    sandbox, run, load, lsMem,
    fetchGia: async (coins) => { const ra = {}; for (const c of coins) if (giaGia[c] > 0) ra[c] = giaGia[c]; return ra; },
    docCfg: docCfg || (async () => null),
    log: () => {},
  });
  return { tram, lsMem };
}

function tinHieu(o = {}) {
  const coin = o.coin || "BTC";
  const entry = o.entry || 96000;
  const sl = entry * 0.99, tp1 = entry * 1.02;
  return { coin, side: "long", verdict: "LONG", score: 82, gia: o.gia || entry, ts: Date.now(),
    plan: { entry, sl, tp1, tp2: tp1 * 1.02, rr1: Math.abs(tp1 - entry) / Math.abs(entry - sl) } };
}

/* ---------- Fixture: store thật (do chính hook collector ghi) ---------- */
async function dungFixture({ catLaiUsd } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pbt-watch-"));
  const { tram, lsMem } = dungTramDayDu({ giaGia: { BTC: 96100 } });
  await tram.apDungConfig();
  if (catLaiUsd != null) tram.bot.config.catLaiUsd = catLaiUsd;
  await tram.sauTinHieu(tinHieu({ coin: "BTC", entry: 96000, gia: 96100 }), { id: "J1", tsVao: Date.now() });
  const storePath = path.join(dir, ".journal-247-store.json");
  const payloadPath = path.join(dir, "paper-bot.json");
  const lockPath = path.join(dir, ".paperbot-store.lock");
  fs.writeFileSync(storePath, JSON.stringify(lsMem));
  return { dir, storePath, payloadPath, lockPath, lsMem, tram };
}

const docStore = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const soViTheTrongStore = (p) => {
  const b = W.docStateBot(docStore(p));
  return b && b.state && Array.isArray(b.state.positions) ? b.state.positions.length : 0;
};

async function main() {
  console.log("=== Trade.2026 · test watcher thoát lệnh 1 phút ===\n");
  const mod = await import("node:module");
  void mod;

  /* ---------- 0. Hàm thuần ---------- */
  console.log("[0] Hàm thuần");
  const b = { config: { catLaiUsd: 5 }, state: { positions: [{ coin: "BTC" }] } };
  ok("docStateBot đọc được state dạng STRING (localStorage)", W.docStateBot({ [BOT_KEY]: JSON.stringify(b) })?.state?.positions?.length === 1);
  ok("docStateBot đọc được state dạng object", W.docStateBot({ [BOT_KEY]: b })?.state?.positions?.length === 1);
  ok("docStateBot store hỏng → null", W.docStateBot({ [BOT_KEY]: "{hỏng" }) === null);
  ok("soViTheMo = 0 khi không có state", W.soViTheMo({}) === 0);
  ok("khacCauHinh: chỉ đổi _nguonCauHinh → KHÔNG tính là đổi cấu hình",
    W.khacCauHinh({ catLaiUsd: 5, _nguonCauHinh: "supabase" }, { catLaiUsd: 5, _nguonCauHinh: null }) === false);
  ok("khacCauHinh: đổi catLoUsd → tính là đổi", W.khacCauHinh({ catLoUsd: 2 }, { catLoUsd: 0 }) === true);
  ok("khacCauHinh: chưa có config cũ → cần đẩy", W.khacCauHinh(null, { catLoUsd: 2 }) === true);
  ok("STORE_PATH mặc định = data/.journal-247-store.json (cùng collector-247)",
    W.STORE_PATH === path.join(ROOT, "data", ".journal-247-store.json"), W.STORE_PATH);
  ok("PAYLOAD_PATH mặc định = data/paper-bot.json",
    W.PAYLOAD_PATH === path.join(ROOT, "data", "paper-bot.json"), W.PAYLOAD_PATH);

  /* ---------- 1. Không có vị thế → thoát sớm ---------- */
  console.log("\n[1] Không có vị thế mở → thoát sớm, không gọi giá, không ghi file");
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pbt-watch-"));
    const storePath = path.join(dir, ".journal-247-store.json");
    const payloadPath = path.join(dir, "paper-bot.json");
    const lockPath = path.join(dir, ".paperbot-store.lock");
    // store có key bot nhưng 0 vị thế
    const { lsMem } = dungTramDayDu({});
    fs.writeFileSync(storePath, JSON.stringify(lsMem));
    const truoc = fs.readFileSync(storePath, "utf8");
    let goiGia = 0, day = 0;
    const kq = await W.chay({
      storePath, payloadPath, lockPath,
      fetchGia: async () => { goiGia++; return {}; },
      docCfg: async () => null,
      dayFile: () => { day++; return { ok: true }; },
    });
    ok("bỏ lượt (bo=true)", kq.bo === true, JSON.stringify(kq));
    ok("KHÔNG gọi giá", goiGia === 0, String(goiGia));
    ok("KHÔNG tạo paper-bot.json", !fs.existsSync(payloadPath));
    ok("store y nguyên", fs.readFileSync(storePath, "utf8") === truoc);
    ok("KHÔNG đẩy file", day === 0, String(day));
    ok("khóa đã nhả sau lượt", !fs.existsSync(lockPath));
  }

  /* ---------- 2. Có vị thế chạm cắt $ → đóng + ghi + đẩy ---------- */
  console.log("\n[2] Có vị thế chạm cắt lãi $ → đóng đúng, ghi store + payload, đẩy 1 lần");
  {
    const fx = await dungFixture({ catLaiUsd: 5 });
    ok("fixture: 1 vị thế mở trước khi chạy", soViTheTrongStore(fx.storePath) === 1, String(soViTheTrongStore(fx.storePath)));
    const soLanDay = [];
    const kq = await W.chay({
      storePath: fx.storePath, payloadPath: fx.payloadPath, lockPath: fx.lockPath,
      fetchGia: async (coins) => ({ BTC: 97000 }), // +$ lãi ≫ 5
      docCfg: async () => null,
      dayFile: () => { soLanDay.push(1); return { ok: true }; },
    });
    ok("đóng đúng 1 vị thế", kq.dong === 1 && kq.conLai === 0, JSON.stringify(kq));
    ok("store ghi lại: 0 vị thế mở", soViTheTrongStore(fx.storePath) === 0, String(soViTheTrongStore(fx.storePath)));
    const st = W.docStateBot(docStore(fx.storePath));
    ok("lịch sử có lệnh đóng lãi", (st.state.history || []).length === 1 && st.state.history[0].pnl > 0,
      JSON.stringify((st.state.history || [])[0] || {}).slice(0, 120));
    const pl = JSON.parse(fs.readFileSync(fx.payloadPath, "utf8"));
    ok("payload web ghi 0 vị thế", Array.isArray(pl.positions) && pl.positions.length === 0);
    ok("payload khai báo nguồn chạy = watcher-1m", pl.meta && pl.meta.tram === "watcher-1m", JSON.stringify(pl.meta || {}).slice(0, 80));
    ok("đẩy file đúng 1 lần khi đóng lệnh", soLanDay.length === 1, String(soLanDay.length));
    ok("khóa đã nhả", !fs.existsSync(fx.lockPath));
  }

  /* ---------- 3. Khóa đang bị giữ → bỏ lượt ---------- */
  console.log("\n[3] Khóa store đang bị giữ → bỏ lượt, không đụng store/payload");
  {
    const fx = await dungFixture({ catLaiUsd: 5 });
    fs.writeFileSync(fx.lockPath, JSON.stringify({ pid: 999999, ts: Date.now(), viec: "collector-247" }));
    const truoc = fs.readFileSync(fx.storePath, "utf8");
    let goiGia = 0, day = 0;
    const kq = await W.chay({
      storePath: fx.storePath, payloadPath: fx.payloadPath, lockPath: fx.lockPath,
      fetchGia: async () => { goiGia++; return { BTC: 97000 }; },
      docCfg: async () => null,
      dayFile: () => { day++; return { ok: true }; },
    });
    ok("bỏ lượt (bo=true) vì khóa", kq.bo === true && /khóa/.test(kq.lyDo), kq.lyDo);
    ok("KHÔNG gọi giá", goiGia === 0);
    ok("không tạo payload", !fs.existsSync(fx.payloadPath));
    ok("store y nguyên", fs.readFileSync(fx.storePath, "utf8") === truoc);
    ok("không đẩy file", day === 0);
    ok("KHÔNG xóa khóa của tiến trình khác", fs.existsSync(fx.lockPath));
    fs.unlinkSync(fx.lockPath);
  }

  /* ---------- 4. Khóa stale > 10 phút → lấy lại ---------- */
  console.log("\n[4] Khóa stale (> 10 phút) → lấy lại được và chạy bình thường");
  {
    const fx = await dungFixture({ catLaiUsd: 5 });
    fs.writeFileSync(fx.lockPath, JSON.stringify({ pid: 999999, ts: Date.now() - 11 * 60 * 1000, viec: "collector-247" }));
    const kq = await W.chay({
      storePath: fx.storePath, payloadPath: fx.payloadPath, lockPath: fx.lockPath,
      fetchGia: async () => ({ BTC: 97000 }),
      docCfg: async () => null,
      dayFile: () => ({ ok: true }),
    });
    ok("chạy được sau khi lấy lại khóa stale", kq.bo === false && kq.dong === 1, JSON.stringify(kq));
    ok("khóa mới đã nhả sau lượt", !fs.existsSync(fx.lockPath));
  }

  /* ---------- 5. Cấu hình đọc từ Supabase được áp khi chấm thoát lệnh ---------- */
  console.log("\n[5] Cấu hình Supabase áp ngay trong lượt watcher");
  {
    const fx = await dungFixture({ catLaiUsd: 5 });
    const kq = await W.chay({
      storePath: fx.storePath, payloadPath: fx.payloadPath, lockPath: fx.lockPath,
      fetchGia: async () => ({ BTC: 96150 }), // lãi nhỏ, dưới $5
      docCfg: async () => ({ cfg: { catLaiUsd: 1 }, nguon: PBT.NGUON_SUPABASE }),
      dayFile: () => ({ ok: true }),
    });
    ok("hạ cắt lãi về $1 từ Supabase → đóng lệnh", kq.dong === 1, JSON.stringify(kq));
    const pl = JSON.parse(fs.readFileSync(fx.payloadPath, "utf8"));
    ok("payload ghi nhãn nguồn cấu hình = supabase", pl.config._nguonCauHinh === "supabase", String(pl.config._nguonCauHinh));
  }

  /* ---------- 6. Không đóng lệnh, cấu hình không đổi → không đẩy file ---------- */
  console.log("\n[6] Không đóng lệnh + cấu hình không đổi → không đẩy file");
  {
    const fx = await dungFixture({ catLaiUsd: 5 });
    // Lượt đầu chỉ để có payload cũ (đẩy lần đầu là ĐÚNG: chưa có payload).
    await W.chay({
      storePath: fx.storePath, payloadPath: fx.payloadPath, lockPath: fx.lockPath,
      fetchGia: async () => ({ BTC: 96200 }), docCfg: async () => null,
      dayFile: () => ({ ok: true }),
    });
    let day = 0;
    const kq = await W.chay({
      storePath: fx.storePath, payloadPath: fx.payloadPath, lockPath: fx.lockPath,
      fetchGia: async () => ({ BTC: 96200 }),
      docCfg: async () => null,
      dayFile: () => { day++; return { ok: true }; },
    });
    ok("không đóng lệnh", kq.dong === 0 && kq.conLai === 1, JSON.stringify(kq));
    ok("cấu hình không đổi → không đẩy file", day === 0, String(day));
    ok("payload vẫn được làm mới (web tươi 1 phút)", fs.existsSync(fx.payloadPath));
  }

  console.log(`\n=== KẾT QUẢ: ${pass} pass, ${fail} fail ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL:", e); process.exit(1); });
