/* ============================================================
 * Trade.2026 — Cache universe (H2/B-21, Phase 4)
 * layUniverseTuDong() fetch toàn bộ ticker/24hr (~1-2MB) mỗi vòng 15'
 * = 96 lần/ngày cho 1 danh sách top-30 gần như không đổi. Cache file
 * 4h: 6 lần/ngày thay vì 96 (~16x ít byte). Trạm chạy process mới mỗi
 * vòng nên cache RAM vô dụng — phải cache file. File cache KHÔNG được
 * đẩy lên nhánh data (push-247 chỉ đẩy danh sách file cố định).
 * ============================================================ */
"use strict";
const fs = require("fs");

const UNIVERSE_CACHE_TTL_MS = 4 * 3600 * 1000; // 4h: top-30 theo volume không đổi mấy trong 4h

function docUniverseCache(file) {
  /* Trả {coins, at} bất kể tuổi — người gọi tự quyết tươi/hết hạn để còn
   * dùng cache cũ làm fallback khi fetch lỗi (tốt hơn 7 coin dự phòng). */
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!o || !Array.isArray(o.coins) || !o.coins.length) return null;
    if (typeof o.at !== "number") return null;
    const coins = o.coins.filter((c) => typeof c === "string" && c);
    return coins.length ? { coins, at: o.at } : null;
  } catch { return null; } // file thiếu/hỏng → fetch lại như chưa có cache
}

function luuUniverseCache(file, coins) {
  try {
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), coins }));
    return true;
  } catch { return false; } // ghi cache lỗi không được làm hỏng vòng quét
}

module.exports = { docUniverseCache, luuUniverseCache, UNIVERSE_CACHE_TTL_MS };
