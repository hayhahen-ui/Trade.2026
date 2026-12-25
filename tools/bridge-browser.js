/* ============================================================
 * Trade.2026 — Cầu nối trình duyệt → trạm (v2.15.0, chạy cron 2 phút)
 * Kéo data/browser-signals.json (nhánh `data`, do trình duyệt user đẩy lên
 * khi cầu nối được bật), trộn tín hiệu mới vào:
 *  1. store journal trạm (data/.journal-247-store.json) — để vòng collector
 *     15 phút chấm điểm + đưa vào thống kê như tín hiệu trạm;
 *  2. payload data/journal-247.json (đầu mảng tinHieu) — để cron WhatsApp
 *     (1 phút) thấy id mới là gửi tin ngay, không chờ vòng collector.
 * Kiểm chứng từng bản ghi (id/coin/side/giá hợp lệ), khử trùng theo id.
 * CHÍNH SÁCH BỘ NHỚ (user 26/09/2026): KHÔNG tự xóa. Kho đầy → dừng trộn,
 * giữ nguyên 100% dữ liệu cũ, báo log để cron nhắc user (tối đa 1 lần/ngày).
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const { layKhoa } = require("./paperbot-store-lock");
const { ghiFileAtomic } = require("./journal-archive");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const RAW_URL = "https://raw.githubusercontent.com/hayhahen-ui/Trade.2026/data/data/browser-signals.json";
const STORE_PATH = path.join(DATA_DIR, ".journal-247-store.json");
const SEEN_PATH = path.join(DATA_DIR, ".browser-bridge-seen.json");
const PUBLIC_PATH = path.join(DATA_DIR, "journal-247.json");
const JOURNAL_K = "trade2026_signal_journal";
const JOURNAL_MAX = 300; // = JOURNAL._max (journal.js) — đầy thì dừng, không xóa
const STORE_MAX_BYTES = 1024 * 1024; // cùng giới hạn với collector
const STATE = path.join(DATA_DIR, ".browser-bridge-http.json");
const TEMP = 75; // EX_TEMPFAIL, cron có thể thử ở lượt sau

/* Kiểm chứng + chuẩn hóa 1 bản ghi từ trình duyệt. Pure — test được. */
function hopLe(r) {
  if (!r || typeof r !== "object") return null;
  const id = String(r.id || "").slice(0, 120);
  const coin = String(r.coin || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
  const side = r.side;
  if (!id || !coin || (side !== "long" && side !== "short")) return null;
  const duong = (v) => (Number.isFinite(+v) && +v > 0 ? +v : 0);
  const giaVao = duong(r.giaVao), sl = duong(r.sl), tp = duong(r.tp);
  if (!giaVao || !sl || !tp) return null;
  return {
    id, coin, side,
    loai: r.loai === "giay" ? "giay" : "that",
    tsVao: Number.isFinite(+r.tsVao) ? +r.tsVao : Date.now(),
    giaVao, sl, tp,
    rr: Number.isFinite(+r.rr) ? +r.rr : 0,
    diem: Number.isFinite(+r.diem) ? +r.diem : 0,
    phien: String(r.phien || "—").slice(0, 40),
    bias4h: String(r.bias4h || "—").slice(0, 20),
    trangThai: "dang_theo_doi", ketQua: null, daDanhGiaDen: 0,
    nn: r.nn != null && Number.isFinite(+r.nn) ? +r.nn : null,
    ngay: typeof r.ngay === "string" ? r.ngay.slice(0, 10) : null,
    cauTruc: r.cauTruc && typeof r.cauTruc === "object" ? r.cauTruc : null,
    ob: r.ob && typeof r.ob === "object" ? r.ob : null,
    nen: r.nen && typeof r.nen === "object" ? r.nen : null,
    nguon: "browser",
  };
}

/* Trộn bản ghi mới vào mảng journal của store. Pure — test được.
 * Trả về { journal, daThem: Set(id), dungViDay }. */
function tronVaoStore(journalCu, moi, max) {
  const journal = Array.isArray(journalCu) ? journalCu.slice() : [];
  const coId = new Set(journal.map(r => r && r.id));
  const daThem = new Set();
  let dungViDay = false;
  for (const rec of moi) {
    if (coId.has(rec.id)) continue;
    if (journal.length >= max) { dungViDay = true; break; } // KHÔNG tự xóa
    journal.push(rec);
    coId.add(rec.id);
    daThem.add(rec.id);
  }
  return { journal, daThem, dungViDay };
}

/* Prepend bản đã vào store lên đầu payload.tinHieu (mới nhất trước). Pure — test được. */
function tronVaoPayload(tinHieuCu, moi, daThem, gioiHan) {
  const tinHieu = Array.isArray(tinHieuCu) ? tinHieuCu.slice() : [];
  const coId = new Set(tinHieu.map(r => r && r.id));
  const mapPayload = (rec) => ({
    id: rec.id, coin: rec.coin, side: rec.side, tsVao: rec.tsVao,
    giaVao: rec.giaVao, sl: rec.sl, tp: rec.tp, rr: rec.rr, diem: rec.diem,
    // A' 15/10: giữ giá vào kế hoạch khi trộn tín hiệu browser vào journal public
    giaVaoKeHoach: rec.giaVaoKeHoach != null ? rec.giaVaoKeHoach : null,
    phien: rec.phien, bias4h: rec.bias4h, trangThai: rec.trangThai,
    ketQua: rec.ketQua, daDanhGiaDen: rec.daDanhGiaDen,
    nn: rec.nn, loai: rec.loai, ngay: rec.ngay,
    cauTruc: rec.cauTruc, ob: rec.ob, nen: rec.nen,
  });
  for (const rec of moi) {
    if (!daThem.has(rec.id) || coId.has(rec.id)) continue;
    tinHieu.unshift(mapPayload(rec));
    coId.add(rec.id);
  }
  return tinHieu.slice(0, gioiHan);
}

function docJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}

function retryAfterMs(value) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return Math.max(0, Date.parse(value) - Date.now()) || 0;
}

async function keoHangDoi(state) {
  const headers = { "User-Agent": "Trade.2026-bridge-browser", Accept: "application/json" };
  if (state.etag && fs.existsSync(SEEN_PATH) && fs.existsSync(STORE_PATH)) {
    headers["If-None-Match"] = state.etag;
  }
  for (let lan = 1; lan <= 3; lan++) {
    let lyDo, retry = 0, rateLimited = false;
    try {
      const r = await fetch(RAW_URL, { headers, signal: AbortSignal.timeout(20000) });
      if (r.ok) {
        const queue = await r.json();
        if (!Array.isArray(queue?.tinHieu)) throw new SyntaxError();
        return { ds: queue.tinHieu, etag: r.headers.get("etag") };
      }
      await r.body?.cancel();
      if (r.status === 304 || r.status === 404) {
        console.log(`[bridge-browser] HTTP ${r.status} — KHÔNG CÓ GÌ MỚI`);
        return { ds: [], etag: r.status === 304 ? state.etag : null };
      }
      lyDo = "HTTP " + r.status;
      retry = retryAfterMs(r.headers.get("retry-after"));
      rateLimited = r.status === 429 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0");
      if (!rateLimited && r.status !== 408 && r.status < 500) throw new Error(lyDo);
      if (rateLimited && r.headers.has("x-ratelimit-reset")) {
        retry = Math.max(retry, Number(r.headers.get("x-ratelimit-reset")) * 1000 - Date.now() || 0);
      }
    } catch (e) {
      if (e instanceof SyntaxError) throw new Error("JSON hàng đợi không hợp lệ");
      if (!(e instanceof TypeError) && !["AbortError", "TimeoutError"].includes(e.name)) throw e;
      lyDo = e.name === "TypeError" ? "lỗi mạng" : "timeout";
    }
    // Tổng tối đa 3 × 20s fetch + 2 × 15s nghỉ, dưới nhịp cron 2 phút.
    const delay = Math.max(retry, 1000 * 2 ** lan) + Math.random() * 1000;
    const hoan = lan === 3 || delay > 15000 || (rateLimited && !retry);
    const nghi = hoan ? Math.max(delay, 180000 + Math.random() * 60000) : delay;
    console.log(`[bridge-browser] GitHub raw ${lyDo} lần ${lan}/3` +
      (retry ? ` Retry-After=${retry}ms` : "") + ` — nghỉ ${Math.ceil(nghi)}ms`);
    if (hoan) {
      state.until = Date.now() + Math.ceil(nghi);
      state.reason = lyDo;
      ghiFileAtomic(STATE, JSON.stringify(state));
      return null;
    }
    await new Promise(resolve => setTimeout(resolve, Math.ceil(delay)));
  }
}

function baoDay(state) {
  if (Date.now() - (state.warned || 0) >= 86400000) {
    console.log("[bridge-browser] KHO ĐẦY: dừng trộn, giữ nguyên dữ liệu cũ — chờ user dọn");
    state.warned = Date.now();
  }
  return false;
}

function tron(ds, state) {
  const seen = docJSON(SEEN_PATH, {});
  const moi = ds.map(hopLe).filter(rec => rec && !seen[rec.id]);
  if (!moi.length) {
    console.log("[bridge-browser] KHÔNG CÓ GÌ MỚI");
    return true;
  }

  const store = docJSON(STORE_PATH, {});
  if (!store || typeof store !== "object" || Array.isArray(store)) throw new Error("store không hợp lệ");
  const journalCu = JSON.parse(store[JOURNAL_K] ?? "[]");
  if (!Array.isArray(journalCu)) throw new Error("journal không hợp lệ");
  const { journal, daThem, dungViDay } = tronVaoStore(journalCu, moi, JOURNAL_MAX);
  const payload = docJSON(PUBLIC_PATH, null);
  if (payload && !Array.isArray(payload.tinHieu)) throw new Error("payload không hợp lệ");

  // Chỉ chốt seen sau khi ghi xong. Nếu bị ngắt sau ghi store, lượt sau
  // dùng chính bản đã lưu để phục hồi phần payload còn thiếu.
  const ids = new Set(moi.map(r => r.id));
  const daLuu = journal.filter(r => r && ids.has(r.id));
  if (daThem.size) {
    store[JOURNAL_K] = JSON.stringify(journal);
    const raw = JSON.stringify(store);
    if (Buffer.byteLength(raw) >= STORE_MAX_BYTES) return baoDay(state);
    ghiFileAtomic(STORE_PATH, raw);
  }
  if (payload && daLuu.length) {
    const browser = daLuu.filter(r => r.nguon === "browser");
    payload.tinHieu = tronVaoPayload(payload.tinHieu, browser, new Set(browser.map(r => r.id)), 120);
    ghiFileAtomic(PUBLIC_PATH, JSON.stringify(payload));
  }
  for (const r of daLuu) seen[r.id] = 1;
  if (daLuu.length) ghiFileAtomic(SEEN_PATH, JSON.stringify(seen));
  if (daThem.size) console.log(`[bridge-browser] CÓ TIN MỚI: ${daThem.size} vào store`);
  return dungViDay ? baoDay(state) : true;
}

async function main() {
  const poll = layKhoa({ lockPath: STATE + ".lock", viec: "bridge-browser", staleMs: 120000 });
  if (!poll.ok) {
    console.log("[bridge-browser]", poll.lyDo);
    return TEMP;
  }
  try {
    const state = docJSON(STATE, {});
    if (state.until > Date.now()) {
      console.log(`[bridge-browser] ${state.reason} — chờ thêm ${state.until - Date.now()}ms`);
      return TEMP;
    }
    const result = await keoHangDoi(state);
    if (!result) return TEMP;
    if (result.ds.length) {
      const lock = layKhoa({ viec: "bridge-browser" });
      if (!lock.ok) {
        console.log("[bridge-browser]", lock.lyDo);
        return TEMP;
      }
      try {
        if (!tron(result.ds, state)) result.etag = null;
      } finally { lock.giaiPhong(); }
    }
    ghiFileAtomic(STATE, JSON.stringify({ etag: result.etag, warned: state.warned }));
    return 0;
  } finally { poll.giaiPhong(); }
}

if (require.main === module) main().then(code => { process.exitCode = code; }).catch(e => {
  console.error("[bridge-browser]", e instanceof SyntaxError ? "JSON local không hợp lệ" : e.code || e.message);
  process.exitCode = 1;
});
module.exports = { hopLe, tronVaoStore, tronVaoPayload };
