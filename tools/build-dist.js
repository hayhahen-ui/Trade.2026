/* ============================================================
 * Trade.2026 — Build dist minified (H8, Phase 4)
 * Minify từng file assets/js/*.js (riêng lẻ, giữ "use strict" từng file)
 * → assets/dist/*.js, index.html nạp dist với defer + ?v=APP_VERSION.
 * Vì sao minify RIÊNG LẺ, không gộp 1 bundle: gộp bundle sẽ làm
 * "use strict" đầu engine.js thành no-op giữa file → engine chạy sloppy
 * (ngữ nghĩa đổi). Minify riêng giữ nguyên strict từng file.
 * Vì sao dist là file COMMIT: site serve tĩnh, không có bước build lúc
 * deploy — dist phải có sẵn trong repo. Sau khi sửa assets/js/*.js,
 * CHẠY LẠI script này trước khi push, nếu không harness báo dist lỗi thời.
 *   node tools/build-dist.js            (build lại dist)
 *   node tools/build-dist.js --check    (chỉ kiểm tra, exit 1 nếu lỗi thời)
 * ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const SRC_DIR = path.join(ROOT, "assets", "js");
const DIST_DIR = path.join(ROOT, "assets", "dist");
const INDEX = path.join(ROOT, "index.html");
const TERSER = "terser@5.51.4"; // đã kiểm chứng 02/12/2026: engine 28.785 → 13.431 byte

/* Danh sách file = đúng thứ tự thẻ <script> trong index.html (1 nguồn thật). */
function danhSachScript() {
  const html = fs.readFileSync(INDEX, "utf8");
  const out = [];
  for (const m of html.matchAll(/<script[^>]*src="assets\/(?:js|dist)\/([^"]+?)\.js[^"]*"[^>]*>/g)) out.push(m[1] + ".js");
  if (!out.length) throw new Error("không tìm thấy thẻ script assets/js|dist trong index.html");
  return out;
}

const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const header = (hash) => `/* dist: sha256=${hash} — build: node tools/build-dist.js — DO NOT EDIT */\n`;

function build() {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  for (const name of danhSachScript()) {
    const src = path.join(SRC_DIR, name);
    const dst = path.join(DIST_DIR, name);
    execFileSync("npx", ["-y", TERSER, src, "--compress", "--mangle", "--output", dst], { stdio: "pipe", timeout: 120000 });
    const min = fs.readFileSync(dst, "utf8");
    fs.writeFileSync(dst, header(sha256(src)) + min);
    console.log(`[build-dist] ${name}: ${fs.statSync(src).size} → ${fs.statSync(dst).size} byte`);
  }
  console.log("[build-dist] xong");
}

function check() {
  let loi = 0;
  for (const name of danhSachScript()) {
    const src = path.join(SRC_DIR, name);
    const dst = path.join(DIST_DIR, name);
    let h = "";
    try { h = (fs.readFileSync(dst, "utf8").match(/sha256=([0-9a-f]{64})/) || [])[1] || ""; } catch {}
    if (h !== sha256(src)) { console.log(`[build-dist] LỖI THỜI: ${name} — chạy: node tools/build-dist.js`); loi++; }
  }
  if (loi) { console.log(`[build-dist] ${loi} file dist lỗi thời`); process.exit(1); }
  console.log("[build-dist] dist đồng bộ với src");
}

if (process.argv.includes("--check")) check(); else build();
