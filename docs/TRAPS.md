# Bẫy đã biết — Trade.2026

- Binance: `api.binance.com` trả 451 từ máy agent/runner Mỹ — dùng `data-api.binance.vision` (`tools/telegram-sender.js` vẫn mặc định `api.binance.com` cho nến chart).
- PostgREST (`/rest/v1/*`): cấm gắn `&t=...` chống cache (lỗi 400 `PGRST100`; dùng `{ cache: "no-store" }`). Key `sb_publishable_...` / `sb_secret_...` không phải JWT → chỉ gửi header `apikey`, cấm `Authorization: Bearer` (lỗi 401 `PGRST301`).
- File `.jsonl` lớn: đọc dòng cuối bằng `tail -1` qua subprocess, không tự viết backward-read hay đọc chunk byte cuối.
- Cron `/bin/sh` (dash): `. .env` không tìm thư mục hiện tại — dùng `. ./.env` và bọc redirect quanh cả chuỗi lệnh.
- `git apply` từ chối hunk thiếu context đầu/cuối — giữ ≥1 dòng context mỗi đầu hoặc `git apply --unidiff-zero`.
- Build dùng `terser@5.51.4` (`tools/build-dist.js`), không SWC: `assets/dist/*.js` giữ nguyên UTF-8 (Windows gọi qua `npx.cmd` tránh `ENOENT`).
- `tools/harness_v2.js` làm bẩn `data/{flow-247,journal-247,paper-bot,flow-history-12h-delta}.json` và đọc `/home/hatch/hooks/...` (máy Muse) — luôn hoàn nguyên `data/` trước khi commit.
- Test theo giờ: neo đồng hồ cố định, không dùng `Date.now()` thật (fix H3a-7, commit `7a39d28`).
- Một hướng sửa thất bại 2 lần → revert về trạng thái tốt cuối cùng rồi tiếp cận lại, không vá chồng vá.
