/* ============================================================
 * Trade.2026 — Watcher thoát lệnh bot paper TRẠM (mỗi 1 phút, 08/12/2026)
 * ------------------------------------------------------------
 * Vì sao có file này: `danhGiaViThe()` (SL/TP/BE/cắt $ lãi/lỗ) chỉ được chấm
 * trong vòng collector 15 phút, nên lệnh chạm ngưỡng có thể chậm tới 15 phút
 * mới đóng. Watcher này chấm ĐÚNG phần thoát lệnh mỗi 1 phút, độc lập với
 * collector: không nạp engine/SMC/TA, chỉ nạp config + utils + class PaperBot
 * thật (cùng luật với web và collector).
 *
 * Nguyên tắc:
 * - Không có vị thế mở → thoát ngay: không gọi giá, không ghi file.
 * - Có vị thế → nạp store, áp cấu hình (Supabase → file GitHub → mặc định),
 *   chấm giá REST cho ĐÚNG các coin đang mở, ghi lại store + data/paper-bot.json.
 * - Đóng lệnh (hoặc cấu hình vừa đổi) → đẩy ngay data/paper-bot.json lên nhánh
 *   `data` để web tươi trong 1–2 phút (thay vì chờ push-247 mỗi giờ).
 * - Khóa store dùng CHUNG với collector (tools/paperbot-store-lock.js): bên
 *   kia đang giữ khóa thì bỏ lượt, không ghi đè.
 * - Mọi lỗi: log 1 dòng, exit 0 (không làm chết cron). Không bao giờ xóa dữ liệu.
 *
 * Chạy: node tools/paperbot-watch-1m.js   (cron 1 phút, timeout 50s)
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { execFileSync } = require("child_process");
const PBT = require("./paperbot-station");
const { layKhoa } = require("./paperbot-store-lock");

const ROOT = path.join(__dirname, "..");
const STORE_PATH = path.join(ROOT, "data", ".journal-247-store.json"); // cùng collector-247 (DATA_DIR=data); SAI đường = watcher mù vị thế (bug 08/12/2026)
const PAYLOAD_PATH = path.join(ROOT, "data", "paper-bot.json");
const GIOI_HAN_MS = 50 * 1000; // cron 1 phút → chừa 10s cho lần chạy sau
const BOT_KEY = PBT.BOT_KEY;
const TRAM = "watcher-1m";
/* Chỉ những trường này mới tính là "cấu hình đổi" (bỏ _nguonCauHinh/_capNhatCauHinh). */
const TRUONG_CFG = ["enabled", "san", "mode", "donBay", "riskPct", "minRR", "maxViThe",
  "loNgayMaxPct", "cooldownPhut", "catLaiUsd", "catLoUsd"];

let KHOA_HIEN_TAI = null;
process.on("exit", () => { if (KHOA_HIEN_TAI) { try { KHOA_HIEN_TAI.giaiPhong(); } catch (e) {} KHOA_HIEN_TAI = null; } });

function docJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { return null; }
}

/* Store là JSON 1 dòng y như luuStore() của collector (giá trị localStorage
 * đều là string). Ghi qua file tạm rồi rename để không bao giờ để lại store
 * cụt giữa chừng nếu tiến trình bị kill. */
function luuStore(lsMem, storePath) {
  const tam = `${storePath}.tmp-${process.pid}`;
  fs.writeFileSync(tam, JSON.stringify(lsMem));
  fs.renameSync(tam, storePath);
}

function luuPayload(payload, payloadPath) {
  fs.mkdirSync(path.dirname(payloadPath), { recursive: true });
  const tam = `${payloadPath}.tmp-${process.pid}`;
  fs.writeFileSync(tam, JSON.stringify(payload));
  fs.renameSync(tam, payloadPath);
}

/* Đọc state bot từ store: lsMem[BOT_KEY] là STRING JSON ({config, state}). */
function docStateBot(lsMem) {
  const raw = lsMem && lsMem[BOT_KEY];
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) { return null; }
}

function soViTheMo(lsMem) {
  const b = docStateBot(lsMem);
  return b && b.state && Array.isArray(b.state.positions) ? b.state.positions.length : 0;
}

function khacCauHinh(truoc, moi) {
  if (!moi) return false;
  if (!truoc) return true; // chưa có payload cũ → cần đẩy bản mới
  return TRUONG_CFG.some((k) => String(truoc[k]) !== String(moi[k]));
}

/* Dựng bot trạm tối thiểu: config + utils + class PaperBot thật (KHÔNG engine). */
function dungTram({ lsMem, fetchGia, docCfg, log, root = ROOT }) {
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, Map, Set, RegExp, Object, Array,
    Number, String, Boolean, Error, TypeError, SyntaxError,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    fetch: (...a) => fetch(...a),
    AbortController,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    document: { dispatchEvent() {}, addEventListener() {} },
    window: {},
    navigator: { userAgent: "paperbot-watch-1m" },
    localStorage: {
      getItem: (k) => (k in lsMem ? lsMem[k] : null),
      setItem: (k, v) => { lsMem[k] = String(v); },
      removeItem: (k) => { delete lsMem[k]; },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const load = (rel) => vm.runInContext(fs.readFileSync(path.join(root, rel), "utf8"), ctx, { filename: rel });
  ["assets/js/config.js", "assets/js/utils.js"].forEach(load);
  return PBT.khoiTao({ sandbox, run: (code) => vm.runInContext(code, ctx), load, lsMem, fetchGia, docCfg, log });
}

/* Đẩy CHỈ data/paper-bot.json lên nhánh `data` (cùng gh_push.py như push-247.js). */
function dayPaperBot({ root = ROOT, log = () => {}, script } = {}) {
  const p = script || process.env.GH_PUSH || path.join(process.env.HOME || "", "workspace/skills/github-push/bin/gh_push.py");
  if (!p || !fs.existsSync(p)) return { ok: false, lyDo: "thiếu gh_push.py — bỏ đẩy file" };
  try {
    execFileSync("python3",
      [p, "--repo", "hayhahen-ui/Trade.2026", "--branch", "data",
       "--message", `bot paper trạm: thoát lệnh ${new Date().toISOString()}`,
       "--base-dir", root, "--files", "data/paper-bot.json"],
      { cwd: root, timeout: 45000, stdio: "pipe" });
    return { ok: true, lyDo: "" };
  } catch (e) {
    return { ok: false, lyDo: `gh_push lỗi: ${String((e && (e.message || e.stderr)) || e).slice(0, 160)}` };
  }
}

/**
 * Một lượt watcher. Trả { bo, lyDo, dong, conLai, cfgDoi, daDay } — không ném lỗi
 * ra ngoài trừ lỗi lập trình; mọi lỗi I/O/mạng đều thành 1 dòng log + exit 0.
 */
async function chay({
  storePath = STORE_PATH, payloadPath = PAYLOAD_PATH, lockPath, staleMs,
  fetchGia, docCfg, dayFile, log = () => {}, root = ROOT,
} = {}) {
  const khoa = layKhoa({ lockPath, staleMs, viec: TRAM });
  if (!khoa.ok) return { bo: true, lyDo: khoa.lyDo, dong: 0, conLai: 0, cfgDoi: false, daDay: false };
  KHOA_HIEN_TAI = khoa;
  try {
    const lsMem = docJson(storePath);
    if (!lsMem || typeof lsMem !== "object") {
      return { bo: true, lyDo: "không đọc được store", dong: 0, conLai: 0, cfgDoi: false, daDay: false };
    }

    // Thoát sớm: không có vị thế mở → không gọi giá, không ghi file.
    const moLucDau = soViTheMo(lsMem);
    if (!moLucDau) {
      return { bo: true, lyDo: "không có vị thế mở", dong: 0, conLai: 0, cfgDoi: false, daDay: false };
    }

    const cfgTruoc = (docJson(payloadPath) || {}).config || null;
    const tram = dungTram({ lsMem, fetchGia, docCfg, log, root });
    const cfgMoi = await tram.apDungConfig();
    const dg = await tram.danhGiaViThe(); // chấm giá REST cho đúng các coin đang mở
    const payload = tram.chot(TRAM);

    luuStore(lsMem, storePath);          // state bot (vị thế đóng/BE/log) nằm trong lsMem
    luuPayload(payload, payloadPath);    // số liệu trạm cho web

    const cfgDoi = khacCauHinh(cfgTruoc, cfgMoi);
    let day = { ok: false, lyDo: "" };
    if (dg.dong > 0 || cfgDoi) day = dayFile ? dayFile({ root, log }) : { ok: false, lyDo: "không có dayFile" };
    return { bo: false, lyDo: "", dong: dg.dong, conLai: dg.conLai, cfgDoi, daDay: !!(day && day.ok), dayLyDo: (day && day.lyDo) || "" };
  } finally {
    khoa.giaiPhong();
    if (KHOA_HIEN_TAI === khoa) KHOA_HIEN_TAI = null;
  }
}

function main() {
  const dongHo = setTimeout(() => {
    console.log(`[${TRAM}] quá ${GIOI_HAN_MS / 1000}s — thoát, lượt sau thử lại`);
    process.exit(0);
  }, GIOI_HAN_MS);
  chay({ log: (m) => console.log(m), dayFile: dayPaperBot, docCfg: () => PBT.docConfigNguon() })
    .then((kq) => {
      if (kq.bo) return; // im lặng khi không có vị thế / bỏ lượt do khóa
      if (kq.dong > 0) console.log(`[${TRAM}] đóng ${kq.dong} vị thế, còn ${kq.conLai}${kq.daDay ? "" : ` (chưa đẩy file: ${kq.dayLyDo})`}`);
      if (kq.cfgDoi) console.log(`[${TRAM}] cấu hình đổi → đã áp và ghi payload`);
    })
    .catch((e) => console.error(`[${TRAM}] lỗi: ${String((e && e.message) || e).slice(0, 200)}`))
    .finally(() => { clearTimeout(dongHo); process.exit(0); });
}

if (require.main === module) main();

module.exports = { chay, dungTram, dayPaperBot, docStateBot, soViTheMo, khacCauHinh, STORE_PATH, PAYLOAD_PATH, GIOI_HAN_MS, TRUONG_CFG };
