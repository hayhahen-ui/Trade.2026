/* Trade.2026 — Proxy AI (Vercel Serverless Function)
 * Browser  --POST /api/ai-proxy-->  Vercel  ---->  Provider (APMIX/Anthropic)
 * Mục đích: vượt chặn mạng/CORS khi máy user không gọi trực tiếp được tới API provider.
 * Key nằm trong body request, KHÔNG log, KHÔNG lưu — chỉ forward tới provider trong allowlist.
 * Triển khai: đặt file này tại api/ai-proxy.js, Vercel tự nhận diện.
 */
"use strict";

const TARGETS = {
  apmix: {
    url: "https://api.apmix.ai/v1/chat/completions",
    headers: (key) => ({ "Content-Type": "application/json", "Authorization": "Bearer " + key }),
    body: (b) => ({
      model: b.model,
      messages: [{ role: "system", content: b.system }, ...(b.messages || [])],
      temperature: 0.3,
      max_tokens: 2048,
    }),
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/messages",
    headers: (key) => ({
      "Content-Type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    }),
    body: (b) => ({
      model: b.model,
      max_tokens: 2048,
      system: b.system,
      messages: (b.messages || []).map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.content,
      })),
    }),
  },
};

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Chỉ hỗ trợ POST." });
    return;
  }
  let data = req.body;
  if (typeof data === "string") {
    // M7 (02/12/2026): gioi han body 64KB truoc khi parse.
    if (data.length > 64 * 1024) { res.status(413).json({ error: "Body vuot qua 64KB." }); return; }
    try { data = JSON.parse(data); } catch (e) { data = {}; }
  }
  const { provider, key, model, system, messages } = data || {};
  // M7: gioi han ca khi Vercel da parse san body (tinh tren ban serialize lai).
  if (Buffer.byteLength(JSON.stringify(data || {}), "utf8") > 64 * 1024) { res.status(413).json({ error: "Body vuot qua 64KB." }); return; }
  const T = TARGETS[provider];
  if (!T) { res.status(400).json({ error: "Provider không hỗ trợ qua proxy." }); return; }
  if (!key || !model) { res.status(400).json({ error: "Thiếu key hoặc model." }); return; }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 85000);
  try {
    const r = await fetch(T.url, {
      method: "POST",
      headers: T.headers(key),
      body: JSON.stringify(T.body({ model, system, messages })),
      signal: ctrl.signal,
    });
    // M7 (02/12/2026): gioi han phan hoi 1MB — doc theo stream, dung ngay khi vuot qua.
    // (max_tokens giu 2048 nen phan hoi that chi ~vai chuc KB.)
    const MAX_BYTES = 1 * 1024 * 1024;
    let text = "";
    if (r.body) {
      const reader = r.body.getReader();
      const chunks = [];
      let total = 0;
      let quaGioiHan = false;
      while (!quaGioiHan) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) { quaGioiHan = true; break; }
        chunks.push(value);
      }
      if (quaGioiHan) {
        try { await reader.cancel(); } catch (e) {}
        clearTimeout(timer);
        res.status(413).json({ error: "Phan hoi vuot qua 1MB." });
        return;
      }
      text = Buffer.concat(chunks).toString("utf8");
    }
    clearTimeout(timer);
    res.status(r.status);
    res.setHeader("Content-Type", "application/json");
    res.send(text);
  } catch (e) {
    clearTimeout(timer);
    res.status(502).json({ error: "Proxy không kết nối được tới provider." });
  }
};
