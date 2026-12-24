/* ============================================================
 * Trade.2026 — Trạm quan trắc 24/7 (collector-247)
 * Chạy trên server (cron 15 phút), KHÔNG cần mở web, KHÔNG cần máy user bật.
 * Mỗi vòng: engine phân tích universe tự động (top 30 perpetual USDT theo volume 24h
 * Binance futures + coin cũ) → ghi nhận tín hiệu LONG/SHORT → chấm điểm bằng nến thật
 * → rút bài học Kaizen → ghi data/journal-247.json
 * (đẩy lên nhánh `data` của GitHub mỗi giờ để web tải về hiển thị).
 * 01/10/2026 (quyết định của user): chế độ AUTO thay danh sách coin cố định —
 * có tín hiệu đạt chuẩn là lên WhatsApp luôn, không cần khai báo coin.
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { docKhoFlow } = require("./flow-store");
const { docUniverseCache, luuUniverseCache, UNIVERSE_CACHE_TTL_MS } = require("./universe-cache"); // H2: cache universe 4h
const { napKlineCache, luuKlineCache, klineCacheFetch } = require("./kline-file-cache"); // H3: cache nến 4h/1h trên file
const PBT = require("./paperbot-station"); // 08/12/2026: bot paper TRẠM (hook in-process)
const { layKhoa } = require("./paperbot-store-lock"); // 08/12/2026: khóa store chung với watcher 1'

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const PUBLIC_PATH = path.join(DATA_DIR, "journal-247.json"); // payload web tải về
const STORE_PATH = path.join(DATA_DIR, ".journal-247-store.json"); // toàn bộ localStorage sandbox
const FLOW_STORE_PATH = path.join(DATA_DIR, ".flow-247-store.json"); // kho dòng tiền (lệnh lớn + thanh lý OKX/Hyperliquid) — hướng F 20/11/2026
const UNIVERSE_CACHE_PATH = path.join(DATA_DIR, ".universe-cache.json"); // H2: cache universe 4h (không đẩy lên data)
const KLINE_CACHE_PATH = path.join(DATA_DIR, ".kline-cache.json"); // H3: cache nến 4h/1h (không đẩy lên data)
const PUSH_STAMP = path.join(DATA_DIR, ".journal-247-push.txt");
/* 01/10/2026 (quyết định của user): chế độ AUTO — trạm tự chọn coin để quét thay vì
 * danh sách cố định. Mỗi vòng: lấy top 30 cặp USDT theo volume 24h (spot ticker qua
 * data-api.binance.vision — cùng host engine đang dùng, không bị chặn geo) + giữ lại
 * các coin đã quét trước đây để không mất tín hiệu khi coin rớt top.
 * Có tín hiệu đạt chuẩn (LONG/SHORT) là ghi vào journal-247.json → WhatsApp gửi luôn,
 * không cần khai báo coin ở đâu nữa. Lấy universe lỗi → fallback danh sách dự phòng. */
const UNIVERSE_TOP_N = 30;
const COINS_DU_PHONG = ["BTC", "ETH", "SOL", "BNB", "DOGE", "DYDX", "SUI"];
const STABLE_LOAI = new Set(["USDT", "USDC", "FDUSD", "TUSD", "DAI", "USD1", "USDP", "AEUR", "RLUSD", "USDE", // stablecoin
  "EUR", "GBP", "BRL", "TRY", "ARS", "MXN", "NGN", "ZAR", "UAH", "RUB", "PLN", "CZK"]); // fiat
function chonUniverse(tickers, topN) {
  // pure — test được: lọc cặp USDT, bỏ stablecoin/fiat + token đòn bẩy, xếp theo quoteVolume
  const hop = [];
  for (const t of tickers || []) {
    const s = String(t.symbol || "");
    if (!/USDT$/.test(s)) continue;
    if (/(UP|DOWN|BULL|BEAR)USDT$/.test(s)) continue; // token đòn bẩy x3/xuống
    const base = s.replace(/USDT$/, "");
    if (!base || STABLE_LOAI.has(base)) continue; // stablecoin/fiat: không biến động, không tín hiệu
    hop.push({ coin: base, vol: +t.quoteVolume || 0 });
  }
  hop.sort((a, b) => b.vol - a.vol);
  const top = hop.slice(0, topN).map(x => x.coin);
  for (const c of COINS_DU_PHONG) if (!top.includes(c)) top.push(c); // giữ coin cũ
  return top;
}
/* H2: cache universe 4h trên file — top-30 theo volume không đổi mấy trong 4h,
 * fetch 6 lần/ngày thay vì 96. Cache hết hạn/hỏng → fetch lại như cũ;
 * fetch lỗi mà còn cache cũ → trả cache cũ (tốt hơn 7 coin dự phòng). */
async function layUniverseTuDong() {
  let cacheCu = null; // universe cũ (hết hạn) — fallback khi fetch lỗi
  try {
    const cached = docUniverseCache(UNIVERSE_CACHE_PATH);
    if (cached) {
      if (Date.now() - cached.at < UNIVERSE_CACHE_TTL_MS) return cached.coins;
      cacheCu = cached.coins;
    }
  } catch (e) {}
  try {
    const r = await fetch("https://data-api.binance.vision/api/v3/ticker/24hr"); // spot ticker: cùng host engine dùng (không bị chặn geo); universe chỉ cần coin thanh khoản
    if (!r.ok) throw new Error("HTTP " + r.status);
    const uni = chonUniverse(await r.json(), UNIVERSE_TOP_N);
    if (!uni.length) throw new Error("universe rỗng");
    luuUniverseCache(UNIVERSE_CACHE_PATH, uni);
    return uni;
  } catch (e) {
    console.log(`  ⚠ không lấy được universe tự động (${e.message}) → dùng danh sách dự phòng`);
    if (cacheCu) return cacheCu;
    return COINS_DU_PHONG.slice();
  }
}
const PUSH_MOI_GIO_MS = 60 * 60 * 1000;

/* 08/12/2026 — khóa store đang giữ trong vòng này (null = chưa giữ). Nhả bằng
 * handler "exit" để process.exit() giữa vòng (STORAGE_FULL, lỗi ném ra) không
 * để lại khóa mồ côi bắt watcher chờ hết 10 phút stale. */
let KHOA_STORE = null;
process.on("exit", () => { if (KHOA_STORE) { try { KHOA_STORE.giaiPhong(); } catch (e) {} KHOA_STORE = null; } });

/* ---------- Stub browser API ---------- */
const lsMem = {};
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  Date, Math, JSON, Promise, Map, Set, RegExp, Object, Array,
  Number, String, Boolean, Error, TypeError, SyntaxError,
  URL, URLSearchParams, TextEncoder, TextDecoder,
  fetch: (...a) => fetch(...a),
  AbortController,
  CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
  document: { dispatchEvent() {}, addEventListener() {} },
  window: {},
  navigator: { userAgent: "collector-247" },
  localStorage: {
    getItem: (k) => (k in lsMem ? lsMem[k] : null),
    setItem: (k, v) => { lsMem[k] = String(v); },
    removeItem: (k) => { delete lsMem[k]; },
  },
};
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
const load = (rel) => vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
const get = (name) => vm.runInContext(name, ctx);

/* ---------- Nạp store vòng trước ---------- */
function napStore() {
  try {
    const raw = fs.readFileSync(STORE_PATH, "utf8");
    const o = JSON.parse(raw);
    for (const [k, v] of Object.entries(o)) lsMem[k] = v;
    return Object.keys(o).length;
  } catch { return 0; }
}
function luuStore() {
  try { fs.writeFileSync(STORE_PATH, JSON.stringify(lsMem)); } catch {}
}
/* Chính sách bộ nhớ (theo yêu cầu user 26/09/2026): KHÔNG tự xóa.
 * Kho ≥ MAX → dừng ghi, đánh dấu payload, thoát code 2 để cron nhắc user. */
const JOURNAL_CB = 512 * 1024;   // cảnh báo
const JOURNAL_MAX = 1024 * 1024; // đầy → dừng ghi
function dungLuongKhoJournal() {
  try { return fs.statSync(STORE_PATH).size; } catch { return 0; }
}
function danhDauDungGhi(lyDo) {
  try {
    const p = JSON.parse(fs.readFileSync(PUBLIC_PATH, "utf8"));
    p.meta = p.meta || {};
    p.meta.hetBoNho = true;
    p.meta.lyDo = lyDo;
    fs.writeFileSync(PUBLIC_PATH, JSON.stringify(p));
  } catch {}
}

/* P1-2: chạy song song có giới hạn — chia items thành nhóm, mỗi nhóm chạy hết bằng
 * Promise.all rồi mới sang nhóm sau. Kết quả giữ đúng thứ tự items. fn KHÔNG được
 * reject (tự bắt lỗi, trả kết quả/lỗi trong giá trị) để 1 item lỗi không hỏng cả nhóm. */
const SONG_SONG_TOI_DA = 5; // số coin chạy đồng thời mỗi lượt (mỗi coin 3 fetch nến)
async function chaySongSong(items, fn, gioiHan) {
  const kq = [];
  for (let i = 0; i < items.length; i += gioiHan) {
    kq.push(...await Promise.all(items.slice(i, i + gioiHan).map(fn)));
  }
  return kq;
}

/* ===== 10/12/2026 (P1) — COVERAGE KHO FLOW TẠI LÚC TÍN HIỆU SINH RA =====
 * Tầng eval (tools/replay-evals.js) trước đây phải suy lại trạng thái kho bằng
 * file hiện tại khi chấm lại tín hiệu cũ; kho live xoay vòng nên có thể sai.
 * Nay trạm ghi lại đúng những gì nó thấy: đếm MỌI sự kiện trong cửa sổ 30'
 * trước tsVao, KHÔNG lọc ngưỡng USD — cùng logic flowScore của replay-evals.
 * coinTracked = coin có xuất hiện ở bất kỳ đâu trong kho (kể cả ngoài cửa sổ),
 * đúng nghĩa byCoin của flowScore; nhờ vậy eval phân biệt được "coin lạ" với
 * "coin có theo dõi nhưng 0 sự kiện trong 30'".
 * Pipeline live KHÔNG thu funding (flow-collector/liq-feed chỉ có lệnh lớn +
 * thanh lý) → ghi "not_collected", không bịa số.
 * Fail-soft: kho đọc lỗi/rỗng → feedDead:true, counts 0; không ném ra ngoài. */
const FLOW_COVERAGE_WINDOW_MS = 30 * 60e3;
const FLOW_COVERAGE_STALE_MS = 45 * 60e3;

function tinhFlowCoverage(kho, coin, tsVao) {
  const at = Number.isFinite(+tsVao) && +tsVao > 0 ? +tsVao : Date.now();
  const c = String(coin || "").toUpperCase();
  const cov = {
    at, windowMin: 30, coinTracked: false,
    nWhales: 0, whaleBuyUsd: 0, whaleSellUsd: 0,
    nLiqs: 0, liqLongUsd: 0, liqShortUsd: 0,
    feedDead: true, stale: false, funding: "not_collected",
  };
  if (!kho || !Array.isArray(kho.whales) || !Array.isArray(kho.liqs)) return cov;
  const tu = at - FLOW_COVERAGE_WINDOW_MS;
  let moiNhat = null;
  const so = v => typeof v === "string" && v.trim() ? Number(v) : v;
  function dem(e, laWhale) {
    if (!e || typeof e.coin !== "string" || !e.coin) return;
    const t = so(e.ts), usd = so(e.usd);
    if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(usd) || usd < 0) return;
    cov.feedDead = false;
    if (t <= at && (moiNhat === null || t > moiNhat)) moiNhat = t;
    if (e.coin.toUpperCase() !== c) return;
    cov.coinTracked = true;
    if (t < tu || t > at) return;
    if (laWhale) {
      cov.nWhales++;
      if (e.side === "BUY") cov.whaleBuyUsd += usd;
      else if (e.side === "SELL") cov.whaleSellUsd += usd;
    } else {
      cov.nLiqs++;
      if (e.huong === "LONG") cov.liqLongUsd += usd;
      else if (e.huong === "SHORT") cov.liqShortUsd += usd;
    }
  }
  for (const e of kho.whales) dem(e, true);
  for (const e of kho.liqs) dem(e, false);
  cov.stale = moiNhat !== null && moiNhat < at - FLOW_COVERAGE_STALE_MS;
  return cov;
}

/* Đọc kho TƯƠI từ đĩa rồi tính coverage. docKhoFlow trả null khi file không
 * đọc được → feedDead:true, vòng quét và hook/ghi journal vẫn chạy bình thường. */
function docFlowCoverage(coin, tsVao) {
  let kho = null;
  try { kho = docKhoFlow(FLOW_STORE_PATH); } catch (e) { kho = null; }
  return tinhFlowCoverage(kho, coin, tsVao);
}

async function main() {
  const batDau = Date.now();
  console.log(`[collector-247] bắt đầu ${new Date().toISOString()}`);
  const khoBytes = dungLuongKhoJournal();
  if (khoBytes >= JOURNAL_MAX) {
    const lyDo = `kho journal ${Math.round(khoBytes / 1024)}KB ≥ giới hạn`;
    danhDauDungGhi(lyDo);
    console.log(`[collector-247] STORAGE_FULL: ${lyDo} — dừng ghi, chờ user dọn`);
    process.exit(2);
  }
  if (khoBytes >= JOURNAL_CB) console.log(`[collector-247] STORAGE_WARN: kho ${Math.round(khoBytes / 1024)}KB gần đầy`);
  /* 08/12/2026 — KHÓA STORE (dùng chung với watcher thoát lệnh 1 phút). Giữ từ
   * napStore() tới sau luuStore(): watcher thấy khóa thì bỏ lượt, không ghi đè
   * mất lệnh vừa đóng. Không lấy được khóa → bỏ vòng này (cron 15' chạy lại). */
  const khoa = layKhoa({ viec: "collector-247" });
  if (!khoa.ok) {
    console.log(`[collector-247] bỏ vòng: ${khoa.lyDo}`);
    return;
  }
  KHOA_STORE = khoa; // nhả khóa cả khi process.exit() ở giữa vòng (handler bên dưới)
  const n0 = napStore();
  console.log(`  store: ${n0} keys`);

  ["assets/js/config.js", "assets/js/utils.js", "assets/js/ta.js", "assets/js/smc.js",
   "assets/js/exchanges.js", "assets/js/derivatives.js", "assets/js/journal.js",
   "assets/js/neural.js", "assets/js/engine.js"].forEach(load);

  /* ===== 08/12/2026 — BOT PAPER TRẠM ===================================
   * Trước đây bot paper chỉ chạy trong tab trình duyệt (đọc SIGNAL_CACHE của
   * engine trong tab), nên trạm 24/7 không đặt được lệnh nào. Nay bot chạy
   * ngay trong tiến trình này, dùng CHÍNH class PaperBot của web (cùng luật
   * kỷ luật/bracket/phí) và nhận tín hiệu qua hook in-process bên dưới.
   * Trạng thái nằm trong lsMem[BOT_KEY] → ghi ra đĩa cùng luuStore() với journal. */
  let botTram = null;
  try {
    // Cấu hình: Supabase (bảng paperbot_config) → file GitHub → mặc định trạm.
    botTram = PBT.khoiTao({ sandbox, run: (code) => vm.runInContext(code, ctx), load, lsMem, docCfg: () => PBT.docConfigNguon() });
    await botTram.apDungConfig();
    const dg = await botTram.danhGiaViThe(); // SL/TP/BE/cắt $ cho lệnh đang mở (vòng 15')
    const cfgBt = botTram.bot.config;
    console.log(`  🤖 paper-trạm: bật=${cfgBt.enabled !== false} · ${botTram.bot.state.positions.length} vị thế mở · ${cfgBt.san} x${cfgBt.donBay} ${cfgBt.mode} · cắt ${cfgBt.catLaiUsd ? "+$" + cfgBt.catLaiUsd : "tắt"}/${cfgBt.catLoUsd ? "-$" + cfgBt.catLoUsd : "tắt"} · vòng này đóng ${dg.dong}`);
  } catch (e) {
    botTram = null;
    console.log(`  ⚠ paper-trạm không khởi động (${String(e.message || e).slice(0, 120)}) — vòng này KHÔNG đặt lệnh paper`);
  }

  /* (F) 20/11/2026 — Liq Feed: cấp DataHub/DataHubBridge cho engine từ kho dòng tiền.
   * __docKhoFlow đọc lại file kho TƯƠI từ đĩa mỗi khi napLiqFeed() gọi (1 lần/vòng,
   * trước vòng quét). P1-3: đọc qua flow-store (JSON cũ + JSONL append-only).
   * Kho thiếu/hỏng => engine chạy không dongTien như trước, không crash. */
  sandbox.__docKhoFlow = () => docKhoFlow(FLOW_STORE_PATH);
  try {
    load("assets/js/liq-feed.js");
    const okFeed = vm.runInContext("napLiqFeed()", ctx);
    const infoFeed = vm.runInContext("liqFeedInfo()", ctx);
    console.log(`  💧 liq-feed: ${okFeed ? "OK" : "KHÔNG CÓ KHO (engine chạy không dongTien)"} — ${infoFeed.soLiq} thanh lý / ${infoFeed.soWhale} lệnh lớn trong kho`);
  } catch (e) {
    console.log(`  ⚠ liq-feed lỗi (${String(e.message || e).slice(0, 80)}) — engine chạy không dongTien`);
  }

  /* H3: bọc fetchKlines trong vm bằng cache file 4h/1h — trạm chạy process mới
   * mỗi vòng nên cache RAM trong engine vô dụng. Nạp 1 lần/vòng, lưu cuối vòng. */
  const klineCache = napKlineCache(KLINE_CACHE_PATH);
  try {
    sandbox.__fetchKlinesGoc = get("fetchKlines");
    sandbox.__klineCacheFetch = klineCacheFetch(klineCache, sandbox.__fetchKlinesGoc);
    vm.runInContext("fetchKlines = __klineCacheFetch;", ctx);
  } catch (e) {
    console.log(`  ⚠ không bọc được cache nến (${String(e.message || e).slice(0, 80)}) — quét không cache`);
  }

  const phanTichCoin = get("phanTichCoin");
  const JOURNAL = get("JOURNAL");
  const thongKeJournal = get("thongKeJournal");
  const rutBaiHocKaizen = get("rutBaiHocKaizen");

  /* v2.13.0: nạp trọng số NN cho trạm (shadow — thiếu file thì bỏ qua, không crash) */
  try {
    const NN = get("NN");
    const wPath = path.join(ROOT, "assets/nn-weights.json");
    if (fs.existsSync(wPath) && NN.napTrongSo(JSON.parse(fs.readFileSync(wPath, "utf8"))))
      console.log("  NN: đã nạp trọng số", JSON.stringify(NN.thongTin()));
    else console.log("  NN: chưa có trọng số — trạm chạy không NN (shadow tắt)");
  } catch (e) { console.log("  NN: không nạp được trọng số — trạm chạy không NN"); }

  /* v2.5.0 — Mục tiêu 1 tín hiệu/ngày (giờ VN, Asia/Saigon).
   * Chuẩn vào lệnh KHÔNG đổi: chỉ LONG/SHORT ≥70 mới là tín hiệu thật.
   * Cuối ngày nếu 0 tín hiệu thật → ghi "tín hiệu giấy" từ setup tốt nhất trong ngày
   * để vòng Kaizen luôn có dữ liệu học. */
  const gioVN = new Date(Date.now() + 7 * 3600e3);
  const ngayStr = `${gioVN.getUTCFullYear()}-${String(gioVN.getUTCMonth() + 1).padStart(2, "0")}-${String(gioVN.getUTCDate()).padStart(2, "0")}`;
  const gioVN_h = gioVN.getUTCHours() + gioVN.getUTCMinutes() / 60;
  const BEST_K = "trade2026_best_setup_ngay";
  let bestSetup = null;
  try { bestSetup = JSON.parse(sandbox.localStorage.getItem(BEST_K) || "null"); } catch {}
  if (!bestSetup || bestSetup.ngay !== ngayStr) bestSetup = { ngay: ngayStr, diem: -1, kq: null };

  const tomTat = [];
  const COINS = await layUniverseTuDong(); // 01/10/2026: AUTO — tự chọn coin theo volume, không fix cứng
  console.log(`  🌐 universe tự động: ${COINS.length} coin (${COINS.slice(0, 10).join(",")}${COINS.length > 10 ? ",…" : ""})`);
  // P1-2: phân tích song song theo nhóm (tối đa SONG_SONG_TOI_DA coin/lượt) — chỉ bước
  // mạng (phanTichCoin) chạy song song; ghi nhận + bestSetup vẫn chạy tuần tự theo
  // thứ tự COINS để giữ nguyên thứ tự tomTat/journal và cách phá tie của bestSetup.
  /* H7: tính DataHub.stats() 1 lần/vòng rồi truyền vào mọi phanTichCoin
   * (trạm không có FlowDB nên fw30 để null — engine tự bỏ qua nhánh đó). */
  let ctxQuet = null;
  try {
    ctxQuet = vm.runInContext("(function () { try { if (typeof DataHub !== \"undefined\" && DataHub.isRunning()) return { fw30: null, stats: DataHub.stats() }; } catch (e) {} return null; })()", ctx);
  } catch { ctxQuet = null; }
  const ketQua = await chaySongSong(COINS, async (coin) => {
    /* 10/12/2026 (P0): ghiJournal=false — đường trạm ghi journal MỘT lần, SAU khi
     * hook bot đã chạy (trước đây engine ghi trước nên lần ghi của collector
     * dedup trả null và hook bị bỏ qua → bot trạm 0 lệnh). */
    try {
      const kq = await phanTichCoin(coin, ctxQuet, { ghiJournal: false });
      // Wave 3 lấy verdict thật ngay khi coin trả về, không đợi cả nhóm hay
      // JOURNAL.ghiNhan (có thể trả null khi đủ 300). Không sửa kq của bot.
      if ((process.env.WAVE3_SPOOL || process.env.WAVE3_SOURCE) &&
          (kq?.verdict === "LONG" || kq?.verdict === "SHORT")) {
        try { require("./wire-wave3.js").capture(kq); }
        catch (e) { console.error("[wave3] STOP", e.waveCode || "SPOOL_ERROR"); }
      }
      return { coin, kq };
    }
    catch (e) { return { coin, loi: e }; }
  }, SONG_SONG_TOI_DA);
  luuKlineCache(KLINE_CACHE_PATH, klineCache); // H3: lưu cache nến cuối vòng (best-effort)
  for (const { coin, kq, loi } of ketQua) {
    if (loi) {
      tomTat.push(`${coin}:LỖI`);
      console.log(`  ⚠ ${coin}: ${String(loi.message || loi).slice(0, 120)}`);
      continue;
    }
    tomTat.push(`${coin}:${kq.verdict || "?"}${kq.score}`);
    /* 08/12/2026 — HOOK BOT TRẠM: đặt lệnh paper NGAY tại đây, đồng bộ, trước
     * luuStore() và trước khi station-run đẩy `signals` lên Supabase — tức trước
     * cả 2 đường relay Telegram (sender 5 phút + watcher poll journal 2 giây).
     * Lỗi hook không được làm hỏng vòng quét.
     * 10/12/2026 (P0): hook KHÔNG còn phụ thuộc JOURNAL.ghiNhan(). Trước đây hook
     * nằm trong `if (rec && …)`, mà engine đã tự ghi journal ngay trong
     * phanTichCoin nên lần ghi thứ hai dedup trả null → hook không bao giờ chạy
     * (bot trạm 0 lệnh từ đầu). Nay engine KHÔNG ghi trên đường trạm
     * (phanTichCoin(…, { ghiJournal: false })), hook chạy khi có tín hiệu THẬT
     * (verdict LONG/SHORT) và journal được ghi SAU hook. */
    if (KHOA_STORE) KHOA_STORE.lamMoi(); // nhịp tim: vòng quét dài > 10' không bị coi là khóa stale
    const tinHieuThat = kq.verdict === "LONG" || kq.verdict === "SHORT";
    if (tinHieuThat) {
      if (!botTram) {
        console.log(`  ⚠ [paper-trạm] hook không chạy ${coin}: bot trạm chưa khởi động được vòng này`);
      } else {
        try {
          const rBot = await botTram.sauTinHieu(kq);
          if (rBot.daMo) console.log(`  🤖 [paper-trạm] MỞ ${kq.side.toUpperCase()} ${coin} @ live ${rBot.gia}`);
          else console.log(`  🤖 [paper-trạm] bỏ qua ${coin}: ${rBot.lyDo || "không rõ lý do"}`);
        } catch (e) {
          console.log(`  ⚠ [paper-trạm] hook lỗi (${coin}): ${String(e.message || e).slice(0, 120)}`);
        }
      }
    }
    /* 10/12/2026 (P0): ghi journal là bước RIÊNG, SAU hook. rec null (dedup 6h
     * cùng coin+hướng, hoặc engine đã ghi ở đường web) chỉ là thông tin — không
     * chặn hook phía trên. */
    /* 10/12/2026 (P1): coverage kho flow ngay trước khi ghi journal — tín hiệu
     * mang theo đúng những gì trạm thấy lúc sinh (cửa sổ 30' trước tsVao).
     * Chỉ tính cho tín hiệu THẬT vì ghiNhan chỉ ghi LONG/SHORT. Fail-soft: lỗi
     * (đọc kho, hoặc hàm không có trong ngữ cảnh test tách rời) không được chặn
     * hook lẫn ghi journal — bản ghi vẫn vào với flowCoverage thiếu (null). */
    if (tinHieuThat) {
      try { kq.flowCoverage = docFlowCoverage(coin, kq.time || Date.now()); }
      catch (e) { console.log(`  ⚠ [P1] coverage lỗi (bỏ qua): ${String(e.message || e).slice(0, 100)}`); }
    }
    const rec = JOURNAL.ghiNhan(kq);
    if (rec) console.log(`  📝 mới: ${coin} ${rec.side} @${rec.giaVao} điểm ${rec.diem}`);
    else if (tinHieuThat && JOURNAL._lyDoCuoi !== "trung_6h") {
      const lyDo = JOURNAL._lyDoCuoi === "day_300" ? "day_300 — sổ đầy" : JOURNAL._lyDoCuoi;
      console.log(`  📝 [journal] bỏ qua ${coin} ${kq.verdict}: ${lyDo}`);
    } else if (tinHieuThat) console.log(`  📝 [journal] bỏ qua ${coin} ${kq.verdict}: trung_6h — đã có bản ghi cùng coin+hướng trong 6h (hook đã chạy trước đó)`);
    // theo dõi setup tốt nhất trong ngày (có plan hợp lệ)
    const p = kq.plan;
    if (p && p.entry > 0 && p.sl > 0 && p.tp1 > 0 && (kq.score || 0) > (bestSetup.diem || -1)) {
      /* 10/12/2026 (P1): tín hiệu giấy phải giữ coverage của LÚC SETUP, không
       * tính lại lúc 23:45 (kho đã xoay vòng nên coverage sẽ khác/sai). */
      if (!kq.flowCoverage) kq.flowCoverage = docFlowCoverage(coin, kq.time || Date.now());
      bestSetup = { ngay: ngayStr, diem: kq.score, coin, verdict: kq.verdict, side: kq.side,
        kq: { coin: kq.coin, verdict: kq.verdict, side: kq.side, score: kq.score, phase: kq.phase,
          time: kq.time, plan: { entry: p.entry, sl: p.sl, tp1: p.tp1, rr1: p.rr1 },
          htf: kq.htf, killzone: kq.killzone, checklist: kq.checklist,
          flowCoverage: kq.flowCoverage || null } };
      try { sandbox.localStorage.setItem(BEST_K, JSON.stringify(bestSetup)); } catch {}
    }
  }

  // Cuối ngày (23:45–23:59 giờ VN): kiểm tra mục tiêu 1 tín hiệu/ngày
  let giayMoi = null, chanDoan = null;
  if (gioVN_h >= 23.75) {
    const dsNow = JOURNAL.all();
    const demThat = JOURNAL.demTheoNgay(dsNow); // chỉ đếm thật
    const soThat = demThat[ngayStr] || 0;
    if (soThat === 0 && bestSetup.kq) {
      giayMoi = JOURNAL.ghiNhanGiay(bestSetup.kq, ngayStr);
      if (!giayMoi) console.log(`  📝 [journal] bỏ qua GIẤY ${bestSetup.coin}: ${JOURNAL._lyDoCuoi}`);
      else console.log(`  📝 tín hiệu GIẤY (mục tiêu 1/ngày): ${giayMoi.coin} ${giayMoi.side} điểm ${giayMoi.diem}`);
    }
    // chẩn đoán: vì sao không có tín hiệu thật
    chanDoan = { ngay: ngayStr, tinHieuThat: soThat, tinHieuGiay: giayMoi ? 1 : 0,
      setupTotNhat: bestSetup.kq ? { coin: bestSetup.coin, diem: bestSetup.diem, verdict: bestSetup.verdict } : null };
    console.log(`  📊 mục tiêu ngày ${ngayStr}: ${soThat} thật${giayMoi ? " + 1 giấy" : ""}`);
  }

  const cham = await JOURNAL.chamDiemTatCa();
  const ds = JOURNAL.all();
  const st = thongKeJournal(ds);
  const baiHoc = rutBaiHocKaizen(st, ds);

  const payload = {
    tram: "collector-247",
    capNhat: new Date().toISOString(),
    vongQuet: tomTat,
    thongKe: st,
    baiHoc,
    mucTieuNgay: chanDoan, // v2.5.0: giám sát 1 tín hiệu/ngày
    tinHieu: ds.slice(-120).reverse().map((r) => ({
      id: r.id, coin: r.coin, side: r.side, tsVao: r.tsVao,
      giaVao: r.giaVao, sl: r.sl, tp: r.tp, rr: r.rr, diem: r.diem,
      // A' 15/10: đưa giá vào kế hoạch ra journal public để UI/tin đọc trước, fallback giaVao
      giaVaoKeHoach: r.giaVaoKeHoach != null ? r.giaVaoKeHoach : null,
      // A12 (02/12/2026): bo sung 8 truong con thieu — payload phai la ban sao trung thuc
      // cua 120 ban ghi cuoi (truoc day UI doc r.cauTruc luon ra null).
      cauTruc: r.cauTruc ?? null, ob: r.ob ?? null, nen: r.nen ?? null, checklist: r.checklist ?? null,
      phase: r.phase ?? null, verdictGoc: r.verdictGoc ?? null, lyDo: r.lyDo ?? null, tsEntryMoPhong: r.tsEntryMoPhong ?? null,
      phien: r.phien, bias4h: r.bias4h, trangThai: r.trangThai,
      ketQua: r.ketQua, daDanhGiaDen: r.daDanhGiaDen,
      nn: r.nn != null ? r.nn : null, // v2.13.0: xác suất thắng do NN shadow dự đoán
      loai: r.loai || "that", ngay: r.ngay || null, // v2.5.0: phân biệt giấy/thật
    })),
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  /* 08/12/2026 — gọn + chốt trạng thái bot paper TRƯỚC luuStore() để state (vị thế,
   * equity, lịch sử) nằm trong cùng lần ghi đĩa với bản ghi journal. */
  let payloadBot = null;
  if (botTram) {
    try { payloadBot = botTram.chot("collector-247"); }
    catch (e) { console.log(`  ⚠ [paper-trạm] chốt state lỗi: ${String(e.message || e).slice(0, 120)}`); }
  }
  luuStore();
  if (KHOA_STORE) { KHOA_STORE.giaiPhong(); KHOA_STORE = null; } // store đã ghi xong → watcher 1' được chạy
  // B-20: ghi payload 1 lần — meta.bytes = cỡ payload chưa có meta (như stat cũ).
  // Cờ của toàn sổ vẫn đúng khi tín hiệu cuối trùng, không hợp lệ hoặc vòng này không có tín hiệu.
  const hetBoNho = JOURNAL.hetBoNho();
  payload.meta = {
    bytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
    storeBytes: dungLuongKhoJournal(),
    phamViThongKe: "toan-store", // A12 (02/12/2026): thongKe tinh tren TOAN store (ds.length ban ghi), khong phai chi 120 ban ghi trong tinHieu
    banGhi: ds.length, gioiHanBoNho: "1MB",
    hetBoNho,
    lyDo: ds.length >= JOURNAL._max ? "day_300" : hetBoNho ? "loi_luu" : null,
    chinhSach: "không tự xóa; đầy thì dừng ghi và nhắc user",
    chuThich: "file công khai (nhánh data) + kho server",
  };
  fs.writeFileSync(PUBLIC_PATH, JSON.stringify(payload));
  /* 08/12/2026 — payload bot paper cho web (nhánh data). Không chứa gì bí mật:
   * chỉ lệnh ẢO + cấu hình + equity. */
  if (payloadBot && botTram) {
    const out = botTram.ghiPayload(payloadBot);
    console.log(`  🤖 paper-trạm: equity ${payloadBot.thongKe?.equity ?? "?"} · ${payloadBot.positions.length} mở · data/paper-bot.json ${out.ok ? "OK" : "LỖI"}`);
  }
  console.log(`  quét: ${tomTat.join(" ")}`);
  console.log(`  journal: ${ds.length} bản ghi | chấm: ${cham.ok}/${cham.tong} (lỗi ${cham.loi})`);
  console.log(`  xong trong ${((Date.now() - batDau) / 1000).toFixed(0)}s → ${PUBLIC_PATH}`);

  /* Ghi chú: việc đẩy lên GitHub do tools/push-247.js đảm nhiệm (mỗi giờ 1 lần),
     chạy ngay sau collector trong cùng cron. */
}

/* 10/12/2026 (P1): tách hàm coverage ra để test gọi được
 * (tools/test-p1-flow-coverage.js). Chạy như script vẫn vào main() như cũ. */
if (require.main === module) main().catch((e) => { console.error("[collector-247] FAIL:", e); process.exit(1); });
module.exports = { tinhFlowCoverage, docFlowCoverage };
