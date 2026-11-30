# News Fusion Agent — Wave 2 (synthesis + fusion, SHADOW)

Wave 2 thêm ngữ cảnh tin tức cho nhánh ngoại lệ, **nhưng vẫn chỉ ghi log**:
không bắn tín hiệu, không nối Telegram/WhatsApp/Tradewatch, không import
`exception/notify.js`, không sửa `exception/gate.js`.

## Chạy

```bash
# 1) Luyện offline trên fixture — không mạng, không key
node tools/news-run-wave2.js --dry-run

# 2) Replay trên log thật đã rsync từ trạm (vẫn shadow)
node tools/news-run-wave2.js --replay --since 2026-11-20 --data-dir /duong/dan/log

# 3) Một vòng thật (cần key + agent id): gọi Agents API + kéo nến OKX 1H
export MISTRAL_API_KEY=...
export MISTRAL_NEWS_AGENT_ID=...        # tạo bằng: node tools/create-news-agent.js
node tools/news-run-wave2.js --live
```

Cron **vẫn tắt**. Wave 1 (`tools/news-run.js`, cron 1 phút trên trạm) giữ nguyên, không bị đụng.

Tạo agent (không ghi `.env`, chỉ in ra để dán vào `/etc/trade-news.env` quyền 600):

```bash
node tools/create-news-agent.js --dry-run   # xem payload
node tools/create-news-agent.js             # tạo thật, in MISTRAL_NEWS_AGENT_ID=...
```

Exit code: `0` xong sạch, `1` xong nhưng có cụm lỗi/cần chạy lại, `2` lỗi chí mạng.

## Luồng

1. `tools/news-synthesis.js` — đọc `data/news-triage.jsonl`, giữ dòng importance A/B và
   category ≠ `noise`, gom thành **cụm theo vụ** trong cửa sổ **30 phút**
   (cùng category + tiêu đề Jaccard ≥ 0.35, token đã gộp số nhiều/đuôi từ),
   join `data/news-feed.jsonl` theo `id`/`url` để lấy `summary` (triage không mang summary).
2. Mỗi cụm gọi agent **mistral-large-latest + web_search** (Mistral Agents API,
   `POST /v1/conversations` với `agent_id`), `temperature 0`, trả JSON
   `{direction, magnitude, confidence, horizon, summary_vi}` → `data/news-assessment.jsonl`.
   Trần **5 cụm/vòng**; cụm đã chấm `parse:"ok"` được bỏ qua ở vòng sau.
3. `tools/news-fusion.js` — hai việc:
   - **heads-up sớm**: tin importance **A** + drift kỹ thuật 2h **cùng chiều** với ngưỡng
     **1.5%** → ghi `data/exception-news.jsonl`, `kind:"heads-up-news"`,
     `shadow:true, sent:false, channels:[]`.
   - **explain**: đọc cảnh báo thật trong `exception/logs/heads-up.jsonl`, gắn nhận định
     tin gần nhất (±60 phút, cùng chiều) → `kind:"explain"`.
   - Dedupe + cooldown 45 phút theo `(clusterId, coin, chiều)` → `data/news2-state.json`.

Drift 2h = `(close nến 1H cuối / close cách 2 nến − 1)`, tính trên nến **đã đóng**
(OKX `bar=1H&limit=10`). Replay/offline đọc `data/drift-2h.json` dạng
`{"coins":{"BTC":-1.62},"at":<epoch ms>}`.

## Định dạng log

`data/news-assessment.jsonl` (1 dòng/cụm):

```
{ts, clusterId, category, importance, direction, magnitude, confidence, horizon,
 sources:[{source,title,url}], summary_vi, dryRun, model, parse, needsRetry,
 agentId, cluster:{items,firstTs,lastTs,titles}}
```

`data/news-assessment-meta.jsonl` (1 dòng/lần gọi): `{kind, ts, clusterId, items, model,
latencyMs, usage:{prompt,completion}, estCostUsd, status, error?}`.
`estCostUsd` là **ước tính** theo `NEWS2_PRICE_IN_USD_PER_MTOK` (mặc định 2.0) và
`NEWS2_PRICE_OUT_USD_PER_MTOK` (mặc định 6.0) — không phải hoá đơn.

`data/exception-news.jsonl`: `kind:"heads-up-news"` hoặc `kind:"explain"`, cả hai
`shadow:true, sent:false, channels:[]`.

## Env

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `MISTRAL_API_KEY` | — | thiếu key → dry-run bằng rule, `dryRun:true`, `model:"dry-run"` |
| `MISTRAL_NEWS_AGENT_ID` | — | id agent (bắt buộc cho vòng thật) |
| `NEWS_FUSION_DRIFT_2H_PCT` | 1.5 | ngưỡng drift 2h (%) |
| `NEWS_FUSION_DRIFT_WINDOW_MIN` | 120 | cửa sổ drift (ghi vào record) |
| `NEWS_FUSION_NEWS_WINDOW_MIN` | 60 | tuổi tin tối đa để kích heads-up |
| `NEWS_FUSION_COOLDOWN_MIN` | 45 | cooldown mỗi `(cụm, coin, chiều)` |
| `NEWS2_PRICE_IN_USD_PER_MTOK` / `..._OUT_...` | 2.0 / 6.0 | giá để ước tính chi phí |
| `NEWS2_HEADSUP_LOG` | `exception/logs/heads-up.jsonl` | nguồn cảnh báo cho explain |

Tất cả đọc từ `process.env`. Không có key trong code, không ghi `.env`.

## Test

```bash
node tools/test-news-wave2.js    # 54 pass, 0 fail, exit 0
node tools/test-news.js          # Wave 1 regression, 89 pass, 0 fail
```

Test offline 100% (fixture `tools/testdata/news2/`): gom cụm/gộp/tách/biên cửa sổ,
loại decoy noise, join summary, prompt, parse (JSON trần / fenced / hỏng → needsRetry /
clamp), dry-run rule, skip cụm đã chấm, drift 1.49 vs 1.51, ngược chiều, importance B/C,
cooldown, explain gần/xa/khác chiều, bất biến shadow, ranh giới ghi file, runner.

## Chưa kiểm chứng / còn mở

- **Chưa gọi Mistral Agents API thật**: máy này không có `MISTRAL_API_KEY` /
  `MISTRAL_NEWS_AGENT_ID`. Request/parse viết theo tài liệu Agents API và bộ parse
  chịu được nhiều dạng `outputs`; lần chạy `--live` đầu tiên cần soi
  `data/news-assessment-meta.jsonl` (nếu `status:"parse-fallback"` thì chỉnh prompt/parse).
- Ngưỡng drift lấy theo brief (1.5% / 2h). Tài liệu calibration
  `exception/logs/drift-calibration-2026-11-30.md` **không có trong repo**, nên ngưỡng
  để dạng env để chỉnh sau khi có log shadow.
- Chưa gắn cron, chưa nối kênh, chưa feed vào scorer/verdict.
