/* ============================================================
 * Trade.2026 — Kho dòng tiền append-only (P1 Step 3, 02/12/2026)
 * Định dạng kho data/.flow-247-store.json:
 *  - JSONL: mỗi dòng là 1 JSON object. Dòng "w"/"l" = 1 sự kiện
 *    whales/liqs; dòng "last" = toàn bộ con trỏ last (dòng sau thắng).
 *  - File JSON cũ (1 object {last, whales, liqs}) vẫn đọc được:
 *    docKhoFlow() thử JSON.parse toàn file trước, chỉ khi thất bại
 *    mới đọc từng dòng JSONL (dòng cuối dở do crash thì bỏ qua).
 *  - ghiThemStore(st, moi): lần đầu sau đổi định dạng, di trú file
 *    JSON cũ sang JSONL bằng 1 lần ghi đè duy nhất, rồi chỉ append
 *    dòng mới + dòng last mỗi vòng. Không đổi field/key bản ghi;
 *    dedup theo id (Phase 1) và trần 50MB giữ nguyên.
 *  - Sửa của Muse sau khi đo thật trên kho 32,5MB (02/12): ghiThemStore
 *    KHÔNG đọc+parse toàn file mỗi vòng nữa (bản ML AI đọc hết 34MB
 *    chỉ để biết có phải JSON cũ không → append vẫn tốn ~200ms/vòng);
 *    chỉ đọc 64 byte đầu để phân biệt JSON cũ ({"last") với JSONL ({"t":).
 *    Loader JSONL thử parse gộp 1 lần cho nhanh, hỏng thì đọc từng dòng.
 * ============================================================ */
"use strict";
const fs = require("fs");

const DONG_LAST = "last";

/* Đọc kho về dạng { last, whales, liqs } (như napStore cũ).
 * Trả null khi file thiếu/hỏng — caller dùng fallback như trước. */
function docKhoFlow(duongDan) {
  let raw;
  try { raw = fs.readFileSync(duongDan, "utf8"); }
  catch { return null; }
  if (!raw.trim()) return { last: {}, whales: [], liqs: [] };
  try {
    const o = JSON.parse(raw);
    if (o && typeof o === "object" && Array.isArray(o.whales) && Array.isArray(o.liqs))
      return { last: o.last && typeof o.last === "object" ? o.last : {}, whales: o.whales, liqs: o.liqs };
  } catch { /* không phải JSON cũ → thử JSONL */ }
  return docKhoFlowJsonl(raw);
}

/* Đọc file JSONL. Thử parse gộp toàn bộ thành 1 mảng cho nhanh; nếu hỏng
 * (dòng cuối dở do crash giữa lần append) thì đọc từng dòng, bỏ dòng hỏng.
 * Dedup theo id, bản đầu thắng — kho cũ có 24 id liq trùng thật (cùng 1 sự
 * kiện thanh lý ghi 2 lần, giá lệch nhau 1 tick) nên dedup là sửa đúng,
 * không phải mất dữ liệu. */
function docKhoFlowJsonl(raw) {
  const kho = { last: {}, whales: [], liqs: [] };
  const thay = new Set();
  const chen = (o) => {
    if (!o || typeof o !== "object") return;
    if (o.t === DONG_LAST) { if (o.last && typeof o.last === "object") kho.last = o.last; return; }
    if (o.t === "w" || o.t === "l") {
      if (typeof o.id !== "string" || thay.has(o.id)) return;
      thay.add(o.id);
      const { t, ...row } = o;
      if (o.t === "w") kho.whales.push(row); else kho.liqs.push(row);
    }
  };
  let arr = null;
  try { arr = JSON.parse("[" + raw.trim().split("\n").join(",") + "]"); } catch { arr = null; }
  if (arr) { for (const o of arr) chen(o); return kho; }
  for (const dong of raw.split("\n")) {
    const s = dong.trim();
    if (!s) continue;
    try { chen(JSON.parse(s)); } catch { /* dòng cuối dở do crash */ }
  }
  return kho;
}

/* File này có phải JSON cũ không — chỉ đọc 64 byte đầu. File JSON cũ do
 * luuStore/seed ghi luôn bắt đầu bằng {"last" (object {last, whales, liqs});
 * file JSONL bắt đầu bằng {"t":. File rỗng/hỏng/thiếu → false (append). */
function laFileJsonCu(duongDan) {
  let fd;
  try {
    fd = fs.openSync(duongDan, "r");
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, 64, 0);
    const dau = buf.subarray(0, n).toString("utf8");
    return dau.startsWith('{"last"') || dau.startsWith('{"whales"');
  } catch { return false; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
}

/* Ghi thêm dòng mới vào kho. st = store trong bộ nhớ (đã fetch xong);
 * moi = { whales: [...], liqs: [...] } = chỉ dòng mới của vòng này.
 * Trả true khi đã ghi (append hoặc di trú), false khi lỗi ghi. */
function ghiThemStore(duongDan, st, moi) {
  const dongMoi = [];
  for (const r of (moi.whales || [])) dongMoi.push(JSON.stringify({ t: "w", ...r }));
  for (const r of (moi.liqs || [])) dongMoi.push(JSON.stringify({ t: "l", ...r }));
  dongMoi.push(JSON.stringify({ t: DONG_LAST, last: st.last || {} }));
  const them = dongMoi.join("\n") + "\n";
  try {
    if (laFileJsonCu(duongDan)) {
      // Di trú 1 lần duy nhất: toàn bộ kho cũ → JSONL, rồi append dòng mới.
      const cu = docKhoFlow(duongDan) || { last: {}, whales: [], liqs: [] };
      const dong = [];
      for (const r of cu.whales) dong.push(JSON.stringify({ t: "w", ...r }));
      for (const r of cu.liqs) dong.push(JSON.stringify({ t: "l", ...r }));
      fs.writeFileSync(duongDan, (dong.length ? dong.join("\n") + "\n" : "") + them);
    } else {
      fs.appendFileSync(duongDan, them);
    }
    return true;
  } catch { return false; }
}

module.exports = { docKhoFlow, ghiThemStore };
