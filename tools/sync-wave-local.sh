#!/usr/bin/env bash
# ==============================================================================
# Trade.2026 — tools/sync-wave-local.sh (NT1)
# Đồng bộ workspace local từ clone sạch origin/main bằng rsync thuần:
#   - Mặc định: dry-run (KHÔNG ghi đĩa); truyền --apply mới ghi thật.
#   - Tuyệt đối KHÔNG dùng --delete / --del / --remove-source-files.
#   - Exclude cứng: data/, .journal-247-store.json, .env*, *.log/*.jsonl
#     (cùng log/, logs/, exception/logs/), .git/, exception/data/, file Wave 3
#     (tools/forward-wave3.js, tools/test-forward-wave3.js, tools/wire-wave3.js,
#      tools/test-wire-wave3.js, *wave3*, và tools/collector-247.js khi có
#      WAVE3_SPOOL/binding.json hoặc --protect-collector).
#   - Chụp manifest SHA-256 vùng cấm trước và sau rsync; lệch 1 byte là DỪNG
#     ngay với mã thoát khác 0 (exit 3).
#   - Báo cáo orphan-report (file chỉ có ở target ngoài vùng cấm) thay vì xóa.
# ==============================================================================
set -euo pipefail
export LC_ALL=C

MODE="dry-run"
SOURCE_ARG=""
TARGET_ARG=""
REPO_URL=""
REPORT_FILE=""
PROTECT_COLLECTOR="0"

usage() {
  cat <<'EOF'
Usage: bash tools/sync-wave-local.sh [OPTIONS]

Options:
  --dry-run               Chế độ xem trước, không ghi file (MẶC ĐỊNH)
  --apply                 Ghi đồng bộ thật từ clone sạch origin/main vào target
  --source <dir>          Đường dẫn tới clone sạch ở đúng commit origin/main
                          (nếu bỏ trống: tự clone sạch nhánh main từ remote origin vào thư mục tạm)
  --target <dir>          Đường dẫn workspace local cần đồng bộ (mặc định: thư mục gốc repo)
  --repo-url <url>        URL git remote dùng khi tự tạo clone sạch tạm
  --protect-collector     Exclude & ghim thêm SHA-256 cho tools/collector-247.js (tự bật nếu có WAVE3_SPOOL/binding.json)
  --report-file <path>    Ghi thêm bản sao orphan-report ra đường dẫn ngoài vùng cấm
  -h, --help              Hiển thị hướng dẫn này
EOF
}

die() {
  local code="$1"
  shift
  printf 'ERROR: %s\n' "$*" >&2
  exit "$code"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)
      MODE="dry-run"
      shift
      ;;
    --apply)
      MODE="apply"
      shift
      ;;
    --source)
      [ $# -ge 2 ] && [ -n "$2" ] || die 2 "ERR_ARGS: --source requires a directory path"
      SOURCE_ARG="$2"
      shift 2
      ;;
    --target)
      [ $# -ge 2 ] && [ -n "$2" ] || die 2 "ERR_ARGS: --target requires a directory path"
      TARGET_ARG="$2"
      shift 2
      ;;
    --repo-url)
      [ $# -ge 2 ] && [ -n "$2" ] || die 2 "ERR_ARGS: --repo-url requires a URL"
      REPO_URL="$2"
      shift 2
      ;;
    --protect-collector)
      PROTECT_COLLECTOR="1"
      shift
      ;;
    --report-file)
      [ $# -ge 2 ] && [ -n "$2" ] || die 2 "ERR_ARGS: --report-file requires a file path"
      REPORT_FILE="$2"
      shift 2
      ;;
    --delete|--delete-*|--del|--remove-source-files)
      die 4 "ERR_DELETE_FORBIDDEN: --delete family is strictly forbidden by NT1 invariant"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die 2 "ERR_ARGS: unknown argument '$1'"
      ;;
  esac
done

# 1. Kiểm tra binary bắt buộc (chỉ gọi rsync thuần, không fallback)
command -v rsync >/dev/null 2>&1 || die 127 "ERR_MISSING_RSYNC: required binary 'rsync' not found in PATH"
command -v git >/dev/null 2>&1 || die 127 "ERR_MISSING_GIT: required binary 'git' not found in PATH"

SHA_CMD=""
if command -v sha256sum >/dev/null 2>&1; then
  SHA_CMD="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA_CMD="shasum -a 256"
else
  die 127 "ERR_MISSING_SHA256: neither 'sha256sum' nor 'shasum' found in PATH"
fi

sha256_single_file() {
  # Trả đúng chuỗi 64 hex lowercase
  $SHA_CMD "$1" | awk '{print $1}'
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEFAULT_TARGET="$(cd "$SCRIPT_DIR/.." && pwd -P)"

if [ -z "$TARGET_ARG" ]; then
  TARGET_DIR="$DEFAULT_TARGET"
else
  [ -d "$TARGET_ARG" ] || die 2 "ERR_TARGET_MISSING: target directory does not exist: $TARGET_ARG"
  TARGET_DIR="$(cd "$TARGET_ARG" && pwd -P)"
fi

[ -n "$TARGET_DIR" ] && [ "$TARGET_DIR" != "/" ] || die 2 "ERR_BAD_TARGET: unsafe target directory '$TARGET_DIR'"

# Tự bật bảo vệ collector-247.js nếu trạm đang có Wave 3 binding hoạt động (wire-wave3.js:90)
if [ -n "${WAVE3_SPOOL:-}" ] && [ -f "${WAVE3_SPOOL}/binding.json" ]; then
  PROTECT_COLLECTOR="1"
fi

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/trade2026-sync-wave.XXXXXX")"
AUTO_CLONE_DIR=""
cleanup() {
  if [ -n "$AUTO_CLONE_DIR" ] && [ -d "$AUTO_CLONE_DIR" ]; then
    rm -rf "$AUTO_CLONE_DIR"
  fi
  if [ -n "$WORK_TMP" ] && [ -d "$WORK_TMP" ]; then
    rm -rf "$WORK_TMP"
  fi
}
trap cleanup EXIT

# 2. Chuẩn bị & xác minh clone sạch origin/main
if [ -z "$SOURCE_ARG" ]; then
  if [ -z "$REPO_URL" ]; then
    REPO_URL="$(git -C "$TARGET_DIR" remote get-url origin 2>/dev/null || true)"
  fi
  [ -n "$REPO_URL" ] || die 2 "ERR_NO_SOURCE: provide --source <clean-clone> or --repo-url <url>"
  AUTO_CLONE_DIR="$WORK_TMP/clean-origin-main"
  git clone --quiet --branch main --single-branch --depth 1 "$REPO_URL" "$AUTO_CLONE_DIR" \
    || die 2 "ERR_CLONE_FAILED: could not clone origin/main from $REPO_URL"
  SOURCE_DIR="$(cd "$AUTO_CLONE_DIR" && pwd -P)"
else
  [ -d "$SOURCE_ARG" ] || die 2 "ERR_SOURCE_MISSING: source directory does not exist: $SOURCE_ARG"
  SOURCE_DIR="$(cd "$SOURCE_ARG" && pwd -P)"
fi

[ "$SOURCE_DIR" != "$TARGET_DIR" ] || die 2 "ERR_SAME_DIR: --source and --target must be distinct directories"
case "$SOURCE_DIR/" in
  "$TARGET_DIR/"*) die 2 "ERR_OVERLAP_DIR: --source must not reside inside --target" ;;
esac
case "$TARGET_DIR/" in
  "$SOURCE_DIR/"*) die 2 "ERR_OVERLAP_DIR: --target must not reside inside --source" ;;
esac

git -C "$SOURCE_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
  || die 2 "ERR_SOURCE_NOT_GIT: source directory is not a git worktree: $SOURCE_DIR"

DIRTY_STATUS="$(git -C "$SOURCE_DIR" status --porcelain --untracked-files=all)"
if [ -n "$DIRTY_STATUS" ]; then
  printf '%s\n' "$DIRTY_STATUS" >&2
  die 2 "ERR_SOURCE_DIRTY: source clone is not clean (modified or untracked files present)"
fi

SOURCE_HEAD_SHA="$(git -C "$SOURCE_DIR" rev-parse HEAD)"
ORIGIN_MAIN_SHA="$(git -C "$SOURCE_DIR" rev-parse --verify refs/remotes/origin/main 2>/dev/null || true)"
if [ -z "$ORIGIN_MAIN_SHA" ]; then
  die 2 "ERR_SOURCE_NO_ORIGIN_MAIN: refs/remotes/origin/main not found in source clone"
fi
if [ "$SOURCE_HEAD_SHA" != "$ORIGIN_MAIN_SHA" ]; then
  die 2 "ERR_SOURCE_NOT_ORIGIN_MAIN: source HEAD ($SOURCE_HEAD_SHA) != origin/main ($ORIGIN_MAIN_SHA)"
fi

# 3. Định nghĩa duy nhất cho vùng cấm (Forbidden Zone) — khớp 1-1 với rsync --exclude
is_forbidden_rel() {
  local rel="$1"
  local base="${rel##*/}"
  case "$rel" in
    .git|.git/*) return 0 ;;
    data|data/*) return 0 ;;
    exception/data|exception/data/*) return 0 ;;
    log|log/*|logs|logs/*|exception/logs|exception/logs/*) return 0 ;;
    tools/forward-wave3.js|tools/test-forward-wave3.js|tools/wire-wave3.js|tools/test-wire-wave3.js) return 0 ;;
    *[Ww][Aa][Vv][Ee]3*) return 0 ;;
  esac
  case "$base" in
    .journal-247-store.json|.journal-247-store.json.*) return 0 ;;
    .env*) return 0 ;;
    *.log|*.jsonl) return 0 ;;
  esac
  if [ "$PROTECT_COLLECTOR" = "1" ] && [ "$rel" = "tools/collector-247.js" ]; then
    return 0
  fi
  return 1
}

# Kiểm tra --report-file không nằm đè vào vùng cấm của target
if [ -n "$REPORT_FILE" ]; then
  REPORT_DIR_RAW="$(dirname "$REPORT_FILE")"
  [ -d "$REPORT_DIR_RAW" ] || mkdir -p "$REPORT_DIR_RAW"
  REPORT_ABS="$(cd "$REPORT_DIR_RAW" && pwd -P)/$(basename "$REPORT_FILE")"
  case "$REPORT_ABS" in
    "$TARGET_DIR/"*)
      REL_REP="${REPORT_ABS#"$TARGET_DIR/"}"
      if is_forbidden_rel "$REL_REP"; then
        die 2 "ERR_REPORT_IN_FORBIDDEN_ZONE: --report-file cannot write inside forbidden zone ($REL_REP)"
      fi
      ;;
  esac
fi

# 4. Chụp SHA-256 toàn bộ file thuộc vùng cấm trong TARGET
snapshot_forbidden_zone() {
  local root_dir="$1"
  local out_manifest="$2"
  local tmp_nul="$WORK_TMP/forbidden_files.nul"
  local tmp_raw="$WORK_TMP/forbidden_raw.txt"
  : > "$tmp_nul"
  : > "$tmp_raw"

  while IFS= read -r -d '' entry; do
    local rel="${entry#./}"
    [ -n "$rel" ] && [ "$rel" != "." ] || continue
    if is_forbidden_rel "$rel"; then
      if [ -L "$root_dir/$rel" ]; then
        local link_target
        link_target="$(readlink "$root_dir/$rel" 2>/dev/null || printf 'BROKEN_LINK')"
        printf 'SYMLINK:%s  ./%s\n' "$link_target" "$rel" >> "$tmp_raw"
      elif [ -f "$root_dir/$rel" ]; then
        printf './%s\0' "$rel" >> "$tmp_nul"
      fi
    fi
  done < <(cd "$root_dir" && find . \( -type f -o -type l \) -print0)

  if [ -s "$tmp_nul" ]; then
    (cd "$root_dir" && xargs -0 $SHA_CMD < "$tmp_nul") | sed 's/ \*\.\//  .\//' >> "$tmp_raw"
  fi

  sort "$tmp_raw" > "$out_manifest"
}

list_syncable_files() {
  local root_dir="$1"
  local out_list="$2"
  local tmp_list="$WORK_TMP/syncable_raw.txt"
  : > "$tmp_list"

  while IFS= read -r -d '' entry; do
    local rel="${entry#./}"
    [ -n "$rel" ] && [ "$rel" != "." ] || continue
    if ! is_forbidden_rel "$rel"; then
      printf '%s\n' "$rel" >> "$tmp_list"
    fi
  done < <(cd "$root_dir" && find . \( -type f -o -type l \) -print0)

  sort -u "$tmp_list" > "$out_list"
}

PRE_MANIFEST="$WORK_TMP/forbidden.pre.sha256"
POST_MANIFEST="$WORK_TMP/forbidden.post.sha256"

snapshot_forbidden_zone "$TARGET_DIR" "$PRE_MANIFEST"
PRE_HASH="$(sha256_single_file "$PRE_MANIFEST")"
PRE_COUNT="$(wc -l < "$PRE_MANIFEST" | tr -d '[:space:]')"

# 5. Dựng lệnh rsync — TUYỆT ĐỐI KHÔNG --delete, so khớp nội dung bằng --checksum
#    (tránh cả 2 bẫy: cùng cỡ+mtime 1s như "2.17.6"->"2.17.8" bị bỏ sót, và mtime mới
#     của git clone gây báo giả hàng trăm file không đổi byte nào).
RSYNC_ARGS=(
  -rlp
  --checksum
  --itemize-changes
)
if [ "$MODE" = "dry-run" ]; then
  RSYNC_ARGS+=(--dry-run)
fi

RSYNC_EXCLUDES=(
  "--exclude=/.git"
  "--exclude=/.git/"
  "--exclude=/data"
  "--exclude=/data/"
  "--exclude=/exception/data"
  "--exclude=/exception/data/"
  "--exclude=/exception/logs"
  "--exclude=/exception/logs/"
  "--exclude=/logs"
  "--exclude=/logs/"
  "--exclude=/log"
  "--exclude=/log/"
  "--exclude=.journal-247-store.json"
  "--exclude=.journal-247-store.json.*"
  "--exclude=.env*"
  "--exclude=*.log"
  "--exclude=*.jsonl"
  "--exclude=/tools/forward-wave3.js"
  "--exclude=/tools/test-forward-wave3.js"
  "--exclude=/tools/wire-wave3.js"
  "--exclude=/tools/test-wire-wave3.js"
  "--exclude=*[Ww][Aa][Vv][Ee]3*"
)
if [ "$PROTECT_COLLECTOR" = "1" ]; then
  RSYNC_EXCLUDES+=("--exclude=/tools/collector-247.js")
fi

# Chốt chặn tự kiểm trước khi gọi rsync: cấm tuyệt đối họ cờ --del* / --remove*
for arg in "${RSYNC_ARGS[@]}" "${RSYNC_EXCLUDES[@]}"; do
  case "$arg" in
    --del|--delete|--delete-*|--remove-source-files)
      die 4 "ERR_DELETE_FORBIDDEN: illegal delete flag detected in rsync args: $arg"
      ;;
  esac
done

RSYNC_LOG="$WORK_TMP/rsync.out"
rsync "${RSYNC_ARGS[@]}" "${RSYNC_EXCLUDES[@]}" "${SOURCE_DIR}/" "${TARGET_DIR}/" > "$RSYNC_LOG"

# 6. Chụp SHA-256 vùng cấm SAU rsync — đổi 1 byte hoặc thêm/bớt 1 file cấm là DỪNG NGAY
snapshot_forbidden_zone "$TARGET_DIR" "$POST_MANIFEST"
POST_HASH="$(sha256_single_file "$POST_MANIFEST")"
POST_COUNT="$(wc -l < "$POST_MANIFEST" | tr -d '[:space:]')"

if [ "$PRE_HASH" != "$POST_HASH" ] || ! cmp -s "$PRE_MANIFEST" "$POST_MANIFEST"; then
  printf 'ERROR: ERR_FORBIDDEN_HASH_CHANGED: forbidden zone SHA-256 changed during sync!\n' >&2
  printf '  PRE_SHA256 : %s (%s files)\n' "$PRE_HASH" "$PRE_COUNT" >&2
  printf '  POST_SHA256: %s (%s files)\n' "$POST_HASH" "$POST_COUNT" >&2
  diff -u "$PRE_MANIFEST" "$POST_MANIFEST" >&2 || true
  exit 3
fi

# 7. Tính orphan-report (file chỉ có ở TARGET ngoài vùng cấm — giữ nguyên, KHÔNG xóa)
SRC_SYNCABLE="$WORK_TMP/src.syncable.txt"
TGT_SYNCABLE="$WORK_TMP/tgt.syncable.txt"
ORPHAN_LIST="$WORK_TMP/orphans.txt"

list_syncable_files "$SOURCE_DIR" "$SRC_SYNCABLE"
list_syncable_files "$TARGET_DIR" "$TGT_SYNCABLE"
comm -13 "$SRC_SYNCABLE" "$TGT_SYNCABLE" > "$ORPHAN_LIST"

ORPHAN_COUNT="$(wc -l < "$ORPHAN_LIST" | tr -d '[:space:]')"
RSYNC_CHANGES="$(grep -c '^[^.]' "$RSYNC_LOG" 2>/dev/null || true)"
if [ -z "$RSYNC_CHANGES" ]; then RSYNC_CHANGES="0"; fi

REPORT_OUT="$WORK_TMP/final_report.txt"
{
  printf '=== Trade.2026 sync-wave-local ===\n'
  printf 'MODE: %s\n' "$MODE"
  printf 'SOURCE_DIR: %s\n' "$SOURCE_DIR"
  printf 'SOURCE_ORIGIN_MAIN_SHA: %s\n' "$SOURCE_HEAD_SHA"
  printf 'TARGET_DIR: %s\n' "$TARGET_DIR"
  printf 'PROTECT_COLLECTOR: %s\n' "$PROTECT_COLLECTOR"
  printf 'RSYNC_DELETE_FLAG: disabled (strictly forbidden)\n'
  printf 'RSYNC_ITEMIZED_COUNT: %s\n' "$RSYNC_CHANGES"
  printf 'FORBIDDEN_FILES_COUNT: %s\n' "$POST_COUNT"
  printf 'FORBIDDEN_PRE_SHA256: %s\n' "$PRE_HASH"
  printf 'FORBIDDEN_POST_SHA256: %s\n' "$POST_HASH"
  printf 'FORBIDDEN_HASH_GUARD: PASS\n'
  printf -- '--- RSYNC_ITEMIZED_CHANGES ---\n'
  if [ -s "$RSYNC_LOG" ]; then
    cat "$RSYNC_LOG"
  else
    printf '(no syncable file changes)\n'
  fi
  printf -- '--- ORPHAN_REPORT (count=%s, action=KEEP_NO_DELETE) ---\n' "$ORPHAN_COUNT"
  if [ -s "$ORPHAN_LIST" ]; then
    while IFS= read -r orphan_rel; do
      [ -n "$orphan_rel" ] || continue
      printf 'ORPHAN: %s\n' "$orphan_rel"
    done < "$ORPHAN_LIST"
  else
    printf '(no orphan files)\n'
  fi
} > "$REPORT_OUT"

cat "$REPORT_OUT"

if [ -n "$REPORT_FILE" ]; then
  cp "$REPORT_OUT" "$REPORT_FILE"
fi

exit 0
