/* ============================================================
 * Trade.2026 DataHub — LÕI GOM DỮ LIỆU REAL-TIME
 * Zero dependency · chạy tĩnh trên GitHub Pages
 *
 * Nguồn: Binance Futures · OKX · Bybit · Hyperliquid · Polymarket
 *        + macro (Fear&Greed, funding, open interest) + ETF/news (qua proxy)
 *
 * API công khai:
 *   DataHub.start() / .stop()
 *   DataHub.on("whale"|"liq"|"price"|"poly"|"news"|"stats"|"macro"|"etf"|"source", fn)
 *   DataHub.snapshot() · DataHub.flowScore(coin) · DataHub.setFilter({minUsd, coins})
 * ============================================================ */
(function (global) {
  "use strict";

  const CFG = global.DH_CONFIG;
  if (!CFG) { console.error("[DataHub] thiếu datahub.config.js"); return; }

  const now = () => Date.now();
  const up = (s) => String(s || "").toUpperCase();
  const num = (v) => { const n = +v; return Number.isFinite(n) ? n : 0; };
  const coins = () => CFG.coins.map(up);
  const isWatched = (c) => coins().includes(up(c));

  /* ---------------- Event bus ---------------- */
  const bus = Object.create(null);
  function on(ev, fn) { (bus[ev] || (bus[ev] = new Set())).add(fn); return () => off(ev, fn); }
  function off(ev, fn) { bus[ev] && bus[ev].delete(fn); }
  function emit(ev, data) {
    const set = bus[ev]; if (!set) return;
    for (const fn of set) { try { fn(data); } catch (e) { console.warn("[DataHub]", ev, e); } }
  }

  /* ---------------- Kho dữ liệu ---------------- */
  const store = {
    prices: {},                 // BTC: {gia, pct24h, san, ts}
    whales: [], liqs: [], polys: [], news: [],
    funding: {}, oi: {}, oiHist: {}, // oiHist: lịch sử {oi, mark, ts} mỗi 60s, tối đa 20 mẫu (~20p) — cho điểm Derivs (RAG 21/11)
    macro: { fng: null },
    etf: null,
    stats: null,
    sources: {},                // id: {id, ten, status, note, msgs, ts}
    startedAt: 0,
  };

  const SOURCE_NAMES = {
    binance: "Binance Futures", okx: "OKX", bybit: "Bybit", hyperliquid: "Hyperliquid",
    polymarket: "Polymarket", macro: "Macro", etf: "ETF Flows", newsFeed: "News", tradermap: "TraderMap",
  };

  function setSource(id, status, note) {
    const s = store.sources[id] || (store.sources[id] = { id, ten: SOURCE_NAMES[id] || id, status: "off", note: "", msgs: 0, ts: 0 });
    s.status = status;                       // on | retry | off | degraded
    if (note !== undefined) s.note = note;
    s.ts = now();
    emit("source", s);
    return s;
  }
  function bump(id) { const s = store.sources[id]; if (s) { s.msgs++; s.lastMsg = now(); } }

  function cap(arr, n) { if (arr.length > n) arr.splice(n); }

  /* ---------------- Ghi nhận sự kiện ---------------- */
  function pushWhale(t) {
    if (!t || !t.usd || t.usd < CFG.whale.minUsd) return;
    if (!isWatched(t.coin)) return;
    store.whales.unshift(t); cap(store.whales, CFG.whale.keep);
    emit("whale", t);
  }
  function pushLiq(l) {
    if (!l || !l.usd || l.usd < CFG.liq.minUsd) return;
    if (!isWatched(l.coin)) return;
    store.liqs.unshift(l); cap(store.liqs, CFG.liq.keep);
    emit("liq", l);
  }
  function pushPrice(coin, gia, pct24h, san) {
    coin = up(coin); if (!gia) return;
    const p = { coin, gia, pct24h: pct24h == null ? store.prices[coin]?.pct24h ?? null : pct24h, san, ts: now() };
    store.prices[coin] = p;
    emit("price", p);
  }
  function pushPoly(p) { store.polys.unshift(p); cap(store.polys, CFG.poly.keep); emit("poly", p); }
  function pushNews(n) { store.news.unshift(n); cap(store.news, CFG.news.keep); emit("news", n); }

  /* ---------------- WebSocket tự hồi phục ---------------- */
  class Sock {
    constructor(id, url, opt) { this.id = id; this.url = url; this.o = opt || {}; this.retry = 0; }
    start() { this.stopped = false; this.open(); }
    stop() {
      this.stopped = true; clearInterval(this.hb); clearTimeout(this.rt);
      try { this.ws && this.ws.close(); } catch (e) {}
      setSource(this.id, "off", "đã tắt");
    }
    open() {
      // P-01: hủy lịch reconnect cũ trước khi mở socket mới (tránh 2 socket cùng chạy)
      clearTimeout(this.rt);
      setSource(this.id, "retry", this.retry ? `kết nối lại lần ${this.retry}` : "đang kết nối…");
      let ws;
      try { ws = new WebSocket(typeof this.url === "function" ? this.url() : this.url); }
      catch (e) { return this.schedule(); }
      // P-01: đóng socket cũ (nếu còn mở) trước khi thay — socket bị thay vẫn
      // nhận message và onclose bắn muộn sẽ tạo thêm socket (rò rỉ, dữ liệu trùng).
      try { if (this.ws && this.ws !== ws) this.ws.close(); } catch (e) {}
      this.ws = ws;

      ws.onopen = () => {
        if (ws !== this.ws) { try { ws.close(); } catch (e) {} return; } // socket cũ mở muộn → đóng, bỏ qua
        this.retry = 0; this.last = now();
        setSource(this.id, "on", this.o.note || "WebSocket");
        try { this.o.onOpen && this.o.onOpen(ws); } catch (e) {}
        clearInterval(this.hb);
        this.hb = setInterval(() => {
          if (now() - this.last > CFG.ws.staleMs) { try { ws.close(); } catch (e) {} return; }
          if (this.o.ping) { try { ws.send(typeof this.o.ping === "function" ? this.o.ping() : this.o.ping); } catch (e) {} }
        }, this.o.pingMs || 20000);
      };
      ws.onmessage = (e) => {
        if (ws !== this.ws) return; // socket cũ → bỏ qua message (đã bị thay thế)
        this.last = now(); bump(this.id);
        try { this.o.onMessage(e.data, ws); } catch (err) {}
      };
      ws.onclose = () => {
        clearInterval(this.hb);
        if (ws !== this.ws) return; // socket cũ đóng muộn → không lên lịch reconnect
        if (!this.stopped) { setSource(this.id, "off", "mất kết nối"); this.schedule(); }
      };
      ws.onerror = () => { try { ws.close(); } catch (e) {} };
    }
    schedule() {
      if (this.stopped) return;
      this.retry++;
      const base = CFG.ws.retryBaseMs * Math.pow(1.8, Math.min(this.retry, 8));
      const delay = Math.min(base, CFG.ws.retryMaxMs) * (0.7 + Math.random() * 0.6);
      this.rt = setTimeout(() => this.open(), delay);
    }
  }

  /* ---------------- Fetch có timeout + proxy ---------------- */
  async function getJson(url, ms) {
    const u = CFG.endpoints.proxy && !url.startsWith(CFG.endpoints.proxy)
      && /polymarket|alternative\.me|binance|okx|raw\.githubusercontent/.test(url) === false
      ? CFG.endpoints.proxy + encodeURIComponent(url) : url;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms || 12000);
    try {
      const r = await fetch(u, { signal: ac.signal, cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } finally { clearTimeout(t); }
  }

  /* ============================================================
   * ADAPTER 1 — Binance Futures (lệnh lớn + thanh lý + giá)
   * ============================================================ */
  const A = {};
  A.binance = (function () {
    let sock = null, fallback = false;
    function streams() {
      const list = coins().map((c) => `${c.toLowerCase()}usdt@aggTrade`);
      coins().forEach((c) => list.push(`${c.toLowerCase()}usdt@ticker`));
      if (!fallback) list.push("!forceOrder@arr");
      return list.join("/");
    }
    function handle(raw) {
      const msg = JSON.parse(raw);
      const d = msg.data || msg;
      if (!d || !d.e) return;

      if (d.e === "aggTrade") {
        const coin = up(d.s).replace("USDT", "");
        const price = num(d.p), qty = num(d.q), usd = price * qty;
        pushWhale({ id: `bn-${coin}-${d.a}`, san: fallback ? "BINANCE" : "BINANCE-F", coin, price, qty, usd,
                    side: d.m ? "SELL" : "BUY", ts: num(d.T) || now() });
      } else if (d.e === "24hrTicker") {
        const coin = up(d.s).replace("USDT", "");
        pushPrice(coin, num(d.c), num(d.P), "BINANCE");
      } else if (d.e === "forceOrder" && d.o) {
        const o = d.o, coin = up(o.s).replace("USDT", "");
        const price = num(o.ap) || num(o.p), qty = num(o.q), usd = price * qty;
        // Lệnh ép SELL = vị thế LONG bị thanh lý
        pushLiq({ id: `bnl-${o.T}-${o.s}`, san: "BINANCE-F", coin, price, qty, usd,
                  huong: up(o.S) === "SELL" ? "LONG" : "SHORT", ts: num(o.T) || now() });
      }
    }
    return {
      start() {
        sock = new Sock("binance", () => (fallback ? CFG.endpoints.binanceSpotWs : CFG.endpoints.binanceFutWs) + streams(),
          { note: fallback ? "Spot WS (dự phòng)" : "Futures WS", onMessage: handle });
        // Nếu futures bị chặn (geo-block) sau 4 lần thử → hạ cấp sang spot, mất kênh thanh lý
        const watch = setInterval(() => {
          if (!sock) return clearInterval(watch);
          if (!fallback && sock.retry >= 4) {
            fallback = true; sock.stop(); sock.retry = 0; sock.start();
            setSource("binance", "degraded", "Futures bị chặn → dùng Spot, không có thanh lý");
          }
        }, 5000);
        sock.start();
      },
      stop() { sock && sock.stop(); sock = null; },
    };
  })();

  /* ============================================================
   * ADAPTER 2 — OKX (trades spot + liquidation-orders SWAP)
   * ============================================================ */
  A.okx = (function () {
    let sock = null, ctVal = Object.assign({}, CFG.okxCtVal);
    async function loadCtVal() {
      try {
        const j = await getJson(`${CFG.endpoints.okxRest}/api/v5/public/instruments?instType=SWAP`, 15000);
        if (j && j.code === "0") for (const it of j.data || []) {
          const m = /^([A-Z0-9]+)-USDT-SWAP$/.exec(it.instId);
          if (m) ctVal[m[1]] = num(it.ctVal) || ctVal[m[1]];
        }
      } catch (e) {}
    }
    function handle(raw) {
      if (raw === "pong") return;
      const m = JSON.parse(raw);
      if (!m.arg || !m.data) return;
      const ch = m.arg.channel;

      if (ch === "trades") {
        for (const d of m.data) {
          const coin = up(d.instId).split("-")[0];
          const price = num(d.px), qty = num(d.sz);
          pushWhale({ id: `okx-${coin}-${d.tradeId}`, san: "OKX", coin, price, qty, usd: price * qty,
                      side: up(d.side), ts: num(d.ts) || now() });
        }
      } else if (ch === "liquidation-orders") {
        for (const g of m.data) {
          const coin = up(g.instFamily || g.instId).split("-")[0];
          const cv = ctVal[coin] || 1;
          for (const d of g.details || []) {
            const price = num(d.bkPx), qty = num(d.sz) * cv;
            pushLiq({ id: `okxl-${d.ts}-${coin}-${d.sz}`, san: "OKX", coin, price, qty, usd: price * qty,
                      huong: up(d.side) === "SELL" ? "LONG" : "SHORT", ts: num(d.ts) || now() });
          }
        }
      }
    }
    return {
      start() {
        loadCtVal();
        sock = new Sock("okx", CFG.endpoints.okxWs, {
          note: "WS v5 public", ping: "ping", pingMs: 22000, onMessage: handle,
          onOpen: (ws) => {
            const args = coins().map((c) => ({ channel: "trades", instId: `${c}-USDT` }));
            args.push({ channel: "liquidation-orders", instType: "SWAP" });
            ws.send(JSON.stringify({ op: "subscribe", args }));
          },
        });
        sock.start();
      },
      stop() { sock && sock.stop(); sock = null; },
    };
  })();

  /* ============================================================
   * ADAPTER 3 — Bybit v5 linear (publicTrade + allLiquidation)
   * ============================================================ */
  A.bybit = (function () {
    let sock = null;
    function handle(raw) {
      const m = JSON.parse(raw);
      if (m.op === "pong" || !m.topic || !m.data) return;

      if (m.topic.startsWith("publicTrade")) {
        for (const d of [].concat(m.data)) {
          const coin = up(d.s).replace("USDT", "");
          const price = num(d.p), qty = num(d.v);
          pushWhale({ id: `by-${coin}-${d.i}`, san: "BYBIT", coin, price, qty, usd: price * qty,
                      side: up(d.S), ts: num(d.T) || now() });
          // Giá dự phòng khi ticker Binance bị chặn theo vùng
          const cu = store.prices[coin];
          if (!cu || cu.san === "BYBIT" || cu.san === "HYPERLIQUID" || now() - cu.ts > 10000) pushPrice(coin, price, null, "BYBIT");
        }
      } else if (m.topic.startsWith("allLiquidation") || m.topic.startsWith("liquidation")) {
        for (const d of [].concat(m.data)) {
          const coin = up(d.s).replace("USDT", "");
          const price = num(d.p), qty = num(d.v);
          // S = phía của lệnh khớp thanh lý: Sell ⇒ vị thế LONG bị đóng
          pushLiq({ id: `byl-${d.T}-${coin}-${d.v}`, san: "BYBIT", coin, price, qty, usd: price * qty,
                    huong: up(d.S) === "SELL" ? "LONG" : "SHORT", ts: num(d.T) || now() });
        }
      }
    }
    return {
      start() {
        sock = new Sock("bybit", CFG.endpoints.bybitWs, {
          note: "WS v5 linear", ping: JSON.stringify({ op: "ping" }), pingMs: 18000, onMessage: handle,
          onOpen: (ws) => {
            const args = [];
            coins().forEach((c) => { args.push(`publicTrade.${c}USDT`); args.push(`allLiquidation.${c}USDT`); });
            ws.send(JSON.stringify({ op: "subscribe", args }));
          },
        });
        sock.start();
      },
      stop() { sock && sock.stop(); sock = null; },
    };
  })();

  /* ============================================================
   * ADAPTER 4 — Hyperliquid (DEX perp trades)
   * ============================================================ */
  A.hyperliquid = (function () {
    let sock = null;
    function handle(raw) {
      const m = JSON.parse(raw);
      if (m.channel !== "trades" || !Array.isArray(m.data)) return;
      for (const d of m.data) {
        const coin = up(d.coin), price = num(d.px), qty = num(d.sz);
        pushWhale({ id: `hl-${coin}-${d.hash || d.tid || d.time}-${qty}`, san: "HYPERLIQUID", coin, price, qty,
                    usd: price * qty, side: d.side === "B" ? "BUY" : "SELL", ts: num(d.time) || now() });
        const cu = store.prices[coin];
        if (!cu || cu.san === "HYPERLIQUID" || now() - cu.ts > 15000) pushPrice(coin, price, null, "HYPERLIQUID");
      }
    }
    return {
      start() {
        sock = new Sock("hyperliquid", CFG.endpoints.hyperliquidWs, {
          note: "WS công khai", ping: JSON.stringify({ method: "ping" }), pingMs: 30000, onMessage: handle,
          onOpen: (ws) => coins().forEach((c) =>
            ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "trades", coin: c } }))),
        });
        sock.start();
      },
      stop() { sock && sock.stop(); sock = null; },
    };
  })();

  /* ============================================================
   * ADAPTER 5 — Polymarket (dòng lệnh cá cược, REST poll)
   * ============================================================ */
  A.polymarket = (function () {
    let timer = null, seen = new Set(), fails = 0;
    async function tick() {
      try {
        const j = await getJson(`${CFG.endpoints.polymarketRest}?limit=100&takerOnly=true`, 12000);
        /* Data API v1 đã nghỉ (410) — v2 trả {"data": [...]} với field snake_case */
        const raw = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : null);
        if (!raw) throw new Error("shape");
        const rows = raw.map((t) => ({
          transactionHash: t.transactionHash || t.transaction_hash,
          proxyWallet: t.proxyWallet || t.proxy_wallet,
          timestamp: t.timestamp, size: t.size, price: t.price,
          title: t.title, slug: t.slug, outcome: t.outcome, side: t.side,
        }));
        if (!Array.isArray(rows)) throw new Error("shape");
        fails = 0; setSource("polymarket", "on", "REST poll"); bump("polymarket");
        for (let i = rows.length - 1; i >= 0; i--) {
          const t = rows[i];
          const key = t.transactionHash || `${t.proxyWallet}-${t.timestamp}-${t.size}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const usd = num(t.size) * num(t.price);
          if (usd < CFG.poly.minUsd) continue;
          pushPoly({ id: key, ts: (num(t.timestamp) || 0) * 1000 || now(), title: t.title || t.slug || "—",
                     outcome: t.outcome, side: up(t.side), price: num(t.price), size: num(t.size), usd,
                     vi: t.proxyWallet, slug: t.slug });
        }
        if (seen.size > 4000) seen = new Set([...seen].slice(-1500));
      } catch (e) {
        fails++;
        setSource("polymarket", fails >= 3 ? "degraded" : "retry",
          fails >= 3 ? "bị chặn CORS hoặc lỗi mạng — cân nhắc dùng proxy" : "thử lại…");
      }
    }
    return {
      start() { tick(); timer = setInterval(tick, CFG.poly.pollMs); },
      stop() { clearInterval(timer); timer = null; setSource("polymarket", "off", "đã tắt"); },
    };
  })();

  /* ============================================================
   * ADAPTER 6 — Macro: Fear&Greed + funding + open interest
   * ============================================================ */
  A.macro = (function () {
    let t1 = null, t2 = null;
    let dangChay = false; // B-12: in-flight guard cho derivs (≤1 vòng chạy cùng lúc)
    async function fng() {
      try {
        const j = await getJson(CFG.endpoints.fng, 10000);
        const d = j && j.data && j.data[0];
        if (!d) return;
        store.macro.fng = { value: num(d.value), nhan: d.value_classification, ts: num(d.timestamp) * 1000 };
        emit("macro", store.macro);
        setSource("macro", "on", "Fear&Greed + funding/OI");
      } catch (e) { setSource("macro", "degraded", "không lấy được Fear&Greed"); }
    }
    async function derivs() {
      // B-12: in-flight guard — vòng trước chưa xong thì vòng sau bỏ qua, để
      // không double-push OI khi fetch chậm (≤1 mẫu OI/coin/phút).
      if (dangChay) return;
      dangChay = true;
      try {
        await Promise.all(coins().slice(0, 6).map(async (c) => {
          try {
            const p = await getJson(`${CFG.endpoints.binanceFutRest}/fapi/v1/premiumIndex?symbol=${c}USDT`, 10000);
            store.funding[c] = { rate: num(p.lastFundingRate) * 100, mark: num(p.markPrice), next: num(p.nextFundingTime) };
            const o = await getJson(`${CFG.endpoints.binanceFutRest}/fapi/v1/openInterest?symbol=${c}USDT`, 10000);
            store.oi[c] = { oi: num(o.openInterest), ts: num(o.time) || now() };
            // RAG 21/11: lưu snapshot {oi, mark, ts} để tính biến động OI + giá (vòng 60s).
            const hist = (store.oiHist[c] = store.oiHist[c] || []);
            hist.push({ oi: num(o.openInterest), mark: num(p.markPrice), ts: now() });
            if (hist.length > 20) hist.shift();
          } catch (e) { /* geo-block hoặc rate limit — bỏ qua vòng này */ }
        }));
        emit("macro", store.macro);
      } finally {
        dangChay = false;
      }
    }
    return {
      start() { fng(); derivs(); t1 = setInterval(fng, 5 * 60e3); t2 = setInterval(derivs, 60e3); },
      stop() { clearInterval(t1); clearInterval(t2); setSource("macro", "off", "đã tắt"); },
    };
  })();

  /* ============================================================
   * ADAPTER 7 — Dòng tiền ETF (JSON SoSoValue, cron ngày đẩy lên nhánh data;
   * raw.githubusercontent.com cho CORS trực tiếp nên getJson không qua proxy)
   * ============================================================ */
  A.etf = (function () {
    let timer = null;
    async function tick() {
      const url = CFG.endpoints.etfFlowsUrl;
      if (!url) return setSource("etf", "off", "chưa cấu hình endpoint");
      try {
        store.etf = await getJson(url, 15000);
        setSource("etf", "on", "cập nhật 10 phút/lần"); bump("etf");
        emit("etf", store.etf);
      } catch (e) { setSource("etf", "degraded", "không tải được"); }
    }
    return { start() { tick(); timer = setInterval(tick, 10 * 60e3); }, stop() { clearInterval(timer); } };
  })();

  /* ============================================================
   * ADAPTER 8 — Tin tức (RSS qua proxy, trả JSON hoặc XML)
   * ============================================================ */
  A.newsFeed = (function () {
    let timer = null;
    async function tick() {
      const url = CFG.endpoints.newsRssUrl;
      if (!url) return setSource("newsFeed", "off", "chưa cấu hình endpoint");
      try {
        const r = await fetch(url, { cache: "no-store" });
        const txt = await r.text();
        let items = [];
        try {
          const j = JSON.parse(txt);
          items = (j.items || j.articles || j).map((n) => ({ title: n.title, url: n.url || n.link, ts: +new Date(n.published_at || n.pubDate || n.ts || Date.now()) }));
        } catch (e) {
          const doc = new DOMParser().parseFromString(txt, "text/xml");
          items = [...doc.querySelectorAll("item")].map((it) => ({
            title: it.querySelector("title")?.textContent || "",
            url: it.querySelector("link")?.textContent || "",
            ts: +new Date(it.querySelector("pubDate")?.textContent || Date.now()),
          }));
        }
        const have = new Set(store.news.map((n) => n.url));
        items.reverse().forEach((n) => { if (n.title && !have.has(n.url)) pushNews(n); });
        setSource("newsFeed", "on", "RSS"); bump("newsFeed");
      } catch (e) { setSource("newsFeed", "degraded", "không tải được"); }
    }
    return { start() { tick(); timer = setInterval(tick, 3 * 60e3); }, stop() { clearInterval(timer); } };
  })();

  /* ============================================================
   * ADAPTER 9 — TraderMap (TẮT mặc định)
   * Backend riêng của bên thứ ba: cần được phép sử dụng và cần proxy
   * vì API không mở CORS cho origin github.io.
   * ============================================================ */
  A.tradermap = (function () {
    let timer = null, sock = null;
    const px = (u) => (CFG.endpoints.proxy ? CFG.endpoints.proxy + encodeURIComponent(u) : u);
    async function tick() {
      try {
        const [prices, stats] = await Promise.all([
          getJson(px(`${CFG.endpoints.tmRest}/api/prices`), 12000),
          getJson(px(`${CFG.endpoints.tmRest}/api/stats?hours=1`), 12000),
        ]);
        if (prices && prices.prices) for (const [c, p] of Object.entries(prices.prices))
          if (isWatched(c)) pushPrice(c, num(p.price), num(p.change24h), p.exchange || "TRADERMAP");
        if (stats && stats.success) { store.tmStats = stats; emit("stats", buildStats()); }
        setSource("tradermap", "on", "REST"); bump("tradermap");
      } catch (e) { setSource("tradermap", "degraded", "cần proxy / quyền truy cập"); }
    }
    return {
      start() {
        tick(); timer = setInterval(tick, 15000);
        if (CFG.endpoints.tmUserId) {
          sock = new Sock("tradermap", `${CFG.endpoints.tmWsPoly}?userId=${encodeURIComponent(CFG.endpoints.tmUserId)}`, {
            note: "WS polymarket",
            onOpen: (ws) => ws.send(JSON.stringify({ type: "subscribe", filters: { minSize: CFG.poly.minUsd } })),
            onMessage: (raw) => {
              const m = JSON.parse(raw);
              const arr = m.trades || (m.trade ? [m.trade] : []);
              arr.forEach((t) => pushPoly({ id: t.id || `${t.timestamp}-${t.size}`, ts: num(t.timestamp) || now(),
                title: t.title || t.market, outcome: t.outcome, side: up(t.side), price: num(t.price),
                size: num(t.size), usd: num(t.size) * num(t.price), vi: t.wallet }));
            },
          });
          sock.start();
        }
      },
      stop() { clearInterval(timer); sock && sock.stop(); setSource("tradermap", "off", "đã tắt"); },
    };
  })();

  /* ============================================================
   * TỔNG HỢP THỐNG KÊ (khung 1h trượt)
   * ============================================================ */
  const BUCKETS = [
    ["10K-100K", 10e3, 100e3], ["100K-500K", 100e3, 500e3], ["500K-1M", 500e3, 1e6],
    ["1M-10M", 1e6, 10e6], ["10M+", 10e6, Infinity],
  ];

  function buildStats() {
    // W3 (21/11): chặn cả hai đầu cửa sổ — bản ghi tương lai (ts > now)
    // không được tính (lỗi look-ahead T4 đã bắt ở liq-feed.js).
    const nowMs = now();
    const t0 = nowMs - CFG.whale.windowMin * 60e3;
    const w = store.whales.filter((x) => x.ts >= t0 && x.ts <= nowMs);
    const l = store.liqs.filter((x) => x.ts >= t0 && x.ts <= nowMs);

    let buy = 0, sell = 0, vol = 0;
    const perCoin = {};
    for (const t of w) {
      vol += t.usd;
      if (t.side === "BUY") buy += t.usd; else sell += t.usd;
      const c = (perCoin[t.coin] = perCoin[t.coin] || { volume: 0, count: 0, buy: 0, sell: 0 });
      c.volume += t.usd; c.count++;
      if (t.side === "BUY") c.buy += t.usd; else c.sell += t.usd;
    }
    const dist = {};
    for (const [ten, lo, hi] of BUCKETS) {
      const g = w.filter((t) => t.usd >= lo && t.usd < hi);
      const b = g.reduce((s, t) => s + (t.side === "BUY" ? t.usd : 0), 0);
      const v = g.reduce((s, t) => s + t.usd, 0);
      dist[ten] = { count: g.length, volume: v, long: v ? Math.round((b / v) * 100) : 50, short: v ? 100 - Math.round((b / v) * 100) : 50 };
    }
    let liqLong = 0, liqShort = 0;
    for (const x of l) (x.huong === "LONG" ? (liqLong += x.usd) : (liqShort += x.usd));

    const stats = {
      ts: now(), windowMin: CFG.whale.windowMin,
      whale: { totalVolume: vol, buyVolume: buy, sellVolume: sell, tradeCount: w.length,
               netFlow: buy - sell, momentum: vol ? buy / vol : 0.5 },
      liquidation: { totalVolume: liqLong + liqShort, longVolume: liqLong, shortVolume: liqShort, count: l.length },
      distribution: dist, coinStats: perCoin,
      top: { whales: [...w].sort((a, b) => b.usd - a.usd).slice(0, 3), liqs: [...l].sort((a, b) => b.usd - a.usd).slice(0, 3) },
    };
    store.stats = stats;
    return stats;
  }

  /* Điểm dòng tiền −100..+100 cho engine/bot của Trade.2026
   * opts.loaiTruSan: mảng tên sàn cần loại (vd ["OKX"]) — tránh đếm trùng khi
   * nguồn đó đã được tính ở nơi khác (OKX taker flow đã có ở Whale Score layer 2). */
  function flowScore(coin, opts = {}) {
    coin = up(coin);
    const loai = new Set((opts.loaiTruSan || []).map(up));
    // W3 (21/11): chặn cả hai đầu cửa sổ (xem buildStats).
    const nowMs = now();
    const t0 = nowMs - 30 * 60e3;
    const w = store.whales.filter((x) => x.coin === coin && x.ts >= t0 && x.ts <= nowMs && !loai.has(up(x.san)));
    const l = store.liqs.filter((x) => x.coin === coin && x.ts >= t0 && x.ts <= nowMs && !loai.has(up(x.san)));
    if (!w.length && !l.length) return 0;
    const buy = w.reduce((s, x) => s + (x.side === "BUY" ? x.usd : 0), 0);
    const sell = w.reduce((s, x) => s + (x.side === "SELL" ? x.usd : 0), 0);
    const flow = buy + sell ? ((buy - sell) / (buy + sell)) * 70 : 0;
    const lg = l.reduce((s, x) => s + (x.huong === "LONG" ? x.usd : 0), 0);
    const ls = l.reduce((s, x) => s + (x.huong === "SHORT" ? x.usd : 0), 0);
    // Long bị thanh lý nhiều = áp lực bán đã xả xong ⇒ nghiêng tăng nhẹ
    // L-14: quy ước contrarian — đọc cờ LIQ_CONTRARIAN trong config.js
    // (mặc định contrarian khi cờ chưa được nạp, vd trong harness).
    const dauLiq = (typeof LIQ_CONTRARIAN === "undefined" || LIQ_CONTRARIAN) ? 1 : -1;
    const liq = lg + ls ? dauLiq * ((lg - ls) / (lg + ls)) * 30 : 0;
    return Math.max(-100, Math.min(100, Math.round(flow + liq)));
  }

  /* ---------- Điểm Derivs (funding + OI) cho RAG — RAG 21/11 ----------
   * funding rate (%/8h): dương cao = long chen chúc (trả phí cho short) → ngược
   *   chiều (âm); ngưỡng ±0,05%/8h = đủ điểm, tuyến tính ở giữa.
   * OI: chỉ đọc khi lịch sử đủ dài (mẫu tham chiếu ≥10 phút trước). OI tăng +
   *   giá cùng chiều = tiền mới vào theo hướng đó (tiếp diễn); OI giảm = đóng
   *   vị thế (cạn lực, ngược nửa điểm). |ΔOI| < 0,5% = nhiễu → 0.
   * Thiếu funding → chỉ dùng OI; thiếu cả hai → null (không điền mặc định). */
  function tinhDiemDerivs(fundingRatePct, oiChgPct, priceChgPct) {
    let f = null, o = null;
    if (fundingRatePct != null && Number.isFinite(fundingRatePct)) {
      f = Math.max(-1, Math.min(1, -fundingRatePct / 0.05));
    }
    if (oiChgPct != null && priceChgPct != null && Number.isFinite(oiChgPct) && Number.isFinite(priceChgPct) && Math.abs(priceChgPct) > 0) {
      const mag = Math.min(Math.abs(oiChgPct) / 0.05, 1);
      if (Math.abs(oiChgPct) >= 0.005) {
        o = oiChgPct > 0 ? Math.sign(priceChgPct) * mag : -Math.sign(priceChgPct) * 0.5 * mag;
      } else o = 0;
    }
    if (f == null && o == null) return null;
    const score = f == null ? o : o == null ? f : (f + o) / 2;
    return { score: +score.toFixed(3), funding: f == null ? null : +f.toFixed(3), oi: o == null ? null : +o.toFixed(3) };
  }
  function derivsScore(coin) {
    coin = up(coin);
    const fd = store.funding[coin] || null;
    const hist = store.oiHist[coin] || [];
    const nowMs = now();
    // Mẫu tham chiếu: mẫu MỚI NHẤT mà đã ≥10 phút tuổi (cửa sổ ~10 phút trở lên).
    const ref = [...hist].reverse().find((s) => nowMs - s.ts >= 10 * 60e3) || null;
    let oiChgPct = null, priceChgPct = null;
    if (ref && hist.length) {
      const cur = hist[hist.length - 1];
      if (ref.oi > 0 && cur.oi > 0 && ref.mark > 0 && cur.mark > 0) {
        oiChgPct = (cur.oi - ref.oi) / ref.oi;
        priceChgPct = (cur.mark - ref.mark) / ref.mark;
      }
    }
    const kq = tinhDiemDerivs(fd ? fd.rate : null, oiChgPct, priceChgPct);
    if (!kq) return null;
    return { ...kq, fundingRate: fd ? fd.rate : null, oiChgPct: oiChgPct == null ? null : +oiChgPct.toFixed(4), priceChgPct: priceChgPct == null ? null : +priceChgPct.toFixed(4), chiFunding: fd != null };
  }

  /* ---------- Lịch sử dòng tiền 12h (master data từ 01/01/2026) ----------
   * Nạp flow-history-12h.json (nhánh `data` GitHub) 1 lần, cache trong RAM.
   * flowScore12h(coin, soKhung): tổng hợp N khung 12h gần nhất của coin thành
   * điểm −100..+100 để engine tín hiệu dùng:
   *   - Net whale (whaleMua−whaleBan)/tổng × 50
   *   - Taker imbalance (takerMua−takerBan)/tổng × 30 (null → bỏ qua)
   *   - Thanh lý: liqLong nhiều (long bị quét) = lực bán đã xả ⇒ +điểm nhẹ × 20
   * Trả về { score, soKhung, tuNgay, denNgay, chiTiet } hoặc null nếu chưa nạp được. */
  const HIST12_URL = "https://raw.githubusercontent.com/hayhahen-ui/Trade.2026/data/data/flow-history-12h.json";
  const HIST12_DELTA_URL = "https://raw.githubusercontent.com/hayhahen-ui/Trade.2026/data/data/flow-history-12h-delta.json";
  // H9: cache localStorage + delta — trình duyệt đã có dữ liệu tới mốc `since`
  // chỉ tải delta (vài chục bản ghi) thay vì tải lại toàn bộ file ~800KB.
  const HIST12_LS_KEY = "dh_hist12_v1";
  function docHist12LS() {
    try {
      const o = JSON.parse(localStorage.getItem(HIST12_LS_KEY) || "null");
      if (!o || !Array.isArray(o.data) || !o.data.length || typeof o.maxW !== "number") return null;
      return o;
    } catch (e) { return null; }
  }
  function luuHist12LS(data) {
    try {
      const maxW = data.reduce((m, r) => Math.max(m, +r.w || 0), 0);
      localStorage.setItem(HIST12_LS_KEY, JSON.stringify({ v: 1, maxW, data }));
    } catch (e) {} // hết quota / private mode → bỏ qua, lần sau tải full
  }
  // B-05: sau lỗi, chờ 3s mới thử lại (tránh lặp chặt khi engine gọi 15 lần/vòng quét).
  const HIST12_THU_LAI_SAU_MS = 3000;
  const hist12 = { data: null, meta: null, dangTai: false, loi: null, promise: null, loiTs: 0 };
  async function taiLichSu12h() {
    if (hist12.data) return hist12.data;
    if (hist12.promise) return hist12.promise; // đang tải dở — dùng chung 1 fetch
    if (hist12.loiTs && Date.now() - hist12.loiTs < HIST12_THU_LAI_SAU_MS) return []; // vừa lỗi — chờ, không fetch dồn
    hist12.dangTai = true;
    hist12.promise = (async () => {
      try {
        /* H9: thử delta trước — chỉ khi cache localStorage đã tới mốc since. */
        const cached = docHist12LS();
        if (cached) {
          try {
            const rd = await fetch(HIST12_DELTA_URL, { signal: AbortSignal.timeout(15000) });
            if (rd.ok) {
              const dj = await rd.json();
              const since = +((dj && dj.meta && dj.meta.since) || 0);
              const drows = (dj && dj.data) || [];
              if (cached.maxW >= since) {
                const have = new Set(cached.data.map((x) => x.coin + "|" + x.w));
                const merged = cached.data.slice();
                for (const row of drows) if (!have.has(row.coin + "|" + row.w)) merged.push(row);
                merged.sort((a, b) => b.w - a.w);
                hist12.data = merged;
                hist12.meta = (dj && dj.meta) || {};
                hist12.loi = null; hist12.loiTs = 0;
                luuHist12LS(merged);
                hist12.dangTai = false;
                return hist12.data;
              }
            }
          } catch (e) { /* delta lỗi/thiếu → rơi về tải full bên dưới */ }
        }
        const r = await fetch(HIST12_URL, { signal: AbortSignal.timeout(25000) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const j = await r.json();
        hist12.data = ((j && j.data) || []).slice().sort((a, b) => b.w - a.w);
        hist12.meta = (j && j.meta) || {};
        hist12.loi = null; hist12.loiTs = 0;
        luuHist12LS(hist12.data);
      } catch (e) {
        hist12.loi = String(e && e.message || e); hist12.meta = {};
        // B-05: xóa cache rỗng + promise để lần gọi sau thử lại (trước đây data=[] khóa chết).
        hist12.data = null; hist12.promise = null; hist12.loiTs = Date.now();
      }
      hist12.dangTai = false;
      return hist12.data || [];
    })();
    return hist12.promise;
  }
  // bản đồng bộ cho engine đã nạp sẵn (trả null nếu chưa có dữ liệu)
  function flowScore12h(coin, soKhung) {
    coin = up(coin); soKhung = Math.max(1, Math.min(20, soKhung || 5));
    const data = hist12.data;
    if (!data || !data.length) return null;
    const list = data.filter((r) => up(r.coin) === coin).slice(0, soKhung);
    if (!list.length) return null;
    let wMua = 0, wBan = 0, tMua = 0, tBan = 0, tCo = 0, lL = 0, lS = 0;
    for (const r of list) {
      wMua += r.whaleMua || 0; wBan += r.whaleBan || 0;
      if (r.takerMua != null && r.takerBan != null) { tMua += r.takerMua; tBan += r.takerBan; tCo++; }
      lL += r.liqLong || 0; lS += r.liqShort || 0;
    }
    const wTot = wMua + wBan, tTot = tMua + tBan, lTot = lL + lS;
    const dWhale = wTot > 0 ? ((wMua - wBan) / wTot) * 50 : 0;
    const dTaker = tTot > 0 ? ((tMua - tBan) / tTot) * 30 : 0;
    // L-14: quy ước contrarian — long bị thanh lý nhiều = lực bán đã xả ⇒ +điểm nhẹ
    // (cờ LIQ_CONTRARIAN trong config.js; mặc định contrarian khi chưa được nạp).
    const dauLiq = (typeof LIQ_CONTRARIAN === "undefined" || LIQ_CONTRARIAN) ? 1 : -1;
    const dLiq = lTot > 0 ? dauLiq * ((lL - lS) / lTot) * 20 : 0;
    const score = Math.max(-100, Math.min(100, Math.round(dWhale + dTaker + dLiq)));
    return {
      score, soKhung: list.length,
      tuNgay: list[list.length - 1].w, denNgay: list[0].w,
      chiTiet: {
        whaleMua: Math.round(wMua), whaleBan: Math.round(wBan),
        takerMua: tCo ? Math.round(tMua) : null, takerBan: tCo ? Math.round(tBan) : null,
        liqLong: Math.round(lL), liqShort: Math.round(lS),
      },
    };
  }

  /* ---------------- Vòng đời ---------------- */
  let running = false, statTimer = null;

  function start() {
    if (running) return; running = true; store.startedAt = now();
    for (const [id, adapter] of Object.entries(A)) {
      if (!CFG.sources[id]) { setSource(id, "off", "đã tắt trong cấu hình"); continue; }
      try { adapter.start(); } catch (e) { setSource(id, "degraded", "lỗi khởi động"); }
    }
    statTimer = setInterval(() => emit("stats", buildStats()), 2000);
    emit("stats", buildStats());
    console.log("[DataHub] đã khởi động ·", Object.keys(CFG.sources).filter((k) => CFG.sources[k]).join(" · "));
  }
  function stop() {
    if (!running) return; running = false;
    clearInterval(statTimer);
    for (const [id, adapter] of Object.entries(A)) { if (CFG.sources[id]) { try { adapter.stop(); } catch (e) {} } }
  }
  function setFilter(f) {
    if (!f) return;
    if (f.minUsd) CFG.whale.minUsd = +f.minUsd;
    if (Array.isArray(f.coins) && f.coins.length) { CFG.coins = f.coins.map(up); stop(); start(); }
    emit("stats", buildStats());
  }

  global.DataHub = {
    VERSION: "1.0.0",
    config: CFG, on, off, start, stop, setFilter, flowScore, derivsScore, tinhDiemDerivs,
    taiLichSu12h, flowScore12h,
    lichSu12hMeta: () => hist12.meta || {},
    stats: () => store.stats || buildStats(),
    prices: () => store.prices,
    sources: () => Object.values(store.sources),
    whales: (n) => store.whales.slice(0, n || 50),
    liqs: (n) => store.liqs.slice(0, n || 50),
    polys: (n) => store.polys.slice(0, n || 50),
    newsList: (n) => store.news.slice(0, n || 20),
    macro: () => store.macro,
    funding: () => store.funding,
    oi: () => store.oi,
    oiHist: () => store.oiHist,
    etf: () => store.etf,
    snapshot: () => JSON.parse(JSON.stringify({
      ts: now(), prices: store.prices, stats: store.stats, macro: store.macro,
      sources: store.sources, whales: store.whales.slice(0, 100), liqs: store.liqs.slice(0, 100),
      polys: store.polys.slice(0, 50),
    })),
    isRunning: () => running,
  };
})(window);
