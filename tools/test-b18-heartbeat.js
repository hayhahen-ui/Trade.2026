"use strict";
/* Trade.2026 — Test B-18: heartbeat watcher.
 * Gồm (a) tools/skill-autorun-5m.js — danhGiaHeartbeat lọc theo tram;
 * (b) tools/watcher-heartbeat.js — đọc state + ghi heartbeat (stub Supabase).
 * Chạy: node tools/test-b18-heartbeat.js (không cần mạng, không cần Supabase thật).
 * Yêu cầu: diff skill-autorun-5m.js (S-5, guard require.main) đã áp trước,
 * nếu không require() sẽ chạy luôn main() của skill runner. */
const fs = require("fs");
const os = require("os");
const path = require("path");

let pass = 0;
let fail = 0;
function ok(cond, ten) {
  if (cond) { pass++; console.log(`  PASS: ${ten}`); }
  else { fail++; console.log(`  FAIL: ${ten}`); }
}

const { danhGiaHeartbeat, HEARTBEAT_FRESH_MIN } = require("./skill-autorun-5m.js");
const wh = require("./watcher-heartbeat.js");

const nowMs = Date.now();
const min = (m) => new Date(nowMs - m * 60000).toISOString();
const hang = (tram, tuoiPhut, meta) => ({ tram, cap_nhat: min(tuoiPhut), meta: meta || {} });

console.log("Test (a) danhGiaHeartbeat — loc theo tram");
ok(HEARTBEAT_FRESH_MIN === 20, "nguong tuoi heartbeat = 20 phut");

// 1) collector tươi, flow cũ, watcher tươi → trạm STALE, watcher OK.
let kq = danhGiaHeartbeat([
  hang("watcher", 3, { lastPollAt: nowMs - 3 * 60000 }),
  hang("collector-247", 6),
  hang("flow-247", 45),
], nowMs);
ok(kq.station === "STALE", "tram STALE khi flow cu (45') du collector tuoi (6')");
ok(kq.watcher === "OK", "watcher OK khi lastPollAt tuoi (3')");
ok(kq.heartbeat_age_min === 45, "heartbeat_age_min = tuoi hang tram cu nhat (flow 45')");
ok(kq.watcher_age_min === 3, "watcher_age_min = tuoi hang watcher (3')");
ok(kq.watcher_last_poll_min === 3, "watcher_last_poll_min = 3'");

// 2) Bug cũ: watcher (mới nhất) không được làm trạm OK khi collector/flow cũ.
kq = danhGiaHeartbeat([
  hang("watcher", 1, { lastPollAt: nowMs - 1 * 60000 }),
  hang("telegram-sender", 2),
  hang("bridge-browser", 2),
  hang("collector-247", 50),
  hang("flow-247", 60),
], nowMs);
ok(kq.station === "STALE", "tram STALE du watcher/telegram/bridge deu tuoi — khong lay hang moi nhat");
ok(kq.watcher === "OK", "watcher van OK rieng");

// 3) Cả 2 trạm tươi → OK; thiếu watcher → missing, verdict không đổi.
kq = danhGiaHeartbeat([hang("collector-247", 5), hang("flow-247", 8)], nowMs);
ok(kq.station === "OK", "tram OK khi ca 2 tuoi");
ok(kq.watcher === "missing", "thieu hang watcher → watcher missing");
ok(kq.watcher_age_min === null && kq.watcher_last_poll_min === null, "watcher missing → 2 tuoi null");

// 4) 1 trạm mất, 1 tươi → STALE (không phải UNKNOWN).
kq = danhGiaHeartbeat([hang("collector-247", 4)], nowMs);
ok(kq.station === "STALE", "tram STALE khi flow mat hoan toan");
ok(kq.heartbeat_age_min === 4, "heartbeat_age_min = tuoi hang con lai (collector 4')");

// 5) Cả 2 trạm đều mất → UNKNOWN.
kq = danhGiaHeartbeat([], nowMs);
ok(kq.station === "UNKNOWN", "tram UNKNOWN khi khong co hang tram nao");
ok(kq.heartbeat_age_min === null, "heartbeat_age_min null khi khong co hang tram nao");
ok(kq.watcher === "missing", "watcher missing khi khong co hang nao");

// 6) Watcher: hàng tươi nhưng lastPollAt cũ → STALE (trạng thái theo lastPollAt,
//    không theo cap_nhat — vì heartbeat vẫn ghi khi watcher chết).
kq = danhGiaHeartbeat([
  hang("collector-247", 5),
  hang("flow-247", 7),
  hang("watcher", 2, { lastPollAt: nowMs - 40 * 60000 }),
], nowMs);
ok(kq.watcher === "STALE", "watcher STALE khi lastPollAt cu (40') du hang chi 2'");
ok(kq.watcher_last_poll_min === 40, "watcher_last_poll_min = 40'");
ok(kq.station === "OK", "tram van OK (watcher khong doi verdict tram)");

// 7) Watcher: có hàng nhưng thiếu meta.lastPollAt → UNKNOWN.
kq = danhGiaHeartbeat([
  hang("collector-247", 5),
  hang("flow-247", 7),
  hang("watcher", 2, {}),
], nowMs);
ok(kq.watcher === "UNKNOWN", "watcher UNKNOWN khi thieu lastPollAt");
ok(kq.watcher_last_poll_min === null, "watcher_last_poll_min null khi thieu lastPollAt");

console.log("Test (b) watcher-heartbeat.js");
(async () => {
  // Đường mặc định phải trỏ đúng file watcher ghi (không phải state.json).
  ok(wh.MAC_DINH_STATE.endsWith(path.join("exception", "logs", "watcher-state.json")),
    "duong state mac dinh = exception/logs/watcher-state.json");
  ok(wh.duongDanStateMacDinh().endsWith("watcher-state.json"),
    "duongDanStateMacDinh() doc tu config.json");

  // Fake state.json trong thư mục tạm + stub supabase-writer.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-test-"));
  const statePath = path.join(tmp, "watcher-state.json");
  const state = {
    version: 1, startedAt: "2026-12-02T00:00:00.000Z",
    lastBarTs: { "15m": 1796136000000, "1m": 1796136900000 },
    lastFire: { "BTC-1m-up": 1796136800000 },
    lastPollAt: nowMs - 2 * 60000,
    counters: { alerts: 3, forwards: 1, polls: 120, fetchErrors: 0 },
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  const daGhi = [];
  const stub = async (tram, meta) => { daGhi.push({ tram, meta }); };
  const code = await wh.main({ statePath, ghiHeartbeat: stub, log: () => {} });
  ok(code === 0, "main() tra 0 khi ghi thanh cong");
  ok(daGhi.length === 1, "ghi dung 1 heartbeat");
  ok(daGhi[0] && daGhi[0].tram === "watcher", "tram = watcher");
  ok(daGhi[0] && daGhi[0].meta.lastPollAt === state.lastPollAt, "meta.lastPollAt dung");
  ok(daGhi[0] && daGhi[0].meta.counters && daGhi[0].meta.counters.polls === 120, "meta.counters dung");
  ok(daGhi[0] && daGhi[0].meta.lastBarTs && daGhi[0].meta.lastBarTs["15m"] === 1796136000000, "meta.lastBarTs dung");
  ok(daGhi[0] && daGhi[0].meta.lastFire && daGhi[0].meta.lastFire["BTC-1m-up"] === 1796136800000, "meta.lastFire dung");
  ok(daGhi[0] && Object.keys(daGhi[0].meta).length === 4, "meta chi co dung 4 truong");

  // state.json thiếu → exit 0, không ghi.
  const daGhi2 = [];
  const code2 = await wh.main({ statePath: path.join(tmp, "khong-co.json"), ghiHeartbeat: async (t, m) => daGhi2.push([t, m]), log: () => {} });
  ok(code2 === 0, "main() tra 0 khi state.json thieu");
  ok(daGhi2.length === 0, "state.json thieu → khong ghi heartbeat");

  // state.json hỏng (JSON sai) → exit 0, không ghi.
  const stateHong = path.join(tmp, "hong.json");
  fs.writeFileSync(stateHong, "{ khong phai json");
  const daGhi3 = [];
  const code3 = await wh.main({ statePath: stateHong, ghiHeartbeat: async (t, m) => daGhi3.push([t, m]), log: () => {} });
  ok(code3 === 0, "main() tra 0 khi state.json hong");
  ok(daGhi3.length === 0, "state.json hong → khong ghi heartbeat");

  // state.json có nhưng lastPollAt cũ → VẪN GHI.
  const stateCu = path.join(tmp, "cu.json");
  fs.writeFileSync(stateCu, JSON.stringify({ ...state, lastPollAt: nowMs - 90 * 60000 }));
  const daGhi4 = [];
  const code4 = await wh.main({ statePath: stateCu, ghiHeartbeat: async (t, m) => daGhi4.push({ tram: t, meta: m }), log: () => {} });
  ok(code4 === 0, "main() tra 0 khi lastPollAt cu");
  ok(daGhi4.length === 1 && daGhi4[0].meta.lastPollAt === nowMs - 90 * 60000, "lastPollAt cu → VAN GHI (do cu la tin hieu)");

  // Lỗi Supabase thoáng qua → exit 0, không throw.
  const code5 = await wh.main({ statePath, ghiHeartbeat: async () => { throw new Error("ECONNRESET"); }, log: () => {} });
  ok(code5 === 0, "main() tra 0 khi Supabase loi thoang qua");

  // docState / buildMeta trực tiếp.
  ok(wh.docState(statePath) && wh.docState(statePath).lastPollAt === state.lastPollAt, "docState() doc dung state");
  ok(wh.docState(path.join(tmp, "khong-co.json")) === null, "docState() tra null khi thieu file");
  const meta = wh.buildMeta({ lastPollAt: 123, counters: { polls: 1 }, lastBarTs: {}, lastFire: {} });
  ok(meta.lastPollAt === 123 && meta.counters.polls === 1, "buildMeta() lay dung 4 truong");
  ok(wh.buildMeta({}).lastPollAt === null && wh.buildMeta(null).counters === null, "buildMeta() thieu truong → null");

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nKet qua: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
