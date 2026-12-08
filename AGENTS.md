# AGENTS.md — Trade.2026

> Luật gốc (sửa qua PR). Xem thêm: `ARCHITECTURE.md`, `skills/trade-2026-project/`, `docs/TRAPS.md`. Cấm lộ domain web.

Actions: quét 15' (`station-247.yml` → Supabase + `data` 1h), Telegram 5' (`station-sender.yml`). Muse đẩy `data` 1h (`push-247.js`), lịch lên `main` 4×/ngày (Linode ≥7h). Vercel chỉ deploy `main` (`vercel.json`). Lệnh thật: margin $10, cross x15 (~$150); **1R = |entry − SL| × qty**.

## Điểm nối

- `app.js` `PRICE_HUB` — giá live web (3 WS `exchanges.js` + `datahub-bridge.js`).
- `index.html` — 30 `<script>` điều khiển `build-dist.js`; cache `/assets/*` 1h nên đổi `APP_VERSION` phải khớp `config.js`, `index.html` (`?v=`), `harness_v2.js`, `test-phase4.js`.
- `collector-247.js` — sandbox 9 file + `bot.js` + `liq-feed.js`; `botTram.sauTinHieu` sau `JOURNAL.ghiNhan`, trước `luuStore()`/`writeSignals`.
- `paperbot-store-lock.js` — khóa `O_EXCL` `data/.paperbot-store.lock` (stale 10') chung collector & `paperbot-watch-1m.js`; state Actions ở `station_heartbeat` (`tram="paper-bot"`).
- `config.js` — `WATCHLIST_CORE` (6: WS+Flow); `WATCHLIST_PHU` (9: ghim dropdown, không Flow/WS mặc định; trạm quét top-30 USDT).
- `journal.js` — `_hanGio = 0.25` (15', nến `1m`), dedup 6h.
- Telegram: **cấm `deleteWebhook`**; `SIGNAL_KEY` khớp byte-for-byte env Vercel (`station-sender.yml`); không tín hiệu mới qua WhatsApp.

## Bất biến — hỏi user trước

- Cấm đổi ngưỡng/điểm/verdict/journal nhánh chính (`exception/` sổ riêng; PR #29: `present-only-policy.js`).
- **Cấm tự xóa.** Trần: flow 50MB, journal 1MB (`_max 300`, payload 120), bridge 1000; đầy → dừng ghi, báo ≤1/ngày.
- `message_id` ≠ tới máy user; cấm thắng/thua qua WhatsApp (trừ kiểm chứng 04/12).
- Secret qua Secure Vault; cấm chat/hardcode/lưu secret hệ thống vào `localStorage` (chỉ key AI / PAT cầu nối user nhập).

## Bot Trade (paper, 08/12)

- Chỉ lệnh **ẢO** 24/7; `paperbot-watch-1m.js` canh thoát 1', đóng là đẩy `data/paper-bot.json`.
- Config: Supabase `paperbot_config` (`id=1`, `TRAM_SUPABASE` anon key, bỏ PAT, clamp `hopNhatConfig`, fallback `paperbot-config.json`).
- Phiếu: `giaDat` (kế hoạch), `giaLive` (khớp/live), `san+lev+mode`, `tp`, `sl`, cắt ròng +$5/−$2 (`0`=tắt).

## DoD

1. Bằng chứng trước khi sửa. Luồng: ML AI code → Muse kiểm → Antigravity soi + build.
2. Sửa `assets/js/*` → `node tools/build-dist.js` (`--check` sạch).
3. Muse push qua `gh_push.py` (`PYTHONPATH=/opt/hatch/workflow-skills/custom-connector-setup/bin`); ML AI giao patch/ZIP; cấm tự push/merge `main`.
4. Nghiệm thu GitHub API (HEAD + `sha256` dòng 1 `assets/dist/*.js`, không tin `raw.githubusercontent.com`); chờ Vercel 1–2', báo số + commit.
