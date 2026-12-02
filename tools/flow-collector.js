/* ============================================================
 * Trade.2026 — Trạm thu thập dòng tiền 24/7 (flow-collector)
 * Chạy trên server (cron 15 phút), KHÔNG cần mở web.
 * Poll REST: OKX + Hyperliquid (2 sàn gọi được từ server; Binance/Bybit
 * bị chặn geo từ server nhưng web ở VN vẫn thu live đủ 4 sàn).
 *  - Lệnh lớn ≥ $100K → whales (id trùng format web để khử trùng)
 *  - Thanh lý OKX → liqs
 * Ghi data/flow-247.json → web tải về merge vào FlowDB (master data).
 * Dual-write (hybrid 1+2, Wave 2, 28/11/2026): dòng mới ghi thêm lên Supabase
 * (whale_events / liquidations) qua tools/supabase-writer.js — best-effort:
 * lỗi Supabase chỉ log, không fail vòng chạy; JSON vẫn là nguồn thật.
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const { docKhoFlow, ghiThemStore } = require("./flow-store");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const PUBLIC_PATH = path.join(DATA_DIR, "flow-247.json");
const STORE_PATH = path.join(DATA_DIR, ".flow-247-store.json");
const COINS = ["BTC", "ETH", "SOL", "BNB", "DOGE", "DYDX"];
const NGUONG = 100000;          // $100K như web
/* Chính sách bộ nhớ (theo yêu cầu user 26/09/2026): KHÔNG tự xóa.
 * Kho ≥ WARN → in STORAGE_WARN (vẫn ghi). Kho ≥ MAX → dừng ghi,
 * đánh dấu payload, thoát code 2 để cron nhắc user (1 lần/ngày). */
const CB_BYTES = 40 * 1024 * 1024;  // 40MB: cảnh báo (80% trần)
const MAX_BYTES = 50 * 1024 * 1024; // 50MB: đầy → dừng ghi (user chốt 02/11/2026: tăng trần, giữ nguyên toàn bộ dữ liệu)

const jget = async (url, opt = {}) => {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000); // 25s: tránh treo cả vòng cron
  try {
    const r = await fetch(url, { headers: { "User-Agent": "trade2026-flow-247" }, ...opt, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 60)}`);
    return r.json();
  } finally { clearTimeout(t); }
};
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

function napStore() {
  // P1-3: đọc qua flow-store (JSON cũ + JSONL append-only đều đọc được).
  return docKhoFlow(STORE_PATH) || { last: {}, whales: [], liqs: [] };
}
function luuStore(s) { fs.writeFileSync(STORE_PATH, JSON.stringify(s)); }
function dungLuongKho() {
  try { return fs.statSync(STORE_PATH).size; } catch { return 0; }
}
/* Đánh dấu payload là đã dừng ghi (giữ nguyên dữ liệu cũ), để web hiện cảnh báo. */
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
const SONG_SONG_TOI_DA = 5; // số coin chạy đồng thời mỗi lượt (mỗi coin 1 fetch OKX/HL)
// B-09: số trang tối đa mỗi coin mỗi vòng (100 trade/trang → 1000 trade/coin/vòng)
const MAX_TRANG = 10;
async function chaySongSong(items, fn, gioiHan) {
  const kq = [];
  for (let i = 0; i < items.length; i += gioiHan) {
    kq.push(...await Promise.all(items.slice(i, i + gioiHan).map(fn)));
  }
  return kq;
}

async function okxTrades(st) {
  // P1-2: fetch song song theo nhóm (tối đa SONG_SONG_TOI_DA coin/lượt), rồi mới ghi
  // vào kho theo thứ tự COINS — giữ nguyên thứ tự st.whales/st.last như quét tuần tự.
  const ketQua = await chaySongSong(COINS, async (coin) => {
    try {
      // B-09: paging theo cursor after (OKX trả mới→cũ): lấy tới MAX_TRANG
      // trang (1000 trade/coin/vòng) để không bỏ sót khi >100 trade lớn/15'.
      // B-04: so tradeId bằng SỐ (Number), không bằng chuỗi.
      const lastN = Number(st.last["okxT" + coin] || 0) || 0;
      let maxId = lastN;
      const rows = [];
      const thay = new Set();
      let after = null;
      for (let trang = 0; trang < MAX_TRANG; trang++) {
        const url = `https://www.okx.com/api/v5/market/trades?instId=${coin}-USDT-SWAP&limit=100` + (after ? `&after=${after}` : "");
        const d = await jget(url);
        const data = d.data || [];
        if (!data.length) break;
        let nhoNhat = null, gapLast = false;
        for (const t of data) {
          const tid = Number(t.tradeId);
          if (!Number.isFinite(tid)) continue;
          if (tid <= lastN) { gapLast = true; continue; }
          if (thay.has(tid)) continue;
          thay.add(tid);
          if (tid > maxId) maxId = tid;
          if (nhoNhat === null || tid < nhoNhat) nhoNhat = tid;
          const price = num(t.px), qty = num(t.sz), usd = price * qty;
          if (usd < NGUONG) continue;
          rows.push({
            id: `okx-${coin}-${t.tradeId}`, san: "OKX", coin,
            price, qty, usd: Math.round(usd),
            side: String(t.side).toUpperCase() === "SELL" ? "SELL" : "BUY",
            ts: num(t.ts) || Date.now(),
          });
        }
        // Trang chưa đầy, đã chạm mốc last, hoặc không còn trade mới → dừng.
        if (data.length < 100 || gapLast || nhoNhat === null) break;
        if (String(nhoNhat) === after) break; // cursor không tiến → tránh lặp vô hạn
        after = String(nhoNhat);
      }
      rows.reverse(); // OKX trả mới→cũ; đảo lại để kho/payload giữ cũ→mới
      return { coin, rows, maxId };
    } catch (e) { console.log(`  ⚠ OKX trades ${coin}: ${e.message.slice(0, 80)}`); return { coin, rows: [], maxId: null }; }
  }, SONG_SONG_TOI_DA);
  let moi = 0;
  for (const { coin, rows, maxId } of ketQua) {
    for (const r of rows) { st.whales.push(r); moi++; }
    if (maxId !== null) st.last["okxT" + coin] = maxId;
  }
  return moi;
}

async function hlTrades(st) {
  // P1-2: fetch song song theo nhóm (tối đa SONG_SONG_TOI_DA coin/lượt), rồi mới ghi
  // vào kho theo thứ tự COINS — giữ nguyên thứ tự st.whales/st.last như quét tuần tự.
  const ketQua = await chaySongSong(COINS, async (coin) => {
    try {
      const arr = await jget("https://api.hyperliquid.xyz/info", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "recentTrades", coin }),
      });
      const last = st.last["hlT" + coin] || 0;
      let maxTid = last;
      const rows = [];
      for (const t of (Array.isArray(arr) ? arr : [])) {
        const tid = num(t.tid);
        if (tid <= last) continue;
        if (tid > maxTid) maxTid = tid;
        const price = num(t.px), qty = num(t.sz), usd = price * qty;
        if (usd < NGUONG) continue;
        rows.push({
          id: `hl-${coin}-${t.hash || t.tid || t.time}-${t.sz}`, san: "HYPERLIQUID", coin,
          price, qty, usd: Math.round(usd),
          side: t.side === "B" ? "BUY" : "SELL",
          ts: num(t.time) || Date.now(),
        });
      }
      return { coin, rows, maxTid };
    } catch (e) { console.log(`  ⚠ HL trades ${coin}: ${e.message.slice(0, 80)}`); return { coin, rows: [], maxTid: null }; }
  }, SONG_SONG_TOI_DA);
  let moi = 0;
  for (const { coin, rows, maxTid } of ketQua) {
    for (const r of rows) { st.whales.push(r); moi++; }
    if (maxTid !== null) st.last["hlT" + coin] = maxTid;
  }
  return moi;
}

async function okxLiqs(st) {
  // P1-2: fetch song song theo nhóm (tối đa SONG_SONG_TOI_DA coin/lượt), rồi mới ghi
  // vào kho theo thứ tự COINS — giữ nguyên thứ tự st.liqs/st.last như quét tuần tự.
  const ketQua = await chaySongSong(COINS, async (coin) => {
    try {
      // B-09: paging theo cursor after (OKX liquidation-orders trả mới→cũ,
      // after = mốc ts): lấy tới MAX_TRANG trang (1000 thanh lý/coin/vòng).
      // Lưu ý: after là mốc ts — nếu nhiều thanh lý cùng 1 ms ở biên trang,
      // trang sau có thể bỏ sót vài dòng biên (hiếm; vẫn hơn hẳn giới hạn 100).
      const last = st.last["okxL" + coin] || 0;
      let maxTs = last;
      const rows = [];
      const thay = new Set();
      let after = null;
      for (let trang = 0; trang < MAX_TRANG; trang++) {
        const url = `https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&uly=${coin}-USDT&state=filled&limit=100` + (after ? `&after=${after}` : "");
        const d = await jget(url);
        const data = d.data || [];
        if (!data.length) break;
        let nhoNhat = null, gapLast = false;
        for (const g of data) {
          for (const x of (g.details || [])) {
            const ts = num(x.ts);
            if (ts <= last) { gapLast = true; continue; }
            const id = `okxl-${x.ts}-${coin}-${x.sz}`;
            if (thay.has(id)) continue;
            thay.add(id);
            if (ts > maxTs) maxTs = ts;
            if (nhoNhat === null || ts < nhoNhat) nhoNhat = ts;
            const price = num(x.bkPx), qty = num(x.sz), usd = price * qty;
            rows.push({
              id, san: "OKX", coin,
              price, qty, usd: Math.round(usd),
              huong: String(x.side).toUpperCase() === "SELL" ? "LONG" : "SHORT",
              ts: ts || Date.now(),
            });
          }
        }
        // Trang chưa đầy, đã chạm mốc last, hoặc không còn dòng mới → dừng.
        if (data.length < 100 || gapLast || nhoNhat === null) break;
        if (String(nhoNhat) === after) break; // cursor không tiến → tránh lặp vô hạn
        after = String(nhoNhat);
      }
      rows.reverse(); // OKX trả mới→cũ; đảo lại để kho/payload giữ cũ→mới
      return { coin, rows, maxTs };
    } catch (e) { console.log(`  ⚠ OKX liq ${coin}: ${e.message.slice(0, 80)}`); return { coin, rows: [], maxTs: null }; }
  }, SONG_SONG_TOI_DA);
  let moi = 0;
  for (const { coin, rows, maxTs } of ketQua) {
    for (const r of rows) { st.liqs.push(r); moi++; }
    if (maxTs !== null) st.last["okxL" + coin] = maxTs;
  }
  return moi;
}

async function main() {
  const t0 = Date.now();
  console.log(`[flow-247] bắt đầu ${new Date().toISOString()}`);
  const khoBytes = dungLuongKho();
  if (khoBytes >= MAX_BYTES) {
    const lyDo = `kho dòng tiền ${Math.round(khoBytes / 1048576)}MB ≥ giới hạn`;
    danhDauDungGhi(lyDo);
    console.log(`[flow-247] STORAGE_FULL: ${lyDo} — dừng ghi, chờ user dọn`);
    process.exit(2);
  }
  if (khoBytes >= CB_BYTES) console.log(`[flow-247] STORAGE_WARN: kho ${Math.round(khoBytes / 1024)}KB gần đầy`);
  const st = napStore();
  const w1 = await okxTrades(st);
  const w2 = await hlTrades(st);
  const l1 = await okxLiqs(st);
  // P1-3: chỉ append dòng mới + con trỏ last (di trú JSON→JSONL 1 lần ở lần ghi đầu).
  const moiWhales = st.whales.slice(st.whales.length - (w1 + w2));
  const moiLiqs = st.liqs.slice(st.liqs.length - l1);
  // Bổ sung của Muse (không có trong diff ML AI): ghiThemStore trả false thì log,
  // vì bản cũ luuStore throw nên lỗi ghi thấy ngay, còn bản mới im lặng sẽ mất dữ liệu không hay.
  if (!ghiThemStore(STORE_PATH, st, { whales: moiWhales, liqs: moiLiqs }))
    console.log("[flow-247] CẢNH BÁO: không ghi được kho (ghiThemStore trả false)");
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const payloadFlow = {
    tram: "flow-247",
    capNhat: new Date().toISOString(),
    nguon: ["OKX", "Hyperliquid"],
    nguong: NGUONG,
    whales: st.whales.slice(-800),
    liqs: st.liqs.slice(-800),
  };
  // B-20: ghi payload 1 lần — meta.bytes = cỡ payload chưa có meta (như stat cũ).
  payloadFlow.meta = {
    bytes: Buffer.byteLength(JSON.stringify(payloadFlow), "utf8"),
    storeBytes: dungLuongKho(),
    whales: st.whales.length, liqs: st.liqs.length,
    hetBoNho: false,
    chinhSach: "không tự xóa; đầy 50MB thì dừng ghi và nhắc user",
    chuThich: "file công khai (nhánh data) + kho server",
  };
  fs.writeFileSync(PUBLIC_PATH, JSON.stringify(payloadFlow));
  /* Dual-write (hybrid 1+2, Wave 2): ghi dòng mới lên Supabase, best-effort tuyệt đối.
   * Lỗi Supabase (chưa có key, mạng, 401...) chỉ log, KHÔNG fail vòng chạy,
   * JSON vẫn là nguồn thật trong giai đoạn dual-write. Upsert theo id nên chạy
   * lại an toàn. Dòng mới = phần append thêm sau lần fetch (w1+w2 / l1). */
  let sbGhi = "Supabase: bỏ qua";
  try {
    const newWhales = moiWhales;
    const newLiqs = moiLiqs;
    if (newWhales.length + newLiqs.length > 0) {
      const { createFromEnv } = require("./supabase-writer");
      const sb = createFromEnv();
      if (newWhales.length) await sb.writeWhales(newWhales);
      if (newLiqs.length) await sb.writeLiquidations(newLiqs);
      sbGhi = `Supabase: +${newWhales.length}W/+${newLiqs.length}L`;
    } else sbGhi = "Supabase: 0 dòng mới";
  } catch (e) {
    sbGhi = `Supabase LỖI (JSON vẫn ghi): ${String((e && e.message) || e).slice(0, 120)}`;
  }
  console.log(`  mới: ${w1 + w2} lệnh lớn, ${l1} thanh lý | kho: ${st.whales.length}W/${st.liqs.length}L | ${sbGhi} | ${(Date.now() - t0) / 1000 | 0}s`);
}
// B-04/B-09: chỉ chạy main() khi gọi trực tiếp (node tools/flow-collector.js);
// khi require() từ test thì chỉ nạp hàm, không chạy vòng cron.
if (require.main === module) main().catch((e) => { console.error("[flow-247] FAIL:", e.message); process.exit(1); });

module.exports = { jget, num, napStore, luuStore, chaySongSong, okxTrades, hlTrades, okxLiqs, main, COINS, NGUONG, SONG_SONG_TOI_DA, MAX_TRANG };
