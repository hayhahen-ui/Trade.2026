# AGENTS.md — Trade.2026

> Luật gốc (sửa qua PR). Xem thêm: `ARCHITECTURE.md`, `skills/trade-2026-project/`, `docs/TRAPS.md`. Cấm lộ domain web.

Actions quét 15' và ghi Supabase, Telegram 5' (`station-sender.yml`). `station-247.yml` xét đẩy khi HEAD `data` đã ≥1h; `push-247.js` xét ≥1h từ lần Muse đẩy thành công. Lịch main 4×/ngày (Muse 6h; Linode xét tuổi `generatedAt`, mặc định 7h, thiếu mốc vẫn thử). Vercel chỉ tự deploy từ main (`vercel.json`). Lệnh thật (ngoài code): margin $10, cross x15 (~$150); **1R = |entry − SL ban đầu| × qty**; `riskUsdt` có thể lệch sau cap notional.

## Điểm nối

- `app.js` `PRICE_HUB` — giá live (3 WS `exchanges.js` + `datahub-bridge.js` sau `app.js`).
- `index.html` — `build-dist.js` đọc 30 script, giữ nguyên HTML. Cache `/assets/*` 1h: khi tăng `APP_VERSION`, sửa `config.js`, 30 script `?v=`, title/sidebar, `harness_v2.js`, `test-phase4.js`; 2 CSS có version riêng.
- `collector-247.js` — VM 9 file + `bot.js` + `liq-feed.js`, thiếu `calendar.js`; top-30 USDT spot ∪ 7 dự phòng. Trạm gọi `phanTichCoin(…, { ghiJournal: false })` nên engine KHÔNG ghi journal; collector gọi hook `sauTinHieu` khi verdict LONG/SHORT (không phụ thuộc bản ghi) rồi mới `ghiNhan` + `luuStore()/writeSignals`. Actions chấm với feed chạy, 0 sự kiện, điểm flow 0.
- `paperbot-store-lock.js` — khóa `data/.paperbot-store.lock` (`wx`, stale >10') cho store cùng FS của collector/watcher. Collector nhả trước khi ghi payload; `bridge-browser.js` chưa khóa.
- Web mặc định `WATCHLIST_CORE` 6, `WATCHLIST_PHU` 9 cho dropdown; WS theo `SETTINGS.watchlist`, DataHub lấy tối đa 8, `flow-collector.js` có danh sách riêng. Journal chấm 15' từ nến entry 1m; ghi thật dedup 6h coin+hướng kể cả bản ghi giấy, ghi giấy tối đa 1/ngày VN.
- `supabase-writer.js` / `api/{proxy,ai-proxy}.js` — PostgREST trạm; proxy CORS/AI Vercel. `station-bridge.yml` → `bridge-supabase.js` → `signals`: tín hiệu từ browser có thể tới relay ngoài hook bot của collector.
- Telegram: `telegram-sender.js` gọi relay Flask của `bot-tele-2026`; `SIGNAL_KEY` phải khớp Vercel của relay. Cấm `deleteWebhook` và tín hiệu mới qua WhatsApp.

## Bất biến — hỏi user trước

- Cấm đổi ngưỡng/điểm/verdict/journal nhánh chính (`exception/` sổ riêng; `tools/present-only-policy.js`, PR #29).
- **Cấm tự xóa dọn kho.** Flow trạm 50 MiB, store journal 1 MiB, bridge 1000. Actions nạp tối đa 300 bản ghi: nếu đủ 300 hợp lệ thì journal từ chối bản ghi mới; payload chỉ xuất 120. Báo đầy ≤1/ngày là yêu cầu vận hành. Bot paper tự cắt history/logs/equityCurve.
- `message_id` ≠ tới máy user; cấm thắng/thua qua WhatsApp (trừ kiểm chứng 04/12).
- Secret hệ thống qua Secure Vault; cấm đưa vào chat, source hoặc `localStorage`. Key AI và PAT cầu nối do user nhập được lưu trong trình duyệt của họ.

## Bot Trade (paper, 08/12)

- Chỉ lệnh **ẢO**. Watcher 1' bỏ lượt khi khóa/0 vị thế; có vị thế thì ghi local trước, đẩy `data/paper-bot.json` khi đóng hoặc đổi trường trong `TRUONG_CFG`. Lỗi push: chưa có hạn chót đồng bộ web.
- `station-run.js` giữ heartbeat `paper-bot` riêng với Muse. Vị thế watcher đã đóng có thể xuất hiện lại từ state Actions. Lỗi đọc heartbeat còn có thể khiến Actions khởi tạo lại vốn/vị thế rồi ghi đè heartbeat cũ.
- `bridge.js` upsert `paperbot_config` id=1 qua `TRAM_SUPABASE` (bỏ PAT; SQL cấp SELECT/INSERT/UPDATE). Web đọc trạng thái từ `paper-bot.json` và lấy config ở đó khi đọc Supabase lỗi/trống. `paperbot-station.js` dùng chung cho collector/watcher: env Supabase → `paperbot-config.json` nhánh data → config đã lưu, lần đầu dùng mặc định trạm; `hopNhatConfig` kẹp giá trị mới. Nhãn nguồn có thể báo file dù cả hai nguồn lỗi.
- Phiếu: `giaDat` kế hoạch, `entry` khớp, `san+lev+mode, tp, sl`. Lệnh mở: `giaLive` dùng giá trong shim, thiếu giá lấy `entry`; lịch sử: `giaLive=entry`, giá đóng là `giaThoat`. Cắt ròng +$5/−$2 mặc định trạm (tab 0/0, 0=tắt); phiếu giữ ngưỡng lúc mở, tick dùng config hiện tại.

## DoD

1. Bằng chứng trước khi sửa. Luồng: ML AI code → Muse kiểm → Antigravity soi + build.
2. Sửa script web → `node tools/build-dist.js`; `--check` chỉ đối chiếu dấu SHA nguồn cho script trong index. `assets/js/liq-feed.js` nạp trực tiếp trên trạm.
3. Muse dùng `gh_push.py` (`PYTHONPATH=/opt/hatch/workflow-skills/custom-connector-setup/bin`); watcher nhận `GH_PUSH`, `push-247.js` dùng đường dẫn cố định dưới `~/workspace/skills/github-push/bin/`. ML AI giao patch/ZIP; cấm tự push/merge `main`.
4. Nghiệm thu GitHub API: lấy SHA của main, đọc src/dist tại cùng SHA, đối chiếu SHA nguồn ở dòng 1 và nội dung dist với bản build. Kiểm trạng thái deploy của SHA trước khi báo số + commit; không dùng raw để nghiệm thu.
