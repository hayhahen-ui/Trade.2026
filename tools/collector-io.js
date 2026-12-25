"use strict";
// collector-247.js được ghim SHA-256. Trong CLI đó, cả VM, ticker universe
// và paper bot đều dùng fetch của tiến trình trong thời gian giữ khóa.
// Chặn ở biên I/O để từng caller vẫn xử lý fallback/lỗi theo luật cũ.
const { performance } = require("node:perf_hooks");

function buocApi({ pathname, searchParams }) {
  if (pathname.endsWith("/ticker/24hr")) return "universe";
  if (pathname.endsWith("/ticker/price")) return "price";
  if (pathname.includes("paperbot")) return "config";
  if (searchParams.has("startTime") || searchParams.has("after")) return "score";
  return "scan";
}

const TIMEOUT_MS = 5000;
const BUDGET_MS = 120000;
const now = () => performance.now();

function gioiHanMang() {
  const start = now();
  const fetchGoc = globalThis.fetch;
  const stats = new Map();
  const sources = new Map();

  async function fetchCollector(url, opts = {}) {
    const endpoint = new URL(url);
    const step = buocApi(endpoint);
    const key = step + ":" + endpoint.host;
    const at = now();
    if (!stats.has(step)) stats.set(step, { start: at, count: 0, timeout: 0, skip: 0 });
    const stat = stats.get(step);
    const source = sources.get(key) || { failures: 0, until: 0 };
    sources.set(key, source);
    const remaining = BUDGET_MS - (at - start);
    // Fallback tuần tự × tối đa 300 lệnh. Ngắt nhanh riêng nguồn liên tục
    // timeout, vẫn cho nguồn khác chạy và giữ nguyên lệnh chưa chấm được.
    if (remaining <= 0 || source.until > at) {
      stat.skip++;
      stat.end = at;
      throw new Error(step + (remaining <= 0 ? " hết thời gian mạng" : " tạm nghỉ do timeout"));
    }
    stat.count++;
    const ctl = new AbortController();
    const signal = opts.signal ? AbortSignal.any([ctl.signal, opts.signal]) : ctl.signal;
    const timer = setTimeout(() => ctl.abort(new Error(step + " timeout")), Math.min(TIMEOUT_MS, remaining));
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    // Các nguồn collector đều đọc JSON. Giới hạn cả body, kể cả khi
    // đã nhận HTTP 200 rồi luồng dữ liệu đứng lại.
    async function read() {
      signal.throwIfAborted();
      const response = await fetchGoc(url, { ...opts, signal });
      if (response.ok) {
        const body = await response.json();
        response.json = async () => body;
      } else {
        await response.body?.cancel();
      }
      return response;
    }
    try {
      const result = await Promise.race([read(), cancelled]);
      source.failures = 0;
      return result;
    } catch (e) {
      if (ctl.signal.aborted) {
        stat.timeout++;
        if (++source.failures >= 3) source.until = now() + 30000;
      }
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      stat.end = now();
    }
  }

  globalThis.fetch = fetchCollector;
  return function ketThuc() {
    globalThis.fetch = fetchGoc;
    for (const [step, s] of stats) {
      console.log(`[collector-247] ${step} ${Math.round(s.end - s.start)}ms requests=${s.count} timeout=${s.timeout} skip=${s.skip}`);
    }
    console.log(`[collector-247] store lock ${Math.round(now() - start)}ms`);
  };
}

module.exports = { gioiHanMang };
