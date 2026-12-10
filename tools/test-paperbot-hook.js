/* ============================================================
 * Trade.2026 — Test hồi quy HOOK bot paper TRẠM (P0 10/12/2026)
 * Chạy: node tools/test-paperbot-hook.js
 * ------------------------------------------------------------
 * Bug gốc: engine tự JOURNAL.ghiNhan trong phanTichCoin, collector ghi lần hai
 * → dedup 6h trả null → hook `if (rec && botTram)` không bao giờ chạy → bot
 * trạm 0 lệnh. Test này khoá lại:
 *   (a) tín hiệu SNDKB SHORT 08/12 (73đ, RR ~2,15) → hook gọi ĐÚNG 1 lần;
 *   (b) ghiNhan lần 2 trong 6h trả null nhưng hook vẫn đã chạy đúng 1 lần;
 *   (c) đường web vẫn ghi journal như cũ, đường trạm thì không ghi.
 * Phần [1] KHÔNG chép lại logic: nó trích nguyên khối hook + ghi journal từ
 * tools/collector-247.js rồi chạy, nên sửa collector sai là test đỏ ngay.
 * ============================================================ */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const PBT = require(path.join(ROOT, "tools/paperbot-station.js"));

let pass = 0, fail = 0;
const ok = (ten, dieuKien, chiTiet = "") => {
  if (dieuKien) { pass++; console.log(`  ✓ ${ten}`); }
  else { fail++; console.log(`  ✗ ${ten}${chiTiet ? " — " + chiTiet : ""}`); }
};

/* ---------- Sandbox y hệt collector-247 (9 file + bot.js + station) ---------- */
function dungTram({ giaGia = {}, docCfg, taoNen } = {}) {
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
    navigator: { userAgent: "test-paperbot-hook" },
    localStorage: {
      getItem: (k) => (k in lsMem ? lsMem[k] : null),
      setItem: (k, v) => { lsMem[k] = String(v); },
      removeItem: (k) => { delete lsMem[k]; },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.taoNen = taoNen || null;
  const ctx = vm.createContext(sandbox);
  const load = (rel) => vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  const run = (code) => vm.runInContext(code, ctx);
  ["assets/js/config.js", "assets/js/utils.js", "assets/js/ta.js", "assets/js/smc.js",
   "assets/js/exchanges.js", "assets/js/derivatives.js", "assets/js/journal.js",
   "assets/js/neural.js", "assets/js/engine.js"].forEach(load);
  if (taoNen) run("fetchKlines = async (coin, interval, limit) => taoNen(coin, interval, limit);");
  const tram = PBT.khoiTao({
    sandbox, run, load, lsMem,
    fetchGia: async (coins) => {
      const ra = {};
      for (const c of coins) if (giaGia[c] > 0) ra[c] = giaGia[c];
      return ra;
    },
    docCfg: docCfg || (async () => null),
    log: () => {},
  });
  return { tram, lsMem, sandbox, run, load, ctx };
}

/* Tín hiệu y hệt tín hiệu trạm (kq của engine + plan entry/sl/tp1) */
function tinHieu(o = {}) {
  const coin = o.coin || "BTC";
  const side = o.side || "long";
  const entry = o.entry || 96000;
  const sl = o.sl || (side === "long" ? entry * 0.99 : entry * 1.01);
  const tp1 = o.tp1 || (side === "long" ? entry * 1.02 : entry * 0.98);
  return {
    coin, side, verdict: o.verdict || (side === "long" ? "LONG" : "SHORT"),
    score: o.score != null ? o.score : 82, gia: o.gia || entry,
    ts: Date.now(),
    plan: {
      entry, sl, tp1, tp2: tp1 * (side === "long" ? 1.02 : 0.98),
      rr1: Math.abs(tp1 - entry) / Math.abs(entry - sl),
    },
  };
}

/* Trích NGUYÊN khối hook + ghi journal của collector, bọc thành hàm gọi được. */
function layKhoiHook() {
  const src = fs.readFileSync(path.join(ROOT, "tools/collector-247.js"), "utf8");
  const iDau = src.indexOf("if (KHOA_STORE) KHOA_STORE.lamMoi(); // nhịp tim");
  if (iDau < 0) throw new Error("không tìm thấy khối hook (nhịp tim KHOA_STORE) trong collector-247.js");
  const mocCuoi = 'đã có bản ghi cùng coin+hướng trong 6h (hook đã chạy trước đó)';
  const iCuoi = src.indexOf(mocCuoi, iDau);
  if (iCuoi < 0) throw new Error("không thấy dòng log dedup cuối khối hook trong collector-247.js");
  const iHetDong = src.indexOf("\n", iCuoi);
  const khoi = src.slice(iDau, iHetDong < 0 ? src.length : iHetDong);
  const fn = vm.runInNewContext(
    `(async function chayMotVong(coin, kq, botTram, JOURNAL, KHOA_STORE, console) {\n${khoi}\nreturn { tinHieuThat };\n})`
  );
  return { fn, khoi };
}

/* Bàn giả để đếm lời gọi + thứ tự */
function banGia({ ghiNhanTra = (rec) => ({ id: "J", side: rec.side }), botTra } = {}) {
  const nhat = [];
  const bot = {
    soLan: 0, thamSo: [],
    async sauTinHieu(kq) {
      bot.soLan++; bot.thamSo.push(kq);
      nhat.push("hook");
      if (botTra) return botTra(kq);
      return { daMo: true, gia: kq.gia };
    },
  };
  const journal = {
    soLan: 0, thamSo: [],
    ghiNhan(rec) { journal.soLan++; journal.thamSo.push(rec); nhat.push("journal"); return ghiNhanTra(rec); },
  };
  const logs = [];
  logs.log = (s) => { logs.push(String(s)); }; // mảng vừa là console giả cho khối hook
  const con = logs;
  const khoa = { soLan: 0, lamMoi() { khoa.soLan++; } };
  return { bot, journal, logs, khoa, nhat };
}

async function main() {
  console.log("=== Trade.2026 · test hồi quy HOOK bot paper trạm (P0) ===\n");

  /* ---------- 0. Cấu trúc collector ---------- */
  console.log("[0] Cấu trúc hook trong collector-247.js");
  const src = fs.readFileSync(path.join(ROOT, "tools/collector-247.js"), "utf8");
  ok("hook không còn nằm trong `if (rec && botTram)`", !/if \(rec && botTram\)/.test(src));
  ok("collector gọi phanTichCoin với { ghiJournal: false }", /phanTichCoin\(coin, ctxQuet, \{ ghiJournal: false \}\)/.test(src));
  ok("hook gọi sauTinHieu không truyền rec", /await botTram\.sauTinHieu\(kq\)/.test(src));
  const iHookSrc = src.indexOf("await botTram.sauTinHieu(kq)");
  const iGhiSrc = src.indexOf("const rec = JOURNAL.ghiNhan(kq)");
  ok("trong source: hook đứng TRƯỚC ghi journal", iHookSrc > 0 && iGhiSrc > iHookSrc, `${iHookSrc} / ${iGhiSrc}`);
  let khoi = null;
  try { khoi = layKhoiHook(); } catch (e) { ok("trích được khối hook để chạy thật", false, e.message); }
  if (!khoi) { console.log(`\n=== KẾT QUẢ: ${pass} pass, ${fail} fail ===`); process.exit(1); }
  ok("trích được khối hook để chạy thật", typeof khoi.fn === "function", `${khoi.khoi.length} ký tự`);

  /* ---------- 1. Chạy ĐÚNG khối hook thật của collector ---------- */
  console.log("\n[1] Khối hook thật: gọi 1 lần, đúng thứ tự, không chặn khi dedup");
  const vong = khoi.fn;

  // 1.1 — case SNDKB SHORT tối 08/12: 73 điểm, RR ~2,15
  const sndkb = tinHieu({ coin: "SNDKB", side: "short", score: 73, entry: 1.0, sl: 1.02, tp1: 0.957, gia: 1.0 });
  ok("case SNDKB dựng đúng: SHORT 73đ, RR ~2,15",
    sndkb.verdict === "SHORT" && sndkb.score === 73 && Math.abs(sndkb.plan.rr1 - 2.15) < 0.01,
    `verdict=${sndkb.verdict} score=${sndkb.score} rr=${sndkb.plan.rr1.toFixed(3)}`);
  const g1 = banGia();
  const r1 = await vong("SNDKB", sndkb, g1.bot, g1.journal, g1.khoa, g1.logs);
  ok("(a) SNDKB SHORT → sauTinHieu được gọi ĐÚNG 1 lần", g1.bot.soLan === 1, String(g1.bot.soLan));
  ok("(a) hook nhận đúng kq SNDKB SHORT", g1.bot.thamSo[0] === sndkb);
  ok("hook chạy TRƯỚC khi ghi journal", g1.nhat.join(">") === "hook>journal", g1.nhat.join(">"));
  ok("journal vẫn ghi đúng 1 lần (sau hook)", g1.journal.soLan === 1);
  ok("nhịp tim KHOA_STORE được làm mới trong vòng", g1.khoa.soLan === 1);
  ok("có log 'MỞ' khi bot mở lệnh", g1.logs.some((s) => /🤖 \[paper-trạm\] MỞ SHORT SNDKB/.test(s)), g1.logs.join(" | "));

  // 1.2 — tín hiệu không đủ chuẩn: không gọi hook
  for (const verdict of ["NO_TRADE", "PREPARE", "TRUNG_TINH"]) {
    const g = banGia();
    const kq = Object.assign(tinHieu({ coin: "BTC" }), { verdict });
    const r = await vong("BTC", kq, g.bot, g.journal, g.khoa, g.logs);
    ok(`verdict ${verdict} → KHÔNG gọi hook`, g.bot.soLan === 0 && r.tinHieuThat === false, `hook=${g.bot.soLan}`);
  }

  // 1.3 — bot trạm không khởi động được: log lý do, không crash
  const g3 = banGia();
  const r3 = await vong("SNDKB", tinHieu({ coin: "SNDKB", side: "short", score: 73 }), null, g3.journal, g3.khoa, g3.logs);
  ok("botTram null + tín hiệu thật → không crash, vẫn ghi journal", g3.journal.soLan === 1 && r3.tinHieuThat === true);
  ok("botTram null → log rõ 'hook không chạy'", g3.logs.some((s) => /hook không chạy SNDKB/.test(s)), g3.logs.join(" | "));

  // 1.4 — hook ném lỗi: nuốt lỗi, log, KHÔNG làm hỏng vòng quét / journal
  const g4 = banGia();
  const botNo = { async sauTinHieu() { throw new Error("mạng hỏng"); } };
  const r4 = await vong("SNDKB", tinHieu({ coin: "SNDKB", side: "short", score: 73 }), botNo, g4.journal, g4.khoa, g4.logs);
  ok("hook lỗi → không ném ra ngoài", r4 && r4.tinHieuThat === true);
  ok("hook lỗi → log 'hook lỗi'", g4.logs.some((s) => /hook lỗi \(SNDKB\): mạng hỏng/.test(s)), g4.logs.join(" | "));
  ok("hook lỗi → journal vẫn ghi sau đó", g4.journal.soLan === 1);

  // 1.5 — (b) ghiNhan trả null (dedup 6h) nhưng hook vẫn đã chạy đúng 1 lần
  const g5 = banGia({ ghiNhanTra: () => null });
  const r5 = await vong("SNDKB", sndkb, g5.bot, g5.journal, g5.khoa, g5.logs);
  ok("(b) ghiNhan trả null (dedup) → hook VẪN chạy đúng 1 lần", g5.bot.soLan === 1, `hook=${g5.bot.soLan}`);
  ok("(b) dedup chỉ log, không chặn hook", g5.logs.some((s) => /\[journal\] bỏ qua SNDKB SHORT/.test(s)), g5.logs.join(" | "));
  ok("(b) không chạy trùng hook dù journal null", g5.nhat.filter((x) => x === "hook").length === 1, g5.nhat.join(">"));

  // 1.6 — bot từ chối: log phải ghi LÝ DO (cooldown / hết vị thế / điểm thấp)
  const g6 = banGia({ botTra: () => ({ daMo: false, lyDo: "Đang có vị thế BTC" }) });
  await vong("BTC", tinHieu({ coin: "BTC" }), g6.bot, g6.journal, g6.khoa, g6.logs);
  ok("bot bỏ qua → log kèm lý do", g6.logs.some((s) => /bỏ qua BTC: Đang có vị thế BTC/.test(s)), g6.logs.join(" | "));

  /* ---------- 2. Với bot TRẠM THẬT: case SNDKB 08/12 mở được lệnh ---------- */
  console.log("\n[2] Bot trạm thật + case SNDKB SHORT 08/12 (73đ, RR ~2,15)");
  const cfgThat = { donBay: 3, riskPct: 1, maxViThe: 2, cooldownPhut: 120, catLaiUsd: 5, catLoUsd: 2 };

  // 2.1 — chuỗi CŨ (trước fix): ghiNhan trước → dedup null → hook bị chặn
  const tOld = dungTram({ giaGia: { SNDKB: 1.0 }, docCfg: async () => cfgThat });
  await tOld.tram.apDungConfig();
  const JOld = tOld.run("JOURNAL");
  JOld.ghiNhan(sndkb);                       // engine (đường trạm) đã ghi trước
  const recCu = JOld.ghiNhan(sndkb);         // collector ghi lần hai → null
  let hookCu = 0;
  if (recCu && tOld.tram.bot) { hookCu++; await tOld.tram.sauTinHieu(sndkb, recCu); } // gate cũ
  ok("tái hiện bug: dedup trả null nên gate cũ không gọi hook", recCu === null && hookCu === 0);
  ok("tái hiện bug: 0 vị thế (đúng hiện tượng bot trạm 0 lệnh)", tOld.tram.bot.state.positions.length === 0);

  // 2.2 — chuỗi MỚI (sau fix): hook trước, journal sau
  const tNew = dungTram({ giaGia: { SNDKB: 1.0 }, docCfg: async () => cfgThat });
  await tNew.tram.apDungConfig();
  const JNew = tNew.run("JOURNAL");
  const rNew = await tNew.tram.sauTinHieu(sndkb);   // hook không cần rec
  const recNew = JNew.ghiNhan(sndkb);               // journal sau hook
  ok("sau fix: hook mở được lệnh từ chính case SNDKB", rNew.daMo === true, rNew.lyDo);
  ok("sau fix: có đúng 1 vị thế SHORT SNDKB", tNew.tram.bot.state.positions.length === 1 &&
    tNew.tram.bot.state.positions[0].coin === "SNDKB" && tNew.tram.bot.state.positions[0].side === "short");
  ok("sau fix: journal vẫn có bản ghi sau hook", !!recNew && recNew.side === "short", JSON.stringify(recNew && recNew.id));

  // 2.3 — tín hiệu lặp lại trong 6h: hook vẫn chạy, bot tự chặn (cooldown/vị thế), không mở lệnh 2
  const rLap = await tNew.tram.sauTinHieu(sndkb);
  const recLap = JNew.ghiNhan(sndkb);
  ok("(b) lần 2 trong 6h: ghiNhan trả null", recLap === null);
  ok("(b) lần 2 trong 6h: hook vẫn chạy, bot chặn bằng luật của bot", rLap.daMo === false && !!rLap.lyDo, rLap.lyDo);
  ok("(b) lần 2 trong 6h: vẫn chỉ 1 vị thế (không mở trùng)", tNew.tram.bot.state.positions.length === 1);

  /* ---------- 3. Engine: web ghi journal, trạm không ghi ---------- */
  console.log("\n[3] phanTichCoin: cờ ghiJournal (web giữ nguyên, trạm tắt)");
  // Nến giả 3 khung, xu hướng tăng đều — đủ để engine chạy hết phanTichCoin offline.
  const nenGia = (coin, interval, limit) => {
    const ms = { "15m": 9e5, "1h": 36e5, "4h": 144e5 }[interval] || 9e5;
    const n = limit || 260;
    const t0 = Date.UTC(2026, 11, 8) - n * ms;
    const ra = [];
    for (let i = 0; i < n; i++) {
      const c = 100 + i * 0.35 + Math.sin(i / 7) * 0.6;
      ra.push({
        openTime: t0 + i * ms, open: c - 0.2, high: c + 0.5, low: c - 0.5,
        close: c, volume: 1000 + (i % 13) * 17, closeTime: t0 + i * ms + ms - 1,
      });
    }
    return ra;
  };
  const tWeb = dungTram({ giaGia: { BTC: 190 }, taoNen: nenGia });
  await tWeb.tram.apDungConfig();
  tWeb.run(`
    haiGhi = 0;
    (function () {
      const goc = JOURNAL.ghiNhan.bind(JOURNAL);
      JOURNAL.ghiNhan = function (rec) { haiGhi++; return goc(rec); };
    })();
  `);
  const kqWeb = await tWeb.run('phanTichCoin("BTC")');
  const soGhiWeb = tWeb.run("haiGhi");
  ok("(c) web: phanTichCoin KHÔNG truyền opts → vẫn tự ghi journal 1 lần", soGhiWeb === 1, String(soGhiWeb));
  ok("(c) web: kq vẫn trả đủ trường như cũ", !!(kqWeb && kqWeb.coin === "BTC" && kqWeb.verdict && kqWeb.score != null),
    kqWeb && `${kqWeb.verdict} ${kqWeb.score}`);

  const tTram = dungTram({ giaGia: { BTC: 190 }, taoNen: nenGia });
  await tTram.tram.apDungConfig();
  tTram.run(`
    haiGhi = 0;
    (function () {
      const goc = JOURNAL.ghiNhan.bind(JOURNAL);
      JOURNAL.ghiNhan = function (rec) { haiGhi++; return goc(rec); };
    })();
  `);
  const soTruoc = tTram.run('JOURNAL.all ? JOURNAL.all().length : 0');
  const kqTram = await tTram.run('phanTichCoin("BTC", null, { ghiJournal: false })');
  const soGhiTram = tTram.run("haiGhi");
  const soSau = tTram.run('JOURNAL.all ? JOURNAL.all().length : 0');
  ok("trạm: phanTichCoin(…, { ghiJournal: false }) KHÔNG ghi journal", soGhiTram === 0, `ghi=${soGhiTram}`);
  ok("trạm: không có bản ghi mới trong nhật ký", soSau === soTruoc, `${soTruoc}→${soSau}`);
  ok("trạm: kq vẫn giữ nguyên verdict/điểm (không đổi luật tín hiệu)",
    kqWeb.verdict === kqTram.verdict && kqWeb.score === kqTram.score, `${kqWeb.verdict} ${kqWeb.score} vs ${kqTram.verdict} ${kqTram.score}`);

  console.log(`\n=== KẾT QUẢ: ${pass} pass, ${fail} fail ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("LỖI TEST:", e && e.stack || e); process.exit(1); });
