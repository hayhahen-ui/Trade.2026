# Bẫy đã biết — Trade.2026

- Binance: `api.binance.com` 451 từ Mỹ → `data-api.binance.vision`. 451 không dừng relay Telegram: `fetchKlines()` trả `[]`, tin đi mất nến (`telegram-sender.js` mặc định `api.binance.com`; `station-sender.yml` thiếu `BINANCE_API_BASE`).
- PostgREST (`/rest/v1/*`): cấm `&t=...` (400 PGRST100; dùng `{ cache: "no-store" }`). Key `sb_publishable_.../sb_secret_...` không phải JWT → chỉ `apikey`, cấm `Authorization: Bearer` (401 PGRST301; lỗi tiềm ẩn `exception/notify.js` vẫn gửi Bearer → 401 nếu bật tradewatch với key sb_).
- Cần dòng vật lý cuối log `.jsonl` lớn: `tail -1` subprocess, tránh tự đọc ngược byte. Dòng cuối có thể cụt; consumer cần toàn bộ sự kiện hợp lệ phải đọc đủ. Kho flow dùng `docKhoFlow(path)` (`tools/flow-store.js`, `docKhoFlowJsonl` nội bộ), bỏ dòng hỏng; mỗi lượt ghi nối một dòng `last`.
- Cron chạy dash: `. .env` tìm theo `PATH`; dùng `. ./.env` sau khi `cd` đúng thư mục, hoặc đường dẫn tuyệt đối. Bọc redirect quanh cả chuỗi lệnh.
- `git apply`: giữ context ở hunk giữa file, kiểm bằng `git apply --check`. Hunk chạm đầu/cuối file có thể thiếu context ở mép tương ứng; `--unidiff-zero` chỉ cho patch cố ý tạo với 0 context.
- Build `terser@5.51.4` (`tools/build-dist.js`), cấm SWC (giữ UTF-8). Windows: `execFileSync("npx")` → ENOENT; `npx.cmd` thiếu `shell:true` (Node ≥20.12) → EINVAL; gọi `node .../npx-cli.js` hoặc `shell:true`.
- `tools/harness_v2.js` ghi `data/{flow-247,journal-247,paper-bot,flow-history-12h-delta}.json` và `data/.{journal-247-store,flow-247-store,universe-cache,kline-cache}.json`, đọc `/home/hatch/hooks/...`. Chạy trên bản sao tách khỏi store live, bỏ env ghi Supabase: `flow-collector.js` có thể upsert cả khi `DRY_RUN=1`, kể cả từ `station-247.yml`. Chỉ dọn file test sinh.
- Test giờ: cố định đồng hồ và chọn mốc theo nhánh cần kiểm. H3a (`7a39d28`) neo 10:00 VN để lượt cuối vẫn cache hit. Các test khác trong `test-phase4.js` còn dùng `Date.now()` thật.
- Một hướng sửa thất bại 2 lần: quay lại trạng thái tốt của riêng thay đổi đang thử, giữ các thay đổi khác rồi tiếp cận lại.
