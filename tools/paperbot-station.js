/* ============================================================
 * Trade.2026 — Bot TRẠM (paper) chạy TRONG tiến trình collector (v2.18.0)
 * ------------------------------------------------------------
 * Vì sao ở đây: bot paper cũ (assets/js/bot.js) chỉ chạy khi tab mở. Trên trạm
 * không có tab. Và có 2 đường relay Telegram đọc CÙNG một tín hiệu:
 *   (1) Actions station-sender.yml đọc bảng Supabase `signals` mỗi 5 phút;
 *   (2) watcher trên máy mirror poll journal mỗi 2 giây.
 * Hook chạy sau khi ghi journal sẽ đua với cả 2. Điểm duy nhất CHẮC CHẮN đứng
 * trước cả 2 là hook in-process: collector tạo bản ghi journal → gọi hook này
 * (đồng bộ, await) → rồi mới luuStore()/đẩy Supabase. Vì vậy hook được gọi
 * ngay sau JOURNAL.ghiNhan() và TRƯỚC luuStore() trong tools/collector-247.js.
 *
 * KHÔNG viết lại luật: mọi cổng kỷ luật / bracket / BE / phí là của PaperBot
 * trong assets/js/bot.js — module này chỉ (a) nạp bot.js vào sandbox collector,
 * (b) cấp giá live, (c) gọi nhanTinHieuTram(), (d) gọn + xuất trạng thái.
 * Lệnh luôn là lệnh ẢO (paper). Không chạm relay, không đổi SIGNAL_KEY.
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const PAYLOAD_PATH = path.join(DATA_DIR, "paper-bot.json");
const BOT_FILE = "assets/js/bot.js";
/* Trùng key localStorage của bot.js. Trên trạm, localStorage là lsMem của
 * collector → trạng thái bot nằm chung file store journal, ghi ra đĩa cùng lúc
 * với bản ghi journal (cùng một luuStore). */
const BOT_KEY = "siro_paperbot_v1";
const CONFIG_URL = "https://raw.githubusercontent.com/hayhahen-ui/Trade.2026/data/data/paperbot-config.json";
const GIA_BASE = "https://data-api.binance.vision";
const GIOI_HAN = { history: 60, logs: 40, equityCurve: 90, logsGui: 15 };

/* Mặc định của bot TRẠM (khác bot tab: chạy 24/7 nên enabled = true). */
const CONFIG_MAC_DINH = {
  enabled: true,
  san: "BINANCE",
  mode: "isolated",
  donBay: 3,
  riskPct: 1,
  minRR: 2,
  maxViThe: 2,
  loNgayMaxPct: 3,
  cooldownPhut: 120,
  catLaiUsd: 5, // mặc định trạm: chốt lời khi P&L ≥ +$5 (0 = TẮT, để SL/TP đóng như cũ)
  catLoUsd: 2,  // mặc định trạm: cắt lỗ khi P&L ≤ −$2 (0 = TẮT)
};

function soTrong(v, mac, min, max) {
  const n = +v;
  if (!Number.isFinite(n)) return mac;
  return Math.min(max, Math.max(min, n));
}

/* Cấu hình từ web (data/paperbot-config.json) đè lên cấu hình đang lưu.
 * Mọi trường đều bị kẹp biên — file trên nhánh data là dữ liệu ngoài, không tin. */
function hopNhatConfig(goc, moi) {
  const c = { ...CONFIG_MAC_DINH, ...(goc && typeof goc === "object" ? goc : {}) };
  const m = moi && typeof moi === "object" ? moi : {};
  const out = { ...c };
  if (typeof m.enabled === "boolean") out.enabled = m.enabled;
  if (typeof m.san === "string" && /^[A-Za-z0-9_-]{2,20}$/.test(m.san)) out.san = m.san.toUpperCase();
  if (m.mode === "cross" || m.mode === "isolated") out.mode = m.mode;
  out.donBay = soTrong(m.donBay, c.donBay, 1, 50);
  out.riskPct = soTrong(m.riskPct, c.riskPct, 0.1, 5);
  out.minRR = soTrong(m.minRR, c.minRR, 1, 5);
  out.maxViThe = Math.round(soTrong(m.maxViThe, c.maxViThe, 1, 10));
  out.loNgayMaxPct = soTrong(m.loNgayMaxPct, c.loNgayMaxPct, 1, 20);
  out.cooldownPhut = Math.round(soTrong(m.cooldownPhut, c.cooldownPhut, 0, 1440));
  out.catLaiUsd = soTrong(m.catLaiUsd, c.catLaiUsd, 0, 100000);
  out.catLoUsd = soTrong(m.catLoUsd, c.catLoUsd, 0, 100000);
  out.notionalMax = soTrong(m.notionalMax, c.notionalMax, 0, 1e9);
  return out;
}

/* JSON ticker của Binance ({symbol,price}[]) → { BTC: 96000, ... }.
 * Chỉ nhận coin có trong danh sách hỏi — không tin symbol lạ trong response. */
function giaTuTicker(json, coins) {
  const can = new Set((coins || []).map((c) => String(c).toUpperCase()));
  const ra = {};
  const rows = Array.isArray(json) ? json : (json && typeof json === "object" ? [json] : []);
  for (const r of rows) {
    const sym = String(r?.symbol || "").toUpperCase();
    if (!sym.endsWith("USDT")) continue;
    const coin = sym.slice(0, -4);
    if (!can.has(coin)) continue;
    const g = +r.price;
    if (g > 0) ra[coin] = g;
  }
  return ra;
}

/* Lịch sử/log dài dần qua mỗi lệnh → cắt bớt trước khi ghi store (trần 1MB
 * của cả kho journal dùng chung với tín hiệu). Cắt TẠI CHỖ để bot._save thấy. */
function gonState(state, gioiHan = GIOI_HAN) {
  if (!state || typeof state !== "object") return state;
  for (const k of ["history", "logs", "equityCurve"]) {
    const arr = state[k];
    const n = gioiHan[k] || 0;
    if (!Array.isArray(arr) || !n || arr.length <= n) continue;
    // history/logs: phần tử mới nhất ở ĐẦU (unshift) → giữ đầu.
    // equityCurve: nối thêm ở CUỐI (push) → giữ cuối.
    state[k] = k === "equityCurve" ? arr.slice(-n) : arr.slice(0, n);
  }
  if (Array.isArray(state.positions)) {
    for (const p of state.positions) delete p.ctx; // ctx nặng, chỉ dùng để học trên web
  }
  return state;
}

/* ---- Phiếu lệnh: đủ 6 trường người dùng yêu cầu ------------------------
 * 1 giaDat (giá đặt = entry kế hoạch)  2 giaLive (giá thị trường lúc khớp)
 * 3 san + lev + mode                    4 tp      5 sl      6 catLaiUsd/catLoUsd */
function vePhieu(pos, giaMap = {}, phiPct = 0.05) {
  const live = +(giaMap[pos.coin]?.gia ?? giaMap[pos.coin] ?? 0);
  const g = live > 0 ? live : pos.entry;
  const goc = (pos.side === "long" ? g - pos.entry : pos.entry - g) * pos.qty;
  const phi = pos.qty * (pos.entry + g) * phiPct / 100;
  const pnl = goc - phi;
  const r = pos.riskUsdt > 0 ? pnl / pos.riskUsdt : 0;
  const laiCfg = +(pos.catLaiUsd || 0);
  const loCfg = +(pos.catLoUsd || 0);
  return {
    id: pos.id, coin: pos.coin, side: pos.side, nguon: pos.nguon || "engine",
    giaDat: pos.giaDat != null ? pos.giaDat : pos.entry,   // 1
    giaLive: g,                                            // 2
    san: pos.san || "BINANCE", lev: pos.lev || 1, mode: pos.mode || "isolated", // 3
    tp: pos.tp,                                            // 4
    sl: pos.sl, slGoc: pos.slGoc,                          // 5
    catLaiUsd: laiCfg, catLoUsd: loCfg,                    // 6 (0 = tắt)
    catLaiUsdCfg: laiCfg, catLoUsdCfg: loCfg,
    entry: pos.entry, qty: pos.qty, riskUsdt: pos.riskUsdt,
    pnlUsd: +pnl.toFixed(2), r: +r.toFixed(2), beDaDoi: !!pos.beDaDoi,
    moLuc: pos.moLuc, score: pos.score,
  };
}

function dungPayload({ state, thongKe, gia, config, tram, capNhat }) {
  const s = state || {};
  const tk = thongKe || {};
  const phieuDong = (h) => ({
    id: h.id, coin: h.coin, side: h.side, nguon: h.nguon || "engine",
    entry: h.entry, giaDat: h.giaDat != null ? h.giaDat : h.entry, giaLive: h.entry,
    san: h.san, lev: h.lev, mode: h.mode,
    tp: h.tp, sl: h.sl,
    catLaiUsd: h.catLaiUsd, catLoUsd: h.catLoUsd,
    giaThoat: h.giaThoat, pnlUsd: h.pnl, r: h.rQuy,
    lyDo: h.lyDo, moLuc: h.moLuc, dongLuc: h.dongLuc,
  });
  return {
    meta: {
      tram: tram || "collector-247",
      capNhat: capNhat || Date.now(),
      loai: "paper", // LUÔN là lệnh ảo — không có đường nào gửi lệnh thật
    },
    config: config || {},
    thongKe: tk,
    positions: (s.positions || []).map((p) => vePhieu(p, gia || {}, config?.phiPct)),
    history: (s.history || []).slice(0, 30).map(phieuDong),
    equityCurve: (s.equityCurve || []).slice(-90),
    logs: (s.logs || []).slice(0, GIOI_HAN.logsGui),
    fields: ["giaDat", "giaLive", "san+lev+mode", "tp", "sl", "catLaiUsd/catLoUsd"],
  };
}

/* Giá live cho danh sách coin — 1 request cho cả rổ (kể cả coin đang mở lệnh). */
async function layGiaBinance(coins, { fetchImpl, timeoutMs = 8000 } = {}) {
  const ds = [...new Set((coins || []).map((c) => String(c).toUpperCase()).filter(Boolean))];
  if (!ds.length) return {};
  const f = fetchImpl || fetch;
  const syms = JSON.stringify(ds.map((c) => c + "USDT"));
  const url = `${GIA_BASE}/api/v3/ticker/price?symbols=${encodeURIComponent(syms)}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await f(url, { signal: ctl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return giaTuTicker(await r.json(), ds);
  } finally {
    clearTimeout(t);
  }
}

async function docConfig(url = CONFIG_URL, { fetchImpl, timeoutMs = 6000 } = {}) {
  const f = fetchImpl || fetch;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await f(`${url}?t=${Date.now()}`, { signal: ctl.signal, headers: { "cache-control": "no-cache" } });
    if (!r.ok) return null; // 404 = chưa ai lưu cấu hình → dùng mặc định
    const j = await r.json();
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/* Nạp bot.js vào sandbox collector + gắn PriceHub giả (dữ liệu thật, giá live REST). */
function khoiTao({ sandbox, run, load, lsMem, fetchGia, docCfg, log } = {}) {
  const daCoState = !!(lsMem && lsMem[BOT_KEY]);
  const ghiLog = log || (() => {});
  load(BOT_FILE);

  const shim = {
    prices: {},
    datGia(coin, gia) { if (+gia > 0) this.prices[coin] = { gia: +gia, ts: Date.now() }; },
    gia(coin) { const p = this.prices[coin]; return p && p.gia > 0 ? p.gia : null; },
    giaTuoiNhat(coin) { const p = this.prices[coin]; return p && p.gia > 0 ? { gia: p.gia, san: "REST", laPerp: true } : null; },
    subscribe() { /* trạm không có WS; giá do hook bơm */ },
    huy() {},
  };
  sandbox.__pbShim = shim;
  run("PRICE_HUB = __pbShim;");
  run("PAPER_BOT = new PaperBot();");
  const bot = run("PAPER_BOT");
  const layGia = fetchGia || layGiaBinance;
  const napConfig = docCfg || docConfig;

  async function apDungConfig() {
    let file = null;
    try { file = await napConfig(); } catch { file = null; }
    // Lần chạy đầu (!daCoState): bot.config mang mặc định trình duyệt của bot.js
    // (enabled=false, maxViThe=3, cooldown=60, catLaiUsd=0/0) → CONFIG_MAC_DINH phải
    // đè lên bot.config để áp đúng mặc định trạm (enabled=true, maxViThe=2, cooldown=120, cắt $ 5/2).
    const base = daCoState
      ? { ...CONFIG_MAC_DINH, ...bot.config }
      : { ...bot.config, ...CONFIG_MAC_DINH };
    bot.config = hopNhatConfig(base, file);
    if (file) {
      bot.config._nguonCauHinh = "data/paperbot-config.json";
      bot.config._capNhatCauHinh = file.capNhat || null;
    }
    bot._save();
    return bot.config;
  }

  async function napGia(coins) {
    const ds = [...new Set((coins || []).map((c) => String(c).toUpperCase()).filter(Boolean))];
    if (!ds.length) return {};
    let ra = {};
    for (let lan = 0; lan < 2; lan++) {
      try { ra = await layGia(ds); break; } catch (e) { if (lan === 1) { ghiLog(`⚠ giá live lỗi: ${String(e.message || e).slice(0, 80)}`); return {}; } }
    }
    for (const [coin, g] of Object.entries(ra || {})) shim.datGia(coin, g);
    return ra;
  }

  /* HOOK: gọi ngay sau khi collector tạo bản ghi journal, trước luuStore(). */
  async function sauTinHieu(kq, rec) {
    if (!kq) return { daMo: false, lyDo: "không có kq" };
    // Chỉ đánh tín hiệu THẬT như Telegram; tín hiệu giấy (loai "giay") không vào lệnh.
    if (rec && rec.loai && rec.loai !== "that") return { daMo: false, lyDo: `bỏ qua loại "${rec.loai}"` };
    let g = shim.gia(kq.coin);
    if (!g) {
      const lay = await napGia([kq.coin]);
      g = lay[kq.coin] || 0;
    }
    const kqTram = Object.assign(kq, rec ? { recId: rec.id, tsVao: rec.tsVao } : {});
    const kqKQ = bot.nhanTinHieuTram(kqTram, g);
    bot._save(); // ghi state vào lsMem NGAY → cùng lần luuStore() với journal
    return { ...kqKQ, recId: rec?.id || null };
  }

  /* Đánh giá lệnh đang mở theo giá mới (SL/TP/BE/cắt $). Trên trạm: mỗi vòng
   * collector (15 phút) — không có nguồn tick nhanh hơn trong tiến trình này. */
  async function danhGiaViThe() {
    const coins = (bot.state.positions || []).map((p) => p.coin);
    if (!coins.length) return { dong: 0, conLai: 0 };
    await napGia(coins);
    const truoc = bot.state.positions.length;
    for (const coin of [...new Set(coins)]) {
      const g = shim.gia(coin);
      if (g) bot.onTick(coin, g, "REST");
    }
    bot._save();
    return { dong: truoc - bot.state.positions.length, conLai: bot.state.positions.length };
  }

  function chot(tram = "collector-247") {
    gonState(bot.state);
    bot._save();
    let thongKe = null;
    try { thongKe = bot.thongKe(); } catch (e) { ghiLog(`⚠ thongKe lỗi: ${e.message}`); }
    return dungPayload({ state: bot.state, thongKe, gia: shim.prices, config: bot.config, tram });
  }

  function ghiPayload(payload = chot()) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(PAYLOAD_PATH, JSON.stringify(payload));
      return { ok: true, bytes: Buffer.byteLength(JSON.stringify(payload)) };
    } catch (e) {
      ghiLog(`⚠ không ghi được data/paper-bot.json: ${String(e.message || e).slice(0, 80)}`);
      return { ok: false };
    }
  }

  return { bot, shim, apDungConfig, napGia, sauTinHieu, danhGiaViThe, chot, ghiPayload, BOT_KEY, PAYLOAD_PATH };
}

module.exports = {
  BOT_KEY, CONFIG_URL, CONFIG_MAC_DINH, GIOI_HAN, PAYLOAD_PATH,
  soTrong, hopNhatConfig, giaTuTicker, gonState, vePhieu, dungPayload,
  layGiaBinance, docConfig, khoiTao,
};
