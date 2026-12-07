"use strict";
/* ============================================================
 * Trade.2026 — tools/test-step1-present-only.js
 * Kiểm thử đơn vị & tích hợp cho Bước 0 + Bước 1:
 *  - Cổng ship mean netR + bootstrap 95% CI + holdout 60/40 có purge biên
 *  - Bỏ điền 50 trung tính -> null + missing[] + nullReasons{} + evidence[]
 *  - Loại bỏ kết quả dry-run khỏi eval (File 06 §1.5)
 *  - KT trọng số 0 (chặn lỗi KT >= 91.67 tự SEND) cho tới khi AUC > 0.55 CI > 0.5
 *  - Luật present-only (>= 2 cảm biến có mặt, cùng chiều, vượt ngưỡng calibrate)
 *  - Giữ đầy đủ counterfactual cho các lệnh bị DROP & tách bạch grossWin vs netWin
 *
 * Chạy: node tools/test-step1-present-only.js
 * ============================================================ */

const fs = require("fs");
const path = require("path");
const policy = require("./present-only-policy.js");
const replay = require("./replay-evals.js");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass++;
    console.log("  PASS " + name);
  } else {
    fail++;
    failures.push(name);
    console.log("  FAIL " + name + (detail != null ? " — " + detail : ""));
  }
}

function eq(actual, expected, name) {
  ok(actual === expected, name, `got=${JSON.stringify(actual)} want=${JSON.stringify(expected)}`);
}

async function main() {
  console.log("== [1] Bước 0: Toán thống kê, ROC-AUC, Bootstrap CI & Holdout 60/40 Purge ==");
  {
    eq(policy.PRE_REGISTRATION.definitions.minPresentSensors, 2, "Pre-register minPresentSensors = 2");
    eq(policy.PRE_REGISTRATION.definitions.holdoutTrainRatio, 0.6, "Pre-register holdoutTrainRatio = 0.6");
    eq(policy.PRE_REGISTRATION.snapshots["2026-12-07"].expectedN, 144, "Snapshot 2026-12-07 ghim đúng n=144");
    eq(policy.PRE_REGISTRATION.snapshots["2026-12-06"].expectedN, 141, "Snapshot 2026-12-06 ghim đúng n=141");

    // ROC-AUC kiểm tra biên & đồng hạng
    const aucPerfect = policy.rocAuc([
      { score: 10, label: 0 },
      { score: 20, label: 0 },
      { score: 80, label: 1 },
      { score: 90, label: 1 },
    ]);
    eq(aucPerfect, 1, "rocAuc tách hoàn hảo = 1.0");

    const aucInverse = policy.rocAuc([
      { score: 90, label: 0 },
      { score: 85, label: 0 },
      { score: 20, label: 1 },
      { score: 10, label: 1 },
    ]);
    eq(aucInverse, 0, "rocAuc ngược hoàn toàn = 0.0");

    const aucTied = policy.rocAuc([
      { score: 50, label: 0 },
      { score: 50, label: 1 },
      { score: 50, label: 0 },
      { score: 50, label: 1 },
    ]);
    eq(aucTied, 0.5, "rocAuc đồng hạng toàn bộ = 0.5");

    // Bootstrap tất định theo seed
    const samplePos = [0.25, 0.4, 0.35, 0.5, 0.3, 0.45, 0.2, 0.6, 0.33, 0.28];
    const b1 = policy.bootstrapMeanCI(samplePos, { seed: 42, iterations: 2000 });
    const b2 = policy.bootstrapMeanCI(samplePos, { seed: 42, iterations: 2000 });
    eq(JSON.stringify(b1), JSON.stringify(b2), "bootstrapMeanCI tái lập y hệt với cùng seed");
    ok(b1.mean > 0 && b1.ci95[0] > 0, "bootstrapMeanCI mẫu dương có CI95 loại trừ 0", JSON.stringify(b1));

    const sampleNeg = [-0.4, -0.3, -0.5, -0.2, -0.35, -0.45, -0.25, -0.6];
    const bNeg = policy.bootstrapMeanCI(sampleNeg, { seed: 42, iterations: 2000 });
    ok(bNeg.mean < 0 && bNeg.ci95[1] < 0, "bootstrapMeanCI mẫu âm có CI95 nằm hẳn dưới 0", JSON.stringify(bNeg));

    // Holdout 60/40 + purge chồng lấn qua biên
    const t0 = 1790000000000;
    const recs = [];
    for (let i = 0; i < 10; i++) {
      // Lệnh thứ 5 (cuối tập train 60% = index 5) đóng muộn 40 phút -> lệnh index 6 (cách 10') phải bị purge!
      const tsVao = t0 + i * 10 * 60e3;
      const settleAt = i === 5 ? tsVao + 40 * 60e3 : tsVao + 5 * 60e3;
      recs.push({ id: `S-${i}`, tsVao, ketQua: { r: 0.1, netR: -0.1, at: settleAt } });
    }
    const sp = policy.splitHoldoutChronological(recs, { trainRatio: 0.6 });
    eq(sp.train.length, 6, "Holdout 60/40: train nhận đúng 6/10 mẫu đầu");
    eq(sp.purgedBoundaryN, 3, "Holdout 60/40: purge đúng 3 mẫu holdout mở trước khi lệnh cuối của train đóng");
    eq(sp.holdout.length, 1, "Holdout 60/40: còn lại 1 mẫu holdout hoàn toàn sau trainMaxSettleTs");
  }

  console.log("== [2] Bước 1: Bỏ điền 50 + Phân loại Null-Reason chính xác + Loại dry-run ==");
  {
    const byCoin = new Map([
      ["BTC", { w: [{ id: "w1", t: "w", coin: "BTC", side: "BUY", usd: 250000, ts: 1000000 - 5 * 60e3 }], l: [] }],
      ["DYDX", { w: [], l: [] }],
    ]);
    const flowFn = (map, c, ts) => replay.flowScore(map, c, ts);

    // 2.1 Feed chết
    const fDead = policy.evaluateFlowSensor({ coin: "BTC", side: "long", tsVao: 1000000 }, { feedDead: true, byCoin, flowScoreFn: flowFn });
    eq(fDead.score, null, "Flow feed chết -> score = null (không điền 50)");
    eq(fDead.nullReason, policy.NULL_REASONS.FEED_DEAD, "Flow feed chết -> nullReason = feed_dead");

    // 2.2 Coin ngoài danh sách 6 coin
    const fUntracked = policy.evaluateFlowSensor({ coin: "MSTRB", side: "long", tsVao: 1000000 }, { feedDead: false, byCoin, flowScoreFn: flowFn });
    eq(fUntracked.score, null, "Coin ngoài kho flow -> score = null (không điền 50)");
    eq(fUntracked.nullReason, policy.NULL_REASONS.COIN_UNTRACKED, "Coin ngoài kho flow -> nullReason = coin_untracked");

    // 2.3 Coin có trong kho (DYDX) nhưng 30' không có sự kiện >= $100K
    const fQuiet = policy.evaluateFlowSensor({ coin: "DYDX", side: "short", tsVao: 1000000 }, { feedDead: false, byCoin, flowScoreFn: flowFn });
    eq(fQuiet.score, null, "Coin trong kho nhưng 30' rỗng -> score = null (không điền 50)");
    eq(fQuiet.nullReason, policy.NULL_REASONS.NO_EVENT_30M_GT_100K, "Coin trong kho nhưng 30' rỗng -> nullReason = no_event_30m_gt_100k");
    eq(fQuiet.raw.coinTracked, true, "fQuiet giữ cờ coinTracked = true để Bước 3 đo riêng");

    // 2.4 Flow stale > 45'
    const fStale = policy.evaluateFlowSensor(
      { coin: "BTC", side: "long", tsVao: 1000000 + 60 * 60e3 },
      { feedDead: false, staleAtMs: 1000000, byCoin, flowScoreFn: flowFn }
    );
    eq(fStale.score, null, "Flow trạm stale > 45' -> score = null");
    eq(fStale.nullReason, policy.NULL_REASONS.STALE_SOURCE, "Flow stale -> nullReason = stale_source");

    // 2.5 Flow thật cùng chiều
    const fReal = policy.evaluateFlowSensor({ coin: "BTC", side: "long", tsVao: 1000000 }, { feedDead: false, byCoin, flowScoreFn: flowFn });
    eq(fReal.score, 85, "Flow BUY 100% cho lệnh LONG -> score = 50 + 70/2 = 85");
    eq(fReal.nullReason, null, "Flow thật có dữ liệu -> nullReason = null");

    // 2.6 News: dry-run bị loại khỏi eval (File 06 §1.5)
    const nDry = policy.evaluateNewsSensor(
      { coin: "BTC", side: "long", tsVao: 2000000 },
      {
        hasFeedOrTriage: true,
        hasAssessments: true,
        coverageStartTs: 1500000,
        assessments: [
          { ts: 1990000, clusterId: "c-dry", importance: "A", direction: "risk-on", confidence: 0.9, magnitude: 0.9, dryRun: true, model: "dry-run" },
        ],
        triageRows: [],
      }
    );
    eq(nDry.score, null, "Assessment dry-run bị loại khỏi eval -> score = null");
    eq(nDry.nullReason, policy.NULL_REASONS.DRY_RUN_EXCLUDED, "Assessment dry-run -> nullReason = dry_run_excluded");

    // 2.7 News: trước ngày bắt đầu thu log trạm
    const nBefore = policy.evaluateNewsSensor(
      { coin: "BTC", side: "long", tsVao: 1400000 },
      { hasFeedOrTriage: true, hasAssessments: false, coverageStartTs: 1500000, assessments: [], triageRows: [] }
    );
    eq(nBefore.nullReason, policy.NULL_REASONS.BEFORE_NEWS_START, "Tín hiệu trước mốc thu tin -> before_news_collection_start");

    // 2.8 News: có triage A/B nhưng chưa chạy model synthesis Wave 2
    const nUnassessed = policy.evaluateNewsSensor(
      { coin: "BTC", side: "long", tsVao: 2000000 },
      {
        hasFeedOrTriage: true,
        hasAssessments: false,
        coverageStartTs: 1500000,
        assessments: [],
        triageRows: [{ ts: 1980000, importance: "B", category: "macro_fed", model: "mistral-small-latest" }],
      }
    );
    eq(nUnassessed.nullReason, policy.NULL_REASONS.UNASSESSED_TRIAGE, "Có triage A/B chưa qua Wave 2 -> unassessed_triage_needs_wave2_model");

    // 2.9 News: nhận định model thật hạng A ngược chiều conf >= 0.7 -> kích hoạt VETO tin tức
    const nVeto = policy.evaluateNewsSensor(
      { coin: "BTC", side: "long", tsVao: 2000000 },
      {
        hasFeedOrTriage: true,
        hasAssessments: true,
        coverageStartTs: 1500000,
        assessments: [
          { ts: 1990000, clusterId: "c-fed-shock", importance: "A", direction: "risk-off", confidence: 0.85, magnitude: 0.9, dryRun: false, model: "mistral-large-latest" },
        ],
        triageRows: [],
      }
    );
    ok(nVeto.veto != null && nVeto.veto.type === "tin_tuc", "Tin hạng A risk-off conf 0.85 ngược LONG -> VETO tin_tuc");
    ok(nVeto.score < 20, "Điểm Tin ngược chiều mạnh < 20", String(nVeto.score));
  }

  console.log("== [3] Bước 1: KT trọng số 0 + Luật Present-Only + Cổng thăng cấp KT AUC ==");
  {
    // Tạo tập train 30 mẫu mà KT nhiễu (AUC ~ 0.5) -> KT KHÔNG được thăng cấp, giữ trọng số 0
    const trainNoise = [];
    for (let i = 0; i < 30; i++) {
      const win = i % 2 === 0;
      trainNoise.push({
        id: `TN-${i}`,
        coin: "BTC",
        side: "long",
        tsVao: 1000000 + i * 3600e3,
        diem: 75 + (i % 5) * 5, // không tương quan với win
        rr: 2,
        ketQua: { r: win ? 0.5 : -0.5, netR: win ? 0.3 : -0.7, at: 1000000 + i * 3600e3 + 900e3 },
      });
    }
    const emptySensors = () => ({
      flow: { score: null, nullReason: policy.NULL_REASONS.COIN_UNTRACKED, evidence: { luong: "flow", ref: null, missing: "coin_untracked" }, raw: {} },
      news: { score: null, nullReason: policy.NULL_REASONS.FEED_MISSING, evidence: { luong: "news", ref: null, missing: "feed_missing" }, raw: {} },
      derivs: { score: null, nullReason: policy.NULL_REASONS.NO_HISTORICAL_DERIVS, evidence: { luong: "derivs", ref: null, missing: "no_historical_funding_oi" }, raw: null },
    });
    const calNoise = policy.calibratePolicyOnTrain(trainNoise, emptySensors, { seed: 123 });
    eq(calNoise.ktPromoted, false, "KT nhiễu (AUC ~ 0.5) -> ktPromoted = false");
    eq(calNoise.ktWeight, 0, "KT nhiễu -> ktWeight = 0");

    // Tín hiệu có KT = 98 (trước đây Wave 1 tự SEND vì >= 91.67) nhưng chỉ có 1 cảm biến Flow -> PHẢI DROP (insufficient_present_sensors)
    const sigHighKT = { id: "SIG-KT98", coin: "BTC", side: "long", tsVao: 9000000, diem: 98, rr: 2.5, ketQua: { r: -0.4, netR: -0.6, ketQua: "het_han" } };
    const oneSensorOnly = {
      flow: { score: 80, nullReason: null, evidence: { luong: "flow", ref: "flow:ok" }, raw: { hasData: true } },
      news: { score: null, nullReason: policy.NULL_REASONS.FEED_MISSING, evidence: { luong: "news", ref: null, missing: "feed_missing" }, raw: {} },
      derivs: { score: null, nullReason: policy.NULL_REASONS.NO_HISTORICAL_DERIVS, evidence: { luong: "derivs", ref: null, missing: "no_historical_funding_oi" }, raw: null },
    };
    const dec1 = policy.decideSignalPresentOnly(sigHighKT, oneSensorOnly, null, calNoise);
    eq(dec1.decision, "DROP", "KT=98 nhưng chỉ có 1 cảm biến (Flow) -> DROP, chặn dứt điểm lỗi KT>=91.67 tự SEND");
    eq(dec1.dropReason, "insufficient_present_sensors", "dropReason ghi rõ insufficient_present_sensors");
    eq(dec1.scores.total, null, "Chưa đủ 2 cảm biến -> scores.total = null (không bịa tổng)");
    eq(dec1.missing.length, 2, "missing[] ghi đúng ['news','derivs']");

    // Khi có đủ 2 cảm biến (Flow + News) cùng chiều (>50) và đều vượt ngưỡng 57.5 -> SEND!
    const twoAlignedPass = {
      flow: { score: 72, nullReason: null, evidence: { luong: "flow", ref: "flow:72" }, raw: { hasData: true } },
      news: { score: 68, nullReason: null, evidence: { luong: "news", ref: "news:68" }, raw: {} },
      derivs: { score: null, nullReason: policy.NULL_REASONS.NO_HISTORICAL_DERIVS, evidence: { luong: "derivs", ref: null, missing: "no_historical_funding_oi" }, raw: null },
    };
    const decSend = policy.decideSignalPresentOnly(sigHighKT, twoAlignedPass, null, calNoise);
    eq(decSend.decision, "SEND", "Flow=72 + News=68 (>= 57.5, cùng chiều) -> SEND");
    eq(decSend.presentCount, 2, "presentCount = 2 (mẫu số = số cảm biến có mặt)");
    eq(decSend.scores.total, 70, "scores.total = trung bình của 2 cảm biến có mặt (72+68)/2 = 70");
    eq(decSend.evidence.length, 4, "evidence[] đủ 4 luồng (kt, flow, news, derivs)");

    // Cùng chiều (>50) nhưng chỉ 1 cảm biến vượt ngưỡng -> WATCH
    const twoAlignedPartial = {
      flow: { score: 72, nullReason: null, evidence: { luong: "flow", ref: "flow:72" }, raw: { hasData: true } },
      news: { score: 54, nullReason: null, evidence: { luong: "news", ref: "news:54" }, raw: {} },
      derivs: { score: null, nullReason: policy.NULL_REASONS.NO_HISTORICAL_DERIVS, evidence: { luong: "derivs", ref: null, missing: "no_historical_funding_oi" }, raw: null },
    };
    const decWatch = policy.decideSignalPresentOnly(sigHighKT, twoAlignedPartial, null, calNoise);
    eq(decWatch.decision, "WATCH", "2 cảm biến cùng chiều (>50) nhưng chỉ 1 vượt ngưỡng -> WATCH");

    // 2 cảm biến ngược chiều nhau (Flow=75 ủng hộ, News=32 chống lại) -> DROP (sensor_direction_conflict)
    const twoConflict = {
      flow: { score: 75, nullReason: null, evidence: { luong: "flow", ref: "flow:75" }, raw: { hasData: true } },
      news: { score: 32, nullReason: null, evidence: { luong: "news", ref: "news:32" }, raw: {} },
      derivs: { score: null, nullReason: policy.NULL_REASONS.NO_HISTORICAL_DERIVS, evidence: { luong: "derivs", ref: null, missing: "no_historical_funding_oi" }, raw: null },
    };
    const decConflict = policy.decideSignalPresentOnly(sigHighKT, twoConflict, null, calNoise);
    eq(decConflict.decision, "DROP", "2 cảm biến ngược chiều (75 vs 32) -> DROP");
    eq(decConflict.dropReason, "sensor_direction_conflict", "dropReason = sensor_direction_conflict");

    // Cổng sàn KT < 70 vẫn chặn dù 2 cảm biến đẹp
    const sigLowKT = { ...sigHighKT, id: "SIG-KT65", diem: 65 };
    const decFloor = policy.decideSignalPresentOnly(sigLowKT, twoAlignedPass, null, calNoise);
    eq(decFloor.decision, "DROP", "KT=65 < 70 bị chặn ở cổng sàn");
    eq(decFloor.dropReason, "floor_gate_fail", "dropReason = floor_gate_fail");

    // Khi KT có AUC thực sự mạnh (> 0.55 với CI95 > 0.5 trên tập train đủ lớn) -> KT tự động được thăng cấp
    const trainStrongKT = [];
    for (let i = 0; i < 60; i++) {
      const high = i >= 30;
      const win = high ? (i % 5 !== 0) : (i % 5 === 0); // 80% win khi KT cao, 20% win khi KT thấp -> AUC ~ 0.84
      trainStrongKT.push({
        id: `TS-${i}`,
        coin: "BTC",
        side: "long",
        tsVao: 2000000 + i * 3600e3,
        diem: high ? 88 + (i % 6) : 71 + (i % 5),
        rr: 2,
        ketQua: { r: win ? 1.2 : -0.4, netR: win ? 1.0 : -0.6, at: 2000000 + i * 3600e3 + 900e3 },
      });
    }
    const calStrong = policy.calibratePolicyOnTrain(trainStrongKT, emptySensors, { seed: 123 });
    eq(calStrong.ktPromoted, true, "KT có AUC ~0.84 (CI95 > 0.5) trên train -> ktPromoted = true");
    eq(calStrong.ktWeight, 1, "KT đạt chuẩn AUC -> ktWeight = 1");
  }

  console.log("== [4] Counterfactual DROP, False Gross Wins & Cổng Ship Bước 0 ==");
  {
    const mockDecisions = [
      // SEND: 1 ca thắng gộp nhưng lỗ ròng (false gross win: r=+0.10, netR=-0.12), 1 ca lỗ cả hai
      {
        decision: "SEND",
        dropReason: null,
        nullReasons: { flow: "present", news: "present", derivs: "no_historical_funding_oi" },
        outcome: { r: 0.1, netR: -0.12, win: true, netWin: false, ketQua: "het_han" },
      },
      {
        decision: "SEND",
        dropReason: null,
        nullReasons: { flow: "present", news: "present", derivs: "no_historical_funding_oi" },
        outcome: { r: -0.3, netR: -0.52, win: false, netWin: false, ketQua: "het_han" },
      },
      // DROP: giữ counterfactual của 1 lệnh thắng lớn (+2R / +1.78 netR) bị loại do thiếu cảm biến
      {
        decision: "DROP",
        dropReason: "insufficient_present_sensors",
        nullReasons: { flow: "coin_untracked", news: "before_news_collection_start", derivs: "no_historical_funding_oi" },
        outcome: { r: 2.0, netR: 1.78, win: true, netWin: true, ketQua: "thang" },
      },
    ];
    const sum = policy.summarizeDecisions(mockDecisions, { seed: 99 });
    eq(sum.baseline.falseGrossWins, 1, "Đếm đúng 1 ca thắng gộp giả (r>0 nhưng netR<=0)");
    eq(sum.decisions.SEND.winRateGrossPct, 50, "SEND winRate gộp = 50% (1/2)");
    eq(sum.decisions.SEND.winRateNetPct, 0, "SEND winRate ròng = 0% (0/2)");
    eq(sum.dropCounterfactual.totalDropped, 1, "dropCounterfactual ghi đủ tổng DROP = 1");
    eq(sum.dropCounterfactual.droppedGrossWins, 1, "dropCounterfactual giữ được lệnh thắng bị DROP");
    eq(sum.dropCounterfactual.droppedNetWins, 1, "dropCounterfactual giữ được lệnh lãi ròng bị DROP");
    eq(sum.shipGateStep0.passed, false, "Cổng Bước 0 chặn đúng khi SEND meanNetR âm");
  }

  console.log("== [5] Tích hợp trên kho dữ liệu thật (nếu có trong data/) & Kiểm chứng bất biến chỉ-đọc ==");
  const jPath = path.join(DATA_DIR, ".journal-247-store.json");
  if (fs.existsSync(jPath)) {
    const statBefore = fs.statSync(jPath).mtimeMs;
    const r144 = await replay.runReplay({ n: null, freeze: "2026-12-07" });
    const r141 = await replay.runReplay({ n: null, freeze: "2026-12-06" });
    const r30 = await replay.runReplay({ n: 30, freeze: "2026-12-07" });
    const statAfter = fs.statSync(jPath).mtimeMs;

    eq(r144.summary.meta.sampleN, 144, "Kho thật freeze=2026-12-07 trả đúng n=144");
    eq(r141.summary.meta.sampleN, 141, "Kho thật freeze=2026-12-06 trả đúng n=141");
    eq(r30.summary.meta.sampleN, 30, "Kho thật n=30 trả đúng 30 mẫu cuối");
    eq(r144.summary.calibrationTrain60.ktWeight, 0, "Trên kho thật n=144, KT không qua cổng AUC>0.55 nên ktWeight=0");
    eq(statBefore, statAfter, "replay-evals tuyệt đối chỉ đọc, không chạm mtime .journal-247-store.json");

    // Kiểm tra ghim freeze chặn bản ghi tương lai mới phát sinh
    const fakeFuture = [
      ...replay.loadJournal(jPath),
      {
        id: "BTC-long-9999999999999",
        coin: "BTC",
        side: "long",
        loai: "that",
        tsVao: 9999999999999,
        giaVao: 100000,
        sl: 99000,
        tp: 102000,
        rr: 2,
        diem: 85,
        ketQua: { ketQua: "thang", r: 2, netR: 1.8, at: 9999999999999 + 300e3 },
      },
    ];
    const rPinned = await replay.runReplay({ journal: fakeFuture, n: null, freeze: "2026-12-07" });
    eq(rPinned.summary.meta.sampleN, 144, "Freeze 2026-12-07 lọc bỏ bản ghi mới phát sinh sau mốc đóng băng");
  } else {
    console.log("  SKIP [5] không thấy .journal-247-store.json trong data/");
  }

  console.log(`\nKết quả test Bước 0 + Bước 1: ${pass} pass, ${fail} fail`);
  if (fail > 0) {
    console.error("Các mục FAIL:", failures);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("TEST CRASH:", e);
  process.exit(1);
});
