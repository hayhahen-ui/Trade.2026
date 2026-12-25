/* ============================================================
 * Trade.2026 — Khóa store bot paper (dùng chung collector 15' và watcher 1')
 * ------------------------------------------------------------
 * Store `.journal-247-store.json` là JSON đọc/ghi cả file. Nếu watcher ghi
 * (đóng lệnh) đúng lúc collector đang chạy vòng, collector ghi đè bằng state
 * cũ → mất lệnh vừa đóng. Khóa file bằng cờ O_EXCL ("wx") chặn đúng chỗ đó:
 * bên nào không lấy được khóa thì BỎ LƯỢT (không chờ, không ghi).
 *
 * - File khóa: data/.paperbot-store.lock, nội dung { pid, ts, viec }.
 * - Khóa coi là stale sau 10 phút (theo ts trong file) → được xóa & lấy lại,
 *   để một tiến trình chết giữa chừng không khóa hệ thống mãi.
 * - `lamMoi()` đẩy ts lên hiện tại: vòng chạy dài (collector quét cả universe)
 *   không bị watcher cướp khóa khi quá 10 phút.
 * - `giaiPhong()` chỉ xóa khóa mang đúng pid của mình (không xóa khóa người khác).
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const LOCK_PATH = path.join(ROOT, "data", ".paperbot-store.lock");
const STALE_MS = 10 * 60 * 1000;

function docKhoa(lockPath) {
  try {
    const j = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return j && typeof j === "object" ? j : null;
  } catch (e) {
    return null;
  }
}

function tuoiKhoa(lockPath, cu, now) {
  const ts = cu && Number(cu.ts) > 0 ? Number(cu.ts) : NaN;
  if (Number.isFinite(ts)) return now - ts;
  try { return now - fs.statSync(lockPath).mtimeMs; } catch (e) { return 0; }
}

/**
 * Thử lấy khóa. Trả { ok, lyDo, lockPath, pid, giaiPhong(), lamMoi() }.
 * ok=false nghĩa là lượt này phải bỏ (không ném lỗi).
 */
function layKhoa({ lockPath = LOCK_PATH, staleMs = STALE_MS, pid = process.pid, now = Date.now(), viec = "" } = {}) {
  // Chỉ tiến trình CLI của collector giữ khóa xuyên suốt các bước gọi API.
  const collector = viec === "collector-247" && require.main?.filename === path.join(__dirname, "collector-247.js");
  const io = collector ? require("./collector-io") : null;
  const tao = () => fs.writeFileSync(lockPath, JSON.stringify({ pid, ts: now, viec }), { flag: "wx" });

  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    tao();
  } catch (e) {
    if (!e || e.code !== "EEXIST") {
      return { ok: false, lyDo: `không tạo được khóa (${(e && e.code) || (e && e.message) || e})`, lockPath };
    }
    // Đã có khóa: chỉ lấy lại khi stale.
    const cu = docKhoa(lockPath);
    const tuoi = tuoiKhoa(lockPath, cu, now);
    if (!(Number.isFinite(tuoi) && tuoi > staleMs)) {
      const ai = cu && cu.pid ? `pid ${cu.pid}` : "không rõ pid";
      return { ok: false, lyDo: `khóa đang bị giữ (${ai}, ${Math.max(0, Math.round(tuoi / 1000))}s)`, lockPath };
    }
    // Stale: xóa rồi tạo lại. Hai bên cùng thấy stale thì bên tạo được sau thắng.
    try { fs.unlinkSync(lockPath); } catch (e) { /* người khác vừa xóa — cứ thử tạo */ }
    try {
      tao();
    } catch (e) {
      return { ok: false, lyDo: `khóa stale nhưng bên khác vừa lấy (${(e && e.code) || "lỗi"})`, lockPath };
    }
  }

  function conCuaMinh() {
    const hienTai = docKhoa(lockPath);
    return !!(hienTai && Number(hienTai.pid) === Number(pid));
  }

  const ketThuc = io?.gioiHanMang();
  return {
    ok: true,
    lyDo: "",
    lockPath,
    pid,
    giaiPhong() {
      try { if (conCuaMinh()) fs.unlinkSync(lockPath); } catch (e) { /* mất khóa rồi — bỏ qua */ }
      if (ketThuc) ketThuc();
    },
    lamMoi(ts = Date.now()) {
      try {
        if (!conCuaMinh()) return false;
        fs.writeFileSync(lockPath, JSON.stringify({ pid, ts, viec }));
        return true;
      } catch (e) {
        return false;
      }
    },
  };
}

module.exports = { LOCK_PATH, STALE_MS, layKhoa, docKhoa };
