-- ============================================================
-- Trade.2026 — P1: cột flow_coverage (10/12/2026)
-- Coverage kho flow TẠI LÚC tín hiệu sinh, do tools/collector-247.js ghi.
--
-- THỨ TỰ TRIỂN KHAI (bắt buộc): chạy file này TRƯỚC khi merge code P1.
--   Chưa có cột thì upsert của tools/supabase-writer.js (mỗi vòng 15') lỗi
--   "column flow_coverage of relation signals does not exist" → cả vòng quét fail.
--
-- Chạy (idempotent, ADD COLUMN IF NOT EXISTS, không rewrite bảng):
--   psql "$SUPABASE_DB_URL" -f tools/sql/add-flow-coverage-column.sql
-- hoặc dán vào Supabase SQL Editor.
-- ============================================================

ALTER TABLE signals ADD COLUMN IF NOT EXISTS flow_coverage jsonb;

COMMENT ON COLUMN signals.flow_coverage IS
  'P1 10/12/2026: {at, windowMin:30, coinTracked, nWhales, whaleBuyUsd, whaleSellUsd, nLiqs, liqLongUsd, liqShortUsd, feedDead, stale, funding:"not_collected"} ghi tại lúc tín hiệu sinh. NULL với tín hiệu cũ (eval dùng đường file-based + nhãn legacy_imputed).';
