"use strict";
/* ============================================================================
 * Trade.2026 — tools/journal-archive.js (NT1 Wave 2e — Phương án A)
 * Archive cuốn chiếu sổ tín hiệu trạm (.journal-247-store.json):
 *   - Module độc lập, 0-dependency, KHÔNG đụng tools/collector-247.js hay bất kỳ
 *     file ghim hash nào của Wave 3.
 *   - Chỉ kích hoạt khi store >= 280 bản ghi (279 không archive); giữ nguyên
 *     trần cứng JOURNAL._max = 300 trong assets/js/journal.js.
 *   - Loại hoàn toàn bản ghi `trangThai === "dang_theo_doi"` khỏi diện archive.
 *   - Chọn tối đa 100 bản ghi đủ điều kiện cũ nhất theo `tsVao`, gom theo tháng
 *     `<YYYY-MM>` theo múi giờ Việt Nam (UTC+7) vào `data/journal-archive-<YYYY-MM>.json`
 *     (gộp nối không ghi đè, khử trùng theo `id`, kèm `data/journal-archive-index.json`).
 *   - Durable sink: commit + push ngay lên nhánh `data` trong cùng run, BYPASS
 *     cổng 1 giờ; verify đọc ngược từ nhánh `data` + kiểm tra set equality:
 *       idsBefore === idsStoreAfter ∪ idsBatch
 *       (idsBefore ∪ idsArchiveBefore) === (idsStoreAfter ∪ idsArchiveAfter)
 *       idsStoreAfter ∩ idsArchiveAfter === ∅
 *     rồi mới gỡ (trim) khỏi store chính còn ~180 bản ghi.
 *   - Bất kỳ bước ghi / verify / durable sink nào lỗi → rollback file archive
 *     vừa stage, log lỗi rõ ràng, TUYỆT ĐỐI KHÔNG gỡ bản ghi khỏi store chính.
 *   - Báo cáo gộp: hợp nhất `store + archive` (khử trùng `id`) cho `thongKe`,
 *     `baiHoc`, `meta` của `data/journal-247.json` và `station_heartbeat`.
 * ============================================================================ */

const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const { execFileSync, spawnSync } = require("child_process");
const { layKhoa } = require("./paperbot-store-lock.js");

const ROOT = path.join(__dirname, "..");
const DEFAULT_DATA_DIR = path.join(ROOT, "data");
const JOURNAL_KEY = "trade2026_signal_journal";
const ARCHIVE_TRIGGER = 280;
const ARCHIVE_BATCH = 100;
const ARCHIVE_FILE_RE = /^journal-archive-(\d{4}-\d{2})\.json$/;
const ARCHIVE_INDEX_NAME = "journal-archive-index.json";
const VN_OFFSET_MS = 7 * 3600 * 1000; // Asia/Ho_Chi_Minh (UTC+7)
const DEFAULT_REPO = "hayhahen-ui/Trade.2026";
const DEFAULT_DATA_BRANCH = "data";
const MAX_DIRECT_NOT_IN_IDS = 250;
const PAYLOAD_SOFT_MAX_BYTES = 512 * 1024; // = JOURNAL_CB của collector-247.js (chỉ đọc, không sửa)

function sha256Text(text) {
  return crypto.createHash("sha256").update(Buffer.from(String(text), "utf8")).digest("hex");
}

/* Tháng <YYYY-MM> theo giờ Việt Nam (UTC+7) — không phụ thuộc TZ của máy chạy. */
function thangVN(tsVao) {
  const ts = Number(tsVao);
  if (!Number.isFinite(ts)) {
    throw new Error(`tsVao không hợp lệ khi tính tháng VN: ${tsVao}`);
  }
  const d = new Date(ts + VN_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function tenFileArchive(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) {
    throw new Error(`Mã tháng archive không hợp lệ: ${ym}`);
  }
  return `journal-archive-${ym}.json`;
}

function ghiFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let fd;
  try {
    fd = fs.openSync(tmp, "w");
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(fd, content);
    } else {
      fs.writeFileSync(fd, content, "utf8");
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null && fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

/* Đọc 1 file archive tháng trên đĩa. File không tồn tại → null; JSON hỏng → ném lỗi
 * (fail-closed để KHÔNG BAO GIỜ ghi đè làm mất dữ liệu archive cũ). */
function docFileArchiveThang(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  const doc = JSON.parse(raw);
  const rows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.tinHieu) ? doc.tinHieu : null);
  if (!rows) {
    throw new Error(`File archive không đúng định dạng (thiếu mảng tinHieu): ${filePath}`);
  }
  for (const r of rows) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id) {
      throw new Error(`Bản ghi archive thiếu id hợp lệ trong ${filePath}`);
    }
  }
  return { doc, rows };
}

/* Đọc toàn bộ data/journal-archive-<YYYY-MM>.json hiện có trong dataDir. */
function docTatCaArchive(dataDir = DEFAULT_DATA_DIR) {
  const byMonth = new Map();
  if (!fs.existsSync(dataDir)) {
    return { byMonth, allRecords: [], archivedIds: new Set(), files: [], minUnarchivedTsVao: null };
  }
  const names = fs.readdirSync(dataDir)
    .filter((n) => ARCHIVE_FILE_RE.test(n))
    .sort();
  const seen = new Set();
  const allRecords = [];
  const files = [];
  for (const name of names) {
    const m = ARCHIVE_FILE_RE.exec(name);
    const ym = m[1];
    const full = path.join(dataDir, name);
    const parsed = docFileArchiveThang(full);
    const monthRows = [];
    for (const r of parsed ? parsed.rows : []) {
      monthRows.push(r);
      if (!seen.has(r.id)) {
        seen.add(r.id);
        allRecords.push(r);
      }
    }
    byMonth.set(ym, monthRows);
    files.push(`data/${name}`);
  }
  allRecords.sort((a, b) => (+a.tsVao || 0) - (+b.tsVao || 0) || String(a.id).localeCompare(String(b.id)));

  let minUnarchivedTsVao = null;
  const idxPath = path.join(dataDir, ARCHIVE_INDEX_NAME);
  if (fs.existsSync(idxPath)) {
    try {
      const idxDoc = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      if (Number.isFinite(idxDoc?.minUnarchivedTsVao) && idxDoc.minUnarchivedTsVao > 0) {
        minUnarchivedTsVao = idxDoc.minUnarchivedTsVao;
      }
    } catch { /* index phụ trợ hỏng thì tính lại khi ghi tiếp */ }
  }
  return { byMonth, allRecords, archivedIds: seen, files, minUnarchivedTsVao };
}

/* Tạo bộ lọc cho query PostgREST re-seed Supabase (lọc ngay phía query, không lọc client). */
function taoBoLocReseed(archiveState) {
  const st = archiveState || { allRecords: [], archivedIds: new Set(), minUnarchivedTsVao: null };
  const allIds = [...(st.archivedIds || [])].filter((id) => typeof id === "string" && id.length > 0);
  if (!allIds.length) {
    return { excludeIds: [], minTsVaoIso: null };
  }
  if (allIds.length <= MAX_DIRECT_NOT_IN_IDS) {
    return { excludeIds: allIds, minTsVaoIso: null };
  }
  const floorMs = st.minUnarchivedTsVao;
  if (Number.isFinite(floorMs) && floorMs > 0 && Array.isArray(st.allRecords) && st.allRecords.length) {
    const boundaryIds = st.allRecords
      .filter((r) => r && typeof r.id === "string" && (+r.tsVao || 0) >= floorMs)
      .map((r) => r.id);
    return {
      excludeIds: boundaryIds,
      minTsVaoIso: new Date(floorMs).toISOString(),
    };
  }
  return { excludeIds: allIds, minTsVaoIso: null };
}

/* Chọn ứng viên archive từ mảng store:
 *  - Chỉ chạy khi storeRecords.length >= trigger (mặc định 280; 279 không archive).
 *  - Loại hoàn toàn bản ghi `trangThai === "dang_theo_doi"`.
 *  - Chọn tối đa `batchSize` (100) bản ghi cũ nhất theo `tsVao` tăng dần. */
function chonUngVienArchive(storeRecords, { trigger = ARCHIVE_TRIGGER, batchSize = ARCHIVE_BATCH } = {}) {
  if (!Array.isArray(storeRecords)) {
    throw new Error("storeRecords phải là mảng");
  }
  const idCheck = new Set();
  for (let i = 0; i < storeRecords.length; i++) {
    const r = storeRecords[i];
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id) {
      throw new Error(`Bản ghi store tại vị trí ${i} thiếu id hợp lệ`);
    }
    if (!Number.isFinite(+r.tsVao)) {
      throw new Error(`Bản ghi store ${r.id} thiếu tsVao hữu hạn`);
    }
    if (idCheck.has(r.id)) {
      throw new Error(`Store chứa id trùng lặp trước khi archive: ${r.id}`);
    }
    idCheck.add(r.id);
  }

  if (storeRecords.length < trigger) {
    return {
      canArchive: false,
      lyDo: "duoi_nguong_280",
      storeCount: storeRecords.length,
      toArchive: [],
      remaining: storeRecords.slice(),
      batchIds: new Set(),
    };
  }

  const eligibleIndexed = [];
  for (let i = 0; i < storeRecords.length; i++) {
    const r = storeRecords[i];
    if (r.trangThai === "dang_theo_doi") continue;
    eligibleIndexed.push({ rec: r, idx: i });
  }

  if (eligibleIndexed.length === 0) {
    return {
      canArchive: false,
      lyDo: "khong_co_ban_ghi_da_dong",
      storeCount: storeRecords.length,
      toArchive: [],
      remaining: storeRecords.slice(),
      batchIds: new Set(),
    };
  }

  eligibleIndexed.sort((a, b) => {
    const dt = (+a.rec.tsVao) - (+b.rec.tsVao);
    if (dt !== 0) return dt;
    if (a.idx !== b.idx) return a.idx - b.idx;
    return String(a.rec.id).localeCompare(String(b.rec.id));
  });

  const count = Math.min(batchSize, eligibleIndexed.length);
  const toArchive = eligibleIndexed.slice(0, count).map((x) => x.rec);
  const batchIds = new Set(toArchive.map((r) => r.id));
  const remaining = storeRecords.filter((r) => !batchIds.has(r.id));

  return {
    canArchive: true,
    lyDo: null,
    storeCount: storeRecords.length,
    toArchive,
    remaining,
    batchIds,
  };
}

/* Gộp các bản ghi được chọn vào map tháng hiện có (không ghi đè bản cũ, khử trùng theo id). */
function gopTheoThang(existingByMonth, toArchive, nowIso = new Date().toISOString()) {
  const nextByMonth = new Map();
  for (const [ym, rows] of (existingByMonth || new Map()).entries()) {
    nextByMonth.set(ym, rows.slice());
  }

  const touchedMonths = new Set();
  const newlyAddedByMonth = new Map();

  for (const rec of toArchive) {
    const ym = thangVN(rec.tsVao);
    touchedMonths.add(ym);
    if (!nextByMonth.has(ym)) nextByMonth.set(ym, []);
  }

  for (const ym of [...touchedMonths].sort()) {
    const current = nextByMonth.get(ym) || [];
    const seen = new Set();
    const merged = [];
    for (const r of current) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      merged.push(r);
    }
    let added = 0;
    for (const r of toArchive) {
      if (thangVN(r.tsVao) !== ym) continue;
      if (seen.has(r.id)) continue; // giữ nguyên bản đã archive trước đó, không ghi đè
      seen.add(r.id);
      merged.push(r);
      added++;
    }
    merged.sort((a, b) => (+a.tsVao || 0) - (+b.tsVao || 0) || String(a.id).localeCompare(String(b.id)));
    nextByMonth.set(ym, merged);
    newlyAddedByMonth.set(ym, added);
  }

  const docsByMonth = new Map();
  for (const ym of [...touchedMonths].sort()) {
    const rows = nextByMonth.get(ym);
    docsByMonth.set(ym, {
      loai: "journal-archive",
      thang: ym,
      muiGio: "Asia/Ho_Chi_Minh",
      capNhat: nowIso,
      soLuong: rows.length,
      tinHieu: rows,
    });
  }

  return {
    nextByMonth,
    docsByMonth,
    touchedMonths: [...touchedMonths].sort(),
    newlyAddedByMonth,
  };
}

/* Kiểm chứng Set Equality nghiêm ngặt (Điểm 8 ML AI):
 *  1) Không có id rỗng hoặc trùng lặp trong storeBefore, storeAfter, batch, và toàn bộ các tháng archive.
 *  2) Tập id store trước = tập id store sau ∪ tập id batch vừa archive, và storeAfter ∩ batch = ∅.
 *  3) Vũ trụ id toàn cục bảo toàn tuyệt đối: (storeBefore ∪ archiveBefore) === (storeAfter ∪ archiveAfter).
 *  4) Trạng thái sau cùng không trùng giữa store và archive: storeAfter ∩ archiveAfter === ∅,
 *     và không có bản ghi `dang_theo_doi` nào lọt vào batch archive. */
function kiemTraSetEquality({
  recordsBefore,
  recordsStoreAfter,
  batchRecords,
  archiveByMonthBefore,
  archiveByMonthAfter,
}) {
  const collectUnique = (arr, label) => {
    if (!Array.isArray(arr)) return { ok: false, lyDo: `${label}_khong_phai_mang` };
    const set = new Set();
    for (const r of arr) {
      if (!r || typeof r.id !== "string" || !r.id) {
        return { ok: false, lyDo: `${label}_thieu_id` };
      }
      if (set.has(r.id)) {
        return { ok: false, lyDo: `${label}_trung_id:${r.id}` };
      }
      set.add(r.id);
    }
    return { ok: true, set };
  };

  const collectArchiveMap = (byMonth, label) => {
    const all = new Set();
    for (const [ym, rows] of (byMonth || new Map()).entries()) {
      const sub = collectUnique(rows, `${label}[${ym}]`);
      if (!sub.ok) return sub;
      for (const id of sub.set) {
        if (all.has(id)) {
          return { ok: false, lyDo: `${label}_trung_id_cheo_thang:${id}` };
        }
        all.add(id);
      }
    }
    return { ok: true, set: all };
  };

  const uBefore = collectUnique(recordsBefore, "storeBefore");
  if (!uBefore.ok) return uBefore;
  const uAfter = collectUnique(recordsStoreAfter, "storeAfter");
  if (!uAfter.ok) return uAfter;
  const uBatch = collectUnique(batchRecords, "batchArchive");
  if (!uBatch.ok) return uBatch;
  const aBefore = collectArchiveMap(archiveByMonthBefore, "archiveBefore");
  if (!aBefore.ok) return aBefore;
  const aAfter = collectArchiveMap(archiveByMonthAfter, "archiveAfter");
  if (!aAfter.ok) return aAfter;

  for (const r of batchRecords) {
    if (r.trangThai === "dang_theo_doi") {
      return { ok: false, lyDo: `dang_theo_doi_lot_vao_archive:${r.id}` };
    }
  }

  // 1) storeAfter ∩ batch === ∅
  for (const id of uAfter.set) {
    if (uBatch.set.has(id)) {
      return { ok: false, lyDo: `trung_id_store_va_batch:${id}` };
    }
  }

  // 2) storeBefore === storeAfter ∪ batch
  if (uBefore.set.size !== uAfter.set.size + uBatch.set.size) {
    return {
      ok: false,
      lyDo: `lech_so_luong_partition:before=${uBefore.set.size},after=${uAfter.set.size},batch=${uBatch.set.size}`,
    };
  }
  for (const id of uBefore.set) {
    if (!uAfter.set.has(id) && !uBatch.set.has(id)) {
      return { ok: false, lyDo: `mat_id_sau_archive:${id}` };
    }
  }
  for (const id of uAfter.set) {
    if (!uBefore.set.has(id)) return { ok: false, lyDo: `id_la_trong_store_sau:${id}` };
  }
  for (const id of uBatch.set) {
    if (!uBefore.set.has(id)) return { ok: false, lyDo: `id_la_trong_batch:${id}` };
  }

  // 3) Bảo toàn toàn cục: (storeBefore ∪ archiveBefore) === (storeAfter ∪ archiveAfter)
  const globalBefore = new Set([...uBefore.set, ...aBefore.set]);
  const globalAfter = new Set([...uAfter.set, ...aAfter.set]);
  if (globalBefore.size !== globalAfter.size) {
    return {
      ok: false,
      lyDo: `lech_tap_toan_cuc:before=${globalBefore.size},after=${globalAfter.size}`,
    };
  }
  for (const id of globalBefore) {
    if (!globalAfter.has(id)) return { ok: false, lyDo: `mat_id_toan_cuc:${id}` };
  }
  for (const id of globalAfter) {
    if (!globalBefore.has(id)) return { ok: false, lyDo: `thua_id_toan_cuc:${id}` };
  }

  // 4) Không trùng giữa storeAfter và toàn bộ archiveAfter
  for (const id of uAfter.set) {
    if (aAfter.set.has(id)) {
      return { ok: false, lyDo: `trung_id_store_va_archive:${id}` };
    }
  }

  return {
    ok: true,
    lyDo: null,
    counts: {
      beforeStore: uBefore.set.size,
      afterStore: uAfter.set.size,
      batch: uBatch.set.size,
      archiveBefore: aBefore.set.size,
      archiveAfter: aAfter.set.size,
      globalTotal: globalAfter.size,
    },
  };
}

/* ---------- Durable Sink (nhánh `data`, bypass cổng 1 giờ + verify đọc ngược) ---------- */
function hasGitRemoteOrigin(root, gitBin = "git") {
  const r = spawnSync(gitBin, ["-C", root, "remote", "get-url", "origin"], {
    encoding: "utf8",
    stdio: "pipe",
    timeout: 15000,
  });
  return r.status === 0 && Boolean((r.stdout || "").trim());
}

function createDurableSink(opts = {}) {
  const root = opts.root || ROOT;
  const repo = opts.repo || process.env.TRADE2026_REPO || DEFAULT_REPO;
  const branch = opts.branch || process.env.TRADE2026_DATA_BRANCH || DEFAULT_DATA_BRANCH;
  const gitBin = opts.gitBin || "git";
  const pythonBin = opts.pythonBin || "python3";
  const fetchFn = opts.fetchImpl || (typeof fetch === "function" ? fetch : null);
  const dryRun = opts.dryRun === true || process.env.DRY_RUN === "1";

  function resolveGhPushScript() {
    if (opts.ghPushScript !== undefined) return opts.ghPushScript;
    if (process.env.GH_PUSH) return process.env.GH_PUSH;
    if (process.env.HOME) {
      return path.join(process.env.HOME, "workspace/skills/github-push/bin/gh_push.py");
    }
    return "";
  }

  /* Đọc các file archive hiện có từ nhánh `data` trên remote để máy stateless
   * (GitHub Actions) luôn biết đủ danh sách id đã archive trước bước seed/archive. */
  async function pullArchives() {
    if (hasGitRemoteOrigin(root, gitBin)) {
      const ls = spawnSync(gitBin, ["-C", root, "ls-remote", "--heads", "origin", branch], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 30000,
      });
      if (ls.status !== 0) {
        return {
          ok: false,
          lyDo: `git ls-remote origin ${branch} lỗi: ${String(ls.stderr || ls.stdout || ls.status).trim().slice(0, 160)}`,
        };
      }
      if (!(ls.stdout || "").trim()) {
        // Nhánh `data` chưa được tạo trên remote (lần đầu tiên)
        return { ok: true, files: {} };
      }
      const fe = spawnSync(gitBin, ["-C", root, "fetch", "--quiet", "--depth=1", "origin", branch], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 45000,
      });
      if (fe.status !== 0) {
        return {
          ok: false,
          lyDo: `git fetch origin ${branch} lỗi: ${String(fe.stderr || fe.stdout || fe.status).trim().slice(0, 160)}`,
        };
      }
      const tree = spawnSync(gitBin, ["-C", root, "ls-tree", "--name-only", "FETCH_HEAD", "data/"], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 15000,
      });
      if (tree.status !== 0) {
        return { ok: true, files: {} };
      }
      const files = {};
      const entries = (tree.stdout || "")
        .split(/\r?\n/)
        .map((s) => s.trim().replace(/\\/g, "/"))
        .filter(Boolean);
      for (const rel of entries) {
        const base = path.posix.basename(rel);
        if (base !== ARCHIVE_INDEX_NAME && !ARCHIVE_FILE_RE.test(base)) continue;
        const sh = spawnSync(gitBin, ["-C", root, "show", `FETCH_HEAD:${rel}`], {
          encoding: "utf8",
          stdio: "pipe",
          timeout: 15000,
        });
        if (sh.status !== 0) {
          return { ok: false, lyDo: `không đọc được FETCH_HEAD:${rel}` };
        }
        files[rel] = sh.stdout;
      }
      return { ok: true, files };
    }

    // Không có git remote origin → thử GitHub Contents API nếu được cấu hình rõ qua opts.useGithubApi
    if (opts.useGithubApi && fetchFn) {
      const headers = { Accept: "application/vnd.github+json", "User-Agent": "trade2026-journal-archive" };
      const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
      if (token) headers.Authorization = `Bearer ${token}`;
      const listUrl = `https://api.github.com/repos/${repo}/contents/data?ref=${encodeURIComponent(branch)}`;
      const res = await fetchFn(listUrl, { headers, cache: "no-store" });
      if (res.status === 404) return { ok: true, files: {} };
      if (!res.ok) return { ok: false, lyDo: `GitHub API HTTP ${res.status}` };
      const items = await res.json();
      const files = {};
      for (const it of Array.isArray(items) ? items : []) {
        if (!it || typeof it.name !== "string") continue;
        if (it.name !== ARCHIVE_INDEX_NAME && !ARCHIVE_FILE_RE.test(it.name)) continue;
        const rawRes = await fetchFn(
          `https://api.github.com/repos/${repo}/contents/data/${encodeURIComponent(it.name)}?ref=${encodeURIComponent(branch)}`,
          { headers: { ...headers, Accept: "application/vnd.github.raw" }, cache: "no-store" }
        );
        if (!rawRes.ok) return { ok: false, lyDo: `GitHub API đọc ${it.name} HTTP ${rawRes.status}` };
        files[`data/${it.name}`] = await rawRes.text();
      }
      return { ok: true, files };
    }

    return { ok: true, skippedNoRemote: true, files: {} };
  }

  function verifyViaGitOrigin(files, expectedByRelFile) {
    const fe = spawnSync(gitBin, ["-C", root, "fetch", "--quiet", "--depth=1", "origin", branch], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 45000,
    });
    if (fe.status !== 0) {
      return {
        ok: false,
        lyDo: `verify fetch origin ${branch} lỗi: ${String(fe.stderr || fe.stdout || fe.status).trim().slice(0, 160)}`,
      };
    }
    for (const rel of files) {
      const sh = spawnSync(gitBin, ["-C", root, "show", `FETCH_HEAD:${rel}`], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 15000,
      });
      if (sh.status !== 0) {
        return { ok: false, lyDo: `verify thiếu file ${rel} trên origin/${branch}` };
      }
      const check = verifyRemoteContent(rel, sh.stdout, expectedByRelFile[rel]);
      if (!check.ok) return check;
    }
    return { ok: true };
  }

  async function verifyViaGithubApi(files, expectedByRelFile) {
    if (!fetchFn) return { ok: false, lyDo: "thiếu fetch để verify GitHub API" };
    const headers = { Accept: "application/vnd.github.raw", "User-Agent": "trade2026-journal-archive" };
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
    if (token) headers.Authorization = `Bearer ${token}`;
    for (const rel of files) {
      const url = `https://api.github.com/repos/${repo}/contents/${rel}?ref=${encodeURIComponent(branch)}`;
      const res = await fetchFn(url, { headers, cache: "no-store" });
      if (!res.ok) return { ok: false, lyDo: `verify GitHub API ${rel} HTTP ${res.status}` };
      const text = await res.text();
      const check = verifyRemoteContent(rel, text, expectedByRelFile[rel]);
      if (!check.ok) return check;
    }
    return { ok: true };
  }

  /* Push trực tiếp lên nhánh `data` qua git worktree (dùng trên GitHub Actions & E2E git). */
  function commitViaGitWorktree(files, message) {
    const ls = spawnSync(gitBin, ["-C", root, "ls-remote", "--heads", "origin", branch], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 30000,
    });
    if (ls.status !== 0) {
      return {
        ok: false,
        lyDo: `git ls-remote lỗi: ${String(ls.stderr || ls.stdout || ls.status).trim().slice(0, 160)}`,
      };
    }
    const branchExists = Boolean((ls.stdout || "").trim());
    if (branchExists) {
      const fe = spawnSync(gitBin, ["-C", root, "fetch", "--quiet", "--depth=1", "origin", branch], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 45000,
      });
      if (fe.status !== 0) {
        return {
          ok: false,
          lyDo: `git fetch origin ${branch} lỗi: ${String(fe.stderr || fe.stdout || fe.status).trim().slice(0, 160)}`,
        };
      }
    }

    const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), "trade2026-archive-wt-"));
    try {
      const wtArgs = branchExists
        ? ["-C", root, "worktree", "add", "--force", "--detach", tmpWt, "FETCH_HEAD"]
        : ["-C", root, "worktree", "add", "--force", "--detach", tmpWt];
      const addWt = spawnSync(gitBin, wtArgs, { encoding: "utf8", stdio: "pipe", timeout: 30000 });
      if (addWt.status !== 0) {
        return {
          ok: false,
          lyDo: `git worktree add lỗi: ${String(addWt.stderr || addWt.stdout || addWt.status).trim().slice(0, 160)}`,
        };
      }

      if (!branchExists) {
        spawnSync(gitBin, ["-C", tmpWt, "checkout", "--orphan", branch], { encoding: "utf8", stdio: "pipe" });
        spawnSync(gitBin, ["-C", tmpWt, "rm", "-rf", "--quiet", "."], { encoding: "utf8", stdio: "pipe" });
      }

      spawnSync(gitBin, ["-C", tmpWt, "config", "user.name", "trade2026-station-bot"], { stdio: "pipe" });
      spawnSync(gitBin, ["-C", tmpWt, "config", "user.email", "actions@github.com"], { stdio: "pipe" });

      for (const rel of files) {
        const src = path.join(root, rel);
        const dst = path.join(tmpWt, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }

      const ga = spawnSync(gitBin, ["-C", tmpWt, "add", "-f", "--", ...files], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 15000,
      });
      if (ga.status !== 0) {
        return { ok: false, lyDo: `git add lỗi: ${String(ga.stderr || ga.stdout).trim().slice(0, 160)}` };
      }

      const diff = spawnSync(gitBin, ["-C", tmpWt, "diff", "--cached", "--quiet"], { stdio: "pipe" });
      if (diff.status !== 0) {
        const gc = spawnSync(gitBin, ["-C", tmpWt, "commit", "-m", message], {
          encoding: "utf8",
          stdio: "pipe",
          timeout: 15000,
        });
        if (gc.status !== 0) {
          return { ok: false, lyDo: `git commit lỗi: ${String(gc.stderr || gc.stdout).trim().slice(0, 160)}` };
        }
        const gp = spawnSync(gitBin, ["-C", tmpWt, "push", "origin", `HEAD:refs/heads/${branch}`], {
          encoding: "utf8",
          stdio: "pipe",
          timeout: 60000,
        });
        if (gp.status !== 0) {
          return {
            ok: false,
            lyDo: `git push origin ${branch} lỗi: ${String(gp.stderr || gp.stdout).trim().slice(0, 160)}`,
          };
        }
      }
      return { ok: true, mode: "git-worktree" };
    } finally {
      try {
        spawnSync(gitBin, ["-C", root, "worktree", "remove", "--force", tmpWt], { stdio: "pipe", timeout: 15000 });
      } catch {}
      try {
        fs.rmSync(tmpWt, { recursive: true, force: true });
      } catch {}
      try {
        spawnSync(gitBin, ["-C", root, "worktree", "prune"], { stdio: "pipe", timeout: 10000 });
      } catch {}
    }
  }

  /* Commit ngay lập tức lên nhánh `data` (KHÔNG qua cổng 1 giờ STAMP) và đọc ngược để verify. */
  async function commitAndVerify({ files, expectedByRelFile, message }) {
    if (dryRun) {
      return { ok: false, lyDo: "DRY_RUN — không commit durable sink, giữ nguyên store" };
    }
    const ghPush = resolveGhPushScript();
    const useGhPush = Boolean(ghPush && fs.existsSync(ghPush));
    const useGitOrigin = hasGitRemoteOrigin(root, gitBin);

    if (useGhPush) {
      const connectorDir = "/opt/hatch/workflow-skills/custom-connector-setup/bin";
      const pyPath = [process.env.PYTHONPATH, fs.existsSync(connectorDir) ? connectorDir : ""]
        .filter(Boolean)
        .join(path.delimiter);
      try {
        execFileSync(
          pythonBin,
          [
            ghPush,
            "--repo", repo,
            "--branch", branch,
            "--message", message,
            "--base-dir", root,
            "--files", ...files,
          ],
          {
            cwd: root,
            env: { ...process.env, ...(pyPath ? { PYTHONPATH: pyPath } : {}) },
            timeout: 120000,
            stdio: "pipe",
          }
        );
      } catch (err) {
        return {
          ok: false,
          lyDo: `gh_push lỗi: ${String((err && (err.stderr || err.message)) || err).trim().slice(0, 180)}`,
        };
      }
      if (useGitOrigin) {
        const v = verifyViaGitOrigin(files, expectedByRelFile);
        if (!v.ok) return v;
        return { ok: true, mode: "gh_push+git-verify" };
      }
      const vApi = await verifyViaGithubApi(files, expectedByRelFile);
      if (!vApi.ok) return vApi;
      return { ok: true, mode: "gh_push+api-verify" };
    }

    if (useGitOrigin) {
      const pushed = commitViaGitWorktree(files, message);
      if (!pushed.ok) return pushed;
      const verified = verifyViaGitOrigin(files, expectedByRelFile);
      if (!verified.ok) return verified;
      return { ok: true, mode: "git-worktree+git-verify" };
    }

    return {
      ok: false,
      lyDo: "không tìm thấy durable sink khả dụng (thiếu gh_push.py và git remote origin)",
    };
  }

  return { pullArchives, commitAndVerify };
}

function verifyRemoteContent(relFile, rawText, expected) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { ok: false, lyDo: `durable sink trả nội dung rỗng cho ${relFile}` };
  }
  let doc;
  try {
    doc = JSON.parse(rawText);
  } catch {
    return { ok: false, lyDo: `durable sink JSON không hợp lệ cho ${relFile}` };
  }
  if (!expected) return { ok: true };
  if (expected.sha256 && sha256Text(rawText) !== expected.sha256) {
    return { ok: false, lyDo: `durable sink lệch SHA-256 cho ${relFile}` };
  }
  if (expected.ids) {
    const rows = Array.isArray(doc?.tinHieu) ? doc.tinHieu : [];
    if (doc.soLuong !== rows.length || rows.length !== expected.ids.size) {
      return {
        ok: false,
        lyDo: `durable sink lệch số lượng trong ${relFile}: got=${rows.length}, want=${expected.ids.size}`,
      };
    }
    const remoteSet = new Set();
    for (const r of rows) {
      if (!r || typeof r.id !== "string" || remoteSet.has(r.id)) {
        return { ok: false, lyDo: `durable sink chứa id hỏng/trùng trong ${relFile}` };
      }
      remoteSet.add(r.id);
    }
    for (const id of expected.ids) {
      if (!remoteSet.has(id)) {
        return { ok: false, lyDo: `durable sink thiếu id ${id} trong ${relFile}` };
      }
    }
  }
  return { ok: true };
}

/* Đồng bộ các file archive từ nhánh `data` về `dataDir` local (hợp nhất theo id, không ghi đè). */
async function dongBoArchiveTuSink({
  root = ROOT,
  dataDir = DEFAULT_DATA_DIR,
  durableSink,
  log = console.log,
} = {}) {
  const sink = durableSink || createDurableSink({ root, dataDir, log });
  if (!sink || typeof sink.pullArchives !== "function") {
    return { ok: true, syncedMonths: [], archiveState: docTatCaArchive(dataDir) };
  }
  const pulled = await sink.pullArchives();
  if (!pulled || !pulled.ok) {
    return {
      ok: false,
      lyDo: (pulled && pulled.lyDo) || "không kéo được archive từ durable sink",
      archiveState: docTatCaArchive(dataDir),
    };
  }
  const remoteFiles = pulled.files || {};
  const syncedMonths = [];
  fs.mkdirSync(dataDir, { recursive: true });

  for (const [rel, rawText] of Object.entries(remoteFiles)) {
    const base = path.posix.basename(rel);
    const m = ARCHIVE_FILE_RE.exec(base);
    if (!m) continue;
    const ym = m[1];
    let remoteDoc;
    try {
      remoteDoc = JSON.parse(rawText);
    } catch (e) {
      return { ok: false, lyDo: `archive remote ${rel} hỏng JSON: ${e.message}` };
    }
    const remoteRows = Array.isArray(remoteDoc) ? remoteDoc : remoteDoc?.tinHieu;
    if (!Array.isArray(remoteRows)) {
      return { ok: false, lyDo: `archive remote ${rel} thiếu mảng tinHieu` };
    }

    const localPath = path.join(dataDir, base);
    const localParsed = docFileArchiveThang(localPath);
    const seen = new Set();
    const merged = [];
    for (const r of [...remoteRows, ...(localParsed ? localParsed.rows : [])]) {
      if (!r || typeof r.id !== "string" || !r.id || seen.has(r.id)) continue;
      seen.add(r.id);
      merged.push(r);
    }
    merged.sort((a, b) => (+a.tsVao || 0) - (+b.tsVao || 0) || String(a.id).localeCompare(String(b.id)));
    const outDoc = {
      loai: "journal-archive",
      thang: ym,
      muiGio: "Asia/Ho_Chi_Minh",
      capNhat: remoteDoc?.capNhat || new Date().toISOString(),
      soLuong: merged.length,
      tinHieu: merged,
    };
    ghiFileAtomic(localPath, JSON.stringify(outDoc));
    syncedMonths.push(ym);
  }

  if (remoteFiles[`data/${ARCHIVE_INDEX_NAME}`] && !fs.existsSync(path.join(dataDir, ARCHIVE_INDEX_NAME))) {
    ghiFileAtomic(path.join(dataDir, ARCHIVE_INDEX_NAME), remoteFiles[`data/${ARCHIVE_INDEX_NAME}`]);
  }

  return { ok: true, syncedMonths: syncedMonths.sort(), archiveState: docTatCaArchive(dataDir) };
}

function buildArchiveIndexDoc(byMonth, minUnarchivedTsVao, nowIso) {
  const months = [...byMonth.keys()].sort();
  let tongBanGhi = 0;
  const thang = months.map((ym) => {
    const n = (byMonth.get(ym) || []).length;
    tongBanGhi += n;
    return { thang: ym, file: `data/${tenFileArchive(ym)}`, soLuong: n };
  });
  return {
    loai: "journal-archive-index",
    capNhat: nowIso,
    muiGio: "Asia/Ho_Chi_Minh",
    tongBanGhi,
    minUnarchivedTsVao: Number.isFinite(minUnarchivedTsVao) ? minUnarchivedTsVao : null,
    thang,
  };
}

/* Thực thi chu trình `archive+verify -> trim` trên `.journal-247-store.json`. */
async function chayArchiveCuonChieu(opts = {}) {
  const root = opts.root || ROOT;
  const dataDir = opts.dataDir || path.join(root, "data");
  const storePath = opts.storePath || path.join(dataDir, ".journal-247-store.json");
  const lockPath = opts.lockPath || path.join(dataDir, ".paperbot-store.lock");
  const trigger = opts.trigger != null ? opts.trigger : ARCHIVE_TRIGGER;
  const batchSize = opts.batchSize != null ? opts.batchSize : ARCHIVE_BATCH;
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dryRun = opts.dryRun === true || process.env.DRY_RUN === "1";
  const log = opts.log || console.log;
  const onStep = typeof opts.onStep === "function" ? opts.onStep : null;
  const sink = opts.durableSink || createDurableSink({ root, dataDir, dryRun, log });

  let khoa = null;
  if (opts.useLock !== false) {
    khoa = layKhoa({ lockPath, now: nowMs, viec: "journal-archive" });
    if (!khoa.ok) {
      log(`[journal-archive] bỏ lượt do khóa store bận: ${khoa.lyDo}`);
      return { ok: false, archived: false, skippedLock: true, lyDo: khoa.lyDo };
    }
  }

  const initialArchiveFiles = new Map();
  const backupFiles = new Map();
  const snapshotBackup = (fullPath) => {
    if (backupFiles.has(fullPath)) return;
    if (initialArchiveFiles.has(fullPath)) {
      backupFiles.set(fullPath, initialArchiveFiles.get(fullPath));
      return;
    }
    backupFiles.set(fullPath, fs.existsSync(fullPath) ? fs.readFileSync(fullPath) : null);
  };
  const isArchiveArtifactName = (name) =>
    name === ARCHIVE_INDEX_NAME ||
    ARCHIVE_FILE_RE.test(name) ||
    /^journal-archive-.*\.tmp-/.test(name);
  const rollbackStagedArchive = () => {
    // 1) Xóa mọi file archive/index/tmp mới phát sinh trong lượt chạy này
    if (fs.existsSync(dataDir)) {
      for (const n of fs.readdirSync(dataDir)) {
        if (!isArchiveArtifactName(n)) continue;
        const fullPath = path.join(dataDir, n);
        if (!initialArchiveFiles.has(fullPath)) {
          try {
            if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
          } catch (e) {
            log(`[journal-archive] ⚠ lỗi xóa file archive khi hoàn nguyên ${fullPath}: ${e.message}`);
          }
        }
      }
    }
    // 2) Khôi phục mọi file đã tồn tại trước lượt chạy (và xóa mọi file null trong backupFiles)
    for (const [fullPath, prevBuf] of initialArchiveFiles.entries()) {
      try {
        ghiFileAtomic(fullPath, prevBuf);
      } catch (e) {
        log(`[journal-archive] ⚠ lỗi khôi phục file archive gốc ${fullPath}: ${e.message}`);
      }
    }
    for (const [fullPath, prevBuf] of backupFiles.entries()) {
      if (initialArchiveFiles.has(fullPath)) continue;
      try {
        if (prevBuf === null) {
          if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
        } else {
          ghiFileAtomic(fullPath, prevBuf);
        }
      } catch (e) {
        log(`[journal-archive] ⚠ lỗi hoàn nguyên ${fullPath}: ${e.message}`);
      }
    }
  };

  try {
    if (!fs.existsSync(storePath)) {
      return { ok: true, archived: false, lyDo: "khong_co_store", storeBefore: 0, storeAfter: 0, archivedCount: 0 };
    }

    let storeObj;
    let storeRecords;
    try {
      storeObj = JSON.parse(fs.readFileSync(storePath, "utf8"));
      if (!storeObj || typeof storeObj !== "object" || Array.isArray(storeObj)) {
        throw new Error("store không phải JSON object");
      }
      const rawArr = storeObj[JOURNAL_KEY];
      storeRecords = rawArr == null ? [] : (typeof rawArr === "string" ? JSON.parse(rawArr) : rawArr);
      if (!Array.isArray(storeRecords)) throw new Error("khóa journal không phải mảng");
    } catch (err) {
      const lyDo = `store_hong: ${err.message}`;
      log(`[journal-archive] ⛔ LỖI đọc store (${lyDo}) — giữ nguyên, không gỡ dữ liệu`);
      return { ok: false, archived: false, lyDo, storeBefore: 0, storeAfter: 0, archivedCount: 0 };
    }

    let plan;
    try {
      plan = chonUngVienArchive(storeRecords, { trigger, batchSize });
    } catch (err) {
      const lyDo = `du_lieu_store_khong_hop_le: ${err.message}`;
      log(`[journal-archive] ⛔ LỖI dữ liệu store (${lyDo}) — giữ nguyên, không gỡ dữ liệu`);
      return {
        ok: false,
        archived: false,
        lyDo,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    if (!plan.canArchive) {
      return {
        ok: true,
        archived: false,
        lyDo: plan.lyDo,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    /* ---------- BƯỚC: archive+verify ---------- */
    if (onStep) onStep("archive+verify", { storeBefore: storeRecords.length, batch: plan.toArchive.length });

    if (dryRun) {
      log(`[journal-archive] DRY_RUN: sẽ archive ${plan.toArchive.length} bản ghi (${storeRecords.length} → ${plan.remaining.length}), không ghi/không trim`);
      return {
        ok: true,
        archived: false,
        dryRun: true,
        lyDo: "dry_run",
        wouldArchive: plan.toArchive.length,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    // Chụp bản sao toàn bộ file archive/index local hiện có trước khi đồng bộ/ghi để rollback sạch 100% nếu lỗi
    if (fs.existsSync(dataDir)) {
      for (const n of fs.readdirSync(dataDir)) {
        if (n === ARCHIVE_INDEX_NAME || ARCHIVE_FILE_RE.test(n)) {
          const fullPath = path.join(dataDir, n);
          const buf = fs.readFileSync(fullPath);
          initialArchiveFiles.set(fullPath, buf);
          backupFiles.set(fullPath, buf);
        }
      }
    }

    let syncRes;
    try {
      syncRes = await dongBoArchiveTuSink({ root, dataDir, durableSink: sink, log });
    } catch (err) {
      // File archive local hỏng / đọc lỗi → fail-closed, không ghi đè, không trim
      syncRes = { ok: false, lyDo: `archive_local_loi: ${err && err.message ? err.message : err}` };
    }
    if (!syncRes.ok) {
      rollbackStagedArchive();
      const lyDo = `dong_bo_sink_loi: ${syncRes.lyDo}`;
      log(`[journal-archive] ⛔ LỖI đồng bộ archive từ nhánh data (${syncRes.lyDo}) — không gỡ store`);
      return {
        ok: false,
        archived: false,
        lyDo,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    const archiveBefore = docTatCaArchive(dataDir);
    const grouped = gopTheoThang(archiveBefore.byMonth, plan.toArchive, nowIso);
    const minUnarchivedTsVao = plan.remaining.length
      ? Math.min(...plan.remaining.map((r) => +r.tsVao))
      : null;

    // Kiểm tra set equality trên bộ nhớ trước khi ghi
    const memEq = kiemTraSetEquality({
      recordsBefore: storeRecords,
      recordsStoreAfter: plan.remaining,
      batchRecords: plan.toArchive,
      archiveByMonthBefore: archiveBefore.byMonth,
      archiveByMonthAfter: grouped.nextByMonth,
    });
    if (!memEq.ok) {
      rollbackStagedArchive();
      const lyDo = `set_equality_truoc_ghi_loi: ${memEq.lyDo}`;
      log(`[journal-archive] ⛔ LỖI set equality (${memEq.lyDo}) — không gỡ store`);
      return {
        ok: false,
        archived: false,
        lyDo,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    const touchedRelFiles = [];
    const expectedByRelFile = Object.create(null);

    try {
      for (const ym of grouped.touchedMonths) {
        const fileName = tenFileArchive(ym);
        const fullPath = path.join(dataDir, fileName);
        const relPath = `data/${fileName}`;
        snapshotBackup(fullPath);
        const doc = grouped.docsByMonth.get(ym);
        const jsonText = JSON.stringify(doc);
        ghiFileAtomic(fullPath, jsonText);
        touchedRelFiles.push(relPath);
        expectedByRelFile[relPath] = {
          sha256: sha256Text(jsonText),
          ids: new Set(doc.tinHieu.map((r) => r.id)),
        };
      }

      const indexFullPath = path.join(dataDir, ARCHIVE_INDEX_NAME);
      const indexRelPath = `data/${ARCHIVE_INDEX_NAME}`;
      snapshotBackup(indexFullPath);
      const indexDoc = buildArchiveIndexDoc(grouped.nextByMonth, minUnarchivedTsVao, nowIso);
      const indexText = JSON.stringify(indexDoc);
      ghiFileAtomic(indexFullPath, indexText);
      touchedRelFiles.push(indexRelPath);
      expectedByRelFile[indexRelPath] = { sha256: sha256Text(indexText) };

      // Đọc ngược từ đĩa để xác minh ghi thành công + đếm khớp + set equality
      const archiveDiskAfter = docTatCaArchive(dataDir);
      for (const ym of grouped.touchedMonths) {
        const diskRows = archiveDiskAfter.byMonth.get(ym) || [];
        const expectedRows = grouped.nextByMonth.get(ym) || [];
        if (diskRows.length !== expectedRows.length) {
          throw new Error(`đếm không khớp trên đĩa cho tháng ${ym}: disk=${diskRows.length}, expected=${expectedRows.length}`);
        }
      }
      const diskEq = kiemTraSetEquality({
        recordsBefore: storeRecords,
        recordsStoreAfter: plan.remaining,
        batchRecords: plan.toArchive,
        archiveByMonthBefore: archiveBefore.byMonth,
        archiveByMonthAfter: archiveDiskAfter.byMonth,
      });
      if (!diskEq.ok) {
        throw new Error(`set equality trên đĩa thất bại: ${diskEq.lyDo}`);
      }
    } catch (err) {
      rollbackStagedArchive();
      const lyDo = `ghi_ac_xac_minh_dia_loi: ${err.message}`;
      log(`[journal-archive] ⛔ LỖI ghi/xác minh file archive (${err.message}) — đã hoàn nguyên, giữ nguyên store ${storeRecords.length} bản ghi`);
      return {
        ok: false,
        archived: false,
        lyDo,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    // Commit + push lên durable sink (nhánh `data`), BYPASS cổng 1 giờ, và verify từ remote
    let sinkRes;
    try {
      sinkRes = await sink.commitAndVerify({
        files: touchedRelFiles,
        expectedByRelFile,
        message: `trạm 24/7: archive cuốn chiếu journal (${grouped.touchedMonths.join(", ")}, +${plan.toArchive.length} bản ghi)`,
      });
    } catch (err) {
      sinkRes = { ok: false, lyDo: err && err.message ? err.message : String(err) };
    }
    if (!sinkRes || !sinkRes.ok) {
      rollbackStagedArchive();
      const lyDo = `durable_sink_loi: ${(sinkRes && sinkRes.lyDo) || "không rõ"}`;
      log(`[journal-archive] ⛔ LỖI durable sink (${lyDo}) — không gỡ store chính (${storeRecords.length} bản ghi còn nguyên)`);
      return {
        ok: false,
        archived: false,
        lyDo,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    /* ---------- BƯỚC: trim (CHỈ chạy sau khi durable sink commit + verify thành công) ---------- */
    if (onStep) onStep("trim", { storeBefore: storeRecords.length, storeAfter: plan.remaining.length });

    const nextStoreObj = {
      ...storeObj,
      [JOURNAL_KEY]: JSON.stringify(plan.remaining),
    };
    const prevStoreBuf = fs.readFileSync(storePath);
    try {
      ghiFileAtomic(storePath, JSON.stringify(nextStoreObj));
      const checkStoreObj = JSON.parse(fs.readFileSync(storePath, "utf8"));
      const checkRemaining = JSON.parse(checkStoreObj[JOURNAL_KEY] || "[]");
      const finalArchive = docTatCaArchive(dataDir);
      const finalEq = kiemTraSetEquality({
        recordsBefore: storeRecords,
        recordsStoreAfter: checkRemaining,
        batchRecords: plan.toArchive,
        archiveByMonthBefore: archiveBefore.byMonth,
        archiveByMonthAfter: finalArchive.byMonth,
      });
      if (!finalEq.ok) {
        throw new Error(`set equality sau trim thất bại: ${finalEq.lyDo}`);
      }
    } catch (err) {
      try { ghiFileAtomic(storePath, prevStoreBuf); } catch {}
      const lyDo = `trim_store_loi: ${err.message}`;
      log(`[journal-archive] ⛔ LỖI khi trim store (${err.message}) — đã khôi phục store gốc`);
      return {
        ok: false,
        archived: false,
        lyDo,
        storeBefore: storeRecords.length,
        storeAfter: storeRecords.length,
        archivedCount: 0,
      };
    }

    log(
      `[journal-archive] ✅ archive cuốn chiếu: ${plan.toArchive.length} bản ghi → ${grouped.touchedMonths
        .map((ym) => tenFileArchive(ym))
        .join(", ")} (sink: ${sinkRes.mode || "ok"}) · store ${storeRecords.length} → ${plan.remaining.length}`
    );

    return {
      ok: true,
      archived: true,
      lyDo: null,
      archivedCount: plan.toArchive.length,
      storeBefore: storeRecords.length,
      storeAfter: plan.remaining.length,
      months: grouped.touchedMonths,
      files: touchedRelFiles,
      sinkMode: sinkRes.mode || "ok",
      setEquality: true,
    };
  } finally {
    if (khoa) khoa.giaiPhong();
  }
}

/* ---------- Báo cáo gộp `store + archive` (Điểm 5 ML AI) ---------- */
const _journalVmCache = new Map();

function layHamThongKeJournal(root = ROOT) {
  if (_journalVmCache.has(root)) return _journalVmCache.get(root);
  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    isFinite,
    parseFloat,
    parseInt,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { dispatchEvent() {}, addEventListener() {} },
    CustomEvent: class CustomEvent {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "assets/js/utils.js"), "utf8"), ctx, { filename: "utils.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "assets/js/journal.js"), "utf8"), ctx, { filename: "journal.js" });
  const fns = {
    thongKeJournal: vm.runInContext("thongKeJournal", ctx),
    rutBaiHocKaizen: vm.runInContext("rutBaiHocKaizen", ctx),
    maxStore: vm.runInContext("JOURNAL._max", ctx),
  };
  _journalVmCache.set(root, fns);
  return fns;
}

function banGhiCongKhai(r) {
  return {
    id: r.id,
    coin: r.coin,
    side: r.side,
    tsVao: r.tsVao,
    giaVao: r.giaVao,
    sl: r.sl,
    tp: r.tp,
    rr: r.rr,
    diem: r.diem,
    giaVaoKeHoach: r.giaVaoKeHoach != null ? r.giaVaoKeHoach : null,
    cauTruc: r.cauTruc ?? null,
    ob: r.ob ?? null,
    nen: r.nen ?? null,
    checklist: r.checklist ?? null,
    phase: r.phase ?? null,
    verdictGoc: r.verdictGoc ?? null,
    lyDo: r.lyDo ?? null,
    tsEntryMoPhong: r.tsEntryMoPhong ?? null,
    phien: r.phien,
    bias4h: r.bias4h,
    trangThai: r.trangThai,
    ketQua: r.ketQua,
    daDanhGiaDen: r.daDanhGiaDen,
    nn: r.nn != null ? r.nn : null,
    loai: r.loai || "that",
    ngay: r.ngay || null,
  };
}

function tinhHieuSuatNetR(records) {
  const done = (records || [])
    .filter((t) => t && t.ketQua && typeof t.ketQua.netR === "number" && Number.isFinite(t.ketQua.netR))
    .slice()
    .sort((a, b) => (+a.tsVao || 0) - (+b.tsVao || 0));
  const n = done.length;
  const net = +done.reduce((s, t) => s + t.ketQua.netR, 0).toFixed(4);
  const gross = +done.reduce((s, t) => s + (Number.isFinite(t.ketQua.r) ? t.ketQua.r : 0), 0).toFixed(4);
  const win = done.filter((t) => t.ketQua.netR > 0).length;
  const gp = done.filter((t) => t.ketQua.netR > 0).reduce((s, t) => s + t.ketQua.netR, 0);
  const gl = -done.filter((t) => t.ketQua.netR < 0).reduce((s, t) => s + t.ketQua.netR, 0);
  return {
    n,
    netR: net,
    grossR: gross,
    winNet: win,
    winRateNetPct: n ? +(win / n * 100).toFixed(2) : 0,
    expectancyNetR: n ? +(net / n).toFixed(4) : 0,
    pfNet: gl > 0 ? +(gp / gl).toFixed(4) : null,
  };
}

/* Hợp nhất `storeRecords` + `archiveRecords` (khử trùng theo id, bản ở store ưu tiên nếu trùng)
 * và tính tổng toàn bộ số liệu thống kê + bài học Kaizen + hiệu suất net R. */
function gopBaoCaoJournal({ storeRecords = [], archiveRecords = [], root = ROOT } = {}) {
  const byId = new Map();
  let uniqueArchiveCount = 0;
  for (const r of archiveRecords || []) {
    if (!r || typeof r.id !== "string" || !r.id) continue;
    if (!byId.has(r.id)) {
      byId.set(r.id, r);
      uniqueArchiveCount++;
    }
  }
  const storeIds = new Set();
  for (const r of storeRecords || []) {
    if (!r || typeof r.id !== "string" || !r.id) continue;
    if (byId.has(r.id) && !storeIds.has(r.id)) {
      uniqueArchiveCount--; // id đang còn nằm trong store chưa trim → chỉ đếm 1 lần
    }
    storeIds.add(r.id);
    byId.set(r.id, r);
  }
  const mergedRecords = [...byId.values()].sort(
    (a, b) => (+a.tsVao || 0) - (+b.tsVao || 0) || String(a.id).localeCompare(String(b.id))
  );
  const { thongKeJournal, rutBaiHocKaizen } = layHamThongKeJournal(root);
  const thongKe = thongKeJournal(mergedRecords);
  const baiHoc = rutBaiHocKaizen(thongKe, mergedRecords);
  const hieuSuat = tinhHieuSuatNetR(mergedRecords);
  return {
    mergedRecords,
    banGhiStore: storeIds.size,
    banGhiArchive: uniqueArchiveCount,
    banGhiTong: mergedRecords.length,
    thongKe,
    baiHoc,
    hieuSuat,
  };
}

/* Cập nhật `data/journal-247.json` sau bước score của collector để `thongKe`, `baiHoc`,
 * `meta` phản ánh tổng `store + archive`, đồng thời giữ nguyên bất biến `tinHieu` = 120 mới nhất. */
function capNhatPayloadBaoCaoGop({
  root = ROOT,
  dataDir = path.join(root, "data"),
  storePath = path.join(dataDir, ".journal-247-store.json"),
  payloadPath = path.join(dataDir, "journal-247.json"),
} = {}) {
  if (!fs.existsSync(payloadPath) || !fs.existsSync(storePath)) return null;
  const archiveState = docTatCaArchive(dataDir);
  const storeObj = JSON.parse(fs.readFileSync(storePath, "utf8"));
  const storeRecords = JSON.parse(storeObj[JOURNAL_KEY] || "[]");
  if (!Array.isArray(storeRecords)) return null;

  // Khi chưa có file archive nào và store <= 120 thì payload của collector đã khớp sẵn;
  // chỉ ghi bổ sung khi có archive hoặc khi store > 120 cần cấp tinHieuStoreCu cho bao-cao.html.
  if (archiveState.allRecords.length === 0 && storeRecords.length <= 120) {
    return JSON.parse(fs.readFileSync(payloadPath, "utf8"));
  }

  const payload = JSON.parse(fs.readFileSync(payloadPath, "utf8"));
  const gop = gopBaoCaoJournal({
    storeRecords,
    archiveRecords: archiveState.allRecords,
    root,
  });

  payload.thongKe = gop.thongKe;
  payload.baiHoc = gop.baiHoc;
  payload.baoCaoGop = gop.hieuSuat;
  if (storeRecords.length > 120) {
    payload.tinHieuStoreCu = storeRecords.slice(0, -120).map(banGhiCongKhai);
  } else {
    delete payload.tinHieuStoreCu;
  }

  const prevMeta = payload.meta || {};
  delete payload.meta;
  let bodyBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  // Không để phần bổ sung đẩy payload công khai vượt ngưỡng cảnh báo 512KB của collector.
  let tinHieuStoreCuBoQua = false;
  if (payload.tinHieuStoreCu && bodyBytes > PAYLOAD_SOFT_MAX_BYTES) {
    delete payload.tinHieuStoreCu;
    tinHieuStoreCuBoQua = true;
    bodyBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  }
  payload.meta = {
    ...prevMeta,
    bytes: bodyBytes,
    phamViThongKe: gop.banGhiArchive > 0 ? "store+archive" : (prevMeta.phamViThongKe || "toan-store"),
    banGhi: gop.banGhiTong,
    banGhiStore: gop.banGhiStore,
    banGhiArchive: gop.banGhiArchive,
    archiveFiles: archiveState.files,
    tinHieuStoreCuBoQua,
  };
  ghiFileAtomic(payloadPath, JSON.stringify(payload));
  return payload;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run") || process.env.DRY_RUN === "1";
  const mergeOnly = args.includes("--merge-report");
  (async () => {
    if (mergeOnly) {
      const p = capNhatPayloadBaoCaoGop();
      console.log(`[journal-archive] cập nhật báo cáo gộp: ${p ? p.meta?.banGhi : 0} bản ghi`);
      return;
    }
    const res = await chayArchiveCuonChieu({ dryRun });
    if (!res.ok && !res.skippedLock) process.exit(1);
  })().catch((err) => {
    console.error("[journal-archive] FAIL:", err.message);
    process.exit(1);
  });
}

module.exports = {
  ghiFileAtomic,
  JOURNAL_KEY,
  ARCHIVE_TRIGGER,
  ARCHIVE_BATCH,
  ARCHIVE_FILE_RE,
  ARCHIVE_INDEX_NAME,
  VN_OFFSET_MS,
  MAX_DIRECT_NOT_IN_IDS,
  thangVN,
  tenFileArchive,
  docFileArchiveThang,
  docTatCaArchive,
  taoBoLocReseed,
  chonUngVienArchive,
  gopTheoThang,
  kiemTraSetEquality,
  createDurableSink,
  dongBoArchiveTuSink,
  chayArchiveCuonChieu,
  gopBaoCaoJournal,
  capNhatPayloadBaoCaoGop,
  tinhHieuSuatNetR,
};
