/* ============================================================
 * Trade.2026 — Cache nến 4h/1h trên file cho trạm (H3, Phase 4)
 * Trạm chạy process mới mỗi vòng 15' nên cache RAM trong engine vô dụng.
 * Module này bọc fetchKlines: chỉ cache 4h/1h, 15m và các khung khác đi
 * thẳng (trigger cần nến tươi). Quy tắc đúng đắn duy nhất:
 *   hetHan = openTime của nến cuối (nến forming) + độ dài khung.
 * Trước hetHan, tập nến ĐÃ ĐÓNG không thể đổi (nến đóng là bất biến),
 * nên trả cache là an toàn; sau hetHan phải fetch lại. Nến forming trong
 * mảng cache có close cũ — vô hại vì B-06 đã bỏ nến forming khỏi mọi
 * đầu vào cấu trúc của 4h/1h, và `gia` chỉ lấy từ nến 15m (không cache).
 * File hỏng/quá lớn → bỏ qua, fetch lại như chưa có cache.
 * ============================================================ */
"use strict";
const fs = require("fs");

const KLINE_CACHE_MS = { "4h": 4 * 3600 * 1000, "1h": 3600 * 1000 };
const KLINE_CACHE_MAX_BYTES = 5 * 1024 * 1024; // 5MB: to hơn thì bỏ, fetch lại

const khoa = (coin, interval, limit) => coin + "|" + interval + "|" + (limit || 260);

function napKlineCache(file, nowMs) {
  const map = new Map();
  try {
    if (fs.statSync(file).size > KLINE_CACHE_MAX_BYTES) return map;
    const o = JSON.parse(fs.readFileSync(file, "utf8"));
    const now = nowMs || Date.now();
    for (const [k, v] of Object.entries(o || {})) {
      if (v && Array.isArray(v.nen) && v.nen.length && typeof v.hetHan === "number" && v.hetHan > now) map.set(k, v);
    }
  } catch {} // file thiếu/hỏng → cache rỗng
  return map;
}

function luuKlineCache(file, map, nowMs) {
  try {
    const now = nowMs || Date.now();
    const o = {};
    for (const [k, v] of map) if (v && v.hetHan > now) o[k] = v;
    fs.writeFileSync(file, JSON.stringify(o));
    return true;
  } catch { return false; } // ghi cache lỗi không được làm hỏng vòng quét
}

/* Bọc fetchKlines(coin, interval, limit) bằng cache file (Map đã nạp). */
function klineCacheFetch(map, fetchGoc) {
  return async (coin, interval, limit) => {
    const ms = KLINE_CACHE_MS[interval];
    if (!ms) return fetchGoc(coin, interval, limit); // 15m...: không cache
    const k = khoa(coin, interval, limit);
    const e = map.get(k);
    if (e && Date.now() < e.hetHan) return e.nen.slice(); // copy nông: engine không được sửa mảng cache
    const nen = await fetchGoc(coin, interval, limit);
    if (Array.isArray(nen) && nen.length) {
      const last = nen[nen.length - 1];
      if (last && typeof last.openTime === "number") map.set(k, { nen, hetHan: last.openTime + ms });
    }
    return nen;
  };
}

module.exports = { napKlineCache, luuKlineCache, klineCacheFetch, KLINE_CACHE_MS, KLINE_CACHE_MAX_BYTES };
