/* ============================================================
 * Trade.2026 — Cầu nối trình duyệt → trạm 24/7 → WhatsApp (v2.15.0)
 * Khi trình duyệt ghi nhận tín hiệu (thật/giấy) và cầu nối được bật trong
 * Cài đặt, bản ghi được đẩy lên nhánh `data` của GitHub
 * (data/browser-signals.json) qua GitHub Contents API.
 * Trạm (tools/bridge-browser.js, cron 2 phút) kéo về, trộn vào journal trạm —
 * cron WhatsApp (1 phút) thấy id mới là gửi tin về máy user.
 * PAT: fine-grained, chỉ repo này, quyền Contents read+write; lưu trong
 * localStorage của trình duyệt user, không gửi đi đâu khác ngoài api.github.com.
 * ============================================================ */
"use strict";

const BRIDGE = {
  REPO: "hayhahen-ui/Trade.2026",
  BRANCH: "data",
  PATH: "data/browser-signals.json",
  MAX_HANG_DOI: 1000, // đầy → dừng đẩy, báo user (KHÔNG tự xóa)

  _xong: false,
  _loiCuoi: null,

  bat() {
    try { return !!(SETTINGS.bridgeBat && (SETTINGS.bridgePat || "").trim()); } catch (e) { return false; }
  },
  trangThai() {
    try {
      if (!SETTINGS.bridgeBat) return "đang tắt.";
      if (!(SETTINGS.bridgePat || "").trim()) return "chưa nhập GitHub PAT.";
    } catch (e) { return "đang tắt."; }
    return this._loiCuoi ? ("lỗi lần cuối: " + this._loiCuoi)
      : "đang bật — tín hiệu mới trên máy này sẽ đẩy lên trạm.";
  },

  /* Bọc JOURNAL.ghiNhan/ghiNhanGiay: có bản ghi mới → đẩy lên trạm (fire-and-forget).
   * Gọi 1 lần lúc boot, sau khi journal.js đã nạp. */
  khoiDong() {
    if (this._xong) return;
    if (typeof JOURNAL === "undefined") return;
    this._xong = true;
    for (const ten of ["ghiNhan", "ghiNhanGiay"]) {
      const goc = JOURNAL[ten];
      if (typeof goc !== "function") continue;
      const self = this;
      JOURNAL[ten] = function (...args) {
        const rec = goc.apply(JOURNAL, args);
        if (rec && self.bat()) self.dayLen(rec);
        return rec;
      };
    }
  },

  /* Trích trường cần thiết để trạm kiểm chứng + soạn tin WhatsApp.
   * Pure — test được. */
  banGhiGon(rec) {
    const r = rec || {};
    return {
      id: String(r.id || ""),
      coin: String(r.coin || "").toUpperCase(),
      side: r.side,
      loai: r.loai === "giay" ? "giay" : "that",
      tsVao: +r.tsVao || Date.now(),
      giaVao: +r.giaVao || 0, sl: +r.sl || 0, tp: +r.tp || 0,
      rr: +r.rr || 0, diem: +r.diem || 0,
      phien: r.phien || "—", bias4h: r.bias4h || "—",
      trangThai: r.trangThai || "dang_theo_doi",
      ketQua: r.ketQua || null, daDanhGiaDen: +r.daDanhGiaDen || 0,
      nn: r.nn != null ? +r.nn : null,
      ngay: r.ngay || null,
      cauTruc: r.cauTruc || null, ob: r.ob || null, nen: r.nen || null, // để tin WhatsApp đủ dòng
      nguon: "browser",
    };
  },

  apiUrl() { return `https://api.github.com/repos/${this.REPO}/contents/${this.PATH}`; },
  maHoa(obj) { return btoa(unescape(encodeURIComponent(JSON.stringify(obj)))); },
  giaiMa(b64) { return JSON.parse(decodeURIComponent(escape(atob(String(b64).replace(/\n/g, ""))))); },

  async dayLen(rec) {
    const gon = this.banGhiGon(rec);
    if (!gon.id || !gon.coin || (gon.side !== "long" && gon.side !== "short")) return;
    let pat = "";
    try { pat = (SETTINGS.bridgePat || "").trim(); } catch (e) {}
    if (!pat) return;
    const headers = { "Accept": "application/vnd.github+json", "Authorization": "Bearer " + pat };
    const nap = async () => {
      const r1 = await fetch(`${this.apiUrl()}?ref=${this.BRANCH}`, { headers });
      if (r1.status === 404) return { sha: null, ds: [] };
      if (!r1.ok) throw new Error("đọc GitHub: HTTP " + r1.status);
      const j1 = await r1.json();
      let ds = [];
      try { const o = this.giaiMa(j1.content || ""); ds = Array.isArray(o.tinHieu) ? o.tinHieu : []; } catch (e) {}
      return { sha: j1.sha || null, ds };
    };
    const ghi = async (sha, ds) => {
      const body = {
        message: `bridge: tín hiệu ${gon.coin} ${gon.side} (${gon.loai}) từ trình duyệt`,
        branch: this.BRANCH,
        content: this.maHoa({ capNhat: new Date().toISOString(), tinHieu: ds }),
      };
      if (sha) body.sha = sha;
      const r2 = await fetch(this.apiUrl(), {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return r2;
    };
    try {
      for (let lan = 0; lan < 2; lan++) { // thử lại 1 lần nếu race sha (409/422)
        const { sha, ds } = await nap();
        if (ds.some(x => x && x.id === gon.id)) { this._loiCuoi = null; return; } // đã có
        if (ds.length >= this.MAX_HANG_DOI) {
          this._loiCuoi = `hàng đợi trạm đầy (${this.MAX_HANG_DOI}) — dừng đẩy, không xóa dữ liệu cũ`;
          return;
        }
        ds.unshift(gon);
        const r2 = await ghi(sha, ds);
        if (r2.status === 409 || r2.status === 422) continue; // race: nạp lại sha mới
        if (!r2.ok) throw new Error("ghi GitHub: HTTP " + r2.status);
        this._loiCuoi = null;
        return;
      }
      this._loiCuoi = "trùng phiên bản GitHub sau 2 lần thử — sẽ đẩy lại ở tín hiệu sau";
    } catch (e) { this._loiCuoi = String((e && e.message) || e).slice(0, 120); }
  },

  /* ===== 08/12/2026 — cấu hình bot paper TRẠM qua SUPABASE (bỏ PAT) =====
   * Tab Bot sửa cấu hình → upsert dòng id=1 của bảng `paperbot_config` trên
   * project Supabase của trạm (cùng project đã có bảng signals). Trạm đọc bảng
   * này ở mỗi vòng 15' + watcher 1' đọc lại khi chấm thoát lệnh.
   * Bảng chỉ chứa cấu hình bot paper: không tiền thật, không bí mật. Anon key là
   * key CÔNG KHAI theo thiết kế Supabase (RLS chỉ mở đúng bảng này), và trạm kẹp
   * biên mọi giá trị ở hopNhatConfig(). KHÔNG dùng GitHub PAT cho đường này nữa. */
  CONFIG_PATH: "data/paperbot-config.json", // file CŨ trên nhánh data — trạm chỉ đọc khi Supabase trống/lỗi
  CONFIG_TABLE: "paperbot_config",

  _supa() {
    const t = typeof TRAM_SUPABASE !== "undefined" ? TRAM_SUPABASE : null;
    const url = t ? String(t.URL || "").trim().replace(/\/+$/, "") : "";
    const key = t ? String(t.ANON_KEY || "").trim() : "";
    return url && key ? { url, key } : null;
  },
  chuaCoSupabase() { return !this._supa(); },
  _hdr() {
    const s = this._supa();
    const h = { apikey: s.key, "Content-Type": "application/json" };
    // Key JWT cũ (eyJ…) cần Authorization; key mới sb_publishable_… không phải JWT.
    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s.key)) h.Authorization = "Bearer " + s.key;
    return h;
  },
  /* Chuẩn hoá trước khi ghi: 0 là giá trị HỢP LỆ (= tắt) nên dùng số ≥ 0, không "|| mặc định". */
  gonPaperbotCfg(cfg) {
    const c = cfg || {};
    const so = (v, mac, min) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= min ? n : mac;
    };
    return {
      enabled: !!c.enabled,
      san: String(c.san || "BINANCE").toUpperCase(),
      mode: c.mode === "cross" ? "cross" : "isolated",
      donBay: so(c.donBay, 3, 1),
      riskPct: so(c.riskPct, 1, 0.1),
      minRR: so(c.minRR, 2, 1),
      maxViThe: Math.round(so(c.maxViThe, 2, 1)),
      loNgayMaxPct: so(c.loNgayMaxPct, 3, 1),
      cooldownPhut: Math.round(so(c.cooldownPhut, 120, 0)),
      catLaiUsd: so(c.catLaiUsd, 5, 0),
      catLoUsd: so(c.catLoUsd, 2, 0),
    };
  },
  async ghiPaperbotConfigSupa(cfg) {
    const s = this._supa();
    if (!s) return { ok: false, loi: "chưa cấu hình Supabase cho web (TRAM_SUPABASE ở assets/js/config.js)" };
    try {
      const r = await fetch(`${s.url}/rest/v1/${this.CONFIG_TABLE}?on_conflict=id`, {
        method: "POST",
        cache: "no-store",
        headers: { ...this._hdr(), Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify([{ id: 1, ...this.gonPaperbotCfg(cfg) }]),
      });
      if (!r.ok) throw new Error("ghi Supabase: HTTP " + r.status);
      this._loiCuoi = null;
      return { ok: true, luc: new Date().toISOString() };
    } catch (e) {
      const loi = String((e && e.message) || e).slice(0, 140);
      this._loiCuoi = loi;
      return { ok: false, loi };
    }
  },
  async docPaperbotConfigSupa() {
    const s = this._supa();
    if (!s) return { ok: false, loi: "chưa cấu hình Supabase cho web" };
    try {
      const r = await fetch(`${s.url}/rest/v1/${this.CONFIG_TABLE}?id=eq.1&select=*`, { headers: this._hdr(), cache: "no-store" });
      if (!r.ok) throw new Error("đọc Supabase: HTTP " + r.status);
      const j = await r.json();
      const row = Array.isArray(j) ? j[0] : j;
      if (!row || typeof row !== "object") return { ok: false, loi: "trạm chưa có dòng cấu hình id=1" };
      return { ok: true, cfg: row };
    } catch (e) {
      const loi = String((e && e.message) || e).slice(0, 140);
      this._loiCuoi = loi;
      return { ok: false, loi };
    }
  },

  /* @deprecated 08/12/2026 — đường GitHub PAT đã được thay bằng Supabase ở trên.
   * GIỮ LẠI (UI không còn gọi) làm lối dự phòng vận hành: trạm vẫn đọc
   * data/paperbot-config.json SAU khi thử Supabase, nên nếu Supabase sập hẳn vẫn
   * còn cách ghi file này bằng tay. Không dùng cho đường cấu hình chính. */
  async dayPaperbotConfig(cfg) {
    let pat = "";
    try { pat = (SETTINGS.bridgePat || "").trim(); } catch (e) {}
    if (!pat) return { ok: false, loi: "chưa nhập GitHub PAT trong Cài đặt (phần cầu nối)" };
    const url = `https://api.github.com/repos/${this.REPO}/contents/${this.CONFIG_PATH}`;
    const headers = { "Accept": "application/vnd.github+json", "Authorization": "Bearer " + pat };
    const gon = {
      capNhat: new Date().toISOString(),
      enabled: !!cfg.enabled,
      san: String(cfg.san || "BINANCE").toUpperCase(),
      mode: cfg.mode === "cross" ? "cross" : "isolated",
      donBay: +cfg.donBay || 3,
      riskPct: +cfg.riskPct || 1,
      minRR: +cfg.minRR || 2,
      maxViThe: +cfg.maxViThe || 2,
      loNgayMaxPct: +cfg.loNgayMaxPct || 3,
      cooldownPhut: Number.isFinite(+cfg.cooldownPhut) && +cfg.cooldownPhut >= 0 ? +cfg.cooldownPhut : 120,
      catLaiUsd: Number.isFinite(+cfg.catLaiUsd) && +cfg.catLaiUsd >= 0 ? +cfg.catLaiUsd : 5,
      catLoUsd: Number.isFinite(+cfg.catLoUsd) && +cfg.catLoUsd >= 0 ? +cfg.catLoUsd : 2,
    };
    try {
      for (let lan = 0; lan < 2; lan++) {
        const r1 = await fetch(`${url}?ref=${this.BRANCH}`, { headers });
        let sha = null;
        if (r1.ok) { const j1 = await r1.json(); sha = j1.sha || null; }
        else if (r1.status !== 404) throw new Error("đọc GitHub: HTTP " + r1.status);
        const body = { message: "bot trạm: cập nhật cấu hình bot paper", branch: this.BRANCH, content: this.maHoa(gon) };
        if (sha) body.sha = sha;
        const r2 = await fetch(url, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
        if (r2.status === 409 || r2.status === 422) continue; // race sha
        if (!r2.ok) throw new Error("ghi GitHub: HTTP " + r2.status);
        this._loiCuoi = null;
        return { ok: true, luc: gon.capNhat };
      }
      return { ok: false, loi: "trùng phiên bản GitHub sau 2 lần thử — thử lại" };
    } catch (e) {
      const loi = String((e && e.message) || e).slice(0, 140);
      this._loiCuoi = loi;
      return { ok: false, loi };
    }
  },
};
