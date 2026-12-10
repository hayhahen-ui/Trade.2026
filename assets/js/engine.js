/* ============================================================
 * Trade.2026 — Engine tín hiệu đa khung thời gian (4H → 1H → 15m)
 * Quy trình 5 bước của Mr.Bit:
 *   1. Chờ giá về vùng quan trọng trên khung lớn (POI: OB/FVG)
 *   2. Quan sát cú QUÉT THANH KHOẢN (stop hunt / spring)
 *   3. Xuống khung nhỏ chờ CHoCH thật (body close, có sweep trước, IDM)
 *   4. Vào lệnh tại retest POI / vùng Fibo OTE — SL sau wick sweep — TP theo RR
 *   5. Quản lý lệnh: dời SL về hòa vốn khi +1R
 * Máy trạng thái: wait_bias → wait_sweep → wait_choch → wait_retest
 *                → retest_in_progress → alert_ready | invalidated
 * ============================================================ */
"use strict";

const SIGNAL_CACHE = new Map(); // coin → kết quả phân tích mới nhất

const PHASE_LABELS = {
  wait_bias: "Chờ xu hướng rõ",
  wait_sweep: "Chờ quét thanh khoản",
  wait_choch: "Chờ CHoCH xác nhận",
  wait_retest: "Chờ hồi về POI",
  retest_in_progress: "Đang retest POI",
  alert_ready: "SẴN SÀNG VÀO LỆNH",
  invalidated: "Setup bị vô hiệu",
};

/* B-06: bỏ nến forming (nến cuối chưa đóng) — mọi đầu vào cấu trúc chỉ dùng
 * nến ĐÃ ĐÓNG để swing/CHoCH/OB/FVG/EMA/RSI/ATR không repaint. */
function nenDaDong(nen) {
  return nen.length > 1 ? nen.slice(0, -1) : nen;
}

/* H3: cache nến 4h/1h trong RAM — trình duyệt quét lại mỗi 3' trong cùng phiên.
 * Quy tắc đúng đắn: hetHan = openTime nến cuối (forming) + độ dài khung; trước
 * hetHan tập nến ĐÃ ĐÓNG không đổi. 15m KHÔNG cache (trigger cần nến tươi + `gia`
 * lấy từ close nến 15m forming). Nến forming trong mảng cache có close cũ —
 * vô hại vì B-06 đã bỏ nến forming khỏi mọi đầu vào cấu trúc 4h/1h. */
const KLINE_CACHE = new Map(); // "COIN|interval|limit" -> { nen, hetHan }
const KLINE_CACHE_MS = { "4h": 4 * 3600e3, "1h": 3600e3 };
async function layNen(coin, interval, limit) {
  const ms = KLINE_CACHE_MS[interval];
  if (!ms) return fetchKlines(coin, interval, limit);
  const k = coin + "|" + interval + "|" + (limit || 260);
  const e = KLINE_CACHE.get(k);
  if (e && Date.now() < e.hetHan) return e.nen.slice(); // copy nông: engine không được sửa mảng cache
  const nen = await fetchKlines(coin, interval, limit);
  if (Array.isArray(nen) && nen.length) {
    const last = nen[nen.length - 1];
    if (last && typeof last.openTime === "number") KLINE_CACHE.set(k, { nen, hetHan: last.openTime + ms });
  }
  return nen;
}

async function phanTichCoin(coin, ctx, opts) {
  // 1) Tải nến 3 khung song song — H3: 4h/1h dùng cache, 15m luôn tươi.
  // H7: ctx (tính 1 lần/vòng quét) mang fw30 + stats; không có thì tự tính như cũ.
  // 10/12/2026 (P0): opts.ghiJournal === false → không tự ghi journal (đường trạm).
  const [c4h, c1h, c15] = await Promise.all([
    layNen(coin, TIMEFRAMES.HTF.binance, TIMEFRAMES.HTF.limit),
    layNen(coin, TIMEFRAMES.MTF.binance, TIMEFRAMES.MTF.limit),
    fetchKlines(coin, TIMEFRAMES.LTF.binance, TIMEFRAMES.LTF.limit),
  ]);
  if (!c15.length || !c1h.length || !c4h.length) throw new Error("Thiếu dữ liệu nến");

  // B-06: nến ĐÃ ĐÓNG (bỏ nến cuối chưa đóng) cho mọi đầu vào cấu trúc.
  const c4hD = nenDaDong(c4h);
  const c1hD = nenDaDong(c1h);
  const c15D = nenDaDong(c15);

  const gia = c15[c15.length - 1].close;
  const canhBao = [];

  /* ---------- KHUNG 4H: bias ---------- */
const ct4h = phanTichCauTruc(c4hD, TIMEFRAMES.HTF.swingL);
const closes4h = c4hD.map(c => c.close);
  const ema200_4h = emaLast(closes4h, 200);
  const ema50_4h = emaLast(closes4h, 50);
  let htfBias = "range";
  const ctBias = ct4h.bias;
  const emaBias = ema200_4h ? (gia > ema200_4h ? "bullish" : "bearish") : null;
  if (ctBias.startsWith("bullish") && emaBias === "bullish") htfBias = "bullish";
  else if (ctBias.startsWith("bearish") && emaBias === "bearish") htfBias = "bearish";
  else if (ctBias.startsWith("bullish") || (ctBias === "range" && emaBias === "bullish" && ema50_4h > ema200_4h)) htfBias = "bullish-yếu";
  else if (ctBias.startsWith("bearish") || (ctBias === "range" && emaBias === "bearish" && ema50_4h < ema200_4h)) htfBias = "bearish-yếu";

  const side = htfBias.startsWith("bullish") ? "long" : htfBias.startsWith("bearish") ? "short" : null;

  /* ---------- KHUNG 1H: bối cảnh POI + volume ---------- */
const ct1h = phanTichCauTruc(c1hD, TIMEFRAMES.MTF.swingL);
const ob1h = timOrderBlocks(c1hD);
const fvg1h = timFVG(c1hD);
const vp = volumeProfile(c1hD.slice(-120));
  const range1h = dealingRange(ct1h, gia);
  const eq1h = timEqualLevels(ct1h);

  /* ---------- KHUNG 15m: trigger ---------- */
const ct15 = phanTichCauTruc(c15D, TIMEFRAMES.LTF.swingL);
const ob15 = timOrderBlocks(c15D);
const fvg15 = timFVG(c15D);
const sweep = timSweepGanNhat(c15D, ct15);
  const sweepDungPhia = sweep && side && sweep.phia === side ? sweep : null;
const choch = timChoCh(c15D, ct15, sweepDungPhia, TIMEFRAMES.LTF.swingL);
const idm = choch ? kiemTraIDM(c15D, choch, sweepDungPhia) : false;
const rsi15 = rsiReversal(c15D.map(c => c.close), c15D.map(c => c.high), c15D.map(c => c.low));

  /* ---------- Cấu trúc thị trường 18-phút (v2.6.0) ----------
   * 3 trạng thái TĂNG/GIẢM/ĐI NGANG trên 4H (xu hướng chính) + 1H (bối cảnh) + 15m (trigger).
   * - NGUYÊN TẮC BẤT BIẾN: không bao giờ giao dịch ngược lại với cấu trúc.
   * - CHoCH 1H ngược hướng tín hiệu = "Change of Character" — cảnh báo đảo chiều sớm
   *   (bài học Kaizen v2.5.1: 4 LONG thua khi bias 4H còn bullish nhưng cấu trúc đã đảo). */
  const ttHTF = danhGiaTrangThai(ct4h);
  const ttMTF = danhGiaTrangThai(ct1h);
  const ttLTF = danhGiaTrangThai(ct15);
const sweep1h = timSweepGanNhat(c1hD, ct1h);
const choch1h = sweep1h ? timChoCh(c1hD, ct1h, sweep1h, TIMEFRAMES.MTF.swingL) : null;
  const nguocCauTruc = !!(side && ttHTF.huong && ttHTF.huong !== side);
  const chochNguoc = !!(side && choch1h && ((side === "long" && choch1h.phia === "short") || (side === "short" && choch1h.phia === "long")));
  const dongPha3Khung = !!(side && ttHTF.huong === side && ttMTF.huong === side && ttLTF.huong === side);
  const cauTruc = { htf: ttHTF.trangThai, mtf: ttMTF.trangThai, ltf: ttLTF.trangThai, quyTacHTF: ttHTF.quyTac, nguocCauTruc, chochNguoc, dongPha3Khung };

  /* ---------- POI ---------- */
  const poi = side ? chonPOI({
    phia: side, chochLTF: choch, obLTF: ob15, obMTF: ob1h,
    fvgLTF: fvg15, fvgMTF: fvg1h, sweep: sweepDungPhia, gia,
  }) : null;

  /* ---------- Máy trạng thái ---------- */
  const atr15 = atrLast(c15D, 14) || gia * 0.002;
  let phase = "wait_bias";
  let retest = null;
  if (side) {
    phase = "wait_sweep";
    if (sweepDungPhia) phase = "wait_choch";
    if (choch) {
      phase = "wait_retest";
      if (poi) {
        const [zLo, zHi] = poi.zone;
        const tol = (zHi - zLo) * 0.15 + atr15 * 0.1;
        const trongVung = gia >= zLo - tol && gia <= zHi + tol;
      // kiểm tra các nến ĐÃ ĐÓNG sau CHoCH đã chạm vùng chưa (FIX v2.0 + B-06: c15D đã bỏ nến forming)
        let chamVung = false, giuVung = false, xuyenThung = false;
      for (let i = choch.index + 1; i < c15D.length; i++) {
        const c = c15D[i];
          if (side === "long") {
            if (c.low <= zHi + tol) chamVung = true;
            if (chamVung && c.close > zHi) giuVung = true;
            if (c.close < zLo - atr15 * 0.5) { xuyenThung = true; break; }
          } else {
            if (c.high >= zLo - tol) chamVung = true;
            if (chamVung && c.close < zLo) giuVung = true;
            if (c.close > zHi + atr15 * 0.5) { xuyenThung = true; break; }
          }
        }
        if (xuyenThung) phase = "invalidated";
        else if (giuVung) { phase = "alert_ready"; retest = "held"; }
        else if (chamVung || trongVung) { phase = "retest_in_progress"; retest = "testing"; }
      }
    }
  }

  /* ---------- Kế hoạch giao dịch ---------- */
  let plan = null;
  // L-10: chỉ dựng plan khi ĐÃ CÓ CHoCH (trước đây dựng từ khi có sweep, dù chưa có CHoCH)
  if (side && poi && sweepDungPhia && choch) {
    const [zLo, zHi] = poi.zone;
    const entry = side === "long" ? zHi : zLo;            // mép vùng POI
    const entrySau = (zLo + zHi) / 2;                     // giữa vùng (limit 2)
    const buffer = atr15 * 0.25;
    const sl = side === "long"
      ? Math.min(sweepDungPhia.wick, zLo) - buffer
      : Math.max(sweepDungPhia.wick, zHi) + buffer;
    const risk = Math.abs(entry - sl);
    if (risk > 0) {
      let tp1 = side === "long" ? entry + risk * SETTINGS.risk.minRR : entry - risk * SETTINGS.risk.minRR;
      const tp2 = side === "long" ? entry + risk * SETTINGS.risk.preferRR : entry - risk * SETTINGS.risk.preferRR;
      // TP thanh khoản: EQH/EQL hoặc đỉnh/đáy 1H đối diện
      let tpLiq = null;
      if (side === "long") {
        const ung = [...eq1h.eqh.map(e => e.gia), ct1h.dinhCuoi?.price].filter(v => v && v > entry);
        tpLiq = ung.length ? Math.min(...ung) : null;
      } else {
        const ung = [...eq1h.eql.map(e => e.gia), ct1h.dayCuoi?.price].filter(v => v && v < entry);
        tpLiq = ung.length ? Math.max(...ung) : null;
      }
      // Fibo OTE trên chân sweep→đỉnh CHoCH
      const ote = choch ? fiboOTE(sweepDungPhia.wick, choch.mucPhaVo, side) : null;
      // L-04: RR THẬT — TP1 không được vượt qua mục tiêu thanh khoản gần nhất
      // (EQH/EQL, đỉnh/đáy 1H): nếu tpLiq gần hơn TP 1:minRR thì TP1 = tpLiq và
      // rr1 = RR tới thanh khoản (có thể < minRR → rrOk=false → không báo).
      if (tpLiq) tp1 = side === "long" ? Math.min(tp1, tpLiq) : Math.max(tp1, tpLiq);
      // B-15: rr1 tính từ giá ĐÃ làm tròn (lamTron) — như journal tính lại R từ
      // giá đã lưu. RR cũ tính từ giá chưa làm tròn, lệch ~0,01-0,02 ở coin giá thấp.
      const eR = lamTron(entry), sR = lamTron(sl), tR = lamTron(tp1);
      const riskR = Math.abs(eR - sR);
      const rr1 = riskR > 0 ? +(Math.abs(tR - eR) / riskR).toFixed(2) : 0;
      const rrLiq = tpLiq ? Math.abs(tpLiq - entry) / risk : null;
      // Sizing theo vốn paper
      const von = (typeof PAPER_BOT !== "undefined" && PAPER_BOT?.state?.balance) || SETTINGS.risk.vonBanDau;
      const riskUsdt = von * SETTINGS.risk.riskPct / 100;
      const qty = riskUsdt / risk;
      plan = {
        side, entry: lamTron(entry), entrySau: lamTron(entrySau), sl: lamTron(sl),
        tp1: lamTron(tp1), tp2: lamTron(tp2), tpLiq: tpLiq ? lamTron(tpLiq) : null,
        rr1, rr2: SETTINGS.risk.preferRR, rrLiq: rrLiq ? +rrLiq.toFixed(2) : null,
        risk: lamTron(risk), ote,
        sizing: { riskUsdt: +riskUsdt.toFixed(2), qty: +qty.toFixed(6), giaTri: +(qty * entry).toFixed(2) },
      };
    }
  }

  /* ---------- Checklist chấm điểm ---------- */
  const kz = dangKillzone();
  const checklist = [];
  const push = (id, ten, dat, diem, max, ghiChu) => checklist.push({ id, ten, dat, diem, max, ghiChu });

  // 1. HTF bias (25)
  let dHtf = 0;
  if (htfBias === "bullish" || htfBias === "bearish") dHtf = CHECKLIST_WEIGHTS.htf_bias;
  else if (htfBias.endsWith("yếu")) dHtf = 15;
  push("htf_bias", "Xu hướng 4H rõ ràng", dHtf > 0, dHtf, CHECKLIST_WEIGHTS.htf_bias,
    `Cấu trúc: ${ctBias} · EMA200: ${emaBias || "—"}${ema200_4h ? ` (${fmtGia(ema200_4h)})` : ""}`);

  // 2. POI + discount/premium đúng phía (15)
  let dPoi = 0, ghiPoi = "Chưa có POI";
  if (poi) {
    dPoi = 8; ghiPoi = `${poi.nguon} [${fmtGia(poi.zone[0])} – ${fmtGia(poi.zone[1])}]`;
    if (range1h) {
      const dungVung = (side === "long" && range1h.vung === "discount") || (side === "short" && range1h.vung === "premium");
      if (dungVung) { dPoi = CHECKLIST_WEIGHTS.poi_context; ghiPoi += ` · Giá ở ${range1h.vung} ✓`; }
      else ghiPoi += ` · Giá ở ${range1h.vung} (${range1h.viTriPct}%)`;
    }
  }
  push("poi_context", "POI chất lượng + đúng vùng giá", dPoi >= 8, dPoi, CHECKLIST_WEIGHTS.poi_context, ghiPoi);

  // 3. Quét thanh khoản (20)
  push("liquidity_sweep", "Đã quét thanh khoản (stop hunt)", !!sweepDungPhia,
    sweepDungPhia ? CHECKLIST_WEIGHTS.liquidity_sweep : 0, CHECKLIST_WEIGHTS.liquidity_sweep,
    sweepDungPhia ? `Sweep ${sweepDungPhia.phia === "long" ? "đáy" : "đỉnh"} ${fmtGia(sweepDungPhia.mucQuet)} · wick ${fmtGia(sweepDungPhia.wick)}` : "Chưa có cú quét đúng hướng");

  // 4. CHoCH thật (15)
  let dChoch = 0, ghiChoch = "Chưa có CHoCH";
  if (choch) {
    dChoch = 5;
    ghiChoch = `CHoCH ${choch.phia} tại ${fmtGia(choch.mucPhaVo)}`;
    if (choch.bodyClose) { dChoch += 5; ghiChoch += " · body close ✓"; } else ghiChoch += " · chỉ wick ⚠";
    if (idm) { dChoch += 5; ghiChoch += " · IDM ✓"; }
  }
  push("fvg_quality", "CHoCH thật (lọc CHoCH giả)", dChoch >= 10, dChoch, CHECKLIST_WEIGHTS.fvg_quality, ghiChoch);

  // 5. Xác nhận khung nhỏ / retest (15)
  let dLtf = 0;
  if (retest === "held") dLtf = CHECKLIST_WEIGHTS.ltf_confirmation;
  else if (retest === "testing") dLtf = 7;
  push("ltf_confirmation", "Retest giữ vùng POI", dLtf >= 15, dLtf, CHECKLIST_WEIGHTS.ltf_confirmation,
    retest === "held" ? "Đã chạm POI và bật lại đúng hướng" : retest === "testing" ? "Giá đang trong vùng POI" : "Chưa hồi về POI");

  // 6. Risk/Reward (10) — L-04: RR thật, kiểm tra CẢ rr1 (tới TP1) VÀ rrLiq
  // (tới thanh khoản): tpLiq gần mà rr1 vẫn = minRR thì vẫn là RR giả.
  const rrOk = plan && plan.rr1 >= SETTINGS.risk.minRR && (plan.rrLiq == null || plan.rrLiq >= SETTINGS.risk.minRR);
  push("risk_reward", `R:R ≥ 1:${SETTINGS.risk.minRR}`, !!rrOk, rrOk ? CHECKLIST_WEIGHTS.risk_reward : 0,
    CHECKLIST_WEIGHTS.risk_reward, plan ? `RR kế hoạch 1:${plan.rr1}${plan.rrLiq ? ` · tới thanh khoản 1:${plan.rrLiq}` : ""}` : "Chưa dựng được kế hoạch");

  let score = checklist.reduce((a, c) => a + c.diem, 0);
  if (kz.active && side) { score += KILLZONE_BONUS; }
  score = clamp(score, 0, 100);

  /* ---------- Cảnh báo bổ sung ---------- */
  if (side === "long" && rsi15.rsi >= 70) canhBao.push(`RSI 15m ${fmtSo(rsi15.rsi, 0)} — quá mua, cẩn trọng đu đỉnh`);
  if (side === "short" && rsi15.rsi <= 30) canhBao.push(`RSI 15m ${fmtSo(rsi15.rsi, 0)} — quá bán, cẩn trọng bán đáy`);
  if (rsi15.reversal === "positive" && side === "short") canhBao.push("RSI có đảo chiều dương (thiên tăng) — ngược hướng SHORT");
  if (rsi15.reversal === "negative" && side === "long") canhBao.push("RSI có đảo chiều âm (thiên giảm) — ngược hướng LONG");
  if (range1h && side === "long" && range1h.vung === "premium") canhBao.push(`Giá ở PREMIUM (${range1h.viTriPct}%) — LONG kém tối ưu, chờ hồi về discount`);
  if (range1h && side === "short" && range1h.vung === "discount") canhBao.push(`Giá ở DISCOUNT (${range1h.viTriPct}%) — SHORT kém tối ưu, chờ hồi lên premium`);
  if (!kz.active) canhBao.push("Ngoài killzone/giờ vàng — thanh khoản thấp, tín hiệu dễ nhiễu");
  if (vp && Math.abs(gia - vp.poc) / gia < 0.004) canhBao.push(`Giá sát POC ${fmtGia(vp.poc)} — vùng tranh chấp, chờ thoát khỏi POC`);
  // Lịch kinh tế: né tin ★★★ (quy tắc ±30 phút)
  if (typeof CAL !== "undefined" && CAL.rows?.length) {
    const sap = suKienSapToi(CAL.rows, Date.now(), 6);
    if (sap.vungTin) canhBao.push(`🚨 ĐANG trong vùng tin ★★★ (${sap.vungTin.iso} · ${sap.vungTin.suKien}) — không vào lệnh mới ±30 phút`);
    else if (sap.nextBig && sap.nextBig.ts - Date.now() < 60 * 60e3) canhBao.push(`⏰ Tin ★★★ ${sap.nextBig.iso} · ${sap.nextBig.suKien} sau ${fmtDemNguoc(sap.nextBig.ts - Date.now())} — tránh mở lệnh sát giờ tin`);
  }

  /* ---------- Dòng tiền (DataHub + FlowDB master data) — mapping vào phân tích ----------
   * Ưu tiên MASTER DATA: FlowDB gồm dữ liệu live của tab + trạm 24/7 (OKX/Hyperliquid
   * thu liên tục trên server kể cả khi tắt máy). Fallback về điểm live RAM nếu chưa đủ.
   * Từ v2.4.2: cộng thêm lịch sử 12h (Binance whale/taker + CoinEx thanh lý từ 01/01/2026)
   * để mỗi lượt quét tín hiệu đều tổng hợp dòng tiền toàn bộ năm. */
  let dongTien = null;
  try {
    if (window.DataHub && DataHub.isRunning()) {
      let fs = DataHub.flowScore(coin), nguonDiem = "live";
      try {
        if (window.FlowDB && typeof FlowDB.init === "function") {
          await FlowDB.init();
          const fw30 = (ctx && ctx.fw30) ? ctx.fw30 : await FlowDB.flowWindow(30);
          const pc = fw30.perCoin[coin];
          if (pc && pc.count >= 3) {
            fs = await FlowDB.flowScore(coin, fw30);
            nguonDiem = "master";
          }
        }
      } catch (e2) {}
      // Lịch sử 12h: nạp 1 lần rồi cache (không chặn nếu đang tải)
      let ls12h = null;
      try {
        if (typeof DataHub.taiLichSu12h === "function") {
          DataHub.taiLichSu12h(); // kích hoạt nạp nền, không await
          if (typeof DataHub.flowScore12h === "function") ls12h = DataHub.flowScore12h(coin, 5);
        }
      } catch (e3) {}
      const st = (ctx && ctx.stats) ? ctx.stats : DataHub.stats();
      const cs = st?.coinStats?.[coin] || null;
      const tl = window.DataHubBridge ? DataHubBridge.thanhLyGanDay(coin, 15) : null;
      const dhGia = DataHub.prices()?.[coin]?.gia ?? null;
      dongTien = {
        score: fs, nguon: nguonDiem,
        huong: fs >= 15 ? "mua" : fs <= -15 ? "bán" : "trung lập",
        lenhLon: cs ? { count: cs.count, buy: cs.buy, sell: cs.sell, net: cs.buy - cs.sell } : null,
        thanhLy15p: tl,
        giaDataHub: dhGia,
        lichSu12h: ls12h,
        dongThuan: side ? ((side === "long" && fs >= 15) || (side === "short" && fs <= -15)) : null,
        nguoc: side ? ((side === "long" && fs <= -15) || (side === "short" && fs >= 15)) : null,
      };
      // Lịch sử 12h đồng thuận/ngược hướng → cộng/trừ thêm vào nhận định
      if (ls12h && side) {
        const lsDong = (side === "long" && ls12h.score >= 15) || (side === "short" && ls12h.score <= -15);
        const lsNguoc = (side === "long" && ls12h.score <= -15) || (side === "short" && ls12h.score >= 15);
        dongTien.lsDongThuan = lsDong; dongTien.lsNguoc = lsNguoc;
        if (lsNguoc) canhBao.push(`🌊 Lịch sử 12h (${ls12h.soKhung} khung) NGƯỢC hướng (điểm ${ls12h.score > 0 ? "+" : ""}${ls12h.score}) — dòng tiền năm 2026 đang đi chiều khác`);
      }
      if (dongTien.nguoc) canhBao.push(`🌊 Dòng tiền ${nguonDiem === "master" ? "master data" : "real-time"} NGƯỢC hướng (điểm ${fs > 0 ? "+" : ""}${fs}${cs ? `, lệnh lớn mua ${fmtUsd(cs.buy)} / bán ${fmtUsd(cs.sell)}` : ""})`);
      // L-14: cảnh báo này là về biến động NGẮN HẠN trong lúc quét đang diễn ra
      // (đừng vào lệnh lúc thị trường đang giật) — khác với điểm dòng tiền
      // contrarian (LIQ_CONTRARIAN): thanh lý nhiều = áp lực đã xả, nghiêng hướng ngược lại.
      if (tl && tl.tong > 20e6) canhBao.push(`💥 Thanh lý mạnh 15 phút qua ${fmtUsd(tl.tong)} (long ${fmtUsd(tl.long)} / short ${fmtUsd(tl.short)}) — đang quét thanh khoản, chờ ổn định`);
      if (dhGia && gia && Math.abs(dhGia - gia) / gia > 0.004) canhBao.push(`Giá lệch giữa các sàn ${fmtPct((dhGia - gia) / gia * 100)} — kiểm tra lại trước khi vào`);
    }
  } catch (e) {}

  /* ---------- Liquidation Heatmap — nam châm giá (mapping vào phân tích) ---------- */
  let heatmap = null;
  try {
    if (typeof heatmapChoEngine === "function") {
      heatmap = await heatmapChoEngine(coin);
      if (heatmap?.namCham) {
        const nc = heatmap.namCham;
        if (nc.huong === "len" && nc.cumGanNhatTren)
          canhBao.push(`🧲 Nam châm thanh lý PHÍA TRÊN tại ${fmtGia(nc.cumGanNhatTren.mid)} (${fmtUsd(nc.cumGanNhatTren.usd)}) — giá dễ bị hút lên quét cụm này`);
        else if (nc.huong === "xuong" && nc.cumGanNhatDuoi)
          canhBao.push(`🧲 Nam châm thanh lý PHÍA DƯỚI tại ${fmtGia(nc.cumGanNhatDuoi.mid)} (${fmtUsd(nc.cumGanNhatDuoi.usd)}) — giá dễ bị hút xuống quét cụm này`);
        if (side === "long" && nc.huong === "xuong") canhBao.push("Heatmap nghiêng HÚT XUỐNG — LONG dễ bị quét, ưu tiên chờ quét cụm dưới xong mới vào");
        if (side === "short" && nc.huong === "len") canhBao.push("Heatmap nghiêng HÚT LÊN — SHORT dễ bị quét, ưu tiên chờ quét cụm trên xong mới vào");
      }
    }
  } catch (e) {}

  /* TP nam châm: cụm thanh lý lớn gần nhất theo hướng lệnh làm mục tiêu bổ sung */
  if (plan && heatmap?.namCham) {
    const nc = heatmap.namCham;
    const cum = plan.side === "long" ? nc.cumGanNhatTren : nc.cumGanNhatDuoi;
    if (cum) {
      const rrNC = plan.risk > 0 ? Math.abs(cum.mid - plan.entry) / plan.risk : null;
      plan.tpNamCham = lamTron(cum.mid);
      plan.rrNamCham = rrNC ? +rrNC.toFixed(2) : null;
      plan.usdNamCham = cum.usd;
    }
  }

  /* Dòng tiền đồng thuận/ngược → tinh chỉnh điểm hợp lưu (±5) TRƯỚC khi chấm verdict
   * Lịch sử 12h (toàn bộ 2026): đồng thuận +3, ngược −3 — đảm bảo mỗi lượt quét
   * đều tổng hợp dòng tiền năm 2026, không chỉ real-time. */
  if (dongTien) {
    if (dongTien.dongThuan) score = clamp(score + 5, 0, 100);
    else if (dongTien.nguoc) score = clamp(score - 5, 0, 100);
    if (dongTien.lsDongThuan) score = clamp(score + 3, 0, 100);
    else if (dongTien.lsNguoc) score = clamp(score - 3, 0, 100);
  }

  /* ---------- Cấu trúc thị trường → tinh chỉnh điểm hợp lưu (v2.6.0) ----------
   * Nguyên tắc bất biến từ lộ trình 18 phút: KHÔNG BAO GIỜ giao dịch ngược cấu trúc. */
  if (side) {
    if (cauTruc.nguocCauTruc) {
      score = clamp(score - 12, 0, 100);
      canhBao.push(`🏯 Cấu trúc 4H đang ${cauTruc.htf} — tín hiệu ${side.toUpperCase()} NGƯỢC cấu trúc thị trường. Nguyên tắc: không giao dịch ngược lại với cấu trúc.`);
    }
    if (cauTruc.chochNguoc) {
      score = clamp(score - 8, 0, 100);
      canhBao.push(`🔄 CHoCH ${choch1h.phia === "long" ? "tăng" : "giảm"} mới trên 1H — thị trường có thể đang đổi tính chất, ngược hướng ${side.toUpperCase()}.`);
    }
    if (cauTruc.dongPha3Khung) score = clamp(score + 5, 0, 100); // đồng pha đa khung = chìa khóa
  }

  /* ---------- Chất lượng Order Block (v2.7.0 — kiến thức "4 kiểu OB nên né") ----------
   * OB dỏm = nằm giữa vùng nhiễu / ngược xu hướng lớn / không có liquidity /
   * bị test quá nhiều lần. Chỉ đánh giá khi POI là OB (nguồn "OB ..."). */
  let chatLuongOB = null;
  if (poi && poi.nguon && poi.nguon.startsWith("OB") && side && typeof danhGiaChatLuongOB === "function") {
    const tangMTF = poi.tang === 3;
    const nenPOI = tangMTF ? c1h : c15;
    chatLuongOB = danhGiaChatLuongOB(poi, {
      side,
      choch: tangMTF ? choch1h : choch,
      sweep: tangMTF ? sweep1h : sweepDungPhia,
      ttHTF, eq: eq1h, atr: atr15, candles: nenPOI,
    });
    for (const cb of chatLuongOB.canhBao) canhBao.push(cb);
    if (chatLuongOB.xepLoai === "YẾU") score = clamp(score - 10, 0, 100);   // OB dỏm → phạt nặng
    else if (chatLuongOB.xepLoai === "KHỎE") score = clamp(score + 5, 0, 100); // OB chất lượng → thưởng
  }

  /* ---------- Bối cảnh nến (v2.8.0 — kiến thức "đọc nến") ----------
   * "Nến là tín hiệu, vị trí là độ cậy": mẫu nến chỉ có giá trị khi xuất hiện ĐÚNG CHỖ
   * (POI / S-R / swing), đúng hướng xu hướng, có volume xác nhận. */
  let chatLuongNen = null;
  if (side && typeof danhGiaNen === "function") {
    const khoa15 = [...ct15.highs.slice(-3), ...ct15.lows.slice(-3)].map(p => ({ gia: p.price }));
    chatLuongNen = danhGiaNen(c15, { side, poi, ttHTF, atr: atr15, khoa: khoa15 });
    if (chatLuongNen) {
      for (const cb of chatLuongNen.canhBao) canhBao.push(cb);
      if (chatLuongNen.xepLoai === "MẠNH") score = clamp(score + 5, 0, 100);       // nến xác nhận đúng chỗ
      else if (chatLuongNen.xepLoai === "CHỐNG LỆNH") score = clamp(score - 8, 0, 100); // nến chống lại lệnh
      else if (chatLuongNen.xepLoai === "YẾU") score = clamp(score - 3, 0, 100);
    }
  }

  /* ---------- Phái sinh: funding / OI / thanh lý / volatility (v2.1.0) ----------
   * Logic từ skills Vibe-Trading: perp-funding-basis, liquidation-heatmap,
   * volatility. Funding quá nóng ngược hướng lệnh → trừ điểm, contrarian → cộng. */
  let phaiSinh = null;
  try {
    if (typeof phanTichPhaiSinh === "function") {
      phaiSinh = await phanTichPhaiSinh(coin, { side, dongCua1h: c1h.map(c => c.close) });
      if (phaiSinh) {
        for (const cb of phaiSinh.canhBao) canhBao.push(cb);
        if (side && phaiSinh.dieuChinh) score = clamp(score + phaiSinh.dieuChinh, 0, 100);
      }
    }
  } catch (e) {}

  /* ---------- Verdict ---------- */
  let verdict = "NO_TRADE";
  if (!side) verdict = "NO_TRADE";
  else if (phase === "invalidated") verdict = "NO_TRADE";
  // L-10: chỉ báo LONG/SHORT khi phase = alert_ready (retest giữ vùng) — đang
  // retest (retest_in_progress) thì chỉ là PREPARE, không báo. L-04: kèm rrOk
  // (RR thật ≥ 1:minRR, đã tính tới tpLiq) — RR thật không đạt thì không báo.
  else if (score >= VERDICT.ALERT && phase === "alert_ready" && rrOk) verdict = side === "long" ? "LONG" : "SHORT";
  else if (score >= VERDICT.PREPARE) verdict = "PREPARE";
  else if (side && !choch) verdict = "WAIT_CONFIRM";

  const ketQua = {
    coin, gia, time: Date.now(), dongTien, heatmap, phaiSinh,
    htf: { bias: htfBias, ctBias, ema200: ema200_4h, ema50: ema50_4h, dinh: ct4h.dinhCuoi?.price, day: ct4h.dayCuoi?.price },
    mtf: { obCount: ob1h.filter(o => !o.mitigated).length, poc: vp?.poc, hvn: vp?.hvn || [], range: range1h, eq: eq1h },
    ltf: { sweep: sweepDungPhia, choch, idm, rsi: rsi15, atr: atr15 },
    side, phase, phaseLabel: PHASE_LABELS[phase], retest,
    score, checklist, verdict, killzone: kz, canhBao, cauTruc, chatLuongOB, chatLuongNen,
    poi, plan,
    candles15: c15.slice(-90),
    ob15: ob15.filter(o => !o.mitigated).slice(-4),
    fvg15: fvg15.filter(g => !g.filled).slice(-4),
  };
  SIGNAL_CACHE.set(coin, ketQua);
  /* v2.17.1 (A03): chụp snapshot đặc trưng v2 + provenance TẠI THỜI ĐIỂM PHÁT
   * TÍN HIỆU — journal lưu copy, trainer chỉ đọc snapshot đã lưu. */
  try {
    if (typeof NN !== "undefined" && NN.taoSnapshotDacTrung) {
      const nenDongCuoi = (nen, khungMs) => {
        const now = Date.now();
        for (let i = nen.length - 1; i >= 0; i--)
          if (nen[i].openTime + khungMs <= now) return nen[i];
        return null;
      };
      const prov = [
        ["4h", c4h, 4 * 3600e3], ["1h", c1h, 3600e3], ["15m", c15, 15 * 60e3],
      ].map(([khung, nen, ms]) => {
        const n = nenDongCuoi(nen, ms);
        return n ? { khung, openTime: n.openTime, closeTime: n.openTime + ms, availableAt: Date.now() } : null;
      }).filter(Boolean);
      ketQua.featureSnapshot = NN.taoSnapshotDacTrung(ketQua, prov);
    }
  } catch (e) {}
  /* v2.14.0: NN shadow qua hợp đồng assessment (MRBIT_NEURAL_CODING_01 §6.4) —
   * chỉ quan sát, KHÔNG ảnh hưởng điểm/verdict. nnXacSuat giữ lại để tương thích. */
  try {
    if (typeof NN !== "undefined") {
      const dg = NN.danhGia(ketQua);
      ketQua.nnDanhGia = dg;
      if (dg.p != null) ketQua.nnXacSuat = dg.p;
    }
  } catch (e) {}
  /* v2.2.0: tự ghi nhận tín hiệu LONG/SHORT vào Nhật ký để chấm điểm & học Kaizen.
   * 10/12/2026 (P0): opts.ghiJournal === false → KHÔNG ghi (collector tự ghi một
   * lần sau hook bot trạm). Mặc định vẫn ghi như cũ cho web/trình duyệt. */
  if (!opts || opts.ghiJournal !== false) {
    try { if (typeof JOURNAL !== "undefined" && JOURNAL.ghiNhan) JOURNAL.ghiNhan(ketQua); } catch (e) {}
  }
  document.dispatchEvent(new CustomEvent("siro:signal", { detail: ketQua }));
  return ketQua;
}

/* Nhãn verdict tiếng Việt */
function verdictLabel(v) {
  return v === "LONG" ? "🟢 LONG" : v === "SHORT" ? "🔴 SHORT"
    : v === "PREPARE" ? "🟡 CHUẨN BỊ" : v === "WAIT_CONFIRM" ? "⏳ CHỜ XÁC NHẬN" : "⚪ ĐỨNG NGOÀI";
}
