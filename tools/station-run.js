/* ============================================================
 * Trade.2026 — station-run.js (wrapper chạy trạm 24/7 trên GitHub Actions)
 *
 * VẤN ĐỀ: GitHub Actions mỗi lần chạy là máy mới — file local
 * (.journal-247-store.json, .flow-247-store.json) không tồn tại qua các lần chạy.
 * GIẢI PHÁP (không sửa file gốc collector-247.js / flow-collector.js):
 *   1. Nạp state từ Supabase vào file store local (journal 300 bản ghi mới nhất,
 *      best-setup của ngày, con trỏ last của flow-collector).
 *   2. Chạy script gốc y như trên server (node tools/flow-collector.js TRƯỚC,
 *      rồi node tools/collector-247.js) — chúng đọc/ghi file local bình thường.
 *      Flow chạy trước để collector chấm với kho dòng tiền đã có dữ liệu của
 *      vòng này (trước 10/12/2026 kho còn rỗng lúc chấm → điểm flow 0); flow
 *      lỗi chỉ cảnh báo một dòng, không fail cả vòng 15 phút.
 *   3. Đọc lại file store + payload sau khi chạy, đẩy lên Supabase
 *      (signals / whale_events / liquidations / station_heartbeat),
 *      đồng thời dựng lại file data/flow-247.json đủ 800 sự kiện mới nhất
 *      để workflow đẩy dual-write lên nhánh data cho web đọc.
 *
 * Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY (GitHub Secrets).
 * DRY_RUN=1: vẫn chạy collector/flow và vẫn đọc Supabase, nhưng KHÔNG ghi
 * gì lên Supabase (dùng để chạy thử workflow lần đầu).
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const writer = require("./supabase-writer.js");
const { docKhoFlow } = require("./flow-store");
/* NT1 Wave 2e: archive cuốn chiếu journal — module riêng, không đụng collector-247.js.
 * Thứ tự cố định mỗi vòng: seed → archive+verify → trim → scan → score → push. */
const journalArchive = require("./journal-archive.js");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const JOURNAL_STORE = path.join(DATA_DIR, ".journal-247-store.json");
const FLOW_STORE = path.join(DATA_DIR, ".flow-247-store.json");
const JOURNAL_PAYLOAD = path.join(DATA_DIR, "journal-247.json");
const FLOW_PAYLOAD = path.join(DATA_DIR, "flow-247.json");
const SETTINGS_FILE = path.join(__dirname, "station-settings.json");

const DRY = process.env.DRY_RUN === "1";
const JOURNAL_KEY = "trade2026_signal_journal";
const BEST_KEY = "trade2026_best_setup_ngay";
const SETTINGS_KEY = "siro_settings_v1";
/* 08/12/2026 — bot paper TRẠM: trạng thái nằm cùng kho localStorage của collector
 * (key của assets/js/bot.js). Máy Actions là máy mới mỗi vòng nên nạp/ghi qua
 * heartbeat tram "paper-bot"; web đọc bản công khai data/paper-bot.json. */
const PAPER_KEY = "siro_paperbot_v1";

/* Ngày giờ VN (YYYY-MM-DD) từ epoch ms — khớp cách collector tính ngayStr. */
function ngayVN(tsMs) {
  const d = new Date(tsMs + 7 * 3600e3);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function parseJsonOrNull(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/* Dòng signals (snake_case) -> bản ghi journal (camelCase) để nạp lại localStorage.
 * Các trường không có cột trong signals (featureSnapshot, nnDanhGia, checklist,
 * giaVaoKeHoach, daDanhGiaDen, nn...) bị bỏ — xem ghi chú trong supabase-writer.js.
 * 10/12/2026 (P1): flow_coverage (jsonb) -> flowCoverage; thiếu cột/không có giá
 * trị → null, tín hiệu cũ giữ nguyên đường eval file-based. */
function rowToRecord(row) {
  const tsVao = Date.parse(row.ts_vao || "");
  if (!Number.isFinite(tsVao)) return null;
  return {
    id: row.id,
    coin: row.coin,
    side: row.side,
    loai: row.loai || "that",
    tsVao,
    giaVao: row.gia_vao,
    sl: row.sl,
    tp: row.tp1,
    rr: row.rr,
    diem: row.diem,
    phase: row.phase || null,
    nn: null,
    phien: row.phien || "—",
    bias4h: row.bias_4h || "—",
    cauTruc: parseJsonOrNull(row.cau_truc),
    ob: parseJsonOrNull(row.ob),
    nen: parseJsonOrNull(row.nen),
    checklist: [],
    featureSnapshot: null,
    nnDanhGia: null,
    trangThai: row.trang_thai || "dang_theo_doi",
    ketQua: parseJsonOrNull(row.ket_qua),
    daDanhGiaDen: 0,
    giaVaoKeHoach: null,
    ngay: row.loai === "giay" ? ngayVN(tsVao) : null,
    nguon: row.nguon || "tram",
    flowCoverage: typeof row.flow_coverage === "string" ? parseJsonOrNull(row.flow_coverage) : row.flow_coverage ?? null,
  };
}

function runNode(relScript) {
  console.log(`[station-run] chạy: node ${relScript}`);
  const r = spawnSync("node", [path.join(ROOT, relScript)], { cwd: ROOT, stdio: "inherit" });
  if (r.error) throw new Error(`[station-run] không chạy được ${relScript}: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`[station-run] ${relScript} thoát code ${r.status} — dừng, không ghi Supabase (heartbeat cũ sẽ báo trạm chết)`);
  }
}

function readJsonFile(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

async function main(opts = {}) {
  opts = opts && typeof opts === "object" ? opts : {};
  const batDau = Date.now();
  const phases = [];
  const emitPhase = (pha, chiTiet) => {
    phases.push(pha);
    console.log(`[station-run] pha: ${pha}`);
    if (typeof opts.onPhase === "function") opts.onPhase(pha, chiTiet);
  };
  console.log(`[station-run] bắt đầu ${new Date().toISOString()}${DRY ? " (DRY_RUN — không ghi Supabase)" : ""}`);
  const w = writer.createFromEnv();
  fs.mkdirSync(DATA_DIR, { recursive: true });

  /* ---------- 1. seed: nạp state journal từ Supabase ---------- */
  let hbCollector = null;
  try {
    hbCollector = await w.readHeartbeat("collector-247");
  } catch (e) {
    console.log(`[station-run] ⚠ không nạp được heartbeat collector/best-setup (${e.message.slice(0, 100)})`);
  }
  /* Wave 2e: kéo archive từ nhánh data về trước, lọc id đã archive NGAY TẠI QUERY
   * PostgREST (id=not.in.(...) / ts_vao=gte...) — không tải về rồi lọc phía client. */
  let boLoc = { excludeIds: [], minTsVaoIso: null };
  let syncArc;
  try {
    syncArc = await journalArchive.dongBoArchiveTuSink({
      root: ROOT, dataDir: DATA_DIR, durableSink: opts.durableSink, log: (s) => console.log(s),
    });
  } catch (e) {
    syncArc = { ok: false, lyDo: String((e && e.message) || e).slice(0, 160) };
  }
  if (syncArc && syncArc.ok) {
    boLoc = journalArchive.taoBoLocReseed(syncArc.archiveState);
    if (boLoc.excludeIds.length || boLoc.minTsVaoIso) {
      console.log(`[station-run] re-seed lọc tại query: loại ${boLoc.excludeIds.length} id đã archive${boLoc.minTsVaoIso ? ` + ts_vao>=${boLoc.minTsVaoIso}` : ""}`);
    }
  } else {
    const daArchive = +(hbCollector && hbCollector.meta && hbCollector.meta.ban_ghi_archive) || 0;
    const lyDoSync = (syncArc && syncArc.lyDo) || "không rõ";
    if (daArchive > 0) {
      throw new Error(`[station-run] không đồng bộ được archive (${lyDoSync}) trong khi heartbeat báo ${daArchive} bản ghi đã archive — dừng, không nạp lại id đã archive`);
    }
    console.log(`[station-run] ⚠ không đồng bộ được archive (${lyDoSync}) — chưa từng archive nên seed không lọc`);
  }
  let records = [];
  try {
    const coLoc = boLoc.excludeIds.length > 0 || Boolean(boLoc.minTsVaoIso);
    const rows = coLoc ? await w.readSignals(300, boLoc) : await w.readSignals(300);
    records = (rows || []).map(rowToRecord).filter(Boolean).reverse(); // mới nhất trước -> xếp lại cũ trước
    console.log(`[station-run] nạp journal từ Supabase: ${records.length} bản ghi`);
  } catch (e) {
    console.log(`[station-run] ⚠ không nạp được journal (${e.message.slice(0, 120)}) — chạy với journal rỗng`);
  }
  const store = { [JOURNAL_KEY]: JSON.stringify(records) };
  if (hbCollector && hbCollector.meta && hbCollector.meta.best_setup) {
    store[BEST_KEY] = JSON.stringify(hbCollector.meta.best_setup);
    console.log("[station-run] nạp best-setup của ngày từ heartbeat");
  }
  /* Bot paper trạm (08/12/2026): khôi phục vị thế/equity/lịch sử của vòng trước. */
  try {
    const hbBot = await w.readHeartbeat("paper-bot");
    const st = hbBot && hbBot.meta && hbBot.meta.bot;
    if (st && typeof st === "object") {
      store[PAPER_KEY] = JSON.stringify(st);
      const sl = (st.state && st.state.positions) || [];
      console.log(`[station-run] nạp bot paper trạm: ${sl.length} vị thế, số dư ${st.state && st.state.balance != null ? st.state.balance.toFixed(2) : "?"}`);
    }
  } catch (e) {
    console.log(`[station-run] ⚠ không nạp được bot paper (${e.message.slice(0, 100)}) — bot bắt đầu vòng mới từ vốn ban đầu`);
  }
  /* Cài đặt risk (vốn, % risk, RR) — chỉ khi có file station-settings.json trong repo.
   * Không có file thì engine dùng mặc định (vốn 10000, risk 1%, TP1 RR 1:2, TP2 RR 1:3). */
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      store[SETTINGS_KEY] = fs.readFileSync(SETTINGS_FILE, "utf8");
      console.log("[station-run] nạp cài đặt từ tools/station-settings.json");
    }
  } catch (e) {
    console.log(`[station-run] ⚠ station-settings.json lỗi (${e.message.slice(0, 100)}) — dùng mặc định`);
  }
  fs.writeFileSync(JOURNAL_STORE, JSON.stringify(store));

  /* ---------- 2. Nạp con trỏ flow (last) từ Supabase ---------- */
  let last = {};
  try {
    const hb = await w.readHeartbeat("flow-247");
    if (hb && hb.meta && hb.meta.last) last = hb.meta.last;
    console.log(`[station-run] nạp con trỏ flow: ${Object.keys(last).length} cursor`);
  } catch (e) {
    console.log(`[station-run] ⚠ không nạp được con trỏ flow (${e.message.slice(0, 100)}) — quét lại 100 lệnh/coin`);
  }
  fs.writeFileSync(FLOW_STORE, JSON.stringify({ last, whales: [], liqs: [] }));
  emitPhase("seed", { banGhi: records.length });

  /* ---------- 2b. archive+verify → trim (Wave 2e) ----------
   * Chỉ khi store >= 280; loại dang_theo_doi; chỉ trim sau khi durable sink (nhánh data)
   * commit + verify thành công. Lỗi bất kỳ → giữ nguyên store, vẫn chạy vòng quét. */
  let kqArchive = null;
  try {
    kqArchive = await journalArchive.chayArchiveCuonChieu({
      root: ROOT, dataDir: DATA_DIR, storePath: JOURNAL_STORE, dryRun: DRY,
      durableSink: opts.durableSink, now: opts.now, log: (s) => console.log(s),
      onStep: (s, d) => emitPhase(s, d),
    });
  } catch (e) {
    kqArchive = { ok: false, archived: false, lyDo: String((e && e.message) || e).slice(0, 160) };
  }
  if (kqArchive && !kqArchive.ok) {
    console.log(`[station-run] ⚠ archive cuốn chiếu không hoàn tất (${kqArchive.lyDo}) — store giữ nguyên, vẫn quét`);
  }

  /* ---------- 3. scan: chạy flow-collector gốc (TRƯỚC collector: kho có dòng tiền) ---------- */
  emitPhase("scan");
  /* 10/12/2026 — collector chấm với kho flow đọc tươi từ đĩa (collector-247.js
   * gọi napLiqFeed). Trước đây collector chạy trước nên luôn thấy kho rỗng
   * (điểm flow 0). Flow lỗi/đầy kho chỉ cảnh báo: không fail vòng 15 phút. */
  try {
    runNode("tools/flow-collector.js");
  } catch (e) {
    /* Chỉ lấy mã thoát, không lồng nguyên văn lỗi của runNode: thông báo gốc
     * có chữ "dừng, không ghi Supabase" (đúng với đường collector lỗi) nhưng
     * ở đây wrapper vẫn chạy tiếp nên lồng vào sẽ đọc nhầm là cả vòng dừng. */
    const m = String(e.message || e).match(/thoát code (\d+)/);
    const lyDo = m ? `thoát code ${m[1]}` : String(e.message || e).slice(0, 120);
    console.log(`[station-run] ⚠ bỏ qua flow-collector (${lyDo}) — vẫn chấm tín hiệu với kho đang có, không fail vòng 15 phút`);
  }

  /* ---------- 4. Chạy collector gốc ---------- */
  runNode("tools/collector-247.js");

  /* ---------- 4b. score: báo cáo gộp store + archive (không đổi ngưỡng/verdict) ---------- */
  emitPhase("score");
  try {
    journalArchive.capNhatPayloadBaoCaoGop({
      root: ROOT, dataDir: DATA_DIR, storePath: JOURNAL_STORE, payloadPath: JOURNAL_PAYLOAD,
    });
  } catch (e) {
    console.log(`[station-run] ⚠ không gộp được báo cáo store+archive (${String(e.message || e).slice(0, 120)}) — giữ payload của collector`);
  }

  /* ---------- 5. push: đẩy journal lên Supabase ---------- */
  emitPhase("push");
  const storeAfter = readJsonFile(JOURNAL_STORE, {});
  let ds = [];
  try {
    ds = JSON.parse(storeAfter[JOURNAL_KEY] || "[]");
    if (!Array.isArray(ds)) ds = [];
  } catch {
    ds = [];
  }
  if (DRY) {
    console.log(`[station-run] DRY_RUN: sẽ upsert ${ds.length} bản ghi signals (bỏ qua)`);
  } else {
    await w.writeSignals(ds);
  }
  const payload = readJsonFile(JOURNAL_PAYLOAD, null);
  let bestSetup = null;
  try {
    bestSetup = JSON.parse(storeAfter[BEST_KEY] || "null");
  } catch {
    bestSetup = null;
  }
  if (payload) {
    const meta = {
      vong_quet: payload.vongQuet || [],
      thong_ke: payload.thongKe || null,
      bai_hoc: Array.isArray(payload.baiHoc) ? payload.baiHoc.length : 0,
      ban_ghi: payload.meta?.banGhi ?? ds.length, // Wave 2e: tổng store + archive (khử trùng id)
      ban_ghi_store: ds.length,
      ban_ghi_archive: payload.meta?.banGhiArchive ?? 0,
      archive_files: Array.isArray(payload.meta?.archiveFiles) ? payload.meta.archiveFiles : [],
      archive_vong: kqArchive ? { ok: kqArchive.ok === true, archived: kqArchive.archived === true, so: kqArchive.archivedCount || 0, lyDo: kqArchive.lyDo ?? null } : null,
      hetBoNho: payload.meta?.hetBoNho === true,
      lyDo: payload.meta?.lyDo ?? null,
      best_setup: bestSetup,
    };
    if (DRY) {
      console.log("[station-run] DRY_RUN: sẽ ghi heartbeat collector-247 (bỏ qua)");
    } else {
      await w.writeHeartbeat("collector-247", meta);
    }
  } else {
    console.log("[station-run] ⚠ không thấy file data/journal-247.json sau khi chạy collector");
  }

  /* ---------- 5b. Ghi trạng thái bot paper trạm (08/12/2026) ---------- */
  /* Collector đã chốt state (gọn lịch sử) và ghi vào cùng file store. Đẩy lên
   * heartbeat tram "paper-bot" để vòng 15 phút sau khôi phục đúng vị thế/equity. */
  let botAfter = null;
  try { botAfter = JSON.parse(storeAfter[PAPER_KEY] || "null"); } catch { botAfter = null; }
  if (botAfter && botAfter.state) {
    const stt = botAfter.state;
    const metaBot = {
      bot: botAfter, // đúng shape bot._save(): { config, state }
      positions: Array.isArray(stt.positions) ? stt.positions.length : 0,
      balance: stt.balance ?? null,
      lenh: Array.isArray(stt.history) ? stt.history.length : 0,
      cap_nhat: new Date().toISOString(),
    };
    if (DRY) {
      console.log(`[station-run] DRY_RUN: sẽ ghi heartbeat paper-bot (${metaBot.positions} vị thế, số dư ${metaBot.balance}) — bỏ qua`);
    } else {
      await w.writeHeartbeat("paper-bot", metaBot);
      console.log(`[station-run] bot paper trạm: ${metaBot.positions} vị thế · số dư ${metaBot.balance} · ${metaBot.lenh} lệnh đã đóng`);
    }
  } else {
    console.log("[station-run] ⚠ không thấy trạng thái bot paper sau khi chạy collector");
  }

  /* ---------- 6. Đẩy dòng tiền lên Supabase ---------- */
  // P1-3: đọc kho qua flow-store (JSON cũ + JSONL append-only); hỏng → fallback rỗng như trước.
  const flowStoreAfter = docKhoFlow(FLOW_STORE) || { last: {}, whales: [], liqs: [] };
  const whalesMoi = Array.isArray(flowStoreAfter.whales) ? flowStoreAfter.whales : [];
  const liqsMoi = Array.isArray(flowStoreAfter.liqs) ? flowStoreAfter.liqs : [];
  if (DRY) {
    console.log(`[station-run] DRY_RUN: sẽ upsert ${whalesMoi.length} whales + ${liqsMoi.length} liqs (bỏ qua)`);
  } else {
    await w.writeWhales(whalesMoi);
    await w.writeLiquidations(liqsMoi);
    /* Dựng lại payload đủ 800 sự kiện mới nhất để dual-write cho web.
     * (Store trên Actions chỉ có sự kiện của vòng này; Supabase mới có đủ lịch sử.) */
    const whales800 = (await w.readLatest("whale_events", 800)).reverse();
    const liqs800 = (await w.readLatest("liquidations", 800)).reverse();
    const flowPayload = {
      tram: "flow-247",
      capNhat: new Date().toISOString(),
      nguon: ["OKX", "Hyperliquid"],
      nguong: 100000,
      whales: whales800.map((r) => ({
        id: r.id, san: r.san, coin: r.coin, price: +r.price, qty: +r.qty,
        usd: Math.round(+r.usd || 0), side: r.side, ts: Date.parse(r.ts),
      })),
      liqs: liqs800.map((r) => ({
        id: r.id, san: r.san, coin: r.coin, price: +r.price, qty: +r.qty,
        usd: Math.round(+r.usd || 0), huong: r.side, ts: Date.parse(r.ts),
      })),
    };
    fs.writeFileSync(FLOW_PAYLOAD, JSON.stringify(flowPayload));
    try {
      const statPub = fs.statSync(FLOW_PAYLOAD);
      flowPayload.meta = {
        bytes: statPub.size, storeBytes: 0,
        whales: whales800.length, liqs: liqs800.length,
        hetBoNho: false,
        chinhSach: "Supabase giữ lịch sử; file này chỉ là ảnh 800 mới nhất cho web",
        chuThich: "dual-write: Supabase (live) + nhánh data (web)",
      };
      fs.writeFileSync(FLOW_PAYLOAD, JSON.stringify(flowPayload));
    } catch {}
    await w.writeHeartbeat("flow-247", {
      cap_nhat: flowPayload.capNhat,
      last: flowStoreAfter.last || {},
      whales: whales800.length,
      liqs: liqs800.length,
    });
  }
  console.log(`[station-run] xong trong ${((Date.now() - batDau) / 1000).toFixed(0)}s`);
  return { phases, archive: kqArchive };
}

/* 10/12/2026 (P1): rowToRecord xuất ra để test-p1-flow-coverage.js kiểm tra
 * round-trip flow_coverage -> flowCoverage. Chạy như script vẫn vào main(). */
if (require.main === module) {
  main().catch((e) => {
    console.error("[station-run] FAIL:", e.message);
    process.exit(1);
  });
}
module.exports = { rowToRecord, main };
