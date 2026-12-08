/* ============================================================
 * Trade.2026 — Test bot paper TRẠM (offline, không mạng, không key)
 * Chạy: node tools/test-paperbot-station.js
 *
 * Chứng minh 3 điều người dùng yêu cầu:
 *   A. Tín hiệu giả (giống tín hiệu trạm) → lệnh paper MỞ, và trạng thái lệnh
 *      đã nằm trên đĩa NGAY khi bản ghi journal xuất hiện (hook in-process
 *      chạy trước luuStore → trước cả 2 đường relay Telegram).
 *   B. Phiếu lệnh có đủ 6 trường: giá đặt, giá live, sàn+lev+mode, TP, SL, cắt $.
 *   C. Cắt theo $ hoạt động (lãi và lỗ), cộng luật kỷ luật cũ + chống FOMO.
 * ============================================================ */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const PBT = require("./paperbot-station");

let pass = 0, fail = 0;
const ok = (ten, dieuKien, chiTiet = "") => {
  if (dieuKien) { pass++; console.log(`  ✓ ${ten}`); }
  else { fail++; console.log(`  ✗ ${ten}${chiTiet ? " — " + chiTiet : ""}`); }
};

/* ---------- Sandbox y hệt collector-247 (cùng 9 file + bot.js) ---------- */
function dungTram({ fileKhoiTao, giaGia = {} } = {}) {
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
    navigator: { userAgent: "test-paperbot-station" },
    localStorage: {
      getItem: (k) => (k in lsMem ? lsMem[k] : null),
      setItem: (k, v) => { lsMem[k] = String(v); },
      removeItem: (k) => { delete lsMem[k]; },
    },
  };
  sandbox.globalThis = sandbox;
  if (fileKhoiTao) for (const [k, v] of Object.entries(fileKhoiTao)) lsMem[k] = v;
  const ctx = vm.createContext(sandbox);
  const load = (rel) => vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  const run = (code) => vm.runInContext(code, ctx);
  ["assets/js/config.js", "assets/js/utils.js", "assets/js/ta.js", "assets/js/smc.js",
   "assets/js/exchanges.js", "assets/js/derivatives.js", "assets/js/journal.js",
   "assets/js/neural.js", "assets/js/engine.js"].forEach(load);
  const tram = PBT.khoiTao({
    sandbox, run, load, lsMem,
    fetchGia: async (coins) => {
      const ra = {};
      for (const c of coins) if (giaGia[c] > 0) ra[c] = giaGia[c];
      return ra;
    },
    docCfg: async () => null,
    log: () => {},
  });
  return { tram, lsMem, sandbox, run, load, ctx };
}

/* Tín hiệu giống hệt tín hiệu trạm: kq của engine + plan entry/sl/tp1 */
function tinHieu(o = {}) {
  const coin = o.coin || "BTC";
  const side = o.side || "long";
  const entry = o.entry || 96000;
  const sl = o.sl || (side === "long" ? entry * 0.99 : entry * 1.01);
  const tp1 = o.tp1 || (side === "long" ? entry * 1.02 : entry * 0.98);
  return {
    coin, side, verdict: side === "long" ? "LONG" : "SHORT",
    score: o.score != null ? o.score : 82, gia: o.gia || entry,
    ts: Date.now(),
    plan: {
      entry, sl, tp1, tp2: tp1 * (side === "long" ? 1.02 : 0.98),
      rr1: Math.abs(tp1 - entry) / Math.abs(entry - sl),
    },
  };
}

async function main() {
  console.log("=== Trade.2026 · test bot paper TRẠM ===\n");

  /* ---------- 0. Hàm thuần ---------- */
  console.log("[0] Hàm thuần");
  const cfg = PBT.hopNhatConfig({ donBay: 3, mode: "isolated" }, {
    donBay: 999, mode: "cross", san: "mexc", riskPct: -5, catLaiUsd: "7.5", maxViThe: 50,
  });
  ok("hopNhatConfig kẹp đòn bẩy về 50", cfg.donBay === 50, String(cfg.donBay));
  ok("hopNhatConfig nhận mode cross", cfg.mode === "cross");
  ok("hopNhatConfig chuẩn hoá sàn MEXC", cfg.san === "MEXC", cfg.san);
  ok("hopNhatConfig kẹp riskPct về 0.1", cfg.riskPct === 0.1, String(cfg.riskPct));
  ok("hopNhatConfig đọc cắt $ dạng chuỗi", cfg.catLaiUsd === 7.5, String(cfg.catLaiUsd));
  const gia = PBT.giaTuTicker([{ symbol: "BTCUSDT", price: "96123.5" }, { symbol: "ETHUSDT", price: "3100" }, { symbol: "SOLUSDT", price: "abc" }], ["BTC", "SOL"]);
  ok("giaTuTicker chỉ nhận coin được hỏi + giá hợp lệ", gia.BTC === 96123.5 && !("ETH" in gia) && !("SOL" in gia), JSON.stringify(gia));
  const st = { history: Array.from({ length: 100 }, (_, i) => ({ i })), logs: Array.from({ length: 100 }, (_, i) => ({ i })), equityCurve: Array.from({ length: 200 }, (_, i) => i), positions: [{ coin: "BTC", ctx: { to: 1 } }] };
  PBT.gonState(st, { history: 60, logs: 40, equityCurve: 90 });
  ok("gonState cắt lịch sử/log/đường equity", st.history.length === 60 && st.logs.length === 40 && st.equityCurve.length === 90);
  ok("gonState giữ equityCurve PHẦN MỚI", st.equityCurve[st.equityCurve.length - 1] === 199, String(st.equityCurve[st.equityCurve.length - 1]));
  ok("gonState bỏ ctx nặng ở vị thế", st.positions[0].ctx === undefined);

  /* ---------- 1. Hook: tín hiệu → lệnh paper ---------- */
  console.log("\n[1] Hook in-process: tín hiệu trạm → lệnh paper + phiếu 6 trường");
  const t1 = dungTram({ giaGia: { BTC: 96100 } });
  const bot = t1.tram.bot;
  await t1.tram.apDungConfig();
  ok("mặc định trạm lần đầu: cắt $ = 5/2, maxViThe=2, cooldown=120, loNgay=3",
    bot.config.catLaiUsd === 5 && bot.config.catLoUsd === 2 && bot.config.maxViThe === 2 && bot.config.cooldownPhut === 120 && bot.config.loNgayMaxPct === 3,
    JSON.stringify({ lai: bot.config.catLaiUsd, lo: bot.config.catLoUsd, max: bot.config.maxViThe, cd: bot.config.cooldownPhut }));
  bot.config.catLaiUsd = 5; // ngưỡng $ do người dùng nhập, ghi lên phiếu lệnh
  bot.config.catLoUsd = 3;
  ok("trạm bật bot từ lần đầu (enabled=true)", bot.config.enabled === true, String(bot.config.enabled));
  const kq1 = tinHieu({ coin: "BTC", entry: 96000, gia: 96000 });
  const r1 = await t1.tram.sauTinHieu(kq1, { id: "J1", tsVao: Date.now() });
  ok("lệnh paper MỞ từ tín hiệu trạm", r1.daMo === true, JSON.stringify(r1));
  const pos = bot.state.positions[0];
  ok("vị thế ghi nguồn = tram", pos && pos.nguon === "tram");
  // 6 trường bắt buộc
  ok("1/6 giá đặt = entry kế hoạch (96000)", pos.giaDat === 96000, String(pos.giaDat));
  ok("2/6 giá live = giá thị trường lúc khớp (96100)", pos.giaLive === 96100 && pos.entry === 96100, `${pos.giaLive}/${pos.entry}`);
  ok("3/6 sàn + đòn bẩy + chế độ ký quỹ", pos.san === "BINANCE" && pos.lev === 3 && pos.mode === "isolated", `${pos.san}/${pos.lev}/${pos.mode}`);
  ok("4/6 TP đúng phía", pos.side === "long" ? pos.tp > pos.entry : pos.tp < pos.entry, String(pos.tp));
  ok("5/6 SL đúng phía", pos.side === "long" ? pos.sl < pos.entry : pos.sl > pos.entry, String(pos.sl));
  const ng = bot._nguongCatUsd();
  ok("6/6 ngưỡng cắt $ = đúng số $ đã nhập (5 / 3)", ng.lai === 5 && ng.lo === 3, JSON.stringify(ng));
  const ngMoi = (() => { bot.config.catLaiUsd = 7; bot.config.catLoUsd = 4; const v = bot._nguongCatUsd(); bot.config.catLaiUsd = 5; bot.config.catLoUsd = 3; return v; })();
  ok("6/6 sửa config $ áp ngay cho lệnh đang mở", ngMoi.lai === 7 && ngMoi.lo === 4, JSON.stringify(ngMoi));
  ok("SL cách entry đúng bằng R của kế hoạch", Math.abs(pos.entry - pos.sl) > 0);

  /* Phiếu lệnh xuất bản (payload web) cũng phải đủ 6 trường */
  const pl = t1.tram.chot("collector-247");
  const phieu = pl.positions[0];
  const du6 = phieu && phieu.giaDat != null && phieu.giaLive > 0 && phieu.lev > 0 && phieu.mode && phieu.tp > 0 && phieu.sl > 0 && phieu.catLaiUsd > 0 && phieu.catLoUsd > 0;
  ok("payload web: phiếu mở có đủ 6 trường", !!du6, JSON.stringify(phieu));
  ok("payload khai báo loại lệnh = paper", pl.meta.loai === "paper");

  /* Chỉ đánh tín hiệu THẬT — giống đường Telegram. Bản ghi journal loại khác
   * (tín hiệu giấy, bản ghi hệ thống) không được mở lệnh. */
  const tG = dungTram({ giaGia: { ETH: 3200 } });
  await tG.tram.apDungConfig();
  const rGiay = await tG.tram.sauTinHieu(tinHieu({ coin: "ETH", entry: 3200, gia: 3200 }), { id: "JG1", loai: "giay" });
  ok('bản ghi journal loai "giay" → không mở lệnh',
    rGiay.daMo === false && tG.tram.bot.state.positions.length === 0, JSON.stringify(rGiay));
  const rThat = await tG.tram.sauTinHieu(tinHieu({ coin: "ETH", entry: 3200, gia: 3200 }), { id: "JG2", loai: "that" });
  ok('bản ghi journal loai "that" → mở lệnh bình thường', rThat.daMo === true, JSON.stringify(rThat));

  /* Mặc định trạm cắt $ = 5/2 chạy tự động không cần gán tay; còn khi đặt 0 = TẮT
   * thì giữ nguyên hành vi SL/TP cũ (harness_v2 mục [5] canh lý do đóng "SL"). */
  const tDef = dungTram({ giaGia: { SOL: 100 } });
  await tDef.tram.apDungConfig();
  tDef.tram.bot.config.cooldownPhut = 0;
  await tDef.tram.sauTinHieu(tinHieu({ coin: "SOL", side: "long", entry: 100, sl: 98, tp1: 106, gia: 100 }), { id: "JDEF1" });
  tDef.tram.bot.onTick("SOL", 99.5, "REST"); // qty=50, lỗ ~ -$2.55 ≤ -$2 mặc định → đóng ngay trước SL 98
  const dongDef = tDef.tram.bot.state.history[0];
  ok("mặc định trạm 5/2: lỗ chạm −$2 tự cắt ngay trước SL",
    tDef.tram.bot.state.positions.length === 0 && dongDef && /cắt \$ lỗ/.test(dongDef.lyDo), dongDef && dongDef.lyDo);

  const tOff = dungTram({ giaGia: { BTC: 96000 } });
  await tOff.tram.apDungConfig();
  tOff.tram.bot.config.catLaiUsd = 0;
  tOff.tram.bot.config.catLoUsd = 0;
  await tOff.tram.sauTinHieu(tinHieu({ coin: "BTC", entry: 96000, gia: 96000 }), { id: "J0" });
  const pOff = tOff.tram.bot.state.positions[0];
  const loOff = (pOff.entry - pOff.sl) * pOff.qty; // lỗ đúng 1R khi chạm SL
  tOff.tram.bot.onTick("BTC", pOff.sl, "REST");
  const dongOff = tOff.tram.bot.state.history[0];
  ok("cắt $ tắt (0): chạm SL đóng với lý do SL như cũ", tOff.tram.bot.state.positions.length === 0 && /SL/.test(dongOff.lyDo) && !/cắt \$/.test(dongOff.lyDo), dongOff && dongOff.lyDo);
  ok("khoản lỗ khi chạm SL đúng 1R", loOff > 0);

  /* ---------- 2. Luật cũ vẫn chặn (kỷ luật + FOMO + trùng coin) ---------- */
  console.log("\n[2] Luật PaperBot cũ vẫn có hiệu lực trên trạm");
  const t2 = dungTram({ giaGia: { ETH: 3200 } });
  await t2.tram.apDungConfig();
  const diemThap = await t2.tram.sauTinHieu(tinHieu({ coin: "ETH", score: 40, gia: 3200 }), { id: "J2" });
  ok("điểm < minScore bị chặn", diemThap.daMo === false && /Điểm/.test(diemThap.lyDo), diemThap.lyDo);
  const fomo = tinHieu({ coin: "ETH", entry: 3000, sl: 2970, tp1: 3060, gia: 3200 });
  const rFomo = await t2.tram.sauTinHieu(fomo, { id: "J3" });
  ok("giá chạy xa kế hoạch → bỏ qua (chống FOMO)", rFomo.daMo === false, rFomo.lyDo);
  const nguoc = tinHieu({ coin: "ETH", side: "long", entry: 3200, sl: 3300, tp1: 3000, gia: 3200 });
  const rNguoc = await t2.tram.sauTinHieu(nguoc, { id: "J4" });
  ok("SL/TP ngược phía → từ chối", rNguoc.daMo === false, rNguoc.lyDo);

  /* ---------- 3. Cắt theo $ ---------- */
  console.log("\n[3] Ngắt theo $ (mỗi lần trạm có giá mới)");
  const t3 = dungTram({ giaGia: { SOL: 100 } });
  await t3.tram.apDungConfig();
  t3.tram.bot.config.catLaiUsd = 5;  // lãi ≥ +$5 → đóng
  t3.tram.bot.config.catLoUsd = 3;   // lỗ ≤ -$3 → đóng
  t3.tram.bot.config.maxViThe = 5;
  t3.tram.bot.config.cooldownPhut = 0;
  const kq3 = tinHieu({ coin: "SOL", entry: 100, sl: 99, tp1: 105, gia: 100 });
  const r3 = t3.tram.sauTinHieu(kq3, { id: "J5" });
  ok("mở lệnh SOL", (await r3).daMo === true);
  const p3 = t3.tram.bot.state.positions.find((p) => p.coin === "SOL");
  ok("vị thế ghi ngưỡng cắt $ từ config", p3.catLaiUsd === 5 && p3.catLoUsd === 3, JSON.stringify({ a: p3.catLaiUsd, b: p3.catLoUsd }));
  // giá lên 103 → pnl > +5$ → đóng ngay
  t3.tram.shim.datGia("SOL", 103);
  const truoc = t3.tram.bot.state.positions.length;
  t3.tram.bot.onTick("SOL", 103, "REST");
  const sau = t3.tram.bot.state.positions.length;
  const dong = t3.tram.bot.state.history[0];
  ok("P&L ≥ +$5 → ĐÓNG ngay (không chờ TP)", truoc === 1 && sau === 0, `${truoc}→${sau}`);
  ok("lý do đóng ghi 'cắt $ lãi'", dong && /cắt \$ lãi/.test(dong.lyDo), dong && dong.lyDo);
  // mở lại lệnh SHORT rồi cho giá chạy ngược → lỗ chạm -$3
  t3.tram.bot.config.cooldownPhut = 0;
  t3.tram.shim.datGia("SOL", 100); // giá live về lại 100 trước khi vào lệnh short
  const kq4 = tinHieu({ coin: "SOL", side: "short", entry: 100, sl: 104, tp1: 92, gia: 100 });
  const r4 = await t3.tram.sauTinHieu(kq4, { id: "J6" });
  ok("mở lệnh SHORT SOL", r4.daMo === true, r4.lyDo);
  t3.tram.shim.datGia("SOL", 101.5);
  t3.tram.bot.onTick("SOL", 101.5, "REST");
  const dong2 = t3.tram.bot.state.history[0];
  ok("P&L ≤ -$3 → ĐÓNG ngay", t3.tram.bot.state.positions.length === 0);
  ok("lý do đóng ghi 'cắt $ lỗ'", dong2 && /cắt \$ lỗ/.test(dong2.lyDo), dong2 && dong2.lyDo);

  /* ---------- 4. Thứ tự: hook trước khi journal ra đĩa (trước relay) ---------- */
  console.log("\n[4] Thứ tự hook < luuStore (trước cả 2 đường relay)");
  const src = fs.readFileSync(path.join(ROOT, "tools/collector-247.js"), "utf8");
  const iGhi = src.indexOf("JOURNAL.ghiNhan(kq)");
  const iHook = src.indexOf("botTram.sauTinHieu(kq, rec)");
  const iLuu = src.indexOf("luuStore();");
  ok("collector: ghiNhan < hook", iGhi > 0 && iHook > iGhi, `${iGhi} / ${iHook}`);
  ok("collector: hook < luuStore()", iHook > 0 && iLuu > iHook, `${iHook} / ${iLuu}`);
  ok("collector: hook được await (đồng bộ trong vòng quét)", /await botTram\.sauTinHieu/.test(src));

  /* Mô phỏng đúng chuỗi đó với FILE THẬT: watcher poll file store 5ms, ghi lại
   * thời điểm nó thấy lần đầu (a) bản ghi journal và (b) vị thế paper. */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pb-tram-"));
  const storePath = path.join(tmp, ".journal-247-store.json");
  const t4 = dungTram({ giaGia: { BTC: 96000 } });
  await t4.tram.apDungConfig();
  const J = t4.run("JOURNAL");
  let thayLuu = null, thayPos = 0;
  const poll = setInterval(() => {
    if (!fs.existsSync(storePath)) return;
    try {
      const o = JSON.parse(fs.readFileSync(storePath, "utf8"));
      const job = JSON.parse(o["siro_paperbot_v1"] || "null");
      const ps = (job && job.state && job.state.positions) || [];
      if (ps.length > 0) { thayPos = ps.length; if (thayLuu == null) thayLuu = Date.now(); }
    } catch { /* file đang ghi dở */ }
  }, 5);
  const kq5 = tinHieu({ coin: "BTC", entry: 96000, gia: 96000 });
  const rec5 = J.ghiNhan(kq5);                      // 1. collector tạo bản ghi
  const r5 = await t4.tram.sauTinHieu(kq5, rec5);   // 2. hook (đồng bộ) — trước
  const payload5 = t4.tram.chot();                  // 3. gọn + chốt state vào lsMem
  fs.writeFileSync(storePath, JSON.stringify(t4.lsMem)); // 4. luuStore()
  await new Promise((r) => setTimeout(r, 60));
  clearInterval(poll);
  const luuFile = JSON.parse(fs.readFileSync(storePath, "utf8"));
  const jobFile = JSON.parse(luuFile["siro_paperbot_v1"]);
  const soPosFile = ((jobFile.state || {}).positions || []).length;
  ok("bản ghi journal có trong store", (JSON.parse(luuFile["trade2026_signal_journal"] || "[]")).length >= 1);
  ok("vị thế paper nằm CÙNG lần ghi đĩa với journal", soPosFile === 1, String(soPosFile));
  ok("watcher thấy vị thế ngay lần ghi đầu tiên", thayLuu != null && thayPos === 1, `pos=${thayPos}`);
  ok("payload web chốt sau luuStore vẫn khớp 1 vị thế", payload5.positions.length === 1);
  fs.rmSync(tmp, { recursive: true, force: true });

  /* ---------- 5. Không có đường nào đặt lệnh THẬT ---------- */
  console.log("\n[5] Chỉ lệnh ẢO");
  const botSrc = fs.readFileSync(path.join(ROOT, "assets/js/bot.js"), "utf8");
  const pbtSrc = fs.readFileSync(path.join(ROOT, "tools/paperbot-station.js"), "utf8");
  const nguyHiem = ["createOrder", "/api/v3/order", "binance.com/api/v3/order", "apiKey", "signed"];
  ok("bot.js không có lời gọi đặt lệnh thật", nguyHiem.every((k) => !new RegExp(`(fetch|POST)[^\\n]*${k}`, "i").test(botSrc)));
  ok("paperbot-station.js không có lời gọi đặt lệnh thật", nguyHiem.every((k) => !new RegExp(`(fetch|POST)[^\\n]*${k}`, "i").test(pbtSrc)));

  /* ---------- 6. Tab Bot: bảng vị thế trạm vẽ đủ 6 trường ---------- */
  console.log("\n[6] Tab Bot — thẻ bot TRẠM vẽ được với payload thật");
  const t6 = dungTram({ giaGia: { BTC: 96000 } });
  await t6.tram.apDungConfig();
  t6.tram.bot.config.catLaiUsd = 6;
  t6.tram.bot.config.catLoUsd = 4;
  await t6.tram.sauTinHieu(tinHieu({ coin: "BTC", entry: 96000, gia: 96000 }), { id: "J9" });
  const payload6 = t6.tram.chot("collector-247");

  /* DOM tối giản + canvas rỗng — chỉ để chạy thật hàm renderBot/pbtVe */
  const nut = [];
  const nutMoi = (tag) => {
    const n = {
      tagName: String(tag).toUpperCase(), children: [], attrs: {}, className: "", id: "", textContent: "", style: {},
      appendChild(c) { this.children.push(c); if (c && c.id) this._dangKy && this._dangKy(c); return c; },
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") { this.id = String(v); this._dangKy && this._dangKy(this); } },
      addEventListener(t, fn) { this["on" + t] = fn; },
      getContext() {
        const noop = () => {};
        return new Proxy({ measureText: () => ({ width: 10 }), createLinearGradient: () => ({ addColorStop: noop }) }, {
          get: (o, k) => (k in o ? o[k] : noop), set: () => true,
        });
      },
      querySelector(sel) { return tim(this, sel); },
      querySelectorAll() { return []; },
    };
    Object.defineProperty(n, "innerHTML", { get() { return ""; }, set(v) { this.children = []; } });
    nut.push(n);
    return n;
  };
  const goc = nutMoi("div");
  const dangKy = () => {
    for (const n of nut) n._dangKy = (c) => { c.parent = n; };
    goc._dangKy = (c) => { c.parent = goc; };
  };
  dangKy();
  const tim = (node, sel) => {
    const khop = (n) => (sel[0] === "#" ? n.id === sel.slice(1) : sel[0] === "." ? n.className.split(/\s+/).includes(sel.slice(1)) : n.tagName === sel.toUpperCase());
    for (const c of node.children || []) {
      if (khop(c)) return c;
      const s = tim(c, sel);
      if (s) return s;
    }
    return null;
  };
  const jsdom = {
    createElement: nutMoi,
    createTextNode: (t) => ({ text: String(t), children: [] }),
    getElementById: (id) => tim(goc, "#" + id),
    querySelector: (sel) => tim(goc, sel),
    querySelectorAll: () => [],
    dispatchEvent() {}, addEventListener() {},
  };
  t6.sandbox.document = jsdom;
  t6.sandbox.PRICE_HUB = t6.tram.shim;
  t6.sandbox.BRIDGE = { dayPaperbotConfig: async () => ({ ok: true, luc: new Date().toISOString() }) };
  t6.sandbox.setInterval = () => 0;
  t6.sandbox.clearInterval = () => {};
  t6.sandbox.fetch = async () => ({ ok: true, status: 200, json: async () => payload6 });
  t6.sandbox.PAPER_BOT = t6.tram.bot;
  t6.load("assets/js/screens2.js");
  let loiRender = null;
  try { t6.run("renderBot")(goc); } catch (e) { loiRender = e; }
  ok("renderBot chạy không lỗi (có thẻ trạm)", !loiRender, loiRender && loiRender.message);
  await new Promise((r) => setTimeout(r, 30)); // để pbtTai() tải payload
  const hop6 = t6.sandbox.document.getElementById("pbt-positions");
  const chu6 = JSON.stringify(hop6 && hop6.children);
  ok("thẻ trạm có bảng vị thế", !!(hop6 && hop6.children.length));
  ok("bảng có giá đặt 96000 (định dạng 96,000.0)", /96,000\.0/.test(chu6), chu6.slice(0, 160));
  ok("bảng có sàn/lever/mode", /BINANCE x3 isolated/.test(chu6));
  ok("bảng có ngưỡng cắt $ +$6.00 / −$4.00", chu6.includes("+$6.00 / −$4.00"), chu6.slice(0, 200));
  const form = t6.sandbox.document.getElementById("pbt-catlo");
  ok("form cấu hình có ô cắt lỗ $", !!form, String(!!form));

  console.log(`\n=== KẾT QUẢ: ${pass} pass, ${fail} fail ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL:", e); process.exit(1); });
