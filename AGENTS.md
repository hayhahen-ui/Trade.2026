# AGENTS.md — Trade.2026

> Nguồn sự thật của repo; sửa qua PR, **cấm tự merge `main` khi chưa anh duyệt**.
> Phân cấp khi lệch: code `main`/`data` live > file này > `docs/TRAPS.md`/`ARCHITECTURE.md` > trí nhớ Muse.
> **Cấm lộ domain web chưa công khai** và secret ra ngoài (chat nhóm, newsletter, agent sandbox).

## Hệ thống và trạm

- Web tín hiệu crypto + trạm 24/7 sinh tín hiệu/journal/flow, relay Telegram/WhatsApp.
- Bốn workflow trạm `station-247.yml`, `station-sender.yml`, `station-snapshot.yml`, `station-bridge.yml`
  đều đang `disabled_manually` (tắt tay qua UI, code vẫn còn schedule) — **không tự bật lại**.
  Chỉ `station-skill-5m.yml` chạy lịch; `update-calendar.yml` chạy dispatch. Trạm live là Linode systemd +
  cron mirror máy Muse; unit systemd/crontab nằm ngoài repo. `ARCHITECTURE.md` mô tả cũ cần cập nhật riêng.
- Vercel chỉ deploy `main`; nhánh `data` không deploy, dữ liệu đọc qua raw/API.
- Lệnh thật của anh (ngoài code): Binance Futures margin $10 cross x15 (~$150);
  **1R = |entry − SL ban đầu| × qty**, không lấy $10 làm 1R.
- Split-brain đã biết: journal Linode/mirror có thể lệch; chưa chốt single-writer, không tự hợp nhất.

## Dữ liệu

- Journal store `.journal-247-store.json` ưu tiên, `data/journal-247.json` fallback.
  Journal trên `main` là bản xuất rút gọn; bản đầy đủ ở nhánh `data`/store — audit đọc ở đó, entry dùng `giaVao`.
- Nhánh `data` chỉ dữ liệu máy sinh: **cấm merge hai chiều `data` ↔ `main`**, ngoại lệ duy nhất
  `economic_calendar`; không sửa tay dữ liệu trên `data`.
- **Cấm tự xóa/dọn kho.** Kho đầy: dừng ghi + báo anh ≤1 lần/ngày. Archive chỉ gỡ local sau khi bản sao verify khớp.

## Điểm nối code

- `index.html` nạp `assets/dist/*.js?v=<APP_VERSION>`. Sửa `assets/js/*.js` xong **phải**
  `node tools/build-dist.js` trước push, tăng version đồng bộ config/`?v=`/title/test.
  **Cấm sửa tay `assets/dist/*`**; build dùng terser, không SWC — kiểm deploy bằng hash dòng 1 của dist.
- `tools/collector-247.js` chấm top-30 coin/15'; engine không tự ghi journal, collector gọi hook rồi mới ghi store.
  `tools/paperbot-store-lock.js` khóa store chung; thấy khóa thì bỏ lượt, không ghi đè.
- Telegram watcher poll journal; **tuyệt đối cấm `deleteWebhook`**. WhatsApp wamid chỉ chứng minh Meta nhận,
  không chứng minh tin tới máy anh; không gửi thắng/thua qua WhatsApp (trừ kiểm chứng anh chốt riêng).

## Bất biến — hỏi anh trước

- Không tự đổi ngưỡng/điểm/verdict/journal nhánh chính; nhánh ngoại lệ `exception/` sổ riêng,
  không sửa điểm/verdict/journal chính. Không tự đổi luật bot paper, cổng risk, horizon NN, watchlist/flow.
- Quyết định anh chốt có chủ ý đứng nguyên tới khi anh mở lại; đề xuất đảo ngược nêu rõ xung đột.
- Secret qua Secure Vault; cấm key/token/mật khẩu trong chat/source/log/báo cáo; không lưu token `localStorage`
  (ngoại lệ khóa cầu nối trình duyệt máy tin cậy đã merge). Phân biệt: Supabase publishable/anon key là khóa
  công khai theo thiết kế, không phải secret — nhưng service-role/secret key thì cấm lộ tuyệt đối.

## Bot paper (chỉ lệnh ảo)

- Đánh theo tín hiệu trạm, cùng nguồn Telegram, 24/24. Ngưỡng anh chốt: **chốt lời +$5 / cắt lỗ −$2**,
  cắt theo P&L giá **gross trước phí** (phí tính sau khi đóng).
- Snapshot tham chiếu 18/12/2026 (đọc live `data/paper-bot.json` nhánh `data` khi cần số hiện tại):
  11 lệnh đóng 0W/11L, −$471,67 — ngưỡng $5/$2 không tương thích cỡ lệnh risk 3%, phí khứ hồi vượt chốt lời.
  **Chờ anh chốt** thiết kế lại ngưỡng hoặc dừng bot; không tự đổi $5/$2, không báo lặp từng lệnh lỗ.

## Đo edge Wave 0/1/2 — chưa kết luận edge

- Script đo: `tools/audit-journal-wave0.js`, `tools/horizon-wave1.js`, `tools/robustness-wave2.js`
  (không trùng `tools/news-run-wave2.js` của News Fusion). Chỉ đọc, Node 0-dependency, cache masterdata.
- Wave 0: expectancy −0,3R, gross TB −0,092R/net −0,301R. Wave 1: mark gross âm mọi horizon 15–240m;
  bucket 85–100 net 240m +0,099R. Wave 2: ô ≥85/240m/SHORT n=34 net +0,479R nhưng
  **exploratory/post-hoc**, CI chứa 0. (Số đo 17/12/2026.)
- Wave 3 là **kế hoạch chờ anh duyệt**: forward paper 8–12 tuần/~100 vòng; chỉ xét live khi net dương
  cả khi chi phí ×1,5.

## Relay và Definition of Done

1. Muse soạn brief từ code/log thật → ML AI soi spec (chỉ giao diff, không tự push)
   → GPT/Codex workspace Astra code trả diff → Muse kiểm chứng clone sạch (`git apply --check`, test thật,
   không tin số agent tự báo) → Antigravity soi cuối khi anh chốt (web là remote desktop: đúng tài khoản + project repo).
2. Muse push nhánh kèm link merge; anh merge web UI hoặc Muse merge khi anh nói rõ. Không xóa nhánh nếu chưa bảo.
3. DoD: (1) bằng chứng thật trước sửa; (2) sửa đúng plan + chạy test liên quan, "chưa chạy" nói chưa chạy;
   (3) `git status` sạch, push kèm commit, báo số + commit; (4) nghiệm thu GitHub API SHA tại đúng commit,
   không tin dashboard/raw; (5) sau merge kiểm Vercel READY + web online (version, chart/SMC live, hash dist)
   rồi mới báo xong.
4. Diff nhận về: count gồm context, mỗi hunk ≥1 dòng context mỗi đầu, en dash U+2013 cho khóa bucket.
5. Vận hành: push `gh_push.py` kèm PYTHONPATH connector; Binance public `data-api.binance.vision`;
   watermark chỉ tiến trên nến đã đóng; cron trạm dash dùng `./.env`; tail `.jsonl` bằng `tail -1`;
   việc tần suất cao dùng hook/script deterministic, không lịch agent.
6. Chờ anh chốt (không tự xử lý, không nhắc lại khi chưa có fact mới): ID lộ cần xoay, branch protection,
   PAT Settings, auth ai-proxy, CSP enforcing, watchlist hiển thị, NN horizon, split-brain, cổng risk 14/28bps.
