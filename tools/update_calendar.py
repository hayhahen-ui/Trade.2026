#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Trade.2026 — Cập nhật lịch kinh tế Trading Economics (không cần Chrome)
Xuất data/economic_calendar_data.json ĐÚNG SCHEMA của economic_agent.py
(tương thích 100% — app đọc được cả file do economic_agent.py tạo ra).

Cách dùng:
    python3 tools/update_calendar.py            # ghi vào data/economic_calendar_data.json
    python3 tools/update_calendar.py --out x.json

v2.0: retry exponential backoff (3 lần) · ghi file ATOMIC (temp + os.replace)
      · fetch lỗi thì GIỮ NGUYÊN file cũ và exit 1 (không ghi đè bằng dữ liệu rỗng).

v3.0 (23/11/2026): TE đổi trang lịch sang render bằng JavaScript từ 12/11/2026 —
      HTML tĩnh không còn dòng sự kiện nào (parse ra 0 dòng, workflow lỗi 25/25).
      API guest cũng đã bị TE khai tử (HTTP 410). Nay fetch bằng Chrome headless
      qua Playwright: mở trang thật, chờ `tr[data-id]` render rồi lấy HTML đã
      render; logic parse/sheets/schema giữ nguyên 100%. urllib giữ lại làm
      fallback khi không có Playwright/Chrome. Chạy local trong VM này cần
      proxy nội bộ: HTTP_PROXY/HTTPS_PROXY trỏ tới forward proxy (Chrome tự
      đọc biến môi trường); trên GitHub Actions chạy trực tiếp, không cần proxy.

v3.1 (30/11/2026): Vercel production đóng băng — file lịch vẫn được push lên
      main đều đặn (cron 6h) nhưng Vercel không tạo deployment mới cho main
      từ 28/11 13:22 (commit 2e8f3ea); nhánh data vẫn deploy Preview mỗi 15'.
      Web vì vậy phục vụ bản lịch cũ 28/11. Commit này chỉ thêm ghi chú để
      kiểm tra trigger deploy của main (không đổi logic).
      15:00 30/11: đã ngắt + nối lại GitHub trên Vercel (deploy hook cũ bị xóa
      theo); commit này kiểm tra trigger sau khi nối lại.

v4.0 (08/12/2026): TE redesign trang lịch (Tailwind) — cron 13:15 và 19:15
      FAIL liên tiếp: trang vẫn trả HTTP 200 nhưng `tr[data-id]` biến mất
      (0 dòng), HTML tĩnh 58KB không chứa dòng sự kiện nào, socket.io probe
      403. Trang mới render dòng dạng `tr.calendar-row[data-event-id]` và
      lấy dữ liệu từ backend JSON riêng của trang:
          GET backend.tradingeconomics.com/calendar
              ?importance=1&group=g20&range=recent&timezone=420
      Endpoint này chặn request trực tiếp (curl → CloudFront 403, Playwright
      ctx.request → 403) và chỉ trả 200 khi gọi từ trong phiên trang
      (fetch với credentials:'include' — cookie aws-waf-token do trang cấp).
      Vì vậy script vẫn mở trang bằng Chrome, rồi fetch JSON backend từ
      trong page context; parse JSON thay vì parse HTML. Schema đầu ra giữ
      nguyên 100% (build_sheets/ghi_atomic không đổi). Ánh xạ trường:
      date(UTC ISO) → Date/Time UTC · iso2 → CountryCode · country → Country
      · event → Event · actual → Actual · previous (+ " ®" khi revised khác
      previous) → Previous · forecast → Consensus · teForecast → Forecast
      · importance 1/2/3 → Impact ★/★★/★★★ · event.lower() → EventKey
      · url → DetailURL. Kiểm chứng 08/12: 579 sự kiện, 11 ngày
      (2026-12-07 → 2026-12-18), ★ 388 / ★★ 148 / ★★★ 43; FOMC/Fed
      09/12 19:00 UTC (= 10/12 02:00 VN) có mặt, importance 3.

Lưu ý: trang TE ẩn danh trả giờ UTC → file ghi timezone "UTC";
app tự quy đổi sang giờ Việt Nam (UTC+7) khi hiển thị/phân tích.
"""
from __future__ import annotations

import argparse
import json
from html import unescape
import os
import re
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
SOURCE_URL = "https://tradingeconomics.com/calendar"
# Endpoint JSON riêng của trang lịch (trang tự gọi khi load; xem v4.0 ở trên).
# timezone=420 là UTC+7 (phút) — khớp múi giờ trình duyệt của user VN.
BACKEND_URL = ("https://backend.tradingeconomics.com/calendar"
               "?importance=1&group=g20&range=recent&timezone=420")
OUT_JSON = BASE_DIR / "data" / "economic_calendar_data.json"
STAR = "★"
VN_TZ = timezone(timedelta(hours=7))

SHEETS = [
    "Recent", "Today", "Tomorrow", "This Week", "Next Week",
    "This Month", "Next Month", "Yesterday", "Previous Week", "Previous Month",
]

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")


def _proxy_config() -> dict | None:
    """Proxy cho Chrome, đọc từ biến môi trường (HTTPS_PROXY/https_proxy...).
    Không có proxy thì trả None → Chrome đi thẳng (trường hợp GitHub Actions).
    Truyền tường minh qua launch() thay vì trông chờ Chrome tự đọc env,
    để hành vi nhất quán mọi môi trường."""
    raw = (os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
           or os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy"))
    if not raw:
        return None
    from urllib.parse import urlparse  # noqa: PLC0415
    u = urlparse(raw)
    cfg: dict = {"server": f"{u.scheme or 'http'}://{u.hostname}:{u.port or 8080}"}
    if u.username:
        cfg["username"] = u.username
    if u.password:
        cfg["password"] = u.password
    return cfg


def fetch_events_chrome(url: str = SOURCE_URL, tries: int = 2) -> list[dict]:
    """Mở trang lịch bằng Chrome headless (Playwright) để lấy cookie phiên
    (aws-waf-token), rồi fetch JSON backend từ trong page context
    (credentials:'include'). Trả danh sách event thô của backend.
    Ném RuntimeError khi: không có Playwright, Chrome lỗi, backend không
    trả 200 / payload sai / quá ít sự kiện (caller giữ file cũ, exit 1)."""
    from playwright.sync_api import sync_playwright  # noqa: PLC0415 — import lười: chỉ cần khi chạy Chrome

    last_err: Exception | None = None
    for attempt in range(tries):
        try:
            with sync_playwright() as p:
                launch_args = ["--no-sandbox", "--disable-dev-shm-usage",
                               # Giảm dấu vết tự động hoá: TE chặn headless shell và có
                               # thể chặn cả Chrome bị gắn cờ webdriver.
                               "--disable-blink-features=AutomationControlled"]
                if os.environ.get("TE_IGNORE_CERT_ERRORS") == "1":
                    # Chỉ dùng khi chạy sau proxy MITM tự ký (vd VM dev): proxy thay
                    # chứng chỉ bằng CA riêng nên Chrome không tin. Trên Actions để
                    # mặc định tắt để giữ xác thực TLS đầy đủ.
                    launch_args.append("--ignore-certificate-errors")
                # channel="chromium": dùng bản Chrome đầy đủ thay vì headless shell.
                # TE trả 403 "Access denied" cho headless shell (kiểm chứng 23/11).
                browser = p.chromium.launch(headless=True, channel="chromium",
                                            args=launch_args, proxy=_proxy_config())
                try:
                    page = browser.new_page(user_agent=UA, viewport={"width": 1280, "height": 900})
                    events = None
                    # Cách 1: chặn response XHR backend của chính trang (1 request
                    # duy nhất, không cần fetch thêm). expect_response phải bọc
                    # quanh goto để không trượt request khi trang load nhanh.
                    try:
                        with page.expect_response(
                            lambda r: ("backend.tradingeconomics.com/calendar" in r.url
                                       and r.status == 200),
                            timeout=90000,
                        ) as resp_info:
                            page.goto(url, wait_until="domcontentloaded", timeout=90000)
                        payload = json.loads(resp_info.value.text())
                        if payload.get("status") == "success" and isinstance(payload.get("data"), list):
                            events = payload["data"]
                    except Exception as e1:  # noqa: BLE001 — rớt sang cách 2
                        last_err = e1
                    # Cách 2: fetch lại từ trong page sau khi trang ổn định
                    # (cookie WAF đã cấp). Fetch ngay sau domcontentloaded
                    # thất bại vì phiên chưa sẵn sàng ("Failed to fetch").
                    if events is None:
                        page.wait_for_timeout(8000)
                        res = page.evaluate(
                            """async (apiUrl) => {
                                try {
                                    const r = await fetch(apiUrl, {credentials: 'include'});
                                    const t = await r.text();
                                    if (r.status !== 200)
                                        return {ok: false, status: r.status, head: t.slice(0, 200)};
                                    let j;
                                    try { j = JSON.parse(t); }
                                    catch (e) { return {ok: false, status: r.status, head: 'JSON parse: ' + e.message}; }
                                    if (j.status !== 'success' || !Array.isArray(j.data))
                                        return {ok: false, status: r.status, head: 'bad payload: ' + t.slice(0, 200)};
                                    return {ok: true, status: 200, data: j.data};
                                } catch (e) {
                                    return {ok: false, status: 0, head: 'fetch error: ' + e.message};
                                }
                            }""",
                            BACKEND_URL,
                        )
                        if not res.get("ok"):
                            raise RuntimeError(
                                f"backend JSON lỗi (HTTP {res.get('status')}: {res.get('head')})")
                        events = res["data"]
                    if len(events) < 20:
                        raise RuntimeError(f"backend chỉ trả {len(events)} sự kiện")
                    return events
                finally:
                    browser.close()
        except Exception as e:  # noqa: BLE001 — mọi lỗi đều thử lại 1 lần rồi mới fail
            last_err = e
            if attempt < tries - 1:
                time.sleep(5)
    raise RuntimeError(f"Không lấy được JSON backend sau {tries} lần thử: {last_err}")


def clean(s: str) -> str:
    return unescape(re.sub(r"\s+", " ", s or "").strip())


def parse_events(events: list[dict]) -> list[dict]:
    """Ánh xạ event JSON của backend TE sang schema dòng cũ (xem v4.0)."""
    rows: list[dict] = []
    for e in events:
        try:
            importance = int(e.get("importance") or 0)
        except (TypeError, ValueError):
            importance = 0
        if importance < 1:
            continue
        dt_raw = str(e.get("date") or e.get("utc") or "")
        try:
            dt = datetime.fromisoformat(dt_raw.replace("Z", "+00:00"))
        except ValueError:
            continue
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        dt = dt.astimezone(timezone.utc)
        event = clean(str(e.get("event") or ""))
        if not event:
            continue
        prev = clean(str(e.get("previous") or ""))
        revised = clean(str(e.get("revised") or ""))
        if prev and revised and revised != prev:
            prev = prev + " ®"
        url = str(e.get("url") or "")
        rows.append({
            "Sheet": "Recent",
            "Date": dt.strftime("%Y-%m-%d"),
            "Time": dt.strftime("%I:%M %p"),
            "Country": clean(str(e.get("country") or "")),
            "CountryCode": clean(str(e.get("iso2") or "")).upper(),
            "Event": event,
            "Actual": clean(str(e.get("actual") or "")),
            "Previous": prev,
            "Consensus": clean(str(e.get("forecast") or "")),
            "Forecast": clean(str(e.get("teForecast") or "")),
            "Impact": STAR * min(importance, 3),
            "EventKey": event.lower(),
            "DetailURL": ("https://tradingeconomics.com" + url) if url.startswith("/") else url,
            "Timezone": "UTC",
        })
    return rows


def row_dt(row: dict) -> datetime | None:
    if not row["Date"]:
        return None
    try:
        t = datetime.strptime(row["Time"], "%I:%M %p").time() if row["Time"] else datetime.min.time()
    except ValueError:
        t = datetime.min.time()
    d = datetime.strptime(row["Date"], "%Y-%m-%d")
    return datetime.combine(d.date(), t, tzinfo=timezone.utc)


def build_sheets(rows: list[dict]) -> dict[str, list[dict]]:
    now_vn = datetime.now(VN_TZ)
    today = now_vn.date()
    tuan_dau = today - timedelta(days=today.weekday())  # thứ 2 tuần này
    sheets: dict[str, list[dict]] = {name: [] for name in SHEETS}
    for row in rows:
        dt = row_dt(row)
        if dt is None:
            continue
        d = dt.astimezone(VN_TZ).date()
        sheets["Recent"].append(row)
        if d == today: sheets["Today"].append(dict(row, Sheet="Today"))
        if d == today + timedelta(days=1): sheets["Tomorrow"].append(dict(row, Sheet="Tomorrow"))
        if d == today - timedelta(days=1): sheets["Yesterday"].append(dict(row, Sheet="Yesterday"))
        if tuan_dau <= d < tuan_dau + timedelta(days=7): sheets["This Week"].append(dict(row, Sheet="This Week"))
        if tuan_dau + timedelta(days=7) <= d < tuan_dau + timedelta(days=14): sheets["Next Week"].append(dict(row, Sheet="Next Week"))
        if tuan_dau - timedelta(days=7) <= d < tuan_dau: sheets["Previous Week"].append(dict(row, Sheet="Previous Week"))
        if d.month == today.month and d.year == today.year: sheets["This Month"].append(dict(row, Sheet="This Month"))
        # FIX v2.0: điền Next/Previous Month (trước đây sheet tồn tại nhưng luôn rỗng)
        thang_truoc = (today.replace(day=1) - timedelta(days=1))
        thang_sau = (today.replace(day=28) + timedelta(days=4)).replace(day=1)
        if d.year == thang_sau.year and d.month == thang_sau.month: sheets["Next Month"].append(dict(row, Sheet="Next Month"))
        if d.year == thang_truoc.year and d.month == thang_truoc.month: sheets["Previous Month"].append(dict(row, Sheet="Previous Month"))
    return sheets


def ghi_atomic(out: Path, text: str) -> None:
    """Ghi file nguyên tử: viết temp rồi os.replace (không bao giờ để file nửa vời)."""
    out.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(out.parent), prefix=out.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, out)
    except BaseException:
        try: os.unlink(tmp)
        except OSError: pass
        raise


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(OUT_JSON))
    ap.add_argument("--no-chrome", action="store_true",
                    help="Không còn hỗ trợ: backend TE chỉ trả dữ liệu trong phiên trình duyệt (request trực tiếp → 403)")
    args = ap.parse_args()
    if args.no_chrome:
        print("LỖI: --no-chrome không còn hỗ trợ — backend TE chặn request trực tiếp, cần Chrome để lấy cookie phiên.", file=sys.stderr)
        return 1
    try:
        events = fetch_events_chrome()
    except RuntimeError as e:
        print(f"LỖI: {e} — giữ nguyên file cũ, không ghi đè.", file=sys.stderr)
        return 1
    rows = parse_events(events)
    if len(rows) < 20:
        print(f"CẢNH BÁO: chỉ parse được {len(rows)} dòng — TE có thể đã đổi API.", file=sys.stderr)
        if not rows:
            return 1
    payload = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source": SOURCE_URL,
        "timezone": "UTC",
        "impact": "1, 2, and 3 stars",
        "sheets": build_sheets(rows),
    }
    out = Path(args.out)
    ghi_atomic(out, json.dumps(payload, ensure_ascii=False, indent=1))
    imp = {1: 0, 2: 0, 3: 0}
    for r in rows: imp[len(r["Impact"])] += 1
    print(json.dumps({
        "output": str(out), "rows": len(rows),
        "impact": {"★": imp[1], "★★": imp[2], "★★★": imp[3]},
        "dateRange": [min(r["Date"] for r in rows if r["Date"]), max(r["Date"] for r in rows if r["Date"])],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
