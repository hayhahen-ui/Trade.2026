/* ============================================================
 * Trade.2026 — News Fusion Agent / Wave 2: tạo Mistral agent
 * Tạo agent (mistral-large-latest + web_search) rồi in
 * MISTRAL_NEWS_AGENT_ID=... để dán vào /etc/trade-news.env.
 *
 *   node tools/create-news-agent.js              # tạo thật (cần MISTRAL_API_KEY)
 *   node tools/create-news-agent.js --dry-run    # chỉ in payload, không gọi mạng
 *
 * Không bao giờ ghi file .env, không log key.
 * ============================================================ */
"use strict";

const DEFAULT_MODEL = "mistral-large-latest";
const AGENT_NAME = "Trade2026 News Synthesis";
const AGENT_DESCRIPTION =
  "Tổng hợp cụm tin crypto thành nhận định risk-on/risk-off ngắn hạn cho bot cảnh báo giá Trade.2026.";
const AGENT_INSTRUCTIONS =
  "Bạn là bộ tổng hợp tin tức thị trường crypto cho bot cảnh báo giá. " +
  "Với mỗi cụm tin được đưa, đánh giá tác động NGẮN HẠN lên giá BTC/ETH/SOL và trả về " +
  "đúng một JSON: {\"direction\":\"risk-on|risk-off\",\"magnitude\":0..1,\"confidence\":0..1," +
  "\"horizon\":\"1h|4h|1d\",\"summary_vi\":\"<=40 từ\"}. " +
  "Dùng web_search khi cần xác minh số liệu hoặc bối cảnh còn thiếu. Không trả thêm chữ ngoài JSON.";

function buildAgentPayload(opts = {}) {
  return {
    model: opts.model || DEFAULT_MODEL,
    name: AGENT_NAME,
    description: AGENT_DESCRIPTION,
    instructions: AGENT_INSTRUCTIONS,
    tools: [{ type: "web_search" }],
    completion_args: { temperature: 0 },
  };
}

async function createAgent(opts = {}) {
  const key = opts.apiKey || process.env.MISTRAL_API_KEY;
  if (!key) { const e = new Error("MISSING_KEY"); e.code = "MISSING_KEY"; throw e; }
  const res = await fetch((opts.baseUrl || "https://api.mistral.ai") + "/v1/agents", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify(buildAgentPayload(opts)),
    signal: AbortSignal.timeout(opts.timeoutMs || 30000),
  });
  const text = await res.text();
  if (!res.ok) {
    const e = new Error("HTTP " + res.status + " " + text.slice(0, 300));
    e.status = res.status;
    throw e;
  }
  return JSON.parse(text);
}

async function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const payload = buildAgentPayload();
  if (dryRun) {
    console.log("DRY-RUN — payload sẽ POST /v1/agents (không gọi mạng):");
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  }
  if (!process.env.MISTRAL_API_KEY) {
    console.error("Thiếu MISTRAL_API_KEY — chạy với --dry-run để xem payload, hoặc export key rồi chạy lại.");
    return 1;
  }
  const agent = await createAgent();
  if (!agent || !agent.id) {
    console.error("Phản hồi không có id: " + JSON.stringify(agent).slice(0, 300));
    return 1;
  }
  console.log("Đã tạo agent: " + agent.id + " (" + (agent.model || payload.model) + ", web_search)");
  console.log("Dán vào /etc/trade-news.env (quyền 600):");
  console.log("MISTRAL_NEWS_AGENT_ID=" + agent.id);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { console.error("FATAL:", e && e.stack ? e.stack : e); process.exit(2); });
}

module.exports = { DEFAULT_MODEL, AGENT_NAME, buildAgentPayload, createAgent, main };
