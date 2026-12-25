/* Đẩy journal mới theo vòng và gói đầy đủ mỗi giờ lên nhánh `data`.
 * Chạy sau các collector trong cùng cron. Không động vào main → Vercel không rebuild. */
"use strict";
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { layKhoa } = require("./paperbot-store-lock");
const { ghiFileAtomic } = require("./journal-archive");

const ROOT = path.join(__dirname, "..");
const STAMP = path.join(ROOT, "data", ".journal-247-push.txt");
const FILES = ["data/journal-247.json", "data/flow-247.json", "data/flow-history-12h.json", "data/flow-history-12h-delta.json", "data/paper-bot.json"]; // H9: đẩy cả delta 12h + bot paper trạm
/* NT1 Wave 2e: kèm file archive cuốn chiếu nếu có (journal-archive.js đã commit ngay
 * lên nhánh data, bypass cổng 1 giờ; đây chỉ là đẩy lại idempotent cùng nội dung). */
const ARCHIVE_RE = /^journal-archive-(\d{4}-\d{2}|index)\.json$/;
function danhSachFile() {
  let arc = [];
  try { arc = fs.readdirSync(path.join(ROOT, "data")).filter((n) => ARCHIVE_RE.test(n)).sort().map((n) => `data/${n}`); } catch {}
  return [...FILES, ...arc];
}

const REPO = "hayhahen-ui/Trade.2026";
const HOUR = 3600000;
const STATE = path.join(ROOT, "data", ".journal-247-push.json");
const JOURNAL = FILES[0];

function maQuyen(text) {
  const status = text.match(/\b(?:HTTP(?:\/\d(?:\.\d)?)?(?: ?Error)?|status(?:_code| code)?)[\s"':=]+(401|403)\b/i);
  if (status) return status[1];
  return text.match(/\b(401|403)\s+(?:Client Error|Unauthorized|Forbidden|Bad credentials)\b/i)?.[1]
    || text.match(/^\s*(401|403)\b/m)?.[1];
}

function gui(files) {
  const script = path.join(process.env.HOME, "workspace/skills/github-push/bin/gh_push.py");
  const child = spawn("python3", ["-u", script, "--repo", REPO, "--branch", "data",
    "--message", "trạm 24/7: cập nhật journal + flow",
    "--base-dir", ROOT, "--files", ...files],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 120000, killSignal: "SIGKILL" });

  // Đọc cả hai luồng, kể cả khi mã HTTP bị cắt giữa hai chunk.
  // Không đưa output thô của connector (có thể chứa thông tin xác thực) ra log.
  let auth = null;
  for (const stream of [child.stdout, child.stderr]) {
    let tail = "";
    stream.setEncoding("utf8");
    stream.on("data", chunk => {
      const text = tail + chunk;
      const status = maQuyen(text);
      if (status && !auth) {
        auth = status;
        child.kill("SIGKILL");
      }
      tail = text.slice(-80);
    });
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ auth, code }));
  });
}

async function worker() {
  const lock = layKhoa({ lockPath: STATE + ".lock", viec: "push-247", staleMs: 180000 });
  if (!lock.ok) {
    console.log("[push-247]", lock.lyDo);
    return;
  }
  try {
    const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
    if (state.retryAt > Date.now()) return;
    const last = fs.existsSync(STAMP) ? Number(fs.readFileSync(STAMP, "utf8")) || 0 : 0;
    const full = Date.now() - last >= HOUR;
    const file = path.join(ROOT, JOURNAL);
    const capNhat = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).capNhat : null;
    const fresh = capNhat && capNhat !== state.capNhat;
    if (!full && !fresh) return;
    const files = full ? danhSachFile().filter(f => fs.existsSync(path.join(ROOT, f))) : [JOURNAL];
    if (!files.length) return;
    const start = Date.now();
    const { auth, code } = await gui(files);
    if (auth) {
      console.error(`[push-247] PAT thiếu quyền repo ${REPO} (HTTP ${auth}), nghỉ 1 giờ`);
      ghiFileAtomic(STATE, JSON.stringify({ ...state, retryAt: Date.now() + HOUR }));
      process.exitCode = 1;
      return;
    }
    if (code !== 0) {
      console.error(`[push-247] connector ${code === null ? "bị ngắt" : "exit " + code} sau ${Date.now() - start}ms`);
      process.exitCode = 1;
      return;
    }
    ghiFileAtomic(STATE, JSON.stringify({ capNhat }));
    if (full) ghiFileAtomic(STAMP, String(start));
    console.log(`[push-247] xong ${files.length} file trong ${Date.now() - start}ms`);
  } finally { lock.giaiPhong(); }
}

function fail(e) {
  console.error("[push-247] lỗi", e.code || "đọc dữ liệu hoặc chạy connector");
  process.exitCode = 1;
}

// Cron có thể kết thúc ngay. Chỉ worker sở hữu khóa và cập nhật stamp.
if (process.argv.includes("--worker")) {
  worker().catch(fail);
} else {
  const job = spawn(process.execPath, [__filename, "--worker"], {
    detached: true, stdio: ["ignore", "inherit", "inherit"],
  });
  job.once("error", fail);
  job.unref();
}
