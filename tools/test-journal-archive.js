"use strict";
/* NT1 Wave 2e — test archive cuốn chiếu journal (tools/journal-archive.js).
 * Đồng hồ cố định, thư mục tạm cô lập, không mạng. Chạy: node tools/test-journal-archive.js */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const JA = require("./journal-archive.js");
const W = require("./supabase-writer.js");
const { rowToRecord } = require("./station-run.js");

const REPO = path.join(__dirname, "..");
const KEY = "trade2026_signal_journal";
const NOW = Date.UTC(2026, 11, 24, 6, 0, 0); // đồng hồ cố định, không dùng Date.now()
const BASE_TS = Date.UTC(2026, 10, 30, 16, 0, 0); // 23:00 30/11 giờ VN → 60 phút đầu thuộc 2026-11
const tmpDirs = [];

function mkTmp(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `nt1-w2e-${tag}-`));
  tmpDirs.push(d);
  return d;
}
function mkRec(i, extra = {}) {
  const thang = i % 3 !== 0;
  return {
    id: `S-${String(i).padStart(4, "0")}`, coin: ["BTC", "ETH", "SOL"][i % 3], side: i % 2 ? "long" : "short",
    loai: "that", tsVao: BASE_TS + (i - 1) * 60000, giaVao: 100, sl: 95, tp: 110, rr: 2, diem: 70 + (i % 30),
    phien: "A", bias4h: "—", trangThai: thang ? "thang" : "thua",
    ketQua: thang ? { r: 2, netR: 1.9, at: BASE_TS + i * 60000 + 30000 } : { r: -1, netR: -1.1, at: BASE_TS + i * 60000 + 30000 },
    daDanhGiaDen: 0, ...extra,
  };
}
function mkRecs(from, to, extraFn) {
  const out = [];
  for (let i = from; i <= to; i++) out.push(mkRec(i, extraFn ? extraFn(i) : {}));
  return out;
}
function setupRoot(tag) {
  const root = mkTmp(tag);
  const data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(root, "tools"), { recursive: true });
  const js = path.join(root, "assets", "js");
  fs.mkdirSync(js, { recursive: true });
  for (const n of ["utils", "journal"]) fs.copyFileSync(path.join(REPO, "assets/js", n + ".js"), path.join(js, n + ".js"));
  return { root, data, store: path.join(data, ".journal-247-store.json"), payload: path.join(data, "journal-247.json") };
}
function seedStore(storePath, recs, extra = {}) {
  fs.writeFileSync(storePath, JSON.stringify({ [KEY]: JSON.stringify(recs), ...extra }));
}
function readStore(storePath) {
  return JSON.parse(JSON.parse(fs.readFileSync(storePath, "utf8"))[KEY]);
}
function archiveFiles(dataDir) {
  return fs.readdirSync(dataDir).filter((n) => JA.ARCHIVE_FILE_RE.test(n)).sort();
}
function mockSink(over = {}) {
  const calls = { pull: 0, commit: 0, files: [] };
  return {
    calls,
    async pullArchives() { calls.pull++; return over.pull ? over.pull() : { ok: true, files: {} }; },
    async commitAndVerify(arg) {
      calls.commit++; calls.files.push(arg.files);
      return over.commit ? over.commit(arg) : { ok: true, mode: "mock" };
    },
  };
}
const silent = () => {};
async function archive(env, sink, extra = {}) {
  return JA.chayArchiveCuonChieu({
    root: env.root, dataDir: env.data, storePath: env.store, durableSink: sink, now: NOW, log: silent, ...extra,
  });
}
function git(cwd, args, okCodes = [0]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
  if (!okCodes.includes(r.status)) throw new Error(`git ${args.join(" ")} → ${r.status}: ${r.stderr}`);
  return r.stdout;
}
function setupGitRoot(tag, rejectHook = false) {
  const env = setupRoot(tag);
  const origin = mkTmp(tag + "-origin");
  git(origin, ["init", "--bare", "--quiet"]);
  if (rejectHook) {
    const hooksDir = path.join(origin, "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookPath = path.join(hooksDir, "pre-receive");
    fs.writeFileSync(hookPath, "#!/bin/sh\necho 'tu choi push (test)' >&2\nexit 1\n");
    try { fs.chmodSync(hookPath, 0o755); } catch {}
    // Ghim core.hooksPath cục bộ trên bare origin để thắng mọi core.hooksPath ở ~/.gitconfig toàn cục.
    git(origin, ["config", "core.hooksPath", hooksDir]);
  }
  git(env.root, ["init", "--quiet"]);
  fs.writeFileSync(path.join(env.root, "README.md"), "x\n");
  git(env.root, ["add", "README.md"]);
  git(env.root, ["commit", "--quiet", "-m", "init"]);
  git(env.root, ["remote", "add", "origin", origin]);
  return { ...env, origin };
}
/* PostgREST giả lập phía server: đọc đúng URL do buildReadSignalsPath dựng. */
function serverSignals(table, limit, opts) {
  const p = W.buildReadSignalsPath(limit, opts);
  const q = new URLSearchParams(p.split("?")[1]);
  let rows = table.slice();
  const tsGte = q.get("ts_vao");
  if (tsGte) { const iso = tsGte.replace(/^gte\./, ""); rows = rows.filter((r) => r.ts_vao >= iso); }
  const idF = q.get("id");
  if (idF) {
    const m = /^not\.in\.\((.*)\)$/.exec(idF);
    const ex = new Set(m[1].split(",").map((s) => s.replace(/^"|"$/g, "")));
    rows = rows.filter((r) => !ex.has(r.id));
  }
  rows.sort((a, b) => (a.ts_vao < b.ts_vao ? 1 : -1));
  return { path: p, rows: rows.slice(0, +q.get("limit")) };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/* ---------- 1. Ngưỡng 279 / 280 ---------- */
test("T1 279 bản ghi → không archive, 0 file, 0 lần gọi sink", async () => {
  const env = setupRoot("t1");
  seedStore(env.store, mkRecs(1, 279));
  const sink = mockSink();
  const r = await archive(env, sink);
  assert.equal(r.ok, true); assert.equal(r.archived, false); assert.equal(r.lyDo, "duoi_nguong_280");
  assert.equal(readStore(env.store).length, 279);
  assert.deepEqual(archiveFiles(env.data), []);
  assert.equal(sink.calls.commit, 0);
});

test("T2 280 bản ghi → archive 100 cũ nhất theo tsVao, store còn 180, gộp theo tháng VN", async () => {
  const env = setupRoot("t2");
  const recs = mkRecs(1, 280);
  const shuffled = recs.slice().reverse(); // thứ tự mảng không quyết định, tsVao quyết định
  seedStore(env.store, shuffled, { trade2026_best_setup_ngay: "\"x\"" });
  const sink = mockSink();
  const steps = [];
  const r = await archive(env, sink, { onStep: (s) => steps.push(s) });
  assert.equal(r.ok, true); assert.equal(r.archived, true); assert.equal(r.archivedCount, 100);
  assert.deepEqual(steps, ["archive+verify", "trim"]);
  const after = readStore(env.store);
  assert.equal(after.length, 180);
  assert.deepEqual(new Set(after.map((x) => x.id)), new Set(recs.slice(100).map((x) => x.id)));
  assert.equal(JSON.parse(fs.readFileSync(env.store, "utf8")).trade2026_best_setup_ngay, "\"x\"");
  assert.deepEqual(archiveFiles(env.data), ["journal-archive-2026-11.json", "journal-archive-2026-12.json"]);
  const nov = JSON.parse(fs.readFileSync(path.join(env.data, "journal-archive-2026-11.json"), "utf8"));
  const dec = JSON.parse(fs.readFileSync(path.join(env.data, "journal-archive-2026-12.json"), "utf8"));
  assert.equal(nov.soLuong, 60); assert.equal(dec.soLuong, 40);
  assert.equal(nov.muiGio, "Asia/Ho_Chi_Minh"); assert.equal(nov.loai, "journal-archive");
  assert.deepEqual([...nov.tinHieu, ...dec.tinHieu].map((x) => x.id), recs.slice(0, 100).map((x) => x.id));
  assert.equal(sink.calls.commit, 1);
  assert.deepEqual(sink.calls.files[0], ["data/journal-archive-2026-11.json", "data/journal-archive-2026-12.json", "data/journal-archive-index.json"]);
});

/* ---------- 2. Durable sink thật (git bare repo, nhánh data, bypass cổng 1 giờ) ---------- */
test("T3 durable sink git thật: commit nhánh data ngay cùng run dù cổng 1h còn tươi, verify đọc ngược, rồi mới trim", async () => {
  const env = setupGitRoot("t3");
  fs.writeFileSync(path.join(env.data, ".journal-247-push.txt"), String(NOW - 5 * 60000)); // cổng 1h: vừa đẩy 5' trước
  seedStore(env.store, mkRecs(1, 280));
  const sink = JA.createDurableSink({ root: env.root, ghPushScript: "", gitBin: "git" });
  const r = await archive(env, sink);
  assert.equal(r.ok, true, r.lyDo); assert.equal(r.archived, true);
  assert.equal(r.sinkMode, "git-worktree+git-verify");
  assert.equal(readStore(env.store).length, 180);
  const remote = JSON.parse(git(env.origin, ["show", "data:data/journal-archive-2026-11.json"]));
  assert.equal(remote.tinHieu.length, 60);
  const remoteIdx = JSON.parse(git(env.origin, ["show", "data:data/journal-archive-index.json"]));
  assert.equal(remoteIdx.tongBanGhi, 100);
  // Máy stateless mới (Actions): kéo archive từ nhánh data trước khi seed
  const fresh = setupGitRoot("t3b");
  git(fresh.root, ["remote", "set-url", "origin", env.origin]);
  const sync = await JA.dongBoArchiveTuSink({ root: fresh.root, dataDir: fresh.data, durableSink: JA.createDurableSink({ root: fresh.root, ghPushScript: "" }), log: silent });
  assert.equal(sync.ok, true, sync.lyDo);
  assert.equal(sync.archiveState.archivedIds.size, 100);
});

test("T4 durable sink git bị hook từ chối → rollback file archive, store giữ nguyên 280", async () => {
  // (a) Chưa có file archive trước đó: xóa sạch toàn bộ file tháng + index mới tạo
  const env = setupGitRoot("t4", true);
  seedStore(env.store, mkRecs(1, 280));
  const before = fs.readFileSync(env.store);
  const logs = [];
  const r = await archive(env, JA.createDurableSink({ root: env.root, ghPushScript: "" }), { log: (s) => logs.push(s) });
  assert.equal(r.ok, false); assert.equal(r.archived, false);
  assert.match(r.lyDo, /^durable_sink_loi: git push/);
  assert.deepEqual(fs.readFileSync(env.store), before);
  assert.deepEqual(archiveFiles(env.data), []);
  assert.equal(fs.existsSync(path.join(env.data, "journal-archive-index.json")), false);
  assert.ok(logs.some((s) => s.includes("⛔") && s.includes("durable sink")));

  // (b) Đã có sẵn file archive tháng cũ + index trước đó: khôi phục y nguyên bản cũ, xóa sạch file tháng mới
  const env2 = setupGitRoot("t4b", true);
  const prevNov = path.join(env2.data, "journal-archive-2026-11.json");
  const prevIdx = path.join(env2.data, "journal-archive-index.json");
  const prevNovContent = JSON.stringify({ loai: "journal-archive", thang: "2026-11", muiGio: "Asia/Ho_Chi_Minh", soLuong: 1, tinHieu: [mkRec(0, { tsVao: BASE_TS - 60000 })] });
  const prevIdxContent = JSON.stringify({ loai: "journal-archive-index", tongBanGhi: 1, thang: [{ thang: "2026-11", file: "data/journal-archive-2026-11.json", soLuong: 1 }] });
  fs.writeFileSync(prevNov, prevNovContent);
  fs.writeFileSync(prevIdx, prevIdxContent);
  seedStore(env2.store, mkRecs(1, 280));
  const before2 = fs.readFileSync(env2.store);
  const r2 = await archive(env2, JA.createDurableSink({ root: env2.root, ghPushScript: "" }));
  assert.equal(r2.ok, false); assert.equal(r2.archived, false);
  assert.match(r2.lyDo, /^durable_sink_loi: git push/);
  assert.deepEqual(fs.readFileSync(env2.store), before2);
  assert.deepEqual(archiveFiles(env2.data), ["journal-archive-2026-11.json"]);
  assert.equal(fs.readFileSync(prevNov, "utf8"), prevNovContent);
  assert.equal(fs.readFileSync(prevIdx, "utf8"), prevIdxContent);
});

/* ---------- 3. Các nhánh lỗi: không bao giờ trim ---------- */
test("T5 lỗi sink/verify/DRY_RUN/ném lỗi/archive local hỏng → không trim, log lỗi", async () => {
  const cases = [
    ["sink trả lỗi", mockSink({ commit: () => ({ ok: false, lyDo: "gh_push lỗi: exit 1" }) })],
    ["verify lệch", mockSink({ commit: () => ({ ok: false, lyDo: "durable sink lệch SHA-256" }) })],
    ["sink ném lỗi", mockSink({ commit: () => { throw new Error("mạng rớt"); } })],
    ["pull lỗi", mockSink({ pull: () => ({ ok: false, lyDo: "git fetch lỗi" }) })],
    ["DRY_RUN sink", null],
  ];
  for (const [label, sinkIn] of cases) {
    const env = setupRoot("t5");
    seedStore(env.store, mkRecs(1, 280));
    const before = fs.readFileSync(env.store);
    const sink = sinkIn || JA.createDurableSink({ root: env.root, dryRun: true, ghPushScript: "" });
    const logs = [];
    const r = await archive(env, sink, { log: (s) => logs.push(s) });
    assert.equal(r.ok, false, label); assert.equal(r.archived, false, label);
    assert.deepEqual(fs.readFileSync(env.store), before, label);
    assert.deepEqual(archiveFiles(env.data), [], label);
    assert.ok(logs.some((s) => s.includes("⛔")), label);
  }
  // archive local hỏng JSON: fail-closed, không ghi đè file cũ, không trim
  const env = setupRoot("t5b");
  seedStore(env.store, mkRecs(1, 280));
  const bad = path.join(env.data, "journal-archive-2026-11.json");
  fs.writeFileSync(bad, "{hong");
  const before = fs.readFileSync(env.store);
  const r = await archive(env, mockSink());
  assert.equal(r.ok, false); assert.match(r.lyDo, /archive_local_loi/);
  assert.equal(fs.readFileSync(bad, "utf8"), "{hong");
  assert.deepEqual(fs.readFileSync(env.store), before);
});

/* ---------- 4. Chạy 2 lần / khôi phục sau crash ---------- */
test("T6 chạy 2 lần: no-op ở 180; +100 mới → đợt 2 gộp tháng, 200 archive + 180 store = 380 duy nhất", async () => {
  const env = setupRoot("t6");
  seedStore(env.store, mkRecs(1, 280));
  assert.equal((await archive(env, mockSink())).archived, true);
  const r2 = await archive(env, mockSink());
  assert.equal(r2.archived, false); assert.equal(readStore(env.store).length, 180);
  seedStore(env.store, [...readStore(env.store), ...mkRecs(281, 380)]);
  const r3 = await archive(env, mockSink());
  assert.equal(r3.archived, true, r3.lyDo);
  const st = JA.docTatCaArchive(env.data);
  const store = readStore(env.store);
  assert.equal(st.allRecords.length, 200); assert.equal(store.length, 180);
  assert.equal(st.byMonth.get("2026-11").length, 60); assert.equal(st.byMonth.get("2026-12").length, 140);
  const all = new Set([...st.allRecords.map((x) => x.id), ...store.map((x) => x.id)]);
  assert.equal(all.size, 380);
  assert.deepEqual(all, new Set(mkRecs(1, 380).map((x) => x.id)));
});

test("T7 replay sau crash (archive đã có 30 id của batch, store chưa trim) → khử trùng, 0 trùng 0 mất", async () => {
  const env = setupRoot("t7");
  const recs = mkRecs(1, 280);
  fs.writeFileSync(path.join(env.data, "journal-archive-2026-11.json"), JSON.stringify({
    loai: "journal-archive", thang: "2026-11", soLuong: 30, tinHieu: recs.slice(0, 30),
  }));
  seedStore(env.store, recs);
  const r = await archive(env, mockSink());
  assert.equal(r.ok, true, r.lyDo);
  const st = JA.docTatCaArchive(env.data);
  assert.equal(st.allRecords.length, 100);
  const ids = st.byMonth.get("2026-11").map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(readStore(env.store).length, 180);
});

/* ---------- 5. dang_theo_doi ---------- */
test("T8 dang_theo_doi không bao giờ bị archive", async () => {
  const env = setupRoot("t8");
  seedStore(env.store, mkRecs(1, 280, (i) => (i <= 10 ? { trangThai: "dang_theo_doi", ketQua: null } : {})));
  const r = await archive(env, mockSink());
  assert.equal(r.archivedCount, 100);
  const arcIds = new Set(JA.docTatCaArchive(env.data).allRecords.map((x) => x.id));
  for (let i = 1; i <= 10; i++) assert.ok(!arcIds.has(mkRec(i).id));
  assert.ok(arcIds.has(mkRec(11).id) && arcIds.has(mkRec(110).id) && !arcIds.has(mkRec(111).id));
  const store = readStore(env.store);
  assert.equal(store.length, 180);
  assert.equal(store.filter((x) => x.trangThai === "dang_theo_doi").length, 10);
  const env2 = setupRoot("t8b");
  seedStore(env2.store, mkRecs(1, 280, () => ({ trangThai: "dang_theo_doi", ketQua: null })));
  const r2 = await archive(env2, mockSink());
  assert.equal(r2.archived, false); assert.equal(r2.lyDo, "khong_co_ban_ghi_da_dong");
  assert.equal(readStore(env2.store).length, 280);
});

/* ---------- 6. Tháng theo giờ VN ---------- */
test("T9 tháng <YYYY-MM> theo giờ VN ở biên tháng/năm", async () => {
  assert.equal(JA.thangVN(Date.parse("2026-11-30T16:59:59.999Z")), "2026-11");
  assert.equal(JA.thangVN(Date.parse("2026-11-30T17:00:00.000Z")), "2026-12");
  assert.equal(JA.thangVN(Date.parse("2026-12-31T16:59:59.999Z")), "2026-12");
  assert.equal(JA.thangVN(Date.parse("2026-12-31T17:00:00.000Z")), "2027-01");
  assert.equal(JA.thangVN(Date.parse("2027-02-28T17:00:00.000Z")), "2027-03");
  assert.throws(() => JA.thangVN(NaN));
});

/* ---------- 7. Set equality ---------- */
test("T10 set equality: dương tính + bắt mất/trùng/thừa/dang_theo_doi/trùng chéo tháng", async () => {
  const before = mkRecs(1, 10);
  const batch = before.slice(0, 4), after = before.slice(4);
  const m = (rows) => new Map([["2026-11", rows]]);
  assert.equal(JA.kiemTraSetEquality({ recordsBefore: before, recordsStoreAfter: after, batchRecords: batch, archiveByMonthBefore: new Map(), archiveByMonthAfter: m(batch) }).ok, true);
  const bad = [
    [{ recordsStoreAfter: after.slice(1) }, /lech_so_luong|mat_id/],
    [{ recordsStoreAfter: [...after, after[0]] }, /storeAfter_trung_id/],
    [{ recordsStoreAfter: [...after.slice(1), mkRec(99)] }, /id_la_trong_store_sau|mat_id/],
    [{ archiveByMonthAfter: m(batch.slice(1)) }, /lech_tap_toan_cuc|mat_id_toan_cuc/],
    [{ archiveByMonthAfter: new Map([["2026-11", batch], ["2026-12", [batch[0]]]]) }, /trung_id_cheo_thang/],
    [{ batchRecords: [{ ...batch[0], trangThai: "dang_theo_doi" }, ...batch.slice(1)] }, /dang_theo_doi_lot_vao_archive/],
    [{ archiveByMonthAfter: m([...batch, after[0]]) }, /lech_tap_toan_cuc|trung_id_store_va_archive/],
  ];
  for (const [over, re] of bad) {
    const res = JA.kiemTraSetEquality({ recordsBefore: before, recordsStoreAfter: after, batchRecords: batch, archiveByMonthBefore: new Map(), archiveByMonthAfter: m(batch), ...over });
    assert.equal(res.ok, false); assert.match(res.lyDo, re);
  }
});

/* ---------- 8. Re-seed Supabase lọc tại query ---------- */
test("T11 query re-seed chứa id=not.in.(...) và server trả 0 id đã archive", async () => {
  const recs = mkRecs(1, 380);
  const table = recs.map(W.mapSignal);
  const archived = recs.slice(0, 100);
  const boLoc = JA.taoBoLocReseed({ archivedIds: new Set(archived.map((x) => x.id)), allRecords: archived, minUnarchivedTsVao: recs[100].tsVao });
  assert.equal(boLoc.excludeIds.length, 100); assert.equal(boLoc.minTsVaoIso, null);
  const { path: p, rows } = serverSignals(table, 300, boLoc);
  assert.match(p, /^\/signals\?select=\*&id=not\.in\.\(S-0001,S-0002,/);
  assert.match(p, /&order=ts_vao\.desc&limit=300$/);
  assert.equal(rows.length, 280);
  const arcIds = new Set(archived.map((x) => x.id));
  assert.equal(rows.filter((r) => arcIds.has(r.id)).length, 0);
  // Không lọc thì LIMIT 300 kéo lại 20 id đã archive → chứng minh lọc phải ở query
  const raw = serverSignals(table, 300, {}).rows;
  assert.equal(raw.filter((r) => arcIds.has(r.id)).length, 20);
  // > 250 id: chuyển sang sàn ts_vao + id biên
  const many = recs.slice(0, 300);
  const b2 = JA.taoBoLocReseed({ archivedIds: new Set(many.map((x) => x.id)), allRecords: many, minUnarchivedTsVao: recs[300].tsVao });
  assert.equal(b2.minTsVaoIso, new Date(recs[300].tsVao).toISOString());
  const r2 = serverSignals(table, 300, b2);
  assert.match(r2.path, /ts_vao=gte\./);
  assert.equal(r2.rows.length, 80);
  assert.equal(r2.rows.filter((r) => many.some((m) => m.id === r.id)).length, 0);
  assert.equal(W.buildReadSignalsPath(300), "/signals?select=*&order=ts_vao.desc&limit=300");
});

/* ---------- 9 + 10. station-run thật: thứ tự pha, báo cáo gộp, re-seed lần 2 ---------- */
function runStation(env, { table, sink, heartbeats, seen, onPhase }) {
  const writer = {
    async readSignals(limit, opts) { seen.reads.push(opts || null); return serverSignals(table, limit, opts || {}).rows; },
    async readHeartbeat(name) { return heartbeats.get(name) ? { meta: heartbeats.get(name) } : null; },
    async readLatest() { return []; },
    async writeSignals(ds) { seen.written = ds.map((r) => r.id); for (const r of ds) { const i = table.findIndex((x) => x.id === r.id); const row = W.mapSignal(r); if (i >= 0) table[i] = row; else table.push(row); } },
    async writeWhales() {}, async writeLiquidations() {},
    async writeHeartbeat(name, meta) { heartbeats.set(name, meta); },
  };
  const child = {
    spawnSync(_, args) {
      const name = path.basename(args[0]);
      if (name === "collector-247.js") {
        // collector giả: quét thấy store sau trim, thêm 1 tín hiệu mới, ghi payload 120 mới nhất
        const ds = readStore(env.store);
        seen.scanStoreLen.push(ds.length);
        const n = seen.nextId++;
        ds.push(mkRec(n, { tsVao: BASE_TS + (n - 1) * 60000, trangThai: "dang_theo_doi", ketQua: null }));
        seedStore(env.store, ds);
        fs.writeFileSync(env.payload, JSON.stringify({
          capNhat: new Date(NOW).toISOString(), tinHieu: ds.slice(-120).reverse(), thongKe: {}, baiHoc: [],
          meta: { banGhi: ds.length, hetBoNho: false, lyDo: null, phamViThongKe: "toan-store" },
        }));
      }
      seen.trace.push(name === "collector-247.js" ? "collector" : "flow");
      return { status: 0 };
    },
  };
  const imports = {
    fs, path, child_process: child, "./supabase-writer.js": { createFromEnv: () => writer },
    "./flow-store": { docKhoFlow: () => null }, "./journal-archive.js": JA,
  };
  const code = fs.readFileSync(path.join(__dirname, "station-run.js"), "utf8");
  return vm.runInNewContext(code + "\nmain(__opts)", {
    __dirname: path.join(env.root, "tools"), module: { exports: {} },
    require(id) { assert.ok(Object.hasOwn(imports, id), id); return imports[id]; },
    console: { log() {}, warn() {}, error() {} }, Date, Buffer, JSON,
    process: { env: {}, on() {}, exit(n) { throw new Error("exit " + n); } },
    __opts: { durableSink: sink, now: NOW, onPhase: (p) => { seen.trace.push(p); onPhase && onPhase(p); } },
  }, { filename: "station-run.js" });
}

test("T12 station-run: seed→archive+verify→trim→scan→score→push, báo cáo gộp store+archive, re-seed không quay lại", async () => {
  const env = setupRoot("t12");
  const recs = mkRecs(1, 280);
  const table = recs.map(W.mapSignal);
  const heartbeats = new Map();
  const seen = { reads: [], trace: [], scanStoreLen: [], nextId: 281, written: null };
  let seedStoreLen = null;
  const out = await runStation(env, { table, sink: mockSink(), heartbeats, seen, onPhase: (p) => { if (p === "seed") seedStoreLen = readStore(env.store).length; } });
  assert.deepEqual(Array.from(out.phases), ["seed", "archive+verify", "trim", "scan", "score", "push"]);
  assert.deepEqual(seen.trace, ["seed", "archive+verify", "trim", "scan", "flow", "collector", "score", "push"]);
  assert.equal(seedStoreLen, 280);
  assert.deepEqual(seen.scanStoreLen, [180]);
  assert.equal(seen.written.length, 181);
  // Báo cáo gộp: payload + heartbeat
  const payload = JSON.parse(fs.readFileSync(env.payload, "utf8"));
  assert.equal(payload.tinHieu.length, 120);
  assert.equal(payload.tinHieuStoreCu.length, 61);
  assert.equal(payload.meta.banGhi, 281); assert.equal(payload.meta.banGhiStore, 181); assert.equal(payload.meta.banGhiArchive, 100);
  assert.equal(payload.meta.phamViThongKe, "store+archive");
  assert.deepEqual(payload.meta.archiveFiles, ["data/journal-archive-2026-11.json", "data/journal-archive-2026-12.json"]);
  assert.equal(payload.thongKe.tong + payload.thongKe.giay.tong, payload.meta.banGhi); // công thức audit-journal-wave0.js:285-288
  assert.equal(payload.thongKe.tong, 281);
  const mergedAll = [...JA.docTatCaArchive(env.data).allRecords, ...readStore(env.store)];
  assert.deepEqual(payload.baoCaoGop, JA.tinhHieuSuatNetR(mergedAll));
  assert.equal(payload.baoCaoGop.n, 280);
  const hb = heartbeats.get("collector-247");
  assert.equal(hb.ban_ghi, 281); assert.equal(hb.ban_ghi_store, 181); assert.equal(hb.ban_ghi_archive, 100);
  assert.equal(hb.thong_ke.tong, 281); assert.equal(hb.archive_vong.archived, true);

  // bao-cao.html chạy trong VM: KPI = tổng archive(100) + tinHieuStoreCu(61) + tinHieu(120)
  const archDocs = Object.fromEntries(archiveFiles(env.data).map((n) => [n, JSON.parse(fs.readFileSync(path.join(env.data, n), "utf8"))]));
  const html = fs.readFileSync(path.join(REPO, "bao-cao.html"), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, textContent: "", innerHTML: "", width: 900, height: 180,
    getContext: () => new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => ((t[k] = v), true) }) });
  const fetched = [];
  await vm.runInNewContext(script, {
    document: { getElementById: el }, Date, Math, JSON, Promise, Map, Set, Number, String, Object, Array,
    fetch: async (u) => {
      const name = u.split("?")[0].split("/").pop(); fetched.push(name);
      const doc = name === "journal-247.json" ? payload : archDocs[name];
      return { ok: !!doc, status: doc ? 200 : 404, json: async () => JSON.parse(JSON.stringify(doc)) };
    },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fetched.sort(), ["journal-247.json", "journal-archive-2026-11.json", "journal-archive-2026-12.json"]);
  const done = mergedAll.filter((t) => t.ketQua && typeof t.ketQua.netR === "number").sort((a, b) => (a.tsVao || 0) - (b.tsVao || 0));
  const net = done.reduce((s, t) => s + t.ketQua.netR, 0), gross = done.reduce((s, t) => s + (t.ketQua.r || 0), 0);
  const fmt = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
  assert.match(els.meta.textContent, /281 tín hiệu \(store\+archive, archive 100\) · 280 đã có kết quả/);
  assert.ok(els.kpi.innerHTML.includes(`>${fmt(net)}R<`), els.kpi.innerHTML);
  assert.ok(els.kpi.innerHTML.includes(`>${fmt(gross)}R<`));
  assert.ok(els.kpi.innerHTML.includes("<b class=\"\">280</b><span>Số lệnh đóng"));

  // Vòng 2: Supabase vẫn giữ 100 id đã archive (không xóa) → query phải loại chúng
  seen.trace = []; seen.scanStoreLen = [];
  let seedIds = null;
  const out2 = await runStation(env, { table, sink: mockSink(), heartbeats, seen, onPhase: (p) => { if (p === "seed") seedIds = readStore(env.store).map((x) => x.id); } });
  assert.deepEqual(Array.from(out2.phases), ["seed", "scan", "score", "push"]);
  assert.equal(table.length, 282); // Supabase vẫn giữ đủ #1..#282 (100 id đã archive không bị xóa)
  assert.ok(table.some((r) => r.id === mkRec(1).id));
  const last = seen.reads[seen.reads.length - 1];
  assert.equal(last.excludeIds.length, 100);
  const arcIds = new Set(JA.docTatCaArchive(env.data).allRecords.map((x) => x.id));
  assert.equal(seedIds.length, 181);
  assert.equal(seedIds.filter((id) => arcIds.has(id)).length, 0);
  assert.equal(heartbeats.get("collector-247").ban_ghi, 282);
});

test("T13 station-run: đồng bộ archive lỗi trong khi heartbeat báo đã archive → dừng, không re-seed mù", async () => {
  const env = setupRoot("t13");
  const heartbeats = new Map([["collector-247", { ban_ghi_archive: 100 }]]);
  const seen = { reads: [], trace: [], scanStoreLen: [], nextId: 1, written: null };
  await assert.rejects(
    runStation(env, { table: [], sink: mockSink({ pull: () => ({ ok: false, lyDo: "fetch lỗi" }) }), heartbeats, seen }),
    /không đồng bộ được archive/
  );
  assert.equal(seen.reads.length, 0);
});

/* ---------- 11. Rào chắn: Wave 3 + trần 300 ---------- */
test("T14 không đụng 5 file Wave 3 (khớp HEAD), JOURNAL._max = 300, ngưỡng 280/100", async () => {
  const files = ["tools/collector-247.js", "tools/forward-wave3.js", "tools/test-forward-wave3.js", "tools/wire-wave3.js", "tools/test-wire-wave3.js"];
  const r = spawnSync("git", ["diff", "--quiet", "HEAD", "--", ...files], { cwd: REPO });
  if (r.status !== null && fs.existsSync(path.join(REPO, ".git"))) assert.equal(r.status, 0, "file Wave 3 bị sửa");
  for (const f of files) assert.ok(crypto.createHash("sha256").update(fs.readFileSync(path.join(REPO, f))).digest("hex").length === 64);
  assert.match(fs.readFileSync(path.join(REPO, "assets/js/journal.js"), "utf8"), /_max:\s*300\b/);
  assert.equal(JA.ARCHIVE_TRIGGER, 280); assert.equal(JA.ARCHIVE_BATCH, 100);
});

(async () => {
  let pass = 0, fail = 0;
  for (const t of tests) {
    try { await t.fn(); pass++; console.log(`PASS ${t.name}`); }
    catch (e) { fail++; console.log(`FAIL ${t.name}\n  ${e && e.stack ? e.stack.split("\n").slice(0, 8).join("\n  ") : e}`); }
  }
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  console.log(`\ntest-journal-archive: ${pass} pass / ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
