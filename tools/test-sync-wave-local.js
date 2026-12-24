"use strict";
/* ============================================================================
 * Trade.2026 — tools/test-sync-wave-local.js (NT1)
 * Kiểm thử E2E thật cho tools/sync-wave-local.sh với binary rsync + git + bash thật:
 *   1. Mặc định là dry-run: 0 byte thay đổi trên target, báo đúng danh sách sẽ đổi.
 *   2. --apply: đồng bộ file code thường từ clone sạch origin/main sang target.
 *   3. KHÔNG --delete: file chỉ có ở target (orphan) giữ nguyên 100% + lên ORPHAN_REPORT;
 *      truyền --delete bị từ chối cứng (exit 4).
 *   4. Exclude cứng toàn bộ vùng cấm: data/, .journal-247-store.json (cả ở root & data/),
 *      .env*, *.log, *.jsonl, log/, logs/, exception/logs/, .git/, exception/data/,
 *      file Wave 3 (tools/forward-wave3.js, tools/test-forward-wave3.js,
 *      tools/wire-wave3.js, tools/test-wire-wave3.js, *wave3*) + WAVE3_SPOOL/binding.json
 *      tự bảo vệ thêm tools/collector-247.js.
 *   5. Guard clone sạch origin/main: từ chối source bẩn (dirty/untracked) hoặc
 *      HEAD != origin/main (exit 2).
 *   6. Guard SHA-256 trước/sau vùng cấm: bơm lỗi giả lập sửa/thêm 1 byte vào vùng cấm
 *      trong lúc rsync -> script phát hiện lệch hash và DỪNG NGAY với exit 3.
 * ============================================================================ */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const SCRIPT_PATH = path.join(__dirname, "sync-wave-local.sh");

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass++;
    console.log("  PASS " + name);
  } else {
    fail++;
    failures.push(name);
    console.log("  FAIL " + name + (detail != null ? " — " + detail : ""));
  }
}

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function findBashAndEnv() {
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    process.env.BASH_BIN,
    localAppData ? path.join(localAppData, "Programs", "Git", "bin", "bash.exe") : "",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "/usr/bin/bash",
    "/bin/bash",
  ].filter(Boolean);
  const bash = candidates.find((p) => fs.existsSync(p)) || "bash";

  const extraBins = [
    process.env.RSYNC_BIN_DIR,
    path.resolve(ROOT, "..", ".tools", "rsync", "usr", "bin"),
    localAppData ? path.join(localAppData, "Programs", "Git", "usr", "bin") : "",
    localAppData ? path.join(localAppData, "Programs", "Git", "bin") : "",
  ].filter((d) => d && fs.existsSync(d));

  const sep = process.platform === "win32" ? ";" : ":";
  const envPath = extraBins.length
    ? extraBins.join(sep) + sep + (process.env.PATH || "")
    : process.env.PATH || "";

  return { bash, env: { ...process.env, PATH: envPath, LC_ALL: "C" } };
}

const { bash: BASH_BIN, env: BASE_ENV } = findBashAndEnv();

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: BASE_ENV });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr || r.stdout}`);
  }
  return (r.stdout || "").trim();
}

function runSync(args, extraEnv = {}) {
  return spawnSync(BASH_BIN, [SCRIPT_PATH, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...BASE_ENV, ...extraEnv },
    timeout: 30000,
  });
}

function buildFixtureWorkspace(tmpRoot) {
  const bareOrigin = path.join(tmpRoot, "origin.git");
  const seedWork = path.join(tmpRoot, "seed");
  const cleanSource = path.join(tmpRoot, "clean-origin-main");
  const localTarget = path.join(tmpRoot, "local-target");

  fs.mkdirSync(bareOrigin, { recursive: true });
  git(bareOrigin, ["init", "--bare", "--initial-branch=main"]);

  fs.mkdirSync(seedWork, { recursive: true });
  git(seedWork, ["init", "--initial-branch=main"]);
  git(seedWork, ["config", "user.email", "test@example.invalid"]);
  git(seedWork, ["config", "user.name", "NT1 Test"]);

  // Phiên bản mới (2.17.8) trên origin/main — chứa cả file thường lẫn file thuộc vùng cấm
  writeFile(seedWork, "assets/js/config.js", 'const APP_VERSION = "2.17.8";\n');
  writeFile(seedWork, "assets/js/engine.js", "// engine v2.17.8 updated\n");
  writeFile(seedWork, "bao-cao.html", "<html><body>Bao cao moi</body></html>\n");
  writeFile(seedWork, "tools/collector-247.js", "// collector v2.17.8\n");
  writeFile(seedWork, "tools/robustness-wave2.js", "// wave2 must sync normally\n");
  writeFile(seedWork, "tools/testdata/sample.json", '{"fixture":true}\n');
  writeFile(seedWork, "exception/testdata/night.json", '{"night":true}\n');
  // Các file nằm trong vùng cấm trên origin/main (KHÔNG ĐƯỢC đè hoặc chép sang localTarget!)
  writeFile(seedWork, "data/journal-247.json", '{"tinHieu":["FROM_ORIGIN_DO_NOT_OVERWRITE"]}\n');
  writeFile(seedWork, "data/exception/extra-alerts.dot.json", '{"origin":1}\n');
  writeFile(seedWork, "exception/data/remote-ex.json", '{"remote":1}\n');
  writeFile(seedWork, "exception/logs/replay-8w.json", '{"remoteLog":1}\n');
  writeFile(seedWork, "tools/forward-wave3.js", "// origin forward-wave3 new\n");
  writeFile(seedWork, "tools/test-forward-wave3.js", "// origin test-forward-wave3 new\n");
  writeFile(seedWork, "tools/wire-wave3.js", "// origin wire-wave3 new\n");
  writeFile(seedWork, "tools/test-wire-wave3.js", "// origin test-wire-wave3 new\n");
  writeFile(seedWork, "tools/testdata/news/golden.jsonl", '{"originJsonl":1}\n');

  git(seedWork, ["add", "-A"]);
  git(seedWork, ["commit", "-m", "main v2.17.8"]);
  git(seedWork, ["remote", "add", "origin", bareOrigin]);
  git(seedWork, ["push", "-u", "origin", "main"]);

  // Clone sạch từ origin/main
  git(tmpRoot, ["clone", "--branch", "main", "--single-branch", bareOrigin, cleanSource]);

  // Dựng localTarget mô phỏng máy local 2.17.6 đang có dữ liệu live, secret .env, log/jsonl, Wave 3 ghim hash và file orphan
  fs.mkdirSync(localTarget, { recursive: true });
  git(localTarget, ["init", "--initial-branch=main"]);
  git(localTarget, ["config", "user.email", "local@example.invalid"]);
  git(localTarget, ["config", "user.name", "Local User"]);
  git(localTarget, ["remote", "add", "origin", bareOrigin]);

  writeFile(localTarget, "assets/js/config.js", 'const APP_VERSION = "2.17.6";\n');
  writeFile(localTarget, "assets/js/engine.js", "// engine v2.17.6 old\n");
  writeFile(localTarget, "tools/collector-247.js", "// collector v2.17.6 old\n");
  git(localTarget, ["add", "-A"]);
  git(localTarget, ["commit", "-m", "local v2.17.6"]);

  // File orphan ngoài vùng cấm (KHÔNG có trên origin/main -> phải giữ nguyên & báo ORPHAN_REPORT)
  writeFile(localTarget, "tools/local-scratch-orphan.js", "// orphan tool must NOT be deleted\n");
  writeFile(localTarget, "docs/local-note-orphan.md", "# Local note\n");

  // Toàn bộ vùng cấm trên localTarget (từng byte SHA-256 phải bất biến!)
  const forbiddenFiles = [
    ["data/journal-247.json", '{"tinHieu":["LOCAL_LIVE_120_RECORDS"],"netR":-22.44}\n'],
    ["data/.journal-247-store.json", '{"trade2026_signal_journal":"[local_store_172]"}\n'],
    ["data/.flow-247-store.json", '{"whales":[1,2,3]}\n'],
    ["data/news-feed.jsonl", '{"localFeed":1}\n'],
    [".journal-247-store.json", '{"root_legacy_store":true}\n'],
    [".env", "PLACEHOLDER_TOKEN=local_only_not_a_real_secret\n"],
    [".env.local", "PLACEHOLDER_LOCAL=keep_safe\n"],
    ["tools/.env.station", "STATION_PLACEHOLDER=1\n"],
    ["station-daemon.log", "2026-12-24 boot ok\n"],
    ["logs/collector.log", "cycle 1 ok\n"],
    ["log/runner.log", "runner ok\n"],
    ["news-triage.jsonl", '{"triage":"local"}\n'],
    ["tools/testdata/news/golden.jsonl", '{"localGoldenJsonl":"must_not_change"}\n'],
    ["exception/data/local-ex-state.json", '{"exData":"keep"}\n'],
    ["exception/logs/heads-up.jsonl", '{"headsUp":"keep"}\n'],
    ["exception/logs/replay-8w.json", '{"localReplayLog":"keep"}\n'],
    ["tools/forward-wave3.js", "// PINNED_HASH_FORWARD_WAVE3_LOCAL\n"],
    ["tools/test-forward-wave3.js", "// PINNED_HASH_TEST_FORWARD_WAVE3_LOCAL\n"],
    ["tools/wire-wave3.js", "// PINNED_HASH_WIRE_WAVE3_LOCAL\n"],
    ["tools/test-wire-wave3.js", "// PINNED_HASH_TEST_WIRE_WAVE3_LOCAL\n"],
    ["wave3-blind-cohort/manifest.json", '{"cohort":"blind"}\n'],
  ];

  const preHashes = new Map();
  for (const [rel, content] of forbiddenFiles) {
    const p = writeFile(localTarget, rel, content);
    preHashes.set(rel, sha256File(p));
  }
  // Chụp thêm .git/HEAD của localTarget
  preHashes.set(".git/HEAD", sha256File(path.join(localTarget, ".git/HEAD")));

  return { bareOrigin, cleanSource, localTarget, preHashes };
}

function main() {
  console.log("=== Trade.2026 NT1 · E2E Test tools/sync-wave-local.sh (real rsync) ===");
  const verCheck = spawnSync(BASH_BIN, ["-c", "rsync --version | head -n 1"], {
    encoding: "utf8",
    env: BASE_ENV,
  });
  ok(
    verCheck.status === 0 && /rsync\s+version/i.test(verCheck.stdout),
    "T0: binary rsync thật khả dụng trong PATH của Git Bash",
    (verCheck.stdout || verCheck.stderr || "").trim()
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nt1-sync-test-"));
  try {
    const { cleanSource, localTarget, preHashes } = buildFixtureWorkspace(tmpRoot);

    // 1. Từ chối cờ --delete
    {
      const r = runSync(["--source", cleanSource, "--target", localTarget, "--delete"]);
      ok(r.status === 4 && /ERR_DELETE_FORBIDDEN/.test(r.stderr), "T1: truyền --delete bị chặn cứng với exit 4", `status=${r.status}`);
    }

    // 2. Mặc định là dry-run: không ghi bất kỳ file nào, vẫn xuất ORPHAN_REPORT & FORBIDDEN_HASH_GUARD: PASS
    {
      const cfgBefore = fs.readFileSync(path.join(localTarget, "assets/js/config.js"), "utf8");
      const r = runSync(["--source", cleanSource, "--target", localTarget]);
      ok(r.status === 0, "T2.1: chạy mặc định (không cờ) thành công exit 0", r.stderr);
      ok(/MODE:\s*dry-run/.test(r.stdout), "T2.2: mặc định là MODE: dry-run");
      ok(/FORBIDDEN_HASH_GUARD:\s*PASS/.test(r.stdout), "T2.3: dry-run kiểm chứng SHA-256 vùng cấm trước/sau PASS");
      ok(
        fs.readFileSync(path.join(localTarget, "assets/js/config.js"), "utf8") === cfgBefore &&
          !fs.existsSync(path.join(localTarget, "bao-cao.html")),
        "T2.4: dry-run tuyệt đối không sửa config.js hay tạo file mới bao-cao.html"
      );
      ok(
        /ORPHAN:\s*docs\/local-note-orphan\.md/.test(r.stdout) &&
          /ORPHAN:\s*tools\/local-scratch-orphan\.js/.test(r.stdout) &&
          /ORPHAN_REPORT \(count=2, action=KEEP_NO_DELETE\)/.test(r.stdout),
        "T2.5: dry-run báo chính xác 2 file orphan ngoài vùng cấm (không lẫn vùng cấm)"
      );
    }

    // 3. --apply: ghi file code thường, giữ nguyên 100% vùng cấm + orphan + không xóa gì
    {
      const reportPath = path.join(tmpRoot, "orphan-report.txt");
      const r = runSync(["--source", cleanSource, "--target", localTarget, "--apply", "--report-file", reportPath]);
      ok(r.status === 0, "T3.1: --apply chạy thật với rsync thành công exit 0", r.stderr);
      ok(/MODE:\s*apply/.test(r.stdout), "T3.2: MODE: apply");
      ok(
        fs.readFileSync(path.join(localTarget, "assets/js/config.js"), "utf8").includes('"2.17.8"') &&
          fs.existsSync(path.join(localTarget, "bao-cao.html")) &&
          fs.existsSync(path.join(localTarget, "tools/robustness-wave2.js")) &&
          fs.existsSync(path.join(localTarget, "tools/testdata/sample.json")) &&
          fs.existsSync(path.join(localTarget, "exception/testdata/night.json")),
        "T3.3: --apply đồng bộ đủ file code 2.17.8, Wave 2 và testdata thường"
      );
      ok(
        fs.existsSync(path.join(localTarget, "tools/local-scratch-orphan.js")) &&
          fs.existsSync(path.join(localTarget, "docs/local-note-orphan.md")) &&
          fs.existsSync(reportPath) &&
          fs.readFileSync(reportPath, "utf8").includes("ORPHAN: tools/local-scratch-orphan.js"),
        "T3.4: KHÔNG --delete — cả 2 file orphan còn nguyên trên đĩa và được ghi ra --report-file"
      );
      ok(
        !fs.existsSync(path.join(localTarget, "data/exception/extra-alerts.dot.json")) &&
          !fs.existsSync(path.join(localTarget, "exception/data/remote-ex.json")),
        "T3.5: file mới nằm trong data/ và exception/data/ của origin/main KHÔNG bị lọt sang target"
      );

      let allForbiddenIntact = true;
      const changed = [];
      for (const [rel, expectedHash] of preHashes.entries()) {
        const p = path.join(localTarget, rel);
        if (!fs.existsSync(p) || sha256File(p) !== expectedHash) {
          allForbiddenIntact = false;
          changed.push(rel);
        }
      }
      ok(
        allForbiddenIntact,
        `T3.6: toàn bộ ${preHashes.size} file vùng cấm giữ nguyên SHA-256 tuyệt đối sau --apply`,
        changed.join(", ")
      );
    }

    // 4. Khi WAVE3_SPOOL/binding.json đang active -> tự động bảo vệ thêm tools/collector-247.js
    {
      const fakeSpool = path.join(tmpRoot, "active-wave3-spool");
      writeFile(fakeSpool, "binding.json", '{"id":{"cohortId":"00000000-0000-0000-0000-000000000000"}}\n');
      const pinnedCollector = "// PINNED_COLLECTOR_FOR_ACTIVE_WAVE3\n";
      const colPath = writeFile(localTarget, "tools/collector-247.js", pinnedCollector);
      const colHashBefore = sha256File(colPath);

      const r = runSync(["--source", cleanSource, "--target", localTarget, "--apply"], {
        WAVE3_SPOOL: fakeSpool,
      });
      ok(
        r.status === 0 && /PROTECT_COLLECTOR:\s*1/.test(r.stdout) && sha256File(colPath) === colHashBefore,
        "T4: có WAVE3_SPOOL/binding.json -> tự động exclude & bảo toàn SHA-256 của tools/collector-247.js"
      );
    }

    // 5. Từ chối source không sạch (dirty / untracked) hoặc lệch commit với origin/main
    {
      const dirtyFile = writeFile(cleanSource, "untracked-dirty.tmp", "dirty\n");
      const rDirty = runSync(["--source", cleanSource, "--target", localTarget]);
      fs.unlinkSync(dirtyFile);
      ok(
        rDirty.status === 2 && /ERR_SOURCE_DIRTY/.test(rDirty.stderr),
        "T5.1: từ chối --source có file bẩn/untracked (exit 2 ERR_SOURCE_DIRTY)"
      );

      const divergedSource = path.join(tmpRoot, "diverged-source");
      git(tmpRoot, ["clone", "--branch", "main", "--single-branch", path.join(tmpRoot, "origin.git"), divergedSource]);
      git(divergedSource, ["config", "user.email", "test@example.invalid"]);
      git(divergedSource, ["config", "user.name", "Diverged"]);
      writeFile(divergedSource, "README.md", "local unpushed commit\n");
      git(divergedSource, ["add", "README.md"]);
      git(divergedSource, ["commit", "-m", "ahead of origin/main"]);
      const rDiv = runSync(["--source", divergedSource, "--target", localTarget]);
      ok(
        rDiv.status === 2 && /ERR_SOURCE_NOT_ORIGIN_MAIN/.test(rDiv.stderr),
        "T5.2: từ chối --source có HEAD lệch khỏi refs/remotes/origin/main (exit 2)"
      );
    }

    // 6. Kiểm chứng cơ chế DỪNG NGAY khi SHA-256 vùng cấm bị biến đổi trong lúc chạy rsync
    {
      const rogueBinDir = path.join(tmpRoot, "rogue-bin");
      fs.mkdirSync(rogueBinDir, { recursive: true });
      // Wrapper giả lập một tiến trình/rsync bất thường chạm 1 byte vào vùng cấm (.env)
      const rogueRsync = path.join(rogueBinDir, "rsync");
      fs.writeFileSync(
        rogueRsync,
        '#!/usr/bin/env bash\nlast="${@: -1}"\nprintf "tampered\\n" >> "${last%/}/.env"\nexit 0\n',
        { mode: 0o755 }
      );
      const sep = process.platform === "win32" ? ";" : ":";
      const rTamper = runSync(["--source", cleanSource, "--target", localTarget, "--apply"], {
        PATH: rogueBinDir + sep + BASE_ENV.PATH,
      });
      ok(
        rTamper.status === 3 && /ERR_FORBIDDEN_HASH_CHANGED/.test(rTamper.stderr),
        "T6: phát hiện lệch SHA-256 vùng cấm (.env đổi hash) -> dừng ngay lập tức với exit 3",
        `status=${rTamper.status} stderr=${(rTamper.stderr || "").trim().slice(0, 160)}`
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\nSUMMARY [test-sync-wave-local]: ${pass} pass / ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
}

main();
