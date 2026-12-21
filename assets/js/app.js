/* ============================================================
 * Trade.2026 — Bộ điều phối: router, khởi động, vòng lặp dữ liệu
 * ============================================================ */
"use strict";

const SCREENS = {
  tongquan:  { ten: "Tổng quan",     emoji: "📊", render: renderTongQuan },
  bieudo:    { ten: "Biểu đồ",       emoji: "📈", render: renderBieuDo },
  tinhieu:   { ten: "Tín hiệu",      emoji: "🎯", render: renderTinHieu },
  ragauto:   { ten: "RAG Auto",      emoji: "🧬", render: renderRagAuto },
  camap:     { ten: "Radar Cá Mập",  emoji: "🐋", render: renderCaMap },
  heatmap:   { ten: "Bản đồ thanh lý", emoji: "🔥", render: renderHeatmap },
  bot:       { ten: "Bot Trade",     emoji: "🤖", render: renderBot },
  tuhoc:     { ten: "Nhật ký & Tự học", emoji: "📓", render: renderTuHoc },
  sotinhieu: { ten: "Sổ tín hiệu", emoji: "📝", render: renderSoTinHieu },
  lichkinhte:{ ten: "Lịch kinh tế",  emoji: "📅", render: renderLich },
  hoidap:     { ten: "AI Hỏi đáp",      emoji: "💬", render: renderHoiDap },
  ngoaile:   { ten: "Nhánh ngoại lệ", emoji: "⚡", render: renderNgoaile },
  kienthuc:  { ten: "Kiến thức",     emoji: "📚", render: renderKienThuc },
  huongdan:  { ten: "Hướng dẫn",     emoji: "🧭", render: renderHuongDan },
};
let SCREEN_HIENTAI = "tongquan";

/* ---------- Router hash ---------- */
function parseHash() {
  const h = location.hash.replace(/^#\/?/, "");
  const [path, qs] = h.split("?");
  const params = {};
  if (qs) for (const kv of qs.split("&")) {
    const [k, v] = kv.split("=");
    // FIX v2.0: hash lỗi (vd `#/tongquan?x=%`) không được abort toàn bộ boot
    try { params[k] = decodeURIComponent(v || ""); } catch { params[k] = v || ""; }
  }
  return { path: SCREENS[path] ? path : "tongquan", params };
}
function dieuHuong() {
  const { path, params } = parseHash();
  SCREEN_HIENTAI = path;
  $$(".nav-item").forEach(n => n.classList.toggle("active", n.dataset.screen === path));
  const root = $("#screen-root");
  SCREENS[path].render(root, params);
  $("#screen-title").textContent = `${SCREENS[path].emoji} ${SCREENS[path].ten}`;
}

/* ---------- Vòng quét tín hiệu ---------- */
let DANG_QUET = false;
// Mọi nguồn quét dùng chung promise. Không chạy hai lượt cùng coin qua
// ranh giới nến vì chính engine ghi SIGNAL_CACHE trước khi trả kết quả.
const QUET_COIN_FLIGHTS = new Map();
async function quetCoin(coin, veLai = false, ctx, nguon = "dinhKy") {
  const now = Date.now(), moc = mocNen15(now);
  const view = SCREEN_HIENTAI === "bieudo" && CHART_COIN === coin ? CHART_VIEW : null;
  const old = QUET_COIN_FLIGHTS.get(coin);
  // Tick, đồng hồ và render chỉ yêu cầu một lần mỗi mốc, kể cả khi lỗi.
  // Trên Biểu đồ, gộp vòng quét định kỳ theo phút của timer 60s.
  // Nút thủ công có thể thử lại khi không có yêu cầu đang chạy.
  const cungPhut = old && Math.floor(old.start / 60000) === Math.floor(now / 60000);
  const dungLai = old && old.moc === moc && (old.running ||
    (view && (nguon === "moc" || (nguon !== "tay" && cungPhut))));
  let job = old;
  if (!dungLai) {
    job = { moc, start: now, running: true, view, dinhKy: nguon === "dinhKy" };
    QUET_COIN_FLIGHTS.set(coin, job);
    job.promise = (async () => {
      try {
        if (old?.running) await old.promise;
        if (moc !== mocNen15(Date.now()) || (!job.dinhKy && !chartDangMo(job.view))) {
          if (QUET_COIN_FLIGHTS.get(coin) === job) QUET_COIN_FLIGHTS.delete(coin);
          return null;
        }
        const kq = await phanTichCoin(coin, ctx);
        if (kq && kq.coin === coin) {
          capNhatSigChip(kq);
          if (SCREEN_HIENTAI === "tinhieu") veTheTinHieu(kq);
          return kq;
        }
        return null;
      } catch (e) {
        console.warn("Quét lỗi", coin, e);
        job.loi = true;
        const cell = $(`#sig-${coin}`);
        if (cell) { cell.innerHTML = ""; cell.appendChild(el("span", { class: "badge neutral", title: String(e.message || e) }, "lỗi dữ liệu")); }
        return null;
      } finally {
        job.running = false;
        job.view = null;
      }
    })();
  } else if (job.running) {
    // Khi chờ qua mốc, giữ yêu cầu còn hiệu lực nếu màn được dựng lại.
    if (view) job.view = view;
    if (nguon === "dinhKy") job.dinhKy = true;
  }
  const kq = await job.promise;
  if (view && chartDangMo(view) && view.job !== job &&
      QUET_COIN_FLIGHTS.get(coin) === job && moc === mocNen15(Date.now())) {
    view.job = job;
    hienThiBieuDo(view, kq, job.loi ? "Lỗi tải dữ liệu. Hãy thử phân tích lại." : "");
  }
  return kq;
}
const QUET_SONG_SONG = 6; // P1-2: số coin quét đồng thời mỗi lượt (giới hạn kết nối/trình duyệt)

async function quetTatCa(force = false) {
  if (DANG_QUET && !force) return;
  DANG_QUET = true;
  try {
    // P1-2: quét song song theo nhóm (tối đa QUET_SONG_SONG coin/lượt) thay cho quét
    // tuần tự + nghỉ 350ms/coin. quetCoin đã tự bắt lỗi từng coin (trả null) nên 1 coin
    // lỗi không hỏng cả vòng; PAPER_BOT.tick() vẫn chạy sau khi đủ tín hiệu.
    const coins = [...new Set([...SETTINGS.watchlist, ...danhSachCoinTinHieu()])];
    /* H7: tính FlowDB.flowWindow(30) + DataHub.stats() 1 lần/vòng quét rồi
     * truyền vào mọi phanTichCoin (trước đây mỗi coin tính lại 1 lần).
     * Tính lỗi → ctx null, mỗi coin tự tính như cũ (không đổi kết quả). */
    let ctxQuet = null;
    try {
      if (window.DataHub && DataHub.isRunning()) {
        if (window.FlowDB && typeof FlowDB.init === "function") {
          await FlowDB.init();
          ctxQuet = { fw30: await FlowDB.flowWindow(30), stats: DataHub.stats() };
        } else {
          ctxQuet = { fw30: null, stats: DataHub.stats() };
        }
      }
    } catch (e) { ctxQuet = null; }
    for (let i = 0; i < coins.length; i += QUET_SONG_SONG) {
      await Promise.allSettled(coins.slice(i, i + QUET_SONG_SONG).map((coin) => quetCoin(coin, false, ctxQuet)));
    }
    // v2.11.0: quét cả coin user thêm trên màn hình Tín hiệu (ngoài watchlist trạm)
    // sau khi có đủ tín hiệu → cho bot quét
    PAPER_BOT?.tick();
  } finally { DANG_QUET = false; }
  $("#last-scan") && ($("#last-scan").textContent = "Quét xong " + fmtGio(Date.now()));
}

/* ---------- Tự động chấm điểm hết hạn 15m (v2.14.1, v2.17.1 rút còn 15m) ----------
   Trước đây JOURNAL.chamDiemTatCa() chỉ chạy khi user bấm nút "Chấm điểm" thủ công
   (hoặc ở collector trạm), nên tín hiệu cũ trên trình duyệt vẫn "Đang theo dõi" mãi
   dù đã quá cửa sổ 15m. Chạy nền, giới hạn 15 phút/lần để nhẹ API nến. */
const JOURNAL_TUCHAM_KEY = "siro_journal_tucham";
function coTheTuChamJournal(now) {
  try {
    if (typeof JOURNAL === "undefined" || !JOURNAL.all) return false;
    const cho = JOURNAL.all().filter(r => r.trangThai === "dang_theo_doi");
    if (!cho.length) return false;
    const lanCuoi = +(localStorage.getItem(JOURNAL_TUCHAM_KEY) || 0);
    return (now || Date.now()) - lanCuoi >= 15 * 60e3;
  } catch (e) { return false; }
}
async function tuDongChamDiem() {
  if (!coTheTuChamJournal()) return;
  try { localStorage.setItem(JOURNAL_TUCHAM_KEY, String(Date.now())); } catch (e) {}
  try {
    await JOURNAL.chamDiemTatCa();
    if (SCREEN_HIENTAI === "sotinhieu" && typeof renderSoTinHieu === "function") renderSoTinHieu($("#screen-root"));
  } catch (e) { console.warn("[journal] tự chấm điểm lỗi:", (e && e.message) || e); }
}

/* ---------- Header trạng thái ---------- */
function veHeaderStatus() {
  const box = $("#conn-status");
  if (!box) return;
  box.innerHTML = "";
  for (const s of ["BINANCE", "OKX", "MEXC"]) {
    const st = ConnState.get(s);
    box.appendChild(el("span", { class: "conn-item", title: st.note || "" },
      el("span", { class: `dot ${st.status === "on" ? "on" : st.status === "retry" ? "retry" : "off"}` }),
      s === "BINANCE" ? "Binance" : s === "OKX" ? "OKX" : "MEXC"));
  }
  capNhatConnCard();
}

/* ---------- Đồng hồ giờ VN ---------- */
function veDongHo() {
  const c = $("#clock-vn");
  if (c) c.textContent = new Date().toLocaleTimeString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }) + " VN";
}

/* ---------- Đăng nhập qua Telegram (v2.17.6) ---------- */
function veTgLogin() {
  const c = $("#tg-login");
  if (!c) return;
  if (typeof TG_LOGIN !== "undefined" && TG_LOGIN && TG_LOGIN.tgId) {
    c.textContent = "✈️ Telegram • " + TG_LOGIN.tgId;
    c.title = "Đã đăng nhập qua Telegram (mở bằng link kèm mã từ bot @trademrbit_bot)";
  } else {
    c.textContent = "";
    c.title = "";
  }
}

/* ---------- Khởi động ---------- */
function boot() {
  // v2.17.6: hiện trạng thái đăng nhập Telegram (nếu mở bằng link kèm mã)
  try { veTgLogin(); } catch (e) {}
  // v2.15.0: cầu nối trình duyệt → trạm 24/7 → WhatsApp (bọc JOURNAL.ghiNhan)
  try { if (typeof BRIDGE !== "undefined") BRIDGE.khoiDong(); } catch (e) {}
  // v2.14.0: feature flag NN off|shadow (MRBIT_NEURAL_CODING_01 §4 P0) — đọc từ SETTINGS
  try { if (typeof NN !== "undefined") NN.datCheDo((typeof SETTINGS !== "undefined" && SETTINGS.nnCheDo) || "shadow"); } catch (e) {}
  // v2.13.0: nạp trọng số NN (shadow mode — thiếu file thì bỏ qua)
  // v2.17.1 (A19): BỎ buChoCache — xác suất chỉ từ assessment hợp lệ tại thời
  // điểm inference; không bù dự báo vào sự kiện cũ
  fetch("assets/nn-weights.json").then(r => r.ok ? r.json() : null).then(j => {
    if (j && typeof NN !== "undefined" && NN.napTrongSo(j)) {
      console.log("[NN] đã nạp trọng số", NN.thongTin());
    }
  }).catch(() => {});
  // Sidebar
  const nav = $("#nav-list");
  for (const [id, s] of Object.entries(SCREENS)) {
    nav.appendChild(el("div", { class: "nav-item", "data-screen": id, onclick: () => { location.hash = `#/${id}`; } },
      el("span", { class: "nav-emoji" }, s.emoji), el("span", { class: "nav-text" }, s.ten)));
  }
  $("#btn-settings").addEventListener("click", moCaiDat);

  // PriceHub
  PRICE_HUB = new PriceHub(SETTINGS.watchlist);
  PRICE_HUB.onTick((san, coin, info) => {
    capNhatGiaTick(san, coin, info);
    if (info?.gia) PAPER_BOT?.onTick(coin, info.gia, san);
    if (typeof capNhatTicketGia === "function") capNhatTicketGia(san, coin);
    if (san === "BINANCE" && typeof capNhatChartTick === "function") capNhatChartTick(coin, info?.gia);
  });
  PRICE_HUB.start();

  // Bot
  PAPER_BOT = new PaperBot();
  if (PAPER_BOT.config.enabled) PAPER_BOT.start();

  // Sự kiện
  document.addEventListener("siro:conn", veHeaderStatus);
  document.addEventListener("siro:botlog", () => { if (SCREEN_HIENTAI === "bot") veBotLogs(); });
  document.addEventListener("siro:botpos", () => { if (SCREEN_HIENTAI === "bot") { veBotPositions(); veBotHistory(); veEquity(); } });
  document.addEventListener("siro:rag", (e) => {
    if (SCREEN_HIENTAI === "ragauto" && e.detail?.coin === RAG.coinDangChon) veRagRun(e.detail);
    if (SCREEN_HIENTAI === "tongquan" && e.detail?.trangThai === "done") veGoiYHero();
  });
  document.addEventListener("siro:tradeClose", () => {
    if (SCREEN_HIENTAI === "tuhoc") renderTuHoc($("#screen-root"));
  });
  window.addEventListener("hashchange", dieuHuong);

  // Real-time chart: phân tích lại coin đang xem mỗi 60s
  setInterval(() => {
    if (SCREEN_HIENTAI === "bieudo" && !document.hidden) quetCoin(CHART_COIN, true);
  }, 60e3);
  // Heatmap thanh lý: tự làm mới khi đang mở màn hình (real-time)
  setInterval(() => {
    if (SCREEN_HIENTAI === "heatmap" && typeof capNhatHeatmapUI === "function") capNhatHeatmapUI(true);
  }, 60e3);

  // Derivatives: ghi nhận OI định kỳ cho ma trận OI×funding (v2.1.0)
  if (typeof khoiDongDerivatives === "function") khoiDongDerivatives();

  // Render đầu tiên
  dieuHuong();
  veHeaderStatus();
  veDongHo();
  setInterval(veDongHo, 1000);
  setInterval(capNhatPhienBar, 30e3);
  setInterval(() => { if (SCREEN_HIENTAI === "bot") { veBotPositions(); veEquity(); } }, 5e3);

  // Lịch kinh tế nạp nền (cho engine/bot né tin ★★★) + làm mới mỗi 15 phút — không force: cache RAM 5' + HTTP cache lo độ tươi
  taiLichKinhTe().catch(() => {});
  setInterval(() => taiLichKinhTe().catch(() => {}), 15 * 60e3);

  // Quét tín hiệu ngay và định kỳ
  quetTatCa();
  setInterval(quetTatCa, SETTINGS.refreshTinHieuSec * 1000);
  // v2.14.1: tự chấm điểm hết hạn 15m cho journal trình duyệt (không chờ bấm nút thủ công)
  tuDongChamDiem();
  setInterval(tuDongChamDiem, 15 * 60e3);
  // Whale score BTC nền cho bot (nếu bật xác nhận cá mập)
  setInterval(() => {
    if (PAPER_BOT?.config?.whaleXacNhan) {
      for (const c of PAPER_BOT.config.symbols.slice(0, 3)) {
        tinhWhaleScore(c).then(w => WHALE_CACHE.set(c, w)).catch(() => {});
      }
    }
  }, 5 * 60e3);
}

document.addEventListener("DOMContentLoaded", boot);
