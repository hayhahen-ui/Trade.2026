/* ============================================================
 * Trade.2026 — Nhật ký tín hiệu & Tự học Kaizen (v2.2.1)
 * Mỗi cảnh báo LONG/SHORT được xác nhận → ghi nhận thời điểm, entry/SL/TP.
 * Dùng nến 1m thật sau đó để chấm điểm đúng/sai → thống kê → rút bài học.
 * Giả định: khớp entry tại giá tín hiệu (ghi rõ trong UI).
 * v2.2.1: bảng chi tiết thêm cột STOP / KẾT THÚC / ±(chênh lệch giá);
 *   fix chamDiemLenh nhận cả "giaVao" (record thật) lẫn "entry" (test cũ);
 *   kết quả chấm điểm lưu thêm giá kết thúc lệnh (giaKT/giaKetThuc).
 * v2.12.0: trade futures — rút cửa sổ đánh giá từ 48h xuống 4h (_hanGio):
 *   quá 15 phút chưa chạm TP/SL → đóng theo giá thị trường, chấm kết quả ngay.
 * v2.17.1: rút tiếp xuống 15 phút (_hanGio = 0.25) cho đánh futures ngắn;
 *   chấm điểm chuyển sang nến 1m (_khungNenChamDiem) để có ~15 nến trong cửa sổ
 *   (giữ nguyên phương pháp luận đa-nến thay vì 1 nến 15m đơn lẻ).
 * ============================================================ */
"use strict";

const JOURNAL = {
  _k: "trade2026_signal_journal",
  _max: 300,
  _lyDoCuoi: null, // Chỉ mô tả lần ghi nhận gần nhất, độc lập với việc chấm lại.
  _hanGio: 0.25, // v2.17.1: cửa sổ đánh giá 1 tín hiệu — futures ngắn: tối đa 15 phút (trước đây 4h)
  _khungNenChamDiem: "1m", // v2.17.1: nến dùng để chấm điểm (trước đây 15m)
  _nenMs: 60e3, // v2.17.1: độ dài 1 nến chấm điểm (1 phút)

  _doc() { try { return JSON.parse(localStorage.getItem(this._k) || "[]"); } catch (e) { return []; } },
  /* Chính sách bộ nhớ (user 26/09/2026): KHÔNG tự xóa.
   * Đầy (quá _max hoặc localStorage hết chỗ) → dừng ghi, chờ user dọn thủ công. */
  _luu(ds) {
    try {
      if (ds.length > this._max) { this._hetBoNho = true; return false; }
      localStorage.setItem(this._k, JSON.stringify(ds));
      this._hetBoNho = ds.length >= this._max;
      return true;
    } catch (e) { this._hetBoNho = true; return false; }
  },
  all() { return this._doc(); },
  // Tiến trình mới chưa từng gọi _luu, kể cả khi sổ đã đầy từ vòng trước.
  hetBoNho() { return !!this._hetBoNho || this._doc().length >= this._max; },
  _them(ds, rec) {
    if (ds.length >= this._max) {
      this._lyDoCuoi = "day_300";
      return null;
    }
    ds.push(rec);
    if (!this._luu(ds)) {
      this._lyDoCuoi = "loi_luu";
      return null;
    }
    this._lyDoCuoi = null;
    return rec;
  },
  xoaHet() { try { localStorage.removeItem(this._k); } catch (e) {} this._hetBoNho = false; this._lyDoCuoi = null; },

  /* Ghi nhận 1 tín hiệu đã xác nhận từ engine (tự động).
   * Chống trùng: cùng coin+hướng trong 6h → bỏ qua (kể cả tín hiệu đã đóng,
   * vì cửa sổ đánh giá 15m khiến tín hiệu đóng nhanh — 02/10/2026 fix v2.17.2). */
  ghiNhan(kq) {
    this._lyDoCuoi = "khong_hop_le";
    try {
      if (!kq || (kq.verdict !== "LONG" && kq.verdict !== "SHORT")) return null;
      const p = kq.plan;
      if (!p || !(p.entry > 0) || !(p.sl > 0) || !(p.tp1 > 0)) return null;
      const side = kq.verdict === "LONG" ? "long" : "short";
      const coin = String(kq.coin || "").toUpperCase();
      const now = Date.now();
      const ds = this._doc();
      const trung = ds.find(r => r.coin === coin && r.side === side &&
        now - r.tsVao < 6 * 3600e3);
      if (trung) { this._lyDoCuoi = "trung_6h"; return null; }
      const rec = {
        id: `${coin}-${side}-${now}`,
        coin, side, loai: "that", // that = tín hiệu thật (đủ chuẩn vào lệnh)
        tsVao: kq.time || now,
        giaVao: p.entry, sl: p.sl, tp: p.tp1,
        // A3 (02/12/2026): RR luu phai tinh lai tu gia DA LAM TRON (p.entry/p.sl/p.tp1
        // da qua lamTron o engine). p.rr1 tinh tu gia chua lam tron nen lech toi 0,2R.
        rr: Math.abs(p.entry - p.sl) > 0 ? +(Math.abs(p.tp1 - p.entry) / Math.abs(p.entry - p.sl)).toFixed(2) : p.rr1,
        diem: kq.score, phase: kq.phase,
        nn: kq.nnXacSuat != null ? +kq.nnXacSuat : null, // v2.13.0: NN shadow — chỉ quan sát
        phien: kq.killzone?.ten || kq.killzone?.id || "—",
        bias4h: kq.htf?.bias || "—",
        // v2.6.0: cấu trúc thị trường 18-phút (TĂNG/GIẢM/ĐI NGANG 4H|1H + cờ ngược cấu trúc/CHoCH) — để Kaizen đối chiếu
        cauTruc: kq.cauTruc ? { htf: kq.cauTruc.htf, mtf: kq.cauTruc.mtf, nguoc: !!kq.cauTruc.nguocCauTruc, choch: !!kq.cauTruc.chochNguoc } : null,
        ob: kq.chatLuongOB ? { diem: kq.chatLuongOB.diem, xepLoai: kq.chatLuongOB.xepLoai, cham: kq.chatLuongOB.soLanCham } : null,
        nen: kq.chatLuongNen ? { diem: kq.chatLuongNen.diem, xepLoai: kq.chatLuongNen.xepLoai, mau: (kq.chatLuongNen.mau[0] || null), viTri: kq.chatLuongNen.viTri } : null,
        checklist: (kq.checklist || []).filter(c => c.dat).map(c => c.id),
        // 10/12/2026 (P1): trạng thái kho flow LÚC TÍN HIỆU SINH (null nếu đến từ
        // đường cũ/web) — tầng eval dùng đúng số này thay vì suy lại từ file.
        flowCoverage: kq.flowCoverage || null,
        // v2.17.1 (A03): snapshot đặc trưng v2 + assessment — trainer chỉ đọc snapshot đã lưu
        featureSnapshot: kq.featureSnapshot ? JSON.parse(JSON.stringify(kq.featureSnapshot)) : null,
        nnDanhGia: kq.nnDanhGia ? { mode: kq.nnDanhGia.mode, status: kq.nnDanhGia.status, p: kq.nnDanhGia.p, modelVersion: kq.nnDanhGia.modelVersion, calibrated: !!kq.nnDanhGia.calibrated } : null,
        trangThai: "dang_theo_doi",
        ketQua: null,
        daDanhGiaDen: 0,
      };
      return this._them(ds, rec);
    } catch (e) { return null; }
  },

  /* v2.5.0 — Mục tiêu 1 tín hiệu/ngày (không hạ chuẩn vào lệnh):
   * Ghi nhận "tín hiệu giấy" = setup tốt nhất trong ngày khi không có tín hiệu thật.
   * - Chấp nhận mọi verdict có plan hợp lệ (kể cả PREPARE/WAIT_CONFIRM điểm <70).
   * - loai:"giay" → LOẠI KHỎI thống kê win-rate/expectancy thật, NHƯNG vẫn được
   *   chấm điểm bằng nến thật để vòng Kaizen luôn có dữ liệu học mỗi ngày.
   * - Mỗi ngày tối đa 1 tín hiệu giấy. */
  ghiNhanGiay(kq, ngayStr) {
    this._lyDoCuoi = "khong_hop_le";
    try {
      if (!kq) return null;
      const p = kq.plan;
      if (!p || !(p.entry > 0) || !(p.sl > 0) || !(p.tp1 > 0)) return null;
      const verdict = kq.verdict;
      const side = verdict === "LONG" ? "long" : verdict === "SHORT" ? "short"
        : (kq.side === "long" || kq.side === "short") ? kq.side : null;
      if (!side) return null;
      const coin = String(kq.coin || "").toUpperCase();
      const now = Date.now();
      const ds = this._doc();
      // mỗi ngày tối đa 1 tín hiệu giấy
      if (ngayStr && ds.some(r => r.loai === "giay" && r.ngay === ngayStr)) {
        this._lyDoCuoi = "trung_ngay";
        return null;
      }
      const rec = {
        id: `GIAY-${coin}-${side}-${now}`,
        coin, side, loai: "giay", ngay: ngayStr || null,
        verdictGoc: verdict,
        tsVao: kq.time || now,
        giaVao: p.entry, sl: p.sl, tp: p.tp1,
        // A3 (02/12/2026): RR luu phai tinh lai tu gia DA LAM TRON (p.entry/p.sl/p.tp1
        // da qua lamTron o engine). p.rr1 tinh tu gia chua lam tron nen lech toi 0,2R.
        rr: Math.abs(p.entry - p.sl) > 0 ? +(Math.abs(p.tp1 - p.entry) / Math.abs(p.entry - p.sl)).toFixed(2) : p.rr1,
        diem: kq.score, phase: kq.phase,
        nn: kq.nnXacSuat != null ? +kq.nnXacSuat : null, // v2.13.0: NN shadow — chỉ quan sát
        phien: kq.killzone?.ten || kq.killzone?.id || "—",
        bias4h: kq.htf?.bias || "—",
        // v2.6.0: cấu trúc thị trường 18-phút — để Kaizen đối chiếu giấy vs thật
        cauTruc: kq.cauTruc ? { htf: kq.cauTruc.htf, mtf: kq.cauTruc.mtf, nguoc: !!kq.cauTruc.nguocCauTruc, choch: !!kq.cauTruc.chochNguoc } : null,
        ob: kq.chatLuongOB ? { diem: kq.chatLuongOB.diem, xepLoai: kq.chatLuongOB.xepLoai, cham: kq.chatLuongOB.soLanCham } : null,
        nen: kq.chatLuongNen ? { diem: kq.chatLuongNen.diem, xepLoai: kq.chatLuongNen.xepLoai, mau: (kq.chatLuongNen.mau[0] || null), viTri: kq.chatLuongNen.viTri } : null,
        checklist: (kq.checklist || []).filter(c => c.dat).map(c => c.id),
        // 10/12/2026 (P1): coverage của LÚC SETUP được collector chép sang kq giấy
        // (không tính lại lúc 23:45 khi kho đã xoay vòng).
        flowCoverage: kq.flowCoverage || null,
        // v2.17.1 (A03): snapshot đặc trưng v2 + assessment (giấy vẫn lưu để đối chiếu, không train)
        featureSnapshot: kq.featureSnapshot ? JSON.parse(JSON.stringify(kq.featureSnapshot)) : null,
        nnDanhGia: kq.nnDanhGia ? { mode: kq.nnDanhGia.mode, status: kq.nnDanhGia.status, p: kq.nnDanhGia.p, modelVersion: kq.nnDanhGia.modelVersion, calibrated: !!kq.nnDanhGia.calibrated } : null,
        lyDo: "Setup tốt nhất trong ngày — không đủ chuẩn vào lệnh thật, ghi nhận để Kaizen học",
        trangThai: "dang_theo_doi",
        ketQua: null,
        daDanhGiaDen: 0,
      };
      return this._them(ds, rec);
    } catch (e) { return null; }
  },

  /* Đếm tín hiệu thật theo ngày (giờ VN, UTC+7) — phục vụ mục tiêu 1 tín hiệu/ngày.
   * Fix A (06/12/2026): cộng 7h rồi dùng getUTC* — KHÔNG dùng getFullYear/getDate
   * local, vì trên trạm/máy chạy khác (UTC) tín hiệu 00:00–06:59 VN bị đếm sang
   * ngày UTC hôm trước, lệch với ngayStr của collector → sinh giấy thừa. */
  demTheoNgay(ds, loai) {
    const dem = {};
    for (const r of ds || this._doc()) {
      if (loai && r.loai !== loai) continue;
      if (!loai && r.loai === "giay") continue; // mặc định chỉ đếm thật
      const d = new Date(r.tsVao + 7 * 3600e3);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      dem[key] = (dem[key] || 0) + 1;
    }
    return dem;
  },

  /* Chấm điểm 1 bản ghi bằng nến 1m thật. Trả về bản ghi đã cập nhật.
   * v2.17.1 (A07/A09) — kịch bản mô phỏng Outcome v2:
   *  - Entry mô phỏng = open của nến 1m KẾ TIẾP sau thời điểm tín hiệu
   *    (nến đầu tiên có openTime > tsVao). Chưa có nến này → chưa đủ dữ liệu.
   *  - Horizon 15m TÍNH TỪ ENTRY MÔ PHỎNG (không phải từ tsVao).
   *  - Cửa sổ nhân quả: chỉ nến đã đóng, openTime trong [entry, deadline).
   *  - Hết hạn đầy đủ → close của nến cuối kết thúc đúng horizon;
   *    thiếu nến khi đã hết hạn → thieu_du_lieu (không bịa nhãn).
   *  - Chưa hết hạn mà chưa ngã ngũ → giữ dang_theo_doi (không đóng sớm). */
  async chamDiem(rec) {
    const now = Date.now();
    let nen = [];
    let dungStartTime = false; // L-08: chỉ kiểm tra gap nến khi lấy nến đúng từ thời điểm tín hiệu
    try {
      // L-08: tải nến TỪ thời điểm tín hiệu (startTime) thay vì 400 nến gần nhất —
      // bản ghi cũ hơn ~6,6h trước đây bị chấm sai vì "nến entry" lệch hàng giờ.
      if (typeof fetchKlinesTu === "function") { nen = await fetchKlinesTu(rec.coin, this._khungNenChamDiem, rec.tsVao, 400); dungStartTime = true; }
      else nen = await fetchKlines(rec.coin, this._khungNenChamDiem, 400);
    } catch (e) { return { rec, loi: "Không tải được nến: " + e.message }; }
    const luu = () => {
      rec.daDanhGiaDen = now;
      const ds = this._doc().map(r => r.id === rec.id ? rec : r);
      this._luu(ds);
    };
    // Nến entry: nến 1m kế tiếp SAU thời điểm tín hiệu
    const nenEntry = nen.find(n => n.openTime > rec.tsVao);
    if (!nenEntry) {
      const hetHanSom = now >= rec.tsVao + this._hanGio * 3600e3;
      if (hetHanSom) {
        rec.trangThai = "thieu_du_lieu";
        rec.ketQua = { ketQua: "thieu_du_lieu", at: null, r: null, netR: null, ghiChu: "Không có nến 1m nào sau thời điểm tín hiệu" };
        luu();
      }
      return { rec }; // chưa có nến entry mà chưa hết hạn → giữ dang_theo_doi
    }
    // L-08: nến entry lệch >2 phút so với thời điểm tín hiệu = thiếu dữ liệu
    // (không bịa nhãn từ nến cách xa hàng giờ — bản ghi cũ bị chấm sai trước đây).
    // Chỉ kiểm tra ở đường fetchKlinesTu (nến lấy đúng từ tsVao, lệch >2p là thiếu
    // dữ liệu thật); đường fallback fetchKlines (400 nến gần nhất) có thể bắt đầu
    // sau tín hiệu một cách hợp lệ (vd bản ghi cũ hơn cửa sổ) nên giữ hành vi cũ.
    if (dungStartTime && nenEntry.openTime - rec.tsVao > 2 * 60e3) {
      rec.trangThai = "thieu_du_lieu";
      rec.ketQua = { ketQua: "thieu_du_lieu", at: null, r: null, netR: null, ghiChu: `Nến entry lệch ${Math.round((nenEntry.openTime - rec.tsVao) / 60e3)} phút so với thời điểm tín hiệu — thiếu dữ liệu nến` };
      luu();
      return { rec };
    }
    const tsEntry = nenEntry.openTime;
    const entry = nenEntry.open;
    const deadline = tsEntry + this._hanGio * 3600e3; // 15m từ entry mô phỏng
    const hetHan = now >= deadline;
    const sau = nen.filter(n =>
      n.openTime >= tsEntry &&           // từ nến entry trở đi (gồm nến entry)
      n.openTime < deadline &&            // không xét nến sau deadline
      n.openTime + this._nenMs <= now       // chỉ nến đã đóng (bỏ nến đang hình thành)
    );
    if (!sau.length) {
      // v2.17.1 (A07/A09): chưa hết hạn → giữ theo dõi; hết hạn mà không có
      // nến nào → thieu_du_lieu, không bịa nhãn có lợi nhuận giả
      if (hetHan) {
        rec.trangThai = "thieu_du_lieu";
        rec.ketQua = { ketQua: "thieu_du_lieu", at: null, r: null, netR: null, ghiChu: "Không có nến 1m đã đóng trong cửa sổ 15m từ entry mô phỏng" };
        luu();
      }
      return { rec };
    }
    // Giữ entry kế hoạch để đối chiếu; giá hiển thị cập nhật từ nến entry
    if (rec.giaVaoKeHoach == null) rec.giaVaoKeHoach = rec.giaVao;
    rec.giaVao = entry;
    rec.tsEntryMoPhong = tsEntry;
    const dg = chamDiemLenh(sau, { side: rec.side, entry, sl: rec.sl, tp: rec.tp });
    if (dg.ketQua === "thang" || dg.ketQua === "thua" || dg.ketQua === "khong_ro" || dg.ketQua === "khong_hop_le") {
      rec.trangThai = dg.ketQua;
      rec.ketQua = { ...dg, gioDenKQ: dg.at != null ? +((dg.at - tsEntry) / 3600e3).toFixed(1) : null };
    } else if (hetHan) {
      // v2.17.1 (A07/A09): hết hạn đầy đủ → close của nến cuối KẾT THÚC ĐÚNG
      // horizon; không có nến nào kết thúc trong horizon → thieu_du_lieu
      const trongHan = sau.filter(n => n.openTime + this._nenMs <= deadline);
      if (!trongHan.length) {
        rec.trangThai = "thieu_du_lieu";
        rec.ketQua = { ketQua: "thieu_du_lieu", at: null, r: null, netR: null, mfeR: dg.mfeR, maeR: dg.maeR, ghiChu: "Không có nến 1m nào kết thúc trong horizon 15m" };
      } else {
        const nenCuoi = trongHan[trongHan.length - 1];
        const giaCuoi = nenCuoi.close;
        const risk = Math.abs(entry - rec.sl);
        const rRaw = rec.side === "long" ? (giaCuoi - entry) / risk : (entry - giaCuoi) / risk;
        rec.trangThai = "het_han";
        rec.ketQua = { ketQua: "het_han", at: nenCuoi.openTime, r: +rRaw.toFixed(2), netR: tinhNetR(rec.side, entry, giaCuoi, risk), mfeR: dg.mfeR, maeR: dg.maeR, gioDenKQ: this._hanGio, giaKetThuc: giaCuoi };
      }
    }
    luu();
    return { rec };
  },

  /* Chấm điểm toàn bộ bản ghi đang theo dõi. onTienDo(i, n) để UI báo tiến độ. */
  async chamDiemTatCa(onTienDo) {
    const ds = this._doc();
    const cho = ds.filter(r => r.trangThai === "dang_theo_doi");
    let ok = 0, loi = 0;
    for (let i = 0; i < cho.length; i++) {
      try { const { loi: e } = await this.chamDiem(cho[i]); if (e) loi++; else ok++; }
      catch (e) { loi++; }
      if (onTienDo) onTienDo(i + 1, cho.length);
      await new Promise(r => setTimeout(r, 250)); // nhẹ tay với API nến
    }
    return { ok, loi, tong: cho.length };
  },
};

/* ---------- Thuần: chấm điểm 1 lệnh từ nến (dễ test) ----------
 * nen: [{openTime, open, high, low, close}] tăng dần — nen[0] là nến entry,
 *   entry = open của nến entry (kịch bản mô phỏng Outcome v2).
 * lenh: {side, entry, sl, tp}.
 * v2.17.1 (A08): SL & TP cùng nến → "khong_ro" (không rõ thứ tự, r=null),
 *   KHÔNG tính thua, loại khỏi tập train.
 * v2.17.1 (A09):
 *  - entry nằm ngoài bracket [SL, TP] → "khong_hop_le" (không vào được lệnh),
 *    loại khỏi train.
 *  - giá nhảy qua SL (open nến sau vượt SL) → lỗ mô phỏng tính theo giá open,
 *    không phải SL.
 * K5 (02/12/2026) - bat bien dung (da kiem chung bang probe + du lieu that):
 * - A5: entry mo phong ngoai bracket [SL, TP] => khong_hop_le (khong phai "giaVao luon trong bracket").
 * - A8: thua => R <= -1, KHONG chan duoi: gap qua SL cho r < -1 (vd r = -2); dung gia dinh r == -1.
 * - A9: R thang tinh tu entry MO PHONG (open nen 1m dau sau tsVao), khong phai tu giaVaoKeHoach
 *   hay rr luu (rr luu chi la ke hoach; 115/120 ban ghi co giaVao != giaVaoKeHoach).
 *  - mọi kết quả thắng/thua/hết hạn đều có netR = R ròng sau chi phí giả định
 *    nghiên cứu (phí 5bps + trượt giá 2bps mỗi chiều).
 * Trả về {ketQua, at, r, netR, mfeR, maeR, giaKT, ghiChu?}.
 * ketQua ∈ thang | thua | khong_ro | khong_hop_le | dang_theo_doi */
function tinhNetR(side, entry, exit, risk) {
  if (!(entry > 0) || !(exit > 0) || !(risk > 0)) return null;
  const grossR = side === "long" ? (exit - entry) / risk : (entry - exit) / risk;
  const costR = (entry + exit) * (5 + 2) / 10000 / risk; // 5bps phí + 2bps trượt giá mỗi chiều
  return +((grossR - costR).toFixed(2));
}
function chamDiemLenh(nen, lenh) {
  // v2.2.1: record thật trong JOURNAL lưu "giaVao", test cũ dùng "entry" — nhận cả hai
  const entry = lenh.entry != null ? +lenh.entry : +lenh.giaVao;
  const { side, sl, tp } = lenh;
  const isLong = side === "long";
  const risk = Math.abs(entry - sl);
  let mfe = 0, mae = 0;
  const r2 = (v) => +v.toFixed(2);
  // v2.17.1 (A09): open ngoài bracket → khong_hop_le (lệnh không vào được)
  const ngoaiBracket = isLong ? (entry <= sl || entry >= tp) : (entry >= sl || entry <= tp);
  if (ngoaiBracket)
    return { ketQua: "khong_hop_le", at: null, r: null, netR: null, mfeR: 0, maeR: 0, giaKT: null, ghiChu: "Giá entry mô phỏng nằm ngoài [SL, TP] — lệnh không vào được, loại khỏi train" };
  for (let i = 0; i < nen.length; i++) {
    const n = nen[i];
    if (!(n.high >= n.low)) continue;
    // v2.17.1 (A09): giá nhảy qua SL — open nến sau vượt SL thì lỗ tính theo open
    if (i > 0) {
      const gapQuaSL = isLong ? n.open < sl : n.open > sl;
      if (gapQuaSL) {
        const rGap = isLong ? (n.open - entry) / risk : (entry - n.open) / risk;
        return { ketQua: "thua", at: n.openTime, r: r2(rGap), netR: tinhNetR(side, entry, n.open, risk), mfeR: r2(mfe), maeR: r2(mae), giaKT: n.open, ghiChu: "Giá nhảy qua SL — lỗ mô phỏng theo giá open" };
      }
    }
    const fav = isLong ? n.high - entry : entry - n.low;
    const adv = isLong ? entry - n.low : n.high - entry;
    if (risk > 0) { mfe = Math.max(mfe, fav / risk); mae = Math.max(mae, adv / risk); }
    const chamSL = isLong ? n.low <= sl : n.high >= sl;
    const chamTP = isLong ? n.high >= tp : n.low <= tp;
    if (chamSL && chamTP)
      return { ketQua: "khong_ro", at: n.openTime, r: null, netR: null, mfeR: r2(mfe), maeR: r2(mae), giaKT: null, ghiChu: "SL & TP cùng nến — không rõ thứ tự, loại khỏi train" };
    if (chamSL) return { ketQua: "thua", at: n.openTime, r: -1, netR: tinhNetR(side, entry, sl, risk), mfeR: r2(mfe), maeR: r2(mae), giaKT: sl };
    if (chamTP) return { ketQua: "thang", at: n.openTime, r: r2(Math.abs(tp - entry) / (risk || 1)), netR: tinhNetR(side, entry, tp, risk), mfeR: r2(mfe), maeR: r2(mae), giaKT: tp };
  }
  return { ketQua: "dang_theo_doi", at: null, r: null, netR: null, mfeR: r2(mfe), maeR: r2(mae), giaKT: null };
}

/* ---------- v2.2.1: giá kết thúc + chênh lệch (cột mới Sổ tín hiệu) ----------
 * giaKetThuc(rec): thắng → TP, thua → SL, hết hạn → giá cuối đã lưu.
 * Bản ghi cũ chưa có giaKetThuc/giaKT trong ketQua thì suy từ trạng thái.
 * chenhLechGia(rec): {gia, pct} có dấu theo hướng lệnh (long: KT−entry,
 *   short: entry−KT) — dương là lãi, âm là lỗ so với giá vào. */
function giaKetThuc(rec) {
  if (!rec) return null;
  const kq = rec.ketQua || {};
  const luu = kq.giaKetThuc != null ? +kq.giaKetThuc : (kq.giaKT != null ? +kq.giaKT : NaN);
  if (luu > 0) return luu;
  if (rec.trangThai === "thang" && +rec.tp > 0) return +rec.tp;
  if (rec.trangThai === "thua" && +rec.sl > 0) return +rec.sl;
  return null;
}
function chenhLechGia(rec) {
  if (!rec) return null;
  const g = giaKetThuc(rec), vao = +rec.giaVao;
  if (!(g > 0) || !(vao > 0)) return null;
  const d = rec.side === "long" ? g - vao : vao - g;
  return { gia: d, pct: d / vao * 100 };
}
/* Chuỗi hiển thị cột ±, vd "+12.5 (+0.01%)" — màu do caller quyết theo dấu */
function fmtChenhLech(cl) {
  if (!cl || !isFinite(cl.gia)) return "—";
  const dau = cl.gia >= 0 ? "+" : "-";
  const pct = isFinite(cl.pct) ? ` (${dau}${Math.abs(cl.pct).toFixed(2)}%)` : "";
  return dau + fmtGia(Math.abs(cl.gia)) + pct;
}

/* ---------- Thuần: thống kê từ danh sách bản ghi ---------- */
function thongKeJournal(ds, opts = {}) {
  // v2.5.0: mặc định LOẠI tín hiệu giấy khỏi thống kê thật (không làm méo win-rate);
  // opts.gomGiay=true → tính riêng cho mục Kaizen.
  const that = (ds || []).filter(r => r.loai !== "giay");
  const giay = (ds || []).filter(r => r.loai === "giay");
  const st = _thongKeCore(that);
  st.giay = _thongKeCore(giay);
  st.giay.tong = giay.length;
  return st;
}
function _thongKeCore(ds) {
  // v2.17.1: het_han có R thật (đóng theo giá nến cuối) → tính vào xong để Kaizen học.
  // Thắng/thua xét theo R: R>0 = thắng, R<=0 = thua (R=0 vẫn là mẫu đã ngã ngũ).
  const rCua = (r) => (r.ketQua && typeof r.ketQua.r === "number" && isFinite(r.ketQua.r)) ? r.ketQua.r
    : (typeof r.r === "number" && isFinite(r.r)) ? r.r : null;
  const xong = ds.filter(r => r.trangThai === "thang" || r.trangThai === "thua" || r.trangThai === "het_han");
  // A7 (02/12/2026): MOT dinh nghia "thang" duy nhat cho ca tong va bucket: thang <=> R > 0
  // (het_han co R duong van la thang; het_han khong R thi tinh theo trangThai cu).
  // Dung chung ham nay o ca bo loc tong (thang) va gom bucket — tong bucket luon bang tong chung.
  const thangTheoR = r => (rCua(r) ?? (r.trangThai === "thang" ? 1 : -1)) > 0;
  const thang = xong.filter(thangTheoR);
const thua = xong.filter(r => (rCua(r) ?? (r.trangThai === "thua" || r.trangThai === "het_han" ? -1 : 1)) <= 0);
  const st = {
    tong: ds.length, xong: xong.length, thang: thang.length, thua: thua.length,
    hetHan: ds.filter(r => r.trangThai === "het_han").length,
    dangTheoDoi: ds.filter(r => r.trangThai === "dang_theo_doi").length,
    winRate: xong.length ? Math.round(thang.length / xong.length * 100) : 0,
    expectancy: 0, tbGioDenTP: 0, tbGioDenSL: 0,
    theo: { side: {}, coin: {}, nhomDiem: {}, phien: {} },
  };
  // E-01: expectancy dùng R RÒNG sau phí/trượt (netR), không dùng R gộp (r) —
  // số live −0.16 trước đây còn "đẹp" hơn thực tế ~0,1R/lệnh. Bản ghi cũ chưa
  // có netR thì fallback về r.
  if (xong.length) st.expectancy = +(xong.reduce((s, r) => s + (r.ketQua?.netR ?? r.ketQua?.r ?? 0), 0) / xong.length).toFixed(2);
// B-14: chỉ tính giờ tới TP/SL thật — het_han mang gioDenKQ = chân trời cố định 0,25h, không phải giờ chạm TP/SL.
const gioTP = thang.filter(r => r.trangThai === "thang").map(r => r.ketQua?.gioDenKQ).filter(v => v != null);
const gioSL = thua.filter(r => r.trangThai === "thua").map(r => r.ketQua?.gioDenKQ).filter(v => v != null);
  if (gioTP.length) st.tbGioDenTP = +(gioTP.reduce((a, b) => a + b, 0) / gioTP.length).toFixed(1);
  if (gioSL.length) st.tbGioDenSL = +(gioSL.reduce((a, b) => a + b, 0) / gioSL.length).toFixed(1);

  const gom = (keyFn, bucket) => {
    for (const r of xong) {
      const k = keyFn(r);
      bucket[k] = bucket[k] || { n: 0, thang: 0 };
      bucket[k].n++;
      if (thangTheoR(r)) bucket[k].thang++;
    }
    for (const k of Object.keys(bucket)) bucket[k].wr = Math.round(bucket[k].thang / bucket[k].n * 100);
  };
  const nhomDiem = (r) => r.diem >= 85 ? "85–100" : r.diem >= 70 ? "70–84" : "<70";
  gom(r => r.side, st.theo.side);
  gom(r => r.coin, st.theo.coin);
  gom(nhomDiem, st.theo.nhomDiem);
  gom(r => r.phien || "—", st.theo.phien);
  return st;
}

/* ---------- Thuần: rút bài học Kaizen từ thống kê ----------
 * Mỗi bài học: {muc: "tot"|"xau"|"ghi_nho", tieuDe, chiTiet, goiY} */
function rutBaiHocKaizen(st, ds) {
  const bh = [];
  const MIN = 6; // mẫu tối thiểu để kết luận
  if (st.xong < 3) {
    bh.push({ muc: "ghi_nho", tieuDe: "🌱 Đang tích lũy dữ liệu", chiTiet: `Mới có ${st.xong} lệnh đã ngã ngũ — cần tối thiểu 3 để bắt đầu rút bài học, ${MIN}+ để kết luận đáng tin.`, goiY: "Cứ để app tự ghi nhận mỗi tín hiệu LONG/SHORT; mở màn hình này và bấm chấm điểm mỗi ngày." });
    return bh;
  }
  // 1. Win rate tổng
  if (st.xong >= MIN) {
    if (st.winRate < 40) bh.push({ muc: "xau", tieuDe: "⚠️ Win rate tổng thấp", chiTiet: `Chỉ ${st.winRate}% thắng trên ${st.xong} lệnh đã ngã ngũ.`, goiY: "Cân nhắc nâng ngưỡng vào lệnh (ví dụ chỉ đánh khi điểm ≥ 80) hoặc lọc thêm phiên giao dịch." });
    else if (st.winRate >= 55) bh.push({ muc: "tot", tieuDe: "✅ Hệ thống đang dương", chiTiet: `Win rate ${st.winRate}% với expectancy ${st.expectancy >= 0 ? "+" : ""}${st.expectancy}R trên ${st.xong} lệnh.`, goiY: "Giữ kỷ luật — đừng phá vỡ quy tắc khi đang thắng." });
  }
  // 2. Expectancy
  if (st.xong >= MIN && st.expectancy < 0)
    bh.push({ muc: "xau", tieuDe: "📉 Expectancy âm", chiTiet: `Trung bình ${st.expectancy}R mỗi lệnh — về dài hạn hệ thống đang mất tiền.`, goiY: "Xem nhóm điểm/phiên nào kéo xuống dưới để loại bỏ." });
  // 3. Nhóm điểm tốt nhất / tệ nhất
  const nhom = Object.entries(st.theo.nhomDiem).filter(([, v]) => v.n >= 4).sort((a, b) => b[1].wr - a[1].wr);
  if (nhom.length >= 2) {
    const [totK, totV] = nhom[0], [xauK, xauV] = nhom[nhom.length - 1];
    if (totV.wr - xauV.wr >= 20)
      bh.push({ muc: "tot", tieuDe: "🎯 Điểm số phân biệt rõ", chiTiet: `Nhóm điểm ${totK} thắng ${totV.wr}% (n=${totV.n}), nhóm ${xauK} chỉ ${xauV.wr}% (n=${xauV.n}).`, goiY: `Ưu tiên vốn cho nhóm điểm ${totK}; cân nhắc bỏ qua nhóm ${xauK}.` });
  }
  // 4. Hướng long/short
  for (const [side, v] of Object.entries(st.theo.side)) {
    if (v.n >= MIN && v.wr < 35)
      bh.push({ muc: "xau", tieuDe: `⚠️ Lệnh ${side.toUpperCase()} kém hiệu quả`, chiTiet: `${v.wr}% thắng trên ${v.n} lệnh ${side}.`, goiY: `Giai đoạn này thị trường không ủng hộ ${side} — giảm size hoặc đứng ngoài.` });
    else if (v.n >= MIN && v.wr >= 60)
      bh.push({ muc: "tot", tieuDe: `💪 Lệnh ${side.toUpperCase()} đang thuận`, chiTiet: `${v.wr}% thắng trên ${v.n} lệnh ${side}.`, goiY: "Tận dụng khi setup đạt điểm cao." });
  }
  // 5. Thời gian tới TP — bài học cốt lõi user yêu cầu
  if (st.tbGioDenTP > 0)
    bh.push({
      muc: "ghi_nho", tieuDe: "⏱️ Bao lâu thì lệnh đúng?",
      chiTiet: `Lệnh thắng chạm TP1 trung bình sau ${st.tbGioDenTP} giờ; lệnh thua chạm SL sau ${st.tbGioDenSL} giờ.`,
      goiY: st.tbGioDenSL < st.tbGioDenTP
        ? `Lệnh sai thường "chết" nhanh (${st.tbGioDenSL}h) — nếu sau ${Math.ceil(st.tbGioDenTP * 1.5)}h giá vẫn lình xình quanh entry, cân nhắc thoát sớm thay vì chờ đủ 15 phút.`
        : "Theo dõi thêm để có ngưỡng thời gian thoát sớm.",
    });
  // 6. Phiên giao dịch
  const phien = Object.entries(st.theo.phien).filter(([, v]) => v.n >= 4).sort((a, b) => b[1].wr - a[1].wr);
  if (phien.length >= 2 && phien[0][1].wr - phien[phien.length - 1][1].wr >= 25)
    bh.push({ muc: "ghi_nho", tieuDe: "🕰️ Phiên giao dịch matter", chiTiet: `${phien[0][0]}: ${phien[0][1].wr}% (n=${phien[0][1].n}) vs ${phien[phien.length - 1][0]}: ${phien[phien.length - 1][1].wr}% (n=${phien[phien.length - 1][1].n}).`, goiY: "Ưu tiên vào lệnh trong phiên hiệu quả nhất." });
  // 7. Coin yếu nhất
  const coins = Object.entries(st.theo.coin).filter(([, v]) => v.n >= 4).sort((a, b) => a[1].wr - b[1].wr);
  if (coins.length && coins[0][1].wr < 35)
    bh.push({ muc: "xau", tieuDe: `🪙 ${coins[0][0]} đang "khó ăn"`, chiTiet: `Win rate ${coins[0][1].wr}% trên ${coins[0][1].n} lệnh.`, goiY: "Tạm đứng ngoài coin này cho đến khi setup cải thiện." });
  // 8. Tín hiệu giấy — Kaizen học từ setup tốt nhất ngày (v2.5.1)
  //    Giấy KHÔNG tính vào win-rate/expectancy thật, nhưng được chấm bằng nến thật
  //    nên vẫn rút được bài học: setup nào bị chuẩn thật loại bỏ mà vẫn đúng/sai.
  const G = st.giay;
  if (G && G.xong > 0) {
    const dsGiay = (ds || []).filter(r => r.loai === "giay");
    for (const r of dsGiay.filter(x => x.trangThai === "thang").slice(-3)) {
      const rR = r.ketQua && r.ketQua.r != null ? `+${r.ketQua.r}R` : "thắng";
      const gio = r.ketQua && r.ketQua.gioDenKQ != null ? ` trong ${r.ketQua.gioDenKQ}h` : "";
      bh.push({
        muc: "tot",
        tieuDe: `📝 Tín hiệu giấy thắng ${rR}`,
        chiTiet: `${r.coin} ${String(r.side).toUpperCase()} ${r.diem}đ ngày ${r.ngay || "—"} — setup tốt nhất ngày nhưng không đủ chuẩn vào lệnh thật; bias4h ${r.bias4h || "—"}, phiên ${r.phien || "—"}${gio}.`,
        goiY: "Đối chiếu điều kiện đã chặn nó thành tín hiệu thật (thường là phase SMC chưa đạt alert_ready/retest_in_progress): nếu mẫu 'giấy thắng' lặp lại khi bias4h đồng thuận hướng, đó là ứng viên để nới lỏng có kiểm soát — quyết định thuộc về bạn, không tự động đổi luật.",
      });
    }
    for (const r of dsGiay.filter(x => x.trangThai === "thua").slice(-3)) {
      bh.push({
        muc: "ghi_nho",
        tieuDe: "📝 Tín hiệu giấy cũng sai",
        chiTiet: `${r.coin} ${String(r.side).toUpperCase()} ${r.diem}đ ngày ${r.ngay || "—"} thua — chuẩn vào lệnh thật đã lọc đúng trường hợp này.`,
        goiY: "Không có gì phải tiếc: hệ thống đã tránh được một lệnh thua.",
      });
    }
    if (G.xong >= 3 && st.xong >= 3 && G.winRate - st.winRate >= 20)
      bh.push({
        muc: "warn",
        tieuDe: "📝 Giấy đang 'ăn' hơn thật",
        chiTiet: `Tín hiệu giấy thắng ${G.winRate}% (${G.xong} lệnh) so với tín hiệu thật ${st.winRate}% (${st.xong} lệnh).`,
        goiY: "Mẫu còn nhỏ nhưng đáng theo dõi: gom các setup giấy thắng, tìm điểm chung (bias4h/phiên/khung điểm) rồi mới quyết định có điều chỉnh chuẩn vào lệnh.",
      });
  }
  // 9. Cấu trúc thị trường — nguyên tắc bất biến từ lộ trình 18 phút (v2.6.0)
  //    Lệnh vào NGƯỢC cấu trúc 4H (hoặc có CHoCH 1H ngược hướng) là lỗi hệ thống đã biết:
  //    bias HTF có thể trễ khi thị trường đảo chiều — CHoCH là tín hiệu đổi tính chất sớm.
  const dsThat = (ds || []).filter(r => r.loai !== "giay" && (r.trangThai === "thang" || r.trangThai === "thua"));
  const nguoc = dsThat.filter(r => r.cauTruc && r.cauTruc.nguoc);
  const choch = dsThat.filter(r => r.cauTruc && r.cauTruc.choch);
  if (nguoc.length >= 2) {
    const thuaNguoc = nguoc.filter(r => r.trangThai === "thua").length;
    bh.push({
      muc: thuaNguoc * 2 >= nguoc.length ? "xau" : "warn",
      tieuDe: `🏯 ${nguoc.length} lệnh vào NGƯỢC cấu trúc 4H`,
      chiTiet: `${thuaNguoc}/${nguoc.length} lệnh ngược cấu trúc đã thua — nguyên tắc bất biến: không bao giờ giao dịch ngược lại với cấu trúc thị trường.`,
      goiY: "Từ v2.6.0 engine tự trừ 12đ cho tín hiệu ngược cấu trúc; theo dõi xem các tín hiệu này còn vượt qua ngưỡng 70đ không.",
    });
  }
  if (choch.length >= 2) {
    const thuaChoch = choch.filter(r => r.trangThai === "thua").length;
    bh.push({
      muc: thuaChoch * 2 >= choch.length ? "xau" : "warn",
      tieuDe: `🔄 ${choch.length} lệnh có CHoCH 1H ngược hướng`,
      chiTiet: `${thuaChoch}/${choch.length} đã thua — CHoCH là "đổi tính chất": dấu hiệu đảo chiều sớm, trước khi bias HTF kịp cập nhật.`,
      goiY: "Khi thấy cảnh báo CHoCH ngược trên thẻ tín hiệu, kiên nhẫn chờ cấu trúc mới rõ ràng thay vì vào lệnh.",
    });
  }
  // 10. Chất lượng Order Block — 4 kiểu OB nên né (v2.7.0)
  //     OB dỏm (vùng nhiễu, ngược xu hướng lớn, thiếu liquidity, bị test nhiều lần)
  //     là nguyên nhân quét SL hàng đầu — engine tự trừ 10đ từ v2.7.0.
  const obYeu = dsThat.filter(r => r.ob && r.ob.xepLoai === "YẾU");
  if (obYeu.length >= 3) {
    const thuaYeu = obYeu.filter(r => r.trangThai === "thua").length;
    bh.push({
      muc: thuaYeu * 2 >= obYeu.length ? "xau" : "warn",
      tieuDe: `🧱 ${obYeu.length} lệnh vào OB YẾU (dỏm)`,
      chiTiet: `${thuaYeu}/${obYeu.length} lệnh OB YẾU đã thua — OB nằm giữa vùng nhiễu, ngược xu hướng 4H, thiếu thanh khoản hoặc đã bị test quá nhiều lần.`,
      goiY: "Ưu tiên OB KHỎE: momentum mạnh + gắn BOS/CHoCH + có sweep thanh khoản + đúng xu hướng 4H. Engine từ v2.7.0 tự trừ 10đ khi OB YẾU.",
    });
  }
  // 11. Bối cảnh nến — "nến là tín hiệu, vị trí là độ cậy" (v2.8.0)
  //     Nến chống lại hướng lệnh tại vùng quan trọng, hoặc nến đẹp nhưng sai chỗ
  //     (giữa range), là dấu hiệu vào lệnh non / FOMO theo mẫu nến.
  const nenXau = dsThat.filter(r => r.nen && (r.nen.xepLoai === "CHỐNG LỆNH" || r.nen.xepLoai === "YẾU"));
  if (nenXau.length >= 3) {
    const thuaNen = nenXau.filter(r => r.trangThai === "thua").length;
    bh.push({
      muc: thuaNen * 2 >= nenXau.length ? "xau" : "warn",
      tieuDe: `🕯️ ${nenXau.length} lệnh có nến xấu (chống lệnh / sai chỗ)`,
      chiTiet: `${thuaNen}/${nenXau.length} đã thua — mẫu nến chỉ có giá trị khi ĐÚNG CHỖ (vùng quan trọng) + đúng hướng + có volume; nến đẹp giữa range là trap.`,
      goiY: "Từ v2.8.0 engine tự trừ 8đ khi nến LTF chống lại hướng lệnh. Khi thấy cảnh báo nến, chờ nến xác nhận đúng chỗ thay vì vào ngay.",
    });
  }
  // 12. Mạng nơ-ron shadow — quan sát độ chính xác dự đoán (v2.13.0)
  //     NN chỉ quan sát, KHÔNG ảnh hưởng điểm hay quyết định. Mục này thuần túy
  //     đối chiếu: NN dự đoán thắng (nn≥50%) có đúng với kết quả thật không.
  const dsNN = (ds || []).filter(r => r.nn != null && (r.trangThai === "thang" || r.trangThai === "thua" || r.trangThai === "het_han"));
  if (dsNN.length >= 3) {
    let dung = 0;
    for (const r of dsNN) {
      const duDoanThang = r.nn >= 0.5;
      const thatThang = r.ketQua && r.ketQua.r > 0;
      if (duDoanThang === thatThang) dung++;
    }
    const acc = Math.round(dung / dsNN.length * 100);
    bh.push({
      muc: dsNN.length >= 10 ? (acc >= 60 ? "tot" : "warn") : "ghi_nho",
      tieuDe: `🧠 NN thử nghiệm: đúng ${dung}/${dsNN.length} (${acc}%)`,
      chiTiet: dsNN.length < 10
        ? `Mới ${dsNN.length} tín hiệu có dự đoán NN — mẫu quá nhỏ để kết luận. NN đang chạy shadow: chỉ ghi nhận, không ảnh hưởng điểm hay quyết định vào lệnh.`
        : `NN dự đoán đúng ${acc}% trên ${dsNN.length} tín hiệu. Ngưỡng thăng cấp: ≥30 mẫu và vượt baseline — quyết định thuộc về bạn.`,
      goiY: dsNN.length < 10
        ? "Tiếp tục tích lũy tín hiệu ngã ngũ; mỗi tín hiệu đóng là 1 mẫu học mới cho NN."
        : "Nếu NN duy trì vượt baseline trên mẫu lớn, cân nhắc dùng xác suất NN làm 'ý kiến thứ hai' khi điểm engine ở vùng biên (70–75đ).",
    });
  }
  if (!bh.length)
    bh.push({ muc: "ghi_nho", tieuDe: "📊 Chưa có điểm khác biệt rõ", chiTiet: `Đã có ${st.xong} lệnh nhưng các nhóm chưa phân hóa đủ mạnh.`, goiY: "Tiếp tục tích lũy — bài học sẽ rõ dần theo mẫu." });
  return bh;
}

/* ============================================================
 * Màn hình: 📝 Sổ tín hiệu — nhật ký, thống kê, bài học Kaizen
 * ============================================================ */
const TRANG_THAI_JOURNAL = {
  dang_theo_doi: ["⏳ Đang theo dõi", "warn"],
  thang: ["✅ Thắng (chạm TP1)", "up"],
  thua: ["❌ Thua (chạm SL)", "down"],
  het_han: ["⌛ Hết hạn 15m", "muted"],
  khong_hop_le: ["🚫 Không hợp lệ", "muted"], // A6 (02/12/2026): trang thai thu 7 do chamDiemLenh sinh ra (gia vao ngoai bracket)
  khong_ro: ["❓ Không rõ (SL&TP cùng nến)", "muted"], // v2.17.1 (A08)
  thieu_du_lieu: ["⚠️ Thiếu dữ liệu nến", "muted"], // v2.17.1 (A07)
};
function fmtNgayGio(ts) {
  try { return new Date(ts).toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }); }
  catch (e) { return "—"; }
}
function bangPhanBo(tieuDe, bucket) {
  const ks = Object.keys(bucket).sort((a, b) => bucket[b].wr - bucket[a].wr);
  if (!ks.length) return null;
  const tbl = el("table", { class: "mini-table" });
  tbl.appendChild(el("tr", {}, el("th", {}, tieuDe), el("th", {}, "Lệnh"), el("th", {}, "Win rate")));
  for (const k of ks.slice(0, 8)) {
    const v = bucket[k];
    tbl.appendChild(el("tr", {},
      el("td", {}, k),
      el("td", {}, String(v.n)),
      el("td", { class: v.wr >= 55 ? "up" : v.wr < 40 ? "down" : "" }, v.wr + "%")));
  }
  return el("div", { class: "card" }, el("div", { class: "card-title" }, tieuDe), tbl);
}

function renderSoTinHieu(root) {
  root.innerHTML = "";
  if (JOURNAL.hetBoNho()) {
    root.appendChild(el("div", { class: "note-box warn" },
      "⏸ Sổ đã ", el("b", {}, "dừng ghi"), " vì đầy (300 bản ghi). Tôi không tự xóa — bạn bấm nút Xóa bên dưới để dọn, hệ thống sẽ ghi tiếp."));
  }
  root.appendChild(el("div", { class: "note-box" },
    "📝 Mỗi tín hiệu ", el("b", {}, "LONG/SHORT được xác nhận"), " tự ghi lại thời điểm, entry/SL/TP vào sổ này. ",
    "Hệ thống dùng ", el("b", {}, "nến 1m thật"), " sau đó để chấm điểm đúng/sai → rút bài học Kaizen. ",
    el("span", { class: "muted small" }, "Giả định: khớp entry tại giá tín hiệu; SL chạm trước TP trong cùng nến → tính thua (bảo thủ); quá 15 phút chưa chạm → hết hạn (đóng theo giá thị trường)."),
    el("br", {}),
    el("span", { class: "muted small" }, "Cột ", el("b", {}, "Stop"), ": giá SL khuyến nghị · ", el("b", {}, "Kết thúc"), ": giá TP/SL/giá cuối thực tế · ", el("b", {}, "±"), ": chênh lệch kết thúc − vào (", el("span", { class: "up" }, "xanh lãi"), "/", el("span", { class: "down" }, "đỏ lỗ"), ").")));

  const bar = el("div", { class: "toolbar" },
    el("button", { class: "btn primary", id: "journal-cham" }, "🔄 Chấm điểm tất cả"),
    el("button", { class: "btn danger", id: "journal-xoa" }, "🗑 Xóa nhật ký"),
    el("span", { class: "muted small", id: "journal-tiendo" }, ""));
  root.appendChild(bar);

  /* ---------- Trạm quan trắc 24/7 (chạy trên server, không cần mở web) ---------- */
  const TRAM_URL = "https://raw.githubusercontent.com/hayhahen-ui/Trade.2026/data/data/journal-247.json";
  const cTram = el("div", { class: "card", id: "tram-247" },
    el("div", { class: "card-title" }, "🛰️ Trạm quan trắc 24/7"),
    el("p", { class: "muted small" }, "Đang tải dữ liệu trạm…"));
  root.appendChild(cTram);
  (async () => {
    try {
      const resp = await fetch(TRAM_URL); // P1-1: URL ổn định (không ?t=Date.now) để HTTP cache dùng được
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const d = await resp.json();
      cTram.innerHTML = "";
      const capNhat = d.capNhat ? fmtNgayGio(new Date(d.capNhat).getTime()) : "—";
      const dlTram = d.meta && d.meta.bytes ? ` · file ${d.meta.bytes < 1048576 ? Math.round(d.meta.bytes / 1024) + " KB" : (d.meta.bytes / 1048576).toFixed(1) + " MB"}` : "";
      cTram.appendChild(el("div", { class: "card-title" }, "🛰️ Trạm quan trắc 24/7",
        el("span", { class: "muted small" }, ` · cập nhật ${capNhat}${dlTram} · ${Array.isArray(d.vongQuet) ? d.vongQuet.join(" ") : ""}`)));
      const st = d.thongKe || {};
      cTram.appendChild(el("div", { class: "stat-row" },
        theStat("Tín hiệu trạm", String(st.tong || 0)),
        theStat("Đã ngã ngũ", String(st.xong || 0)),
        theStat("Win rate", (st.winRate || 0) + "%", st.xong >= 6 ? (st.winRate >= 50 ? "up" : "down") : ""),
        theStat("Expectancy", ((st.expectancy || 0) >= 0 ? "+" : "") + (st.expectancy || 0) + "R", st.xong >= 6 ? (st.expectancy >= 0 ? "up" : "down") : ""),
        theStat("Đang theo dõi", String(st.dangTheoDoi || 0)),
      ));
      const lessons = Array.isArray(d.baiHoc) ? d.baiHoc : [];
      if (lessons.length) {
        const cL = el("div", {}, el("div", { class: "card-title" }, `🧠 Bài học Kaizen từ trạm (${lessons.length})`));
        for (const l of lessons.slice(0, 6)) {
          const mau = l.muc === "tot" ? "up" : l.muc === "xau" ? "down" : "warn";
          cL.appendChild(el("div", { class: "kv" },
            el("div", {}, el("b", { class: mau }, l.tieuDe), el("div", { class: "muted small" }, l.chiTiet)),
            el("div", { class: "muted small", style: "max-width:46%" }, "💡 " + l.goiY)));
        }
        cTram.appendChild(cL);
      }
      // v2.5.1: bảng trạm CHỈ hiện tín hiệu thật — tín hiệu giấy nằm riêng ở mục bên dưới (tránh hiển thị trùng, tránh nhầm lẫn)
      const tinHieu = Array.isArray(d.tinHieu) ? d.tinHieu : [];
      const tinHieuThat = tinHieu.filter(r => r.loai !== "giay");
      const cT = el("div", {}, el("div", { class: "card-title" }, `📋 Tín hiệu thật từ trạm (${tinHieuThat.length})`));
      if (tinHieuThat.length) {
        const tbl = el("table", { class: "mini-table" });
        tbl.appendChild(el("tr", {},
          el("th", {}, "Giờ vào"), el("th", {}, "Coin"), el("th", {}, "Hướng"),
          el("th", {}, "Entry"), el("th", {}, "Stop"), el("th", {}, "Kết thúc"), el("th", {}, "±"),
          el("th", {}, "Điểm"), el("th", {}, "Trạng thái"), el("th", {}, "R")));
        for (const r of tinHieuThat.slice(0, 20)) {
          const [nhan, cls] = TRANG_THAI_JOURNAL[r.trangThai] || ["?", ""];
          const kq = r.ketQua;
          const gkt = giaKetThuc(r), cl = chenhLechGia(r);
          tbl.appendChild(el("tr", {},
            el("td", {}, fmtNgayGio(r.tsVao)),
            el("td", { class: "strong" }, r.coin),
            el("td", { class: r.side === "long" ? "up" : "down" }, r.side === "long" ? "🟢 LONG" : "🔴 SHORT"),
            el("td", {}, fmtGia(giaVaoHienThi(r))),
            el("td", { class: "down" }, fmtGia(r.sl)),
            el("td", {}, gkt != null ? fmtGia(gkt) : "—"),
            el("td", { class: cl ? (cl.gia >= 0 ? "up" : "down") : "" }, fmtChenhLech(cl)),
            el("td", {}, String(r.diem), r.cauTruc ? el("div", { class: "muted small", title: `Cấu trúc: 4H ${r.cauTruc.htf} · 1H ${r.cauTruc.mtf}` }, `🏯${r.cauTruc.htf}${r.cauTruc.nguoc ? " ⚠" : ""}${r.cauTruc.choch ? " 🔄" : ""}${r.ob && r.ob.xepLoai === "YẾU" ? " 🧱YẾU" : ""}`) : null),
            el("td", { class: cls }, nhan),
            el("td", { class: kq && kq.r != null ? (kq.r >= 0 ? "up" : "down") : "" },
              kq && kq.r != null ? (kq.r >= 0 ? "+" : "") + kq.r + "R" : "—")));
        }
        cT.appendChild(tbl);
      } else {
        cT.appendChild(el("p", { class: "muted" }, "Trạm chưa ghi nhận tín hiệu LONG/SHORT nào."));
      }
      cTram.appendChild(cT);
      // v2.5.0: tín hiệu giấy (mục tiêu 1 tín hiệu/ngày) — tách khỏi thống kê thật
      const giay = tinHieu.filter(r => r.loai === "giay");
      if (giay.length) {
        const cG = el("div", {}, el("div", { class: "card-title" }, `📝 Tín hiệu giấy — mục tiêu 1/ngày (${giay.length})`),
          el("p", { class: "muted small" }, "Setup tốt nhất trong ngày khi không đủ chuẩn vào lệnh thật. Không tính vào win-rate thật, nhưng vẫn chấm điểm để Kaizen học mỗi ngày."));
        const tblG = el("table", { class: "mini-table" });
        tblG.appendChild(el("tr", {},
          el("th", {}, "Ngày"), el("th", {}, "Coin"), el("th", {}, "Hướng"),
          el("th", {}, "Entry"), el("th", {}, "Điểm"), el("th", {}, "Trạng thái"), el("th", {}, "R")));
        for (const r of giay.slice(0, 10)) {
          const [nhan, cls] = TRANG_THAI_JOURNAL[r.trangThai] || ["?", ""];
          const kq = r.ketQua;
          tblG.appendChild(el("tr", {},
            el("td", {}, r.ngay || fmtNgayGio(r.tsVao)),
            el("td", { class: "strong" }, r.coin),
            el("td", { class: r.side === "long" ? "up" : "down" }, r.side === "long" ? "🟢 LONG" : "🔴 SHORT"),
            el("td", {}, fmtGia(giaVaoHienThi(r))),
            el("td", {}, String(r.diem), r.cauTruc ? el("div", { class: "muted small", title: `Cấu trúc: 4H ${r.cauTruc.htf} · 1H ${r.cauTruc.mtf}` }, `🏯${r.cauTruc.htf}${r.cauTruc.nguoc ? " ⚠" : ""}${r.cauTruc.choch ? " 🔄" : ""}${r.ob && r.ob.xepLoai === "YẾU" ? " 🧱YẾU" : ""}`) : null),
            el("td", { class: cls }, nhan),
            el("td", { class: kq && kq.r != null ? (kq.r >= 0 ? "up" : "down") : "" },
              kq && kq.r != null ? (kq.r >= 0 ? "+" : "") + kq.r + "R" : "—")));
        }
        cG.appendChild(tblG);
        cTram.appendChild(cG);
      }
    } catch (e) {
      cTram.innerHTML = "";
      cTram.appendChild(el("div", { class: "card-title" }, "🛰️ Trạm quan trắc 24/7"));
      cTram.appendChild(el("p", { class: "muted" }, "Không tải được dữ liệu trạm lúc này (mạng/GitHub). Trạm vẫn chạy ngầm trên server, mở lại sau sẽ thấy."));
    }
  })();

  const ve = () => {
    const st = thongKeJournal(JOURNAL.all());
    // dọn stat cũ
    root.querySelectorAll(".journal-dong").forEach(n => n.remove());

    const khoi = el("div", { class: "journal-dong" });
    khoi.appendChild(el("div", { class: "stat-row" },
      theStat("Tổng tín hiệu", String(st.tong)),
      theStat("Đã ngã ngũ", String(st.xong)),
      theStat("Win rate", st.winRate + "%", st.xong >= 6 ? (st.winRate >= 50 ? "up" : "down") : ""),
      theStat("Expectancy", (st.expectancy >= 0 ? "+" : "") + st.expectancy + "R", st.xong >= 6 ? (st.expectancy >= 0 ? "up" : "down") : ""),
      theStat("TB giờ tới TP", st.tbGioDenTP ? st.tbGioDenTP + "h" : "—"),
    ));

    // Phân bổ
    const grid = el("div", { class: "bot-grid" });
    const b1 = bangPhanBo("📊 Theo hướng", st.theo.side);
    const b2 = bangPhanBo("🪙 Theo coin", st.theo.coin);
    const b3 = bangPhanBo("🎯 Theo nhóm điểm", st.theo.nhomDiem);
    const b4 = bangPhanBo("🕰️ Theo phiên", st.theo.phien);
    for (const b of [b1, b2, b3, b4]) if (b) grid.appendChild(b);
    khoi.appendChild(grid);

    // Bài học Kaizen
    const lessons = rutBaiHocKaizen(st, JOURNAL.all());
    const cL = el("div", { class: "card" }, el("div", { class: "card-title" }, `🧠 Bài học Kaizen (${lessons.length})`));
    for (const l of lessons) {
      const mau = l.muc === "tot" ? "up" : l.muc === "xau" ? "down" : "warn";
      cL.appendChild(el("div", { class: "kv" },
        el("div", {}, el("b", { class: mau }, l.tieuDe), el("div", { class: "muted small" }, l.chiTiet)),
        el("div", { class: "muted small", style: "max-width:46%" }, "💡 " + l.goiY)));
    }
    khoi.appendChild(cL);

    // v2.17.2: Bỏ bảng "Chi tiết tín hiệu" local trùng lặp — dùng duy nhất bảng "Tín hiệu thật từ trạm"
    // ở phần trạm phía trên (dữ liệu 24/7 đầy đủ hơn). Tránh hiển thị 2 bảng gây nhầm lẫn.
    root.appendChild(khoi);
  };
  ve();

  $("#journal-cham").onclick = async (e) => {
    const btn = e.target, td = $("#journal-tiendo");
    btn.disabled = true;
    try {
      const kq = await JOURNAL.chamDiemTatCa((i, n) => { if (td) td.textContent = `Đang chấm ${i}/${n}…`; });
      if (td) td.textContent = kq.tong ? `Xong: ${kq.ok} chấm được, ${kq.loi} lỗi (trong ${kq.tong} đang theo dõi)` : "Không có tín hiệu nào đang theo dõi.";
    } catch (err) { if (td) td.textContent = "Lỗi: " + err.message; }
    btn.disabled = false;
    ve();
  };
  $("#journal-xoa").onclick = () => {
    if (confirm("Xóa toàn bộ nhật ký tín hiệu? Không thể hoàn tác.")) { JOURNAL.xoaHet(); ve(); }
  };
}
