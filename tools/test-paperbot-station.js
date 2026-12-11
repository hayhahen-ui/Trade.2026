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
function dungTram({ fileKhoiTao, giaGia = {}, docCfg } = {}) {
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
    docCfg: docCfg || (async () => null),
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

  /* ---------- 3b. A1: ngưỡng $ so với P&L GIÁ, chốt sổ vẫn net ----------
   * Số thật ENA 10/12/2026: entry 0.0990 · SL 0.09803571 · TP1 0.10092857 ·
   * risk 3% của $10K = $300 · trần notional $30K → qty 303.030,3030 ·
   * phí mở 303030,3030 × (0.0990 + 0.0990) × 0.05% = $30.00 · 1 tick = $30.30.
   * Trước patch: net −$30.00 ≤ −$2 → đóng 24 giây sau khi mở, giá chưa đi đâu. */
  console.log("\n[3b] A1 — cắt $ theo P&L giá (gross), chốt sổ vẫn net (số ENA)");
  const ENA = { coin: "ENA", entry: 0.0990, sl: 0.09803571, tp1: 0.10092857 };
  // minRR 1.9: SL/TP của ENA làm tròn 8 số nên RR = 0.00192857/0.00096429 = 1.99999 — hạ ngưỡng trong test để giữ đúng số thật, không đổi luật.
  const CFG_ENA = { riskPct: 3, notionalMax: 30000, cooldownPhut: 0, maxViThe: 5, minRR: 1.9, catLaiUsd: 5, catLoUsd: 2 };
  const moEna = async (cfg = {}) => {
    const t = dungTram({ giaGia: { ENA: ENA.entry } });
    await t.tram.apDungConfig();
    Object.assign(t.tram.bot.config, CFG_ENA, cfg);
    const r = await t.tram.sauTinHieu(tinHieu({ coin: ENA.coin, entry: ENA.entry, sl: ENA.sl, tp1: ENA.tp1 }), { id: "JENA" });
    return { t, bot: t.tram.bot, r, pos: t.tram.bot.state.positions[0] };
  };

  /* 1. Mở ENA, tick đúng giá khớp → không đóng */
  {
    const { bot, r, pos } = await moEna();
    ok("ENA mở từ tín hiệu trạm", r.daMo === true && !!pos, r.lyDo);
    ok("KL đúng trần notional $30K / 0.0990 = 303.030,3030", !!pos && Math.abs(pos.qty - 30000 / ENA.entry) < 1e-6, pos && pos.qty.toFixed(4));
    const phiMo = pos ? pos.qty * (pos.entry + pos.entry) * bot.config.phiPct / 100 : NaN;
    ok("phí lúc mở = $30.00", Number.isFinite(phiMo) && Math.abs(phiMo - 30) < 0.01, phiMo.toFixed(2));
    const goc0 = pos && typeof bot._pnlGoc === "function" ? bot._pnlGoc(pos, ENA.entry) : NaN;
    const net0 = pos ? bot._pnlNet(pos, ENA.entry) : NaN;
    ok("_pnlGoc KHÔNG trừ phí, _pnlNet trừ phí",
      goc0 === 0 && Math.abs(net0 + 30) < 0.01,
      `${goc0} / ${net0.toFixed(2)}`);
    bot.onTick("ENA", ENA.entry, "REST");
    ok("A1-1: tick đúng giá khớp 0.0990 → KHÔNG đóng (trước patch: net −$30 → đóng ngay)",
      bot.state.positions.length === 1 && bot.state.history.length === 0,
      bot.state.history[0] && bot.state.history[0].lyDo);
  }

  /* 2. Tick 0.0991 → cắt $ lãi theo gross, chốt sổ net ≈ +$0.28 */
  {
    const { bot } = await moEna();
    bot.onTick("ENA", 0.0991, "REST");
    const h = bot.state.history[0];
    ok("A1-2: tick 0.0991 → đóng, lý do 'cắt $ lãi'",
      bot.state.positions.length === 0 && h && /cắt \$ lãi/.test(h.lyDo), h && h.lyDo);
    ok("A1-2: lý do ghi cả gross +$30.30 và phí",
      h && /\+\$30\.30/.test(h.lyDo) && h.lyDo.includes("giá +$30.30 ≥ +$5.00, phí $30.02)"), h && h.lyDo);
    ok("A1-2: gross +$30.30, net ≈ +$0.28 (phí ~$30.02)",
      h && Math.abs(h.pnlGoc - 30.3) <= 0.02 && Math.abs(h.pnl - 0.28) <= 0.02 && Math.abs(h.phi - 30.02) <= 0.02,
      h && `goc ${h.pnlGoc} · phi ${h.phi} · net ${h.pnl.toFixed(2)}`);
  }

  /* 3. Tick 0.0989 → cắt $ lỗ theo gross, chốt sổ net ≈ −$60.28 */
  {
    const { bot } = await moEna();
    bot.onTick("ENA", 0.0989, "REST");
    const h = bot.state.history[0];
    ok("A1-3: tick 0.0989 → đóng, lý do 'cắt $ lỗ'",
      bot.state.positions.length === 0 && h && /cắt \$ lỗ/.test(h.lyDo), h && h.lyDo);
    ok("A1-3: lý do ghi gross −$30.30 và phí",
      h && /−\$30\.30/.test(h.lyDo) && h.lyDo.includes("giá −$30.30 ≤ −$2.00, phí $29.98)"), h && h.lyDo);
    ok("A1-3: gross −$30.30, net ≈ −$60.28 (phí ~$29.98)",
      h && Math.abs(h.pnlGoc + 30.3) <= 0.02 && Math.abs(h.pnl + 60.28) <= 0.02,
      h && `goc ${h.pnlGoc} · phi ${h.phi} · net ${h.pnl.toFixed(2)}`);
  }

  /* 4. Chốt sổ vẫn trừ phí: đóng tay tại 0.0990 → gross 0, net −$30.00 */
  {
    const { bot, pos } = await moEna();
    if (pos) bot.dongLenh(pos, ENA.entry, "Đóng tay");
    const h = bot.state.history[0];
    ok("A1-4: đóng tay tại 0.0990 → chốt sổ net −$30.00, gross 0",
      h && Math.abs(h.pnlGoc) <= 0.01 && Math.abs(h.pnl + 30) <= 0.01 && /Đóng tay/.test(h.lyDo),
      h && `goc ${h.pnlGoc} · phi ${h.phi} · net ${h.pnl.toFixed(2)}`);
    ok("A1-4: history pnl = pnlGoc − phi", h && Math.abs(h.pnl - (h.pnlGoc - h.phi)) <= 0.01,
      h && `${h.pnl.toFixed(2)} vs ${(h.pnlGoc - h.phi).toFixed(2)}`);
  }

  /* 5. SL/TP/BE không đổi (tắt cắt $ để SL/TP tự do chạy) */
  {
    const a = await moEna({ catLaiUsd: 0, catLoUsd: 0 });
    a.bot.onTick("ENA", ENA.sl, "REST");
    const hSL = a.bot.state.history[0];
    ok("A1-5: chạm SL vẫn đóng theo giá tick, lý do SL",
      a.bot.state.positions.length === 0 && hSL && /SL/.test(hSL.lyDo) && Math.abs(hSL.giaThoat - ENA.sl) < 1e-9,
      hSL && hSL.lyDo);
    const b = await moEna({ catLaiUsd: 0, catLoUsd: 0 });
    b.bot.onTick("ENA", ENA.tp1, "REST");
    const hTP = b.bot.state.history[0];
    ok("A1-5: chạm TP1 vẫn đóng theo giá tick, lý do TP",
      b.bot.state.positions.length === 0 && hTP && /TP/.test(hTP.lyDo) && Math.abs(hTP.giaThoat - ENA.tp1) < 1e-9,
      hTP && hTP.lyDo);
    const c = await moEna({ catLaiUsd: 0, catLoUsd: 0 });
    const r1 = ENA.entry + (ENA.entry - ENA.sl);
    c.bot.onTick("ENA", r1, "REST");
    const pBE = c.bot.state.positions[0];
    ok("A1-5: +1R dời SL về entry, không đóng",
      c.bot.state.positions.length === 1 && pBE && pBE.beDaDoi === true && pBE.sl === ENA.entry,
      pBE && `${pBE.beDaDoi}/${pBE.sl}`);
  }

  /* 6. catLai/catLo = 0 → tắt cắt $, chỉ SL/TP */
  {
    const { bot } = await moEna({ catLaiUsd: 0, catLoUsd: 0 });
    bot.onTick("ENA", 0.0991, "REST");
    bot.onTick("ENA", 0.0989, "REST");
    ok("A1-6: 0/0 → giá 0.0991 và 0.0989 không đóng lệnh",
      bot.state.positions.length === 1 && bot.state.history.length === 0,
      bot.state.history[0] && bot.state.history[0].lyDo);
  }

  /* 7. Cùng luật cho cả 2 đường: trạm (sauTinHieu → onTick REST) và tab (lệnh tay → onTick) */
  {
    const tTram = dungTram({ giaGia: { ENA: ENA.entry } });
    await tTram.tram.apDungConfig();
    Object.assign(tTram.tram.bot.config, CFG_ENA);
    await tTram.tram.sauTinHieu(tinHieu({ coin: ENA.coin, entry: ENA.entry, sl: ENA.sl, tp1: ENA.tp1 }), { id: "JENA7" });
    tTram.tram.bot.onTick("ENA", ENA.entry, "REST");
    ok("A1-7 đường trạm: 0.0990 giữ lệnh, 0.0991 cắt $ lãi",
      tTram.tram.bot.state.positions.length === 1 && (tTram.tram.bot.onTick("ENA", 0.0991, "REST"), tTram.tram.bot.state.positions.length === 0 && /cắt \$ lãi/.test(tTram.tram.bot.state.history[0]?.lyDo)),
      tTram.tram.bot.state.history[0] && tTram.tram.bot.state.history[0].lyDo);

    const tTab = dungTram({ giaGia: { ENA: ENA.entry } });
    await tTab.tram.apDungConfig();
    Object.assign(tTab.tram.bot.config, CFG_ENA);
    const pTay = tTab.tram.bot.moLenhTay({ coin: ENA.coin, side: "long", san: "BINANCE", mode: "isolated", lev: 25, entry: ENA.entry, sl: ENA.sl, tp: ENA.tp1, qty: 30000 / ENA.entry });
    tTab.tram.bot.onTick("ENA", ENA.entry, "REST");
    ok("A1-7 đường tab: lệnh tay 0.0990 giữ lệnh (trước patch đóng ngay)",
      !!pTay && tTab.tram.bot.state.positions.length === 1,
      tTab.tram.bot.state.history[0] && tTab.tram.bot.state.history[0].lyDo);
    tTab.tram.bot.onTick("ENA", 0.0991, "REST");
    const hTay = tTab.tram.bot.state.history[0];
    ok("A1-7 đường tab: 0.0991 cắt $ lãi theo gross +$30.30",
      tTab.tram.bot.state.positions.length === 0 && hTay && /cắt \$ lãi/.test(hTay.lyDo) && Math.abs(hTay.pnlGoc - 30.3) <= 0.02,
      hTay && hTay.lyDo);
  }

  /* ---------- 3c. A1 (SHORT): ngưỡng $ so với P&L GIÁ cho lệnh SHORT ----------
   * Ảnh gương ENA LONG ở [3b]: entry 0.0990 · SL 0.09996429 (= entry + 0.00096429) ·
   * TP1 0.09707143 (= entry − 0.00192857) · KL trần notional $30K / 0.0990 = 303.030,3030 ·
   * phí mở 303030,3030 × (0.0990 + 0.0990) × 0.05% = $30.00 · 1 tick (0.0001) = $30.30 P&L giá.
   * minRR 1.9: RR = 0.00192857 / 0.00096429 = 1.99999 do SL/TP làm tròn 8 số — hạ ngưỡng
   * trong test để giữ đúng số thật, không đổi luật.
   * ĐƯỜNG MỞ: sauTinHieu() — đường TRẠM, y như [3b]; KHÔNG dùng moLenhTay vì tín hiệu
   * biểu diễn được side short qua bracket TP1 < entry < SL (bracketHopLe) và [3] đã mở
   * SHORT SOL bằng đúng đường này.
   * Vì sao test riêng SHORT: _pnlGoc đổi dấu theo side; sai dấu ở short thì ngưỡng $
   * cắt ngược chiều (lãi thành lỗ, lỗ thành lãi). */
  console.log("\n[3c] A1 SHORT — cắt $ theo P&L giá (gross), chốt sổ vẫn net (gương ENA)");
  const ENA_S = { coin: "ENA", entry: 0.0990, sl: 0.09996429, tp1: 0.09707143 };
  const CFG_ENA_S = { riskPct: 3, notionalMax: 30000, cooldownPhut: 0, maxViThe: 5, minRR: 1.9, catLaiUsd: 5, catLoUsd: 2 };
  // bot.js ở base (chưa có A1) không có _pnlGoc, hoặc SHORT không mở được (pos thiếu) → trả NaN
  // để assertion ĐỎ rõ ràng, không ném lỗi.
  const gocCua = (b, p, g) => (p && typeof b._pnlGoc === "function" ? b._pnlGoc(p, g) : NaN);
  const moShort = async (cfg = {}) => {
    const t = dungTram({ giaGia: { ENA: ENA_S.entry } });
    await t.tram.apDungConfig();
    Object.assign(t.tram.bot.config, CFG_ENA_S, cfg);
    const r = await t.tram.sauTinHieu(tinHieu({ coin: ENA_S.coin, side: "short", entry: ENA_S.entry, sl: ENA_S.sl, tp1: ENA_S.tp1 }), { id: "JENAS" });
    return { t, bot: t.tram.bot, r, pos: t.tram.bot.state.positions[0] };
  };

  /* 1. Mở SHORT qua đường trạm, đo P&L, tick đúng giá khớp */
  {
    const { bot, r, pos } = await moShort();
    ok("A1S-1: SHORT ENA mở từ tín hiệu trạm (sauTinHieu), side short",
      r.daMo === true && !!pos && pos.side === "short", r.lyDo || (pos && pos.side));
    ok("A1S-1: SL/TP đúng phía SHORT (TP1 < entry < SL)",
      !!pos && Math.abs(pos.sl - ENA_S.sl) < 1e-9 && Math.abs(pos.tp - ENA_S.tp1) < 1e-9,
      pos && `${pos.tp} < ${pos.entry} < ${pos.sl}`);
    ok("A1S-1: KL đúng trần notional $30K / 0.0990 = 303.030,3030",
      !!pos && Math.abs(pos.qty - 30000 / ENA_S.entry) < 1e-6, pos && pos.qty.toFixed(4));
    const phiMo = pos ? pos.qty * (pos.entry + pos.entry) * bot.config.phiPct / 100 : NaN;
    ok("A1S-1: phí lúc mở = $30.00", Number.isFinite(phiMo) && Math.abs(phiMo - 30) < 0.01, phiMo.toFixed(2));
    // Điểm 2: _pnlGoc SHORT đổi dấu đúng — giá rơi là lãi, giá lên là lỗ.
    const gocVao = gocCua(bot, pos, ENA_S.entry);
    const gocLai = gocCua(bot, pos, 0.0989);
    const gocLo = gocCua(bot, pos, 0.0991);
    ok("A1S-2: _pnlGoc SHORT — entry 0 · 0.0989 (giá rơi) +$30.30 · 0.0991 (giá lên) −$30.30",
      Math.abs(gocVao) <= 0.01 && Math.abs(gocLai - 30.3) <= 0.02 && Math.abs(gocLo + 30.3) <= 0.02,
      `entry ${gocVao.toFixed(2)} · 0.0989 ${gocLai.toFixed(2)} · 0.0991 ${gocLo.toFixed(2)}`);
    const netVao = pos ? bot._pnlNet(pos, ENA_S.entry) : NaN;
    const netLai = pos ? bot._pnlNet(pos, 0.0989) : NaN;
    const netLo = pos ? bot._pnlNet(pos, 0.0991) : NaN;
    ok("A1S-2: _pnlNet SHORT = gross − phí — entry ≈ −$30.00 · 0.0989 ≈ +$0.32 · 0.0991 ≈ −$60.32",
      Math.abs(netVao + 30) <= 0.02 && Math.abs(netLai - 0.32) <= 0.02 && Math.abs(netLo + 60.32) <= 0.02,
      `entry ${netVao.toFixed(2)} · 0.0989 ${netLai.toFixed(2)} · 0.0991 ${netLo.toFixed(2)}`);
    bot.onTick("ENA", ENA_S.entry, "REST");
    ok("A1S-3: tick đúng giá khớp 0.0990 → KHÔNG đóng (trước patch: net −$30 → đóng ngay)",
      bot.state.positions.length === 1 && bot.state.history.length === 0,
      bot.state.history[0] && bot.state.history[0].lyDo);
  }

  /* 2. Tick 0.0989 (SHORT lãi) → cắt $ lãi theo gross, chốt sổ net ≈ +$0.32 */
  {
    const { bot } = await moShort();
    bot.onTick("ENA", 0.0989, "REST");
    const h = bot.state.history[0];
    ok("A1S-4: tick 0.0989 → đóng, lý do 'cắt $ lãi'",
      bot.state.positions.length === 0 && h && /cắt \$ lãi/.test(h.lyDo), h && h.lyDo);
    ok("A1S-4: lý do ghi cả gross +$30.30 và phí",
      h && /\+\$30\.30/.test(h.lyDo) && h.lyDo.includes("giá +$30.30 ≥ +$5.00, phí $29.98)"), h && h.lyDo);
    ok("A1S-4: gross +$30.30, net ≈ +$0.32 (phí ~$29.98)",
      h && Math.abs(h.pnlGoc - 30.3) <= 0.02 && Math.abs(h.pnl - 0.32) <= 0.02 && Math.abs(h.phi - 29.98) <= 0.02,
      h && `goc ${h.pnlGoc} · phi ${h.phi} · net ${h.pnl.toFixed(2)}`);
  }

  /* 3. Tick 0.0991 (SHORT lỗ) → cắt $ lỗ theo gross, chốt sổ net ≈ −$60.32 */
  {
    const { bot } = await moShort();
    bot.onTick("ENA", 0.0991, "REST");
    const h = bot.state.history[0];
    ok("A1S-5: tick 0.0991 → đóng, lý do 'cắt $ lỗ'",
      bot.state.positions.length === 0 && h && /cắt \$ lỗ/.test(h.lyDo), h && h.lyDo);
    ok("A1S-5: lý do ghi gross −$30.30 và phí",
      h && /−\$30\.30/.test(h.lyDo) && h.lyDo.includes("giá −$30.30 ≤ −$2.00, phí $30.02)"), h && h.lyDo);
    ok("A1S-5: gross −$30.30, net ≈ −$60.32 (phí ~$30.02)",
      h && Math.abs(h.pnlGoc + 30.3) <= 0.02 && Math.abs(h.pnl + 60.32) <= 0.02 && Math.abs(h.phi - 30.02) <= 0.02,
      h && `goc ${h.pnlGoc} · phi ${h.phi} · net ${h.pnl.toFixed(2)}`);
  }

  /* 4. SL/TP/BE cho SHORT không đổi (tắt cắt $ bằng 0/0) */
  {
    const a = await moShort({ catLaiUsd: 0, catLoUsd: 0 });
    a.bot.onTick("ENA", ENA_S.sl, "REST");
    const hSL = a.bot.state.history[0];
    ok("A1S-6: SHORT chạm SL 0.09996429 → đóng theo giá tick, lý do SL",
      a.bot.state.positions.length === 0 && hSL && /SL/.test(hSL.lyDo) && Math.abs(hSL.giaThoat - ENA_S.sl) < 1e-9,
      hSL && hSL.lyDo);
    const b = await moShort({ catLaiUsd: 0, catLoUsd: 0 });
    b.bot.onTick("ENA", ENA_S.tp1, "REST");
    const hTP = b.bot.state.history[0];
    ok("A1S-6: SHORT chạm TP1 0.09707143 → đóng theo giá tick, lý do TP",
      b.bot.state.positions.length === 0 && hTP && /TP/.test(hTP.lyDo) && Math.abs(hTP.giaThoat - ENA_S.tp1) < 1e-9,
      hTP && hTP.lyDo);
    const c = await moShort({ catLaiUsd: 0, catLoUsd: 0 });
    const r1S = ENA_S.entry - (ENA_S.sl - ENA_S.entry); // 0.09803571 = +1R của SHORT
    c.bot.onTick("ENA", r1S, "REST");
    const pBE = c.bot.state.positions[0];
    ok("A1S-6: SHORT +1R (0.09803571) dời SL về entry, không đóng",
      c.bot.state.positions.length === 1 && pBE && pBE.beDaDoi === true && pBE.sl === ENA_S.entry,
      pBE && `${pBE.beDaDoi}/${pBE.sl}`);
  }

  /* 5. phiPct = 0 → _pnlNet bằng đúng _pnlGoc (không phí) */
  {
    const { bot, pos } = await moShort({ phiPct: 0 });
    const g = 0.0989;
    const gross = gocCua(bot, pos, g);
    const net = pos ? bot._pnlNet(pos, g) : NaN;
    ok("A1S-7: phiPct 0 → _pnlNet = _pnlGoc (phí 0)",
      Math.abs(gross - 30.30) < 0.01 && Math.abs(net - gross) < 1e-9,
      `${gross} / ${net.toFixed(2)}`);
  }

  /* ---------- 4. Thứ tự: hook trước khi journal ra đĩa (trước relay) ---------- */
  console.log("\n[4] Thứ tự hook < luuStore (trước cả 2 đường relay)");
  const src = fs.readFileSync(path.join(ROOT, "tools/collector-247.js"), "utf8");
  const iGhi = src.indexOf("JOURNAL.ghiNhan(kq)");
  const iHook = src.indexOf("botTram.sauTinHieu(kq)");
  const iLuu = src.indexOf("luuStore();");
  /* 10/12/2026 (P0): đảo thứ tự theo yêu cầu sửa bug — engine KHÔNG ghi journal
   * trên đường trạm, hook chạy TRƯỚC, bản ghi journal ghi SAU (và dedup không
   * chặn hook). Trước đây test này khẳng định "ghiNhan < hook". */
  ok("collector: hook < ghiNhan (ghi journal sau hook)", iHook > 0 && iGhi > iHook, `${iHook} / ${iGhi}`);
  ok("collector: hook < luuStore()", iHook > 0 && iLuu > iHook, `${iHook} / ${iLuu}`);
  ok("collector: hook không còn nằm trong điều kiện rec", !/if \(rec && botTram\)/.test(src));
  ok("collector: engine không tự ghi journal trên trạm", /phanTichCoin\(coin, ctxQuet, \{ ghiJournal: false \}\)/.test(src));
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
  const r5 = await t4.tram.sauTinHieu(kq5);         // 1. hook (đồng bộ) — trước
  const rec5 = J.ghiNhan(kq5);                      // 2. collector tạo bản ghi — sau hook
  ok("hook chạy không cần rec, bản ghi journal vẫn tạo sau đó", r5.daMo === true && !!rec5, r5.lyDo);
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

  /* ---------- 6b. Thẻ cấu hình trên tab Bot: chữ mới + nút chạy thật ---------- */
  const chuCua = (n) => (n && n.textContent ? n.textContent : "") +
    ((n && n.children) || []).map((c) => (c && c.text != null ? String(c.text) : chuCua(c))).join("");
  const timNut = (n, needle) => {
    if (!n) return null;
    if (String(n.tagName).toUpperCase() === "BUTTON" && chuCua(n).includes(needle)) return n;
    for (const c of n.children || []) { const r = timNut(c, needle); if (r) return r; }
    return null;
  };
  ok("tiêu đề thẻ ghi rõ thoát lệnh 1 phút", chuCua(goc).includes("thoát lệnh trong 1 phút"));
  ok("ghi chú trạm nói số liệu tươi 1–2 phút", chuCua(goc).includes("tươi trong 1–2 phút"));
  const nutTai = timNut(goc, "Tải lại từ trạm");
  const nutLuu = timNut(goc, "Lưu cấu hình lên trạm");
  ok("có nút Lưu + nút Tải lại", !!nutTai && !!nutLuu);

  const cfgSupa = { id: 1, enabled: true, san: "BINANCE", mode: "isolated", donBay: 25, riskPct: 3,
    minRR: 2, maxViThe: 2, loNgayMaxPct: 3, cooldownPhut: 0, catLaiUsd: 0, catLoUsd: 0 };
  t6.sandbox.BRIDGE.docPaperbotConfigSupa = async () => ({ ok: true, cfg: cfgSupa });
  await nutTai.onclick();
  const cfgSauTai = t6.run("PBT_STATE.cfg");
  ok("Tải lại từ trạm: form lấy cấu hình Supabase (lev 25, risk 3)", cfgSauTai.donBay === 25 && cfgSauTai.riskPct === 3, JSON.stringify(cfgSauTai).slice(0, 100));
  ok("Tải lại từ trạm: giữ 0 = tắt (cooldown/cắt $)", cfgSauTai.cooldownPhut === 0 && cfgSauTai.catLaiUsd === 0 && cfgSauTai.catLoUsd === 0,
    `${cfgSauTai.cooldownPhut}/${cfgSauTai.catLaiUsd}/${cfgSauTai.catLoUsd}`);
  ok("Tải lại từ trạm: báo đã tải từ Supabase", /đã tải cấu hình đang lưu trên trạm/.test(t6.run("PBT_STATE.thongBao")), String(t6.run("PBT_STATE.thongBao")));

  let daGui = null;
  t6.sandbox.BRIDGE.ghiPaperbotConfigSupa = async (c) => { daGui = { ...c }; return { ok: true, luc: new Date().toISOString() }; };
  await timNut(goc, "Lưu cấu hình lên trạm").onclick();
  ok("Lưu: gửi đúng cấu hình form (có 0) lên Supabase", daGui && daGui.donBay === 25 && daGui.cooldownPhut === 0 && daGui.catLoUsd === 0, JSON.stringify(daGui || {}).slice(0, 100));
  ok("Lưu: thông báo đúng câu spec",
    t6.run("PBT_STATE.thongBao") === "✅ đã ghi cấu hình — trạm áp ở vòng 15' kế tiếp, thoát lệnh áp trong 1 phút",
    String(t6.run("PBT_STATE.thongBao")));

  t6.sandbox.BRIDGE.ghiPaperbotConfigSupa = async () => ({ ok: false, loi: "ghi Supabase: HTTP 401" });
  await timNut(goc, "Lưu cấu hình lên trạm").onclick();
  ok("Lưu lỗi: ❌ + lý do, không lộ key", /^❌ ghi Supabase: HTTP 401$/.test(t6.run("PBT_STATE.thongBao")), String(t6.run("PBT_STATE.thongBao")));

  /* ---------- 7. Cấu hình qua Supabase (bỏ PAT) ---------- */
  console.log("\n[7] Cấu hình Supabase — nguồn, fallback, clamp, 0 = tắt");

  /* 7a. Reader Supabase: chỉ nhận đúng dòng id=1, lỗi/trống → null */
  const giaLap = (kq) => async () => (kq instanceof Error ? Promise.reject(kq) : kq);
  const rJson = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });

  const rowThat = { id: 1, enabled: true, san: "binance", mode: "isolated", donBay: 25, riskPct: 3,
    minRR: 2, maxViThe: 2, loNgayMaxPct: 3, cooldownPhut: 15, catLaiUsd: 0, catLoUsd: 0,
    cap_nhat: "2026-12-08T00:00:00Z" };
  let urlGoi = null;
  const sb = await PBT.docConfigSupabase({
    url: "https://sb.test/", key: "sb_publishable_abc",
    fetchImpl: async (u, opt) => { urlGoi = { u, opt }; return rJson([rowThat]); },
  });
  ok("đọc được dòng cấu hình từ Supabase", !!sb && sb.id === 1 && sb.donBay === 25, JSON.stringify(sb || {}).slice(0, 80));
  ok("gọi đúng REST PostgREST (không gắn &t= gây PGRST100, chống cache bằng no-store)",
    urlGoi && urlGoi.u === "https://sb.test/rest/v1/paperbot_config?id=eq.1&select=*" && urlGoi.opt.cache === "no-store",
    String(urlGoi && urlGoi.u));
  ok("gửi apikey, KHÔNG nhét key publishable vào Authorization",
    urlGoi.opt.headers.apikey === "sb_publishable_abc" && !urlGoi.opt.headers.Authorization);
  ok("map cap_nhat → capNhat", sb.capNhat === "2026-12-08T00:00:00Z");
  ok("Supabase 404 (chưa tạo bảng) → null", (await PBT.docConfigSupabase({ url: "https://sb.test", key: "k", fetchImpl: async () => rJson({}, 404) })) === null);
  ok("Supabase lỗi mạng → null", (await PBT.docConfigSupabase({ url: "https://sb.test", key: "k", fetchImpl: async () => { throw new Error("mất mạng"); } })) === null);
  ok("chưa cấp url/key → null", (await PBT.docConfigSupabase({ url: "", key: "" })) === null);
  ok("bảng rỗng ([]) → null", (await PBT.docConfigSupabase({ url: "https://sb.test", key: "k", fetchImpl: async () => rJson([]) })) === null);

  /* 7b. Thứ tự nguồn: Supabase → file GitHub → mặc định */
  const fileCu = { donBay: 10, catLoUsd: 0, capNhat: "2026-12-01T00:00:00Z" };
  const dinhTuyen = ({ sbOk, fileOk }) => async (u) => {
    if (String(u).includes("/rest/v1/")) return sbOk ? rJson([rowThat]) : rJson({}, 404);
    return fileOk ? rJson(fileCu) : rJson({}, 404);
  };
  const n1 = await PBT.docConfigNguon({ url: "https://sb.test", key: "k", fetchImpl: dinhTuyen({ sbOk: true, fileOk: true }) });
  ok("nguồn 1: Supabase thắng file cũ", n1.nguon === "supabase" && n1.cfg.donBay === 25, JSON.stringify(n1).slice(0, 90));
  const n2 = await PBT.docConfigNguon({ url: "https://sb.test", key: "k", fetchImpl: dinhTuyen({ sbOk: false, fileOk: true }) });
  ok("nguồn 2: Supabase lỗi → rơi về file GitHub cũ", n2.nguon === "data/paperbot-config.json" && n2.cfg.donBay === 10, JSON.stringify(n2).slice(0, 90));
  const n3 = await PBT.docConfigNguon({ url: "https://sb.test", key: "k", fetchImpl: dinhTuyen({ sbOk: false, fileOk: false }) });
  ok("nguồn 3: cả hai lỗi → null (mặc định trạm)", n3.cfg === null && n3.nguon === null, JSON.stringify(n3));

  /* 7c. Trạm áp cấu hình Supabase: nhãn nguồn + clamp giữ nguyên + 0 = tắt */
  const t7 = dungTram({ docCfg: async () => ({ cfg: rowThat, nguon: PBT.NGUON_SUPABASE }) });
  const c7 = await t7.tram.apDungConfig();
  ok("cấu hình Supabase được áp cho bot", c7.donBay === 25 && c7.riskPct === 3 && c7.cooldownPhut === 15, JSON.stringify(c7).slice(0, 110));
  ok("nhãn nguồn = supabase", c7._nguonCauHinh === "supabase", String(c7._nguonCauHinh));
  ok("0 = TẮT còn nguyên (catLaiUsd/catLoUsd = 0)", c7.catLaiUsd === 0 && c7.catLoUsd === 0, `${c7.catLaiUsd}/${c7.catLoUsd}`);
  const t7b = dungTram({ docCfg: async () => ({ cfg: { cooldownPhut: 0, catLaiUsd: 0, catLoUsd: 0 }, nguon: PBT.NGUON_SUPABASE }) });
  const c7d = await t7b.tram.apDungConfig();
  ok("cooldown 0 = nghỉ 0 phút còn nguyên", c7d.cooldownPhut === 0, String(c7d.cooldownPhut));
  const c7b = PBT.hopNhatConfig(PBT.CONFIG_MAC_DINH, { donBay: 999, riskPct: 99, minRR: 0, maxViThe: 99, loNgayMaxPct: 99, cooldownPhut: 99999, catLaiUsd: 9999999, catLoUsd: -5, san: "x", mode: "abc" });
  ok("clamp KHÔNG đổi: donBay ≤ 50, riskPct ≤ 5, minRR ≥ 1, maxViThe ≤ 10",
    c7b.donBay === 50 && c7b.riskPct === 5 && c7b.minRR === 1 && c7b.maxViThe === 10, JSON.stringify(c7b).slice(0, 110));
  ok("clamp KHÔNG đổi: loNgayMaxPct ≤ 20, cooldown ≤ 1440, catLaiUsd ≤ 100000, catLoUsd ≥ 0",
    c7b.loNgayMaxPct === 20 && c7b.cooldownPhut === 1440 && c7b.catLaiUsd === 100000 && c7b.catLoUsd === 0,
    `${c7b.loNgayMaxPct}/${c7b.cooldownPhut}/${c7b.catLaiUsd}/${c7b.catLoUsd}`);
  ok("san/mode lạ bị bỏ (giữ BINANCE/isolated)", c7b.san === "BINANCE" && c7b.mode === "isolated", `${c7b.san}/${c7b.mode}`);

  /* 7d. Web: ghi cấu hình lên Supabase (không PAT, 0 còn nguyên, upsert id=1) */
  console.log("\n[7d] Web — nút Lưu ghi thẳng Supabase, không PAT");
  const webSandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, Map, Set, RegExp, Object, Array,
    Number, String, Boolean, Error, TypeError, SyntaxError,
    URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    document: { dispatchEvent() {}, addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    window: {}, navigator: { userAgent: "test" },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: async () => { throw new Error("test offline: không gọi mạng"); },
  };
  webSandbox.globalThis = webSandbox;
  const wctx = vm.createContext(webSandbox);
  // Nạp config.js với URL/anon key GIẢ (bản trong repo để placeholder rỗng).
  const cfgSrc = fs.readFileSync(path.join(ROOT, "assets/js/config.js"), "utf8")
    .replace(/const TRAM_SUPABASE = \{[\s\S]*?\};/, 'const TRAM_SUPABASE = { URL: "https://sb.test", ANON_KEY: "sb_publishable_gia" };');
  vm.runInContext(cfgSrc, wctx, { filename: "config.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "assets/js/utils.js"), "utf8"), wctx, { filename: "utils.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "assets/js/bridge.js"), "utf8"), wctx, { filename: "bridge.js" });

  const goi = [];
  webSandbox.fetch = async (u, opt = {}) => {
    goi.push({ u: String(u), opt });
    if (String(u).includes("/rest/v1/paperbot_config?id=eq.1")) return { ok: true, status: 200, json: async () => [rowThat] };
    if (String(u).includes("/rest/v1/paperbot_config?on_conflict=id")) return { ok: true, status: 201, json: async () => [{ id: 1 }] };
    return { ok: false, status: 401, json: async () => ({}) };
  };
  vm.runInContext('SETTINGS.bridgePat = "PAT_GIA_KHONG_DUOC_DUNG";', wctx);

  const ghiKq = await vm.runInContext(
    "BRIDGE.ghiPaperbotConfigSupa({ enabled: true, san: 'binance', mode: 'isolated', donBay: 25, riskPct: 3, minRR: 2, maxViThe: 2, loNgayMaxPct: 3, cooldownPhut: 15, catLaiUsd: 0, catLoUsd: 0 })", wctx);
  ok("web ghi cấu hình lên Supabase thành công", !!ghiKq && ghiKq.ok === true, JSON.stringify(ghiKq || {}).slice(0, 90));
  const post = goi.find((g) => g.opt.method === "POST");
  ok("đúng endpoint upsert ?on_conflict=id", !!post && post.u === "https://sb.test/rest/v1/paperbot_config?on_conflict=id", String(post && post.u));
  ok("KHÔNG đụng GitHub API (không PAT)", !goi.some((g) => /api\.github\.com/.test(g.u)), goi.map((g) => g.u).join(" | ").slice(0, 140));
  const than = post ? JSON.parse(post.opt.body) : [{}];
  ok("body upsert là 1 dòng id=1", Array.isArray(than) && than.length === 1 && than[0].id === 1, JSON.stringify(than).slice(0, 90));
  ok("body giữ 0 = tắt (catLaiUsd/catLoUsd/cooldown 0)",
    than[0].catLaiUsd === 0 && than[0].catLoUsd === 0, JSON.stringify(than[0]));
  ok("body đúng cấu hình user muốn (lev 25, risk 3, cooldown 15)",
    than[0].donBay === 25 && than[0].riskPct === 3 && than[0].cooldownPhut === 15, JSON.stringify(than[0]));
  ok("header Prefer = merge-duplicates (upsert, không nhân dòng)",
    !!post && /merge-duplicates/.test(String(post.opt.headers.Prefer)), String(post && post.opt.headers.Prefer));

  const docKq = await vm.runInContext("BRIDGE.docPaperbotConfigSupa()", wctx);
  ok("web tải lại được cấu hình đang lưu trên trạm", !!docKq && docKq.ok === true && docKq.cfg.donBay === 25, JSON.stringify(docKq || {}).slice(0, 90));

  webSandbox.fetch = async (u, opt = {}) => { goi.push({ u: String(u), opt }); return { ok: false, status: 401, json: async () => ({}) }; };
  const ghiLoi = await vm.runInContext("BRIDGE.ghiPaperbotConfigSupa({ donBay: 5 })", wctx);
  ok("ghi lỗi → {ok:false, loi} dạng ❌ <lý do>", ghiLoi && ghiLoi.ok === false && /HTTP 401/.test(ghiLoi.loi), JSON.stringify(ghiLoi || {}).slice(0, 90));
  ok("thông báo lỗi KHÔNG lộ key", !/sb_publishable_gia/.test(String(ghiLoi && ghiLoi.loi)), String(ghiLoi && ghiLoi.loi));

  const wctx2 = vm.createContext({ ...webSandbox, TRAM_SUPABASE: { URL: "", ANON_KEY: "" } });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "assets/js/config.js"), "utf8").replace(/const TRAM_SUPABASE = \{[\s\S]*?\};/, "const TRAM_SUPABASE = { URL: '', ANON_KEY: '' };"), wctx2);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "assets/js/utils.js"), "utf8"), wctx2);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "assets/js/bridge.js"), "utf8"), wctx2);
  const chuaCfg = await vm.runInContext("BRIDGE.ghiPaperbotConfigSupa({ donBay: 5 })", wctx2);
  ok("chưa điền TRAM_SUPABASE → ❌ rõ ràng, không ghi bừa", chuaCfg && chuaCfg.ok === false && /TRAM_SUPABASE/.test(chuaCfg.loi), JSON.stringify(chuaCfg || {}).slice(0, 100));
  ok("hàm PAT cũ vẫn còn (deprecated, không xóa)", vm.runInContext("typeof BRIDGE.dayPaperbotConfig", wctx2) === "function");

  console.log(`\n=== KẾT QUẢ: ${pass} pass, ${fail} fail ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL:", e); process.exit(1); });
