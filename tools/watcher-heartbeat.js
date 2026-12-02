"use strict";
/* Trade.2026 — Watcher Heartbeat (B-18).
 *
 * Chạy độc lập trên trạm Linode, mỗi 5 phút qua cron:
 *   node tools/watcher-heartbeat.js
 * Đọc file trạng thái của watcher (exception/logs/watcher-state.json — đường
 * dẫn lấy từ exception/config.json:paths.stateFile, có fallback), rồi ghi 1
 * hàng heartbeat "watcher" vào Supabase (bảng station_heartbeat) bằng
 * writeHeartbeat của tools/supabase-writer.js — cùng cơ chế station-run.js
 * dùng cho collector-247 / flow-247.
 *
 * QUY TẮC:
 * - CHỈ script này ghi heartbeat watcher, mỗi 5 phút/lần. KHÔNG ghi mỗi tick
 *   15s của watcher (tránh spam bảng + tránh heartbeat mới che mất watcher chết).
 * - watcher-state.json THIẾU hoặc đọc hỏng → chỉ log cảnh báo, exit 0, KHÔNG ghi
 *   (không có dữ liệu thì không bịa heartbeat).
 * - watcher-state.json có nhưng lastPollAt CŨ → VẪN GHI (độ cũ chính là tín hiệu —
 *   skill-autorun-5m sẽ thấy watcher STALE).
 * - Lỗi Supabase thoáng qua → log lỗi, exit 0 (lượt cron sau ghi lại).
 * - Thiếu env SUPABASE_URL / SUPABASE_SERVICE_KEY → log lỗi, exit 1 (lỗi cấu
 *   hình, cần sửa ngay — không phải lỗi thoáng qua).
 *
 * Test: node tools/test-b18-heartbeat.js (không cần mạng, không cần Supabase thật).
 */
const fs = require("fs");
const path = require("path");
const writer = require("./supabase-writer.js");

const TRAM = "watcher";
const FALLBACK_STATE = path.join(__dirname, "..", "exception", "logs", "watcher-state.json");

/* Đường dẫn state: lấy từ exception/config.json:paths.stateFile (nguồn thật
 * duy nhất — watcher.js ghi đúng đường đó). Đọc config hỏng → fallback. */
function duongDanStateMacDinh() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "exception", "config.json"), "utf8"));
    const rel = cfg && cfg.paths && cfg.paths.stateFile;
    if (typeof rel === "string" && rel) return path.join(__dirname, "..", rel);
  } catch (e) { /* dùng fallback bên dưới */ }
  return FALLBACK_STATE;
}

const MAC_DINH_STATE = duongDanStateMacDinh();

/* Đọc + parse watcher-state.json. Trả null khi file thiếu, đọc hỏng hoặc JSON hỏng. */
function docState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch (e) {
    return null;
  }
}

/* Chỉ lấy đúng 4 trường meta mà skill-autorun-5m.js cần. Thiếu → null. */
function buildMeta(s) {
  const st = s && typeof s === "object" ? s : {};
  return {
    lastPollAt: typeof st.lastPollAt === "number" ? st.lastPollAt : null,
    counters: st.counters && typeof st.counters === "object" ? st.counters : null,
    lastBarTs: st.lastBarTs && typeof st.lastBarTs === "object" ? st.lastBarTs : null,
    lastFire: st.lastFire && typeof st.lastFire === "object" ? st.lastFire : null,
  };
}

function log(msg) {
  console.log(`[watcher-heartbeat] ${msg}`);
}

/* opts (cho test): { statePath, ghiHeartbeat, log }.
 * - statePath: đường dẫn state (mặc định: argv[2] > env WATCHER_STATE_PATH >
 *   duongDanStateMacDinh()).
 * - ghiHeartbeat: hàm ghi thay cho writeHeartbeat thật (test stub).
 * Trả mã thoát: 0 = ok / bỏ qua (không ghi) / lỗi Supabase thoáng qua;
 * 1 = lỗi cấu hình (thiếu env). */
async function main(opts) {
  const o = opts || {};
  const statePath = o.statePath || process.argv[2] || process.env.WATCHER_STATE_PATH || MAC_DINH_STATE;
  const ghiLog = o.log || log;
  const state = docState(statePath);
  if (!state) {
    ghiLog(`WARN: khong doc duoc state ${statePath}, bo qua, khong ghi heartbeat`);
    return 0;
  }
  const meta = buildMeta(state);
  let ghi;
  if (typeof o.ghiHeartbeat === "function") {
    ghi = o.ghiHeartbeat;
  } else {
    let w;
    try {
      w = writer.createFromEnv();
    } catch (e) {
      ghiLog(`LOI cau hinh: ${e.message}`);
      return 1;
    }
    ghi = (tram, m) => w.writeHeartbeat(tram, m);
  }
  try {
    await ghi(TRAM, meta);
  } catch (e) {
    ghiLog(`LOI ghi Supabase (${e && e.message || e}), thu lai luot cron sau`);
    return 0;
  }
  const tuoiPhut = typeof meta.lastPollAt === "number" && meta.lastPollAt > 0
    ? Math.max(0, Math.round((Date.now() - meta.lastPollAt) / 60000))
    : null;
  ghiLog(`da ghi heartbeat ${TRAM} (lastPollAt=${meta.lastPollAt}${tuoiPhut != null ? ", cu " + tuoiPhut + " phut" : ""})`);
  return 0;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      log(`FAIL: ${err && err.message || err}`);
      process.exit(1);
    });
}

module.exports = { docState, buildMeta, duongDanStateMacDinh, main, MAC_DINH_STATE, TRAM };
