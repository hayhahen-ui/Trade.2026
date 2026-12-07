"use strict";
/* ============================================================
 * Trade.2026 — tools/present-only-policy.js
 * Bước 0 (Cổng ship mean netR + Pre-registration đóng băng 07/12/2026)
 * & Bước 1 (KT trọng số 0 + Luật present-only + Null-reason logging)
 *
 * Ranh giới bất biến (Brief §2 & File 06 §3, §7):
 *  - CHỈ ĐỌC & TÍNH TOÁN THUẦN (pure / offline eval) — không gửi tin,
 *    không đặt lệnh, không sửa engine/journal/dispatcher.
 *  - Bỏ điền 50 trung tính: cảm biến thiếu dữ liệu -> score = null,
 *    ghi vào missing[] + nullReasons{} + evidence[].
 *  - KT giữ trọng số 0 (chỉ làm cổng sàn KT >= 70 & RR >= 2) cho tới khi
 *    ROC-AUC > 0.55 với bootstrap CI 95% loại trừ 0.5 trên tập calibrate
 *    theo thời gian.
 *  - Luật v1 present-only: mẫu số = số cảm biến CÓ MẶT (ngoài KT khi KT w=0);
 *    yêu cầu >= 2 cảm biến có mặt, cùng chiều (> 50), mỗi cảm biến vượt
 *    ngưỡng riêng đã calibrate. Vẫn log đầy đủ DROP để giữ counterfactual.
 * ============================================================ */

/* ---------- 0. Pre-registration đóng băng (Bước 0 — 07/12/2026) ---------- */
const PRE_REGISTRATION = Object.freeze({
  version: "step0-step1-2026-12-07",
  frozenDate: "2026-12-07",
  snapshots: Object.freeze({
    "2026-12-07": Object.freeze({
      maxTsVao: 1796601167464, // XAUT-long-1796601167464 (06:52:47 07/12/2026 VN)
      lastId: "XAUT-long-1796601167464",
      expectedN: 144,
      refWinRateGrossPct: 41.7,
      refWinRateNetPct: 25.9,
      refMeanR: -0.083,
      refMeanNetR: -0.295,
      refPayoffGross: 0.789,
      noteBreakevenGrossPct: 55.9, // Hòa vốn GỘP (mean r = 0 trước phí), KHÔNG phải hòa vốn ròng!
      noteBreakevenNetPct: 90.0,   // Hòa vốn RÒNG thực trên n=144 nếu giữ phân phối het_han 15m
    }),
    "2026-12-06": Object.freeze({
      maxTsVao: 1796467971912, // TAO-short-1796467971912 (17:52:51 05/12/2026 VN — mẫu replay 06/12)
      lastId: "TAO-short-1796467971912",
      expectedN: 141,
    }),
  }),
  definitions: Object.freeze({
    sampleFilter: 'loai === "that" && ketQua != null && typeof ketQua.r === "number"',
    grossWin: "ketQua.r > 0 (đóng băng để đối chiếu tham chiếu SEND đúng / baseline)",
    netWin: "typeof ketQua.netR === 'number' && ketQua.netR > 0 (báo cáo song song sau phí)",
    primaryShipGate: "holdout 40% theo thời gian: SEND meanNetR > 0 VÀ bootstrap 95% CI cận dưới > 0",
    ktPromotionGate: "ROC-AUC(KT -> grossWin) > 0.55 VÀ bootstrap 95% CI cận dưới > 0.50",
    minPresentSensors: 2,
    floorGate: { minKT: 70, minRR: 2 },
    holdoutTrainRatio: 0.6,
    bootstrapIterations: 5000,
    aucBootstrapIterations: 2000,
    randomSeed: 20261207,
    defaultSensorThreshold: 57.5, // tương đương |rawScore| >= 15 trên thang [-100..+100]
    calibrationGrid: [52.5, 55.0, 57.5, 60.0, 62.5, 65.0],
    minSamplesToCalibrateSensor: 10,
  }),
});

const NULL_REASONS = Object.freeze({
  FEED_DEAD: "feed_dead",
  FEED_MISSING: "feed_missing",
  STALE_SOURCE: "stale_source",
  COIN_UNTRACKED: "coin_untracked",
  NO_EVENT_30M_GT_100K: "no_event_30m_gt_100k",
  BEFORE_NEWS_START: "before_news_collection_start",
  NO_AB_NEWS_60M: "no_ab_news_60m",
  UNASSESSED_TRIAGE: "unassessed_triage_needs_wave2_model",
  DRY_RUN_EXCLUDED: "dry_run_excluded",
  NO_HISTORICAL_DERIVS: "no_historical_funding_oi",
});

/* ---------- 1. Toán thống kê thuần & RNG tất định ---------- */
function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round(x, digits = 3) {
  if (typeof x !== "number" || !Number.isFinite(x)) return null;
  const f = Math.pow(10, digits);
  return Math.round(x * f) / f;
}

function meanNums(arr) {
  const nums = (arr || []).filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!nums.length) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function wilsonCI(k, n, z = 1.96) {
  if (!n || n <= 0) return [null, null];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

/* Mann-Whitney U / Wilcoxon rank-sum ROC-AUC (xử lý đồng hạng 0.5).
 * pairs: [{ score: number, label: 0|1|boolean }] */
function rocAuc(pairs) {
  const valid = (pairs || []).filter(
    (p) => p && typeof p.score === "number" && Number.isFinite(p.score) && (p.label === 0 || p.label === 1 || typeof p.label === "boolean")
  );
  const pos = [];
  const neg = [];
  for (const p of valid) {
    if (p.label === 1 || p.label === true) pos.push(p.score);
    else neg.push(p.score);
  }
  if (!pos.length || !neg.length) return null;
  const all = valid
    .map((p) => ({ s: p.score, y: p.label === 1 || p.label === true ? 1 : 0 }))
    .sort((a, b) => a.s - b.s);
  let rankSumPos = 0;
  let i = 0;
  while (i < all.length) {
    let j = i + 1;
    while (j < all.length && all[j].s === all[i].s) j++;
    const avgRank = (i + 1 + j) / 2; // 1-indexed average rank for ties
    let posInTie = 0;
    for (let k = i; k < j; k++) if (all[k].y === 1) posInTie++;
    rankSumPos += posInTie * avgRank;
    i = j;
  }
  const n1 = pos.length;
  const n0 = neg.length;
  const u = rankSumPos - (n1 * (n1 + 1)) / 2;
  return u / (n1 * n0);
}

/* Percentile bootstrap 95% CI cho trung bình số học. */
function bootstrapMeanCI(values, opts = {}) {
  const nums = (values || []).filter((v) => typeof v === "number" && Number.isFinite(v));
  const n = nums.length;
  if (!n) return { n: 0, mean: null, ci95: [null, null] };
  const m = meanNums(nums);
  if (n === 1) return { n: 1, mean: m, ci95: [m, m] };
  const B = opts.iterations || PRE_REGISTRATION.definitions.bootstrapIterations;
  const rng = mulberry32(opts.seed != null ? opts.seed : PRE_REGISTRATION.definitions.randomSeed);
  const means = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += nums[Math.floor(rng() * n)];
    }
    means[b] = sum / n;
  }
  means.sort();
  const loIdx = Math.max(0, Math.floor(0.025 * B));
  const hiIdx = Math.min(B - 1, Math.ceil(0.975 * B) - 1);
  return { n, mean: m, ci95: [means[loIdx], means[hiIdx]] };
}

/* Stratified / standard bootstrap 95% CI cho ROC-AUC. */
function bootstrapAucCI(pairs, opts = {}) {
  const valid = (pairs || []).filter(
    (p) => p && typeof p.score === "number" && Number.isFinite(p.score) && (p.label === 0 || p.label === 1 || typeof p.label === "boolean")
  );
  const auc = rocAuc(valid);
  if (auc == null || valid.length < 4) return { n: valid.length, auc, ci95: [null, null] };
  const B = opts.iterations || PRE_REGISTRATION.definitions.aucBootstrapIterations;
  const rng = mulberry32(opts.seed != null ? opts.seed : PRE_REGISTRATION.definitions.randomSeed + 17);
  const boot = [];
  const n = valid.length;
  for (let b = 0; b < B; b++) {
    const sub = new Array(n);
    for (let i = 0; i < n; i++) sub[i] = valid[Math.floor(rng() * n)];
    const a = rocAuc(sub);
    if (a != null) boot.push(a);
  }
  if (!boot.length) return { n, auc, ci95: [null, null] };
  boot.sort((a, b) => a - b);
  const loIdx = Math.max(0, Math.floor(0.025 * boot.length));
  const hiIdx = Math.min(boot.length - 1, Math.ceil(0.975 * boot.length) - 1);
  return { n, auc, ci95: [boot[loIdx], boot[hiIdx]] };
}

/* ---------- 2. Chia Holdout 60/40 theo thời gian + Purge ranh giới ---------- */
function splitHoldoutChronological(records, opts = {}) {
  const ratio = opts.trainRatio != null ? opts.trainRatio : PRE_REGISTRATION.definitions.holdoutTrainRatio;
  const sorted = (records || []).slice().sort((a, b) => a.tsVao - b.tsVao);
  if (sorted.length < 5) {
    return { train: sorted, holdout: [], purgedBoundaryN: 0, trainMaxSettleTs: null };
  }
  const nTrain = Math.max(1, Math.min(sorted.length - 1, Math.floor(sorted.length * ratio)));
  const train = sorted.slice(0, nTrain);
  const rawHoldout = sorted.slice(nTrain);
  // Purge: loại bỏ tín hiệu holdout đã mở TRƯỚC khi toàn bộ tập train ngã ngũ (chống rò nhãn qua biên)
  const horizonFallbackMs = (opts.horizonMin != null ? opts.horizonMin : 15) * 60 * 1000;
  let trainMaxSettleTs = 0;
  for (const r of train) {
    const settleTs = r.ketQua && typeof r.ketQua.at === "number" && r.ketQua.at > 0
      ? r.ketQua.at
      : r.tsVao + horizonFallbackMs;
    if (settleTs > trainMaxSettleTs) trainMaxSettleTs = settleTs;
  }
  const shouldPurge = opts.purgeBoundary !== false;
  const holdout = shouldPurge ? rawHoldout.filter((r) => r.tsVao >= trainMaxSettleTs) : rawHoldout;
  return {
    train,
    holdout,
    purgedBoundaryN: rawHoldout.length - holdout.length,
    trainMaxSettleTs,
  };
}

/* ---------- 3. Đọc chuẩn hóa từng cảm biến kèm Null-Reason ---------- */
function evaluateFlowSensor(signal, flowCtx) {
  const coin = String(signal.coin || "").toUpperCase();
  const side = String(signal.side || "").toLowerCase();
  if (!flowCtx || flowCtx.feedDead) {
    return {
      score: null,
      raw: { flowScore: null, hasData: false, coinTracked: false, nWhales: 0, nLiqs: 0 },
      nullReason: NULL_REASONS.FEED_DEAD,
      evidence: { luong: "flow", ref: null, missing: NULL_REASONS.FEED_DEAD },
    };
  }
  if (flowCtx.staleAtMs && signal.tsVao - flowCtx.staleAtMs > 45 * 60 * 1000) {
    return {
      score: null,
      raw: { flowScore: null, hasData: false, coinTracked: false, nWhales: 0, nLiqs: 0 },
      nullReason: NULL_REASONS.STALE_SOURCE,
      evidence: { luong: "flow", ref: null, missing: NULL_REASONS.STALE_SOURCE },
    };
  }
  const byCoin = flowCtx.byCoin;
  if (!byCoin || !byCoin.has(coin)) {
    return {
      score: null,
      raw: { flowScore: null, hasData: false, coinTracked: false, nWhales: 0, nLiqs: 0 },
      nullReason: NULL_REASONS.COIN_UNTRACKED,
      evidence: { luong: "flow", ref: null, missing: NULL_REASONS.COIN_UNTRACKED },
    };
  }
  const fr = flowCtx.flowScoreFn(byCoin, coin, signal.tsVao);
  if (!fr || !fr.hasData) {
    return {
      score: null,
      raw: {
        flowScore: 0,
        hasData: false,
        coinTracked: true,
        nWhales: 0,
        nLiqs: 0,
      },
      nullReason: NULL_REASONS.NO_EVENT_30M_GT_100K,
      evidence: { luong: "flow", ref: null, missing: NULL_REASONS.NO_EVENT_30M_GT_100K },
    };
  }
  const dirPts = side === "long" ? 50 + fr.score / 2 : 50 - fr.score / 2;
  return {
    score: round(dirPts, 2),
    raw: {
      flowScore: fr.score,
      hasData: true,
      coinTracked: true,
      nWhales: fr.nWhales,
      nLiqs: fr.nLiqs,
      whaleBuy: fr.whaleBuy ?? null,
      whaleSell: fr.whaleSell ?? null,
      liqLong: fr.liqLong ?? null,
      liqShort: fr.liqShort ?? null,
    },
    nullReason: null,
    evidence: {
      luong: "flow",
      ref: `flow-247:coin=${coin}:window=[${signal.tsVao - 30 * 60e3},${signal.tsVao}]:flowScore=${fr.score}:w=${fr.nWhales}:l=${fr.nLiqs}`,
    },
  };
}

function directionSignNews(direction) {
  if (direction === "risk-on" || direction === "bullish" || direction === "up") return 1;
  if (direction === "risk-off" || direction === "bearish" || direction === "down") return -1;
  return 0;
}

function evaluateNewsSensor(signal, newsCtx) {
  const side = String(signal.side || "").toLowerCase();
  const windowMs = ((newsCtx && newsCtx.windowMin) || 60) * 60 * 1000;
  if (!newsCtx || (!newsCtx.hasFeedOrTriage && !newsCtx.hasAssessments)) {
    return {
      score: null,
      veto: null,
      raw: { clusterId: null, importance: null, direction: null, confidence: null, note: NULL_REASONS.FEED_MISSING },
      nullReason: NULL_REASONS.FEED_MISSING,
      evidence: { luong: "news", ref: null, missing: NULL_REASONS.FEED_MISSING },
    };
  }
  const startTs = newsCtx.coverageStartTs;
  if (typeof startTs === "number" && Number.isFinite(startTs) && signal.tsVao < startTs) {
    return {
      score: null,
      veto: null,
      raw: { clusterId: null, importance: null, direction: null, confidence: null, note: NULL_REASONS.BEFORE_NEWS_START },
      nullReason: NULL_REASONS.BEFORE_NEWS_START,
      evidence: { luong: "news", ref: null, missing: NULL_REASONS.BEFORE_NEWS_START },
    };
  }

  // 1) Xét các bản ghi news-assessment.jsonl trong cửa sổ [tsVao - 60', tsVao]
  const assessments = Array.isArray(newsCtx.assessments) ? newsCtx.assessments : [];
  const inWinAll = assessments.filter(
    (a) => a && typeof a.ts === "number" && a.ts <= signal.tsVao && a.ts >= signal.tsVao - windowMs && a.needsRetry !== true
  );
  // File 06 §1.5: output dry-run gắn cờ + LOẠI KHỎI EVAL
  const realAssessed = inWinAll.filter((a) => a.dryRun !== true && a.model !== "dry-run" && a.model !== "rule-fallback");
  if (realAssessed.length > 0) {
    // Chọn cụm mạnh nhất (ưu tiên A > B, rồi confidence cao nhất, mới nhất)
    const ranked = realAssessed.slice().sort((a, b) => {
      const impA = a.importance === "A" ? 2 : a.importance === "B" ? 1 : 0;
      const impB = b.importance === "A" ? 2 : b.importance === "B" ? 1 : 0;
      if (impB !== impA) return impB - impA;
      if ((b.confidence || 0) !== (a.confidence || 0)) return (b.confidence || 0) - (a.confidence || 0);
      return b.ts - a.ts;
    });
    const best = ranked[0];
    const dSign = directionSignNews(best.direction);
    const sideSign = side === "long" ? 1 : -1;
    const aligned = dSign * sideSign; // +1 cùng chiều, -1 ngược chiều, 0 trung lập
    const conf = Math.max(0, Math.min(1, Number(best.confidence) || 0));
    const mag = Math.max(0, Math.min(1, Number(best.magnitude) || 0.5));
    // VETO tin tức: tin hạng A ngược chiều lệnh với confidence >= 0.7
    let veto = null;
    if (best.importance === "A" && aligned < 0 && conf >= 0.7) {
      veto = {
        type: "tin_tuc",
        clusterId: best.clusterId || null,
        importance: best.importance,
        direction: best.direction,
        confidence: conf,
        ts: best.ts,
      };
    }
    const pts = aligned === 0 ? 50 : 50 + aligned * 50 * conf * (0.5 + 0.5 * mag);
    return {
      score: round(pts, 2),
      veto,
      raw: {
        clusterId: best.clusterId || null,
        importance: best.importance || null,
        direction: best.direction || null,
        confidence: conf,
        magnitude: mag,
        model: best.model || null,
      },
      nullReason: null,
      evidence: {
        luong: "news",
        ref: `news-assessment:${best.clusterId || best.ts}:imp=${best.importance}:dir=${best.direction}:conf=${conf}`,
      },
    };
  }
  if (inWinAll.length > 0) {
    return {
      score: null,
      veto: null,
      raw: { clusterId: inWinAll[0].clusterId || null, dryRun: true, note: NULL_REASONS.DRY_RUN_EXCLUDED },
      nullReason: NULL_REASONS.DRY_RUN_EXCLUDED,
      evidence: { luong: "news", ref: null, missing: NULL_REASONS.DRY_RUN_EXCLUDED },
    };
  }

  // 2) Không có assessment thật: kiểm tra news-triage.jsonl để tách rõ "không có tin A/B" vs "có tin A/B nhưng chưa chạy model Wave 2"
  const triageRows = Array.isArray(newsCtx.triageRows) ? newsCtx.triageRows : [];
  const nearAB = triageRows.filter(
    (t) =>
      t &&
      typeof t.ts === "number" &&
      t.ts <= signal.tsVao &&
      t.ts >= signal.tsVao - windowMs &&
      (t.importance === "A" || t.importance === "B") &&
      t.category !== "noise" &&
      t.dryRun !== true &&
      t.model !== "dry-run"
  );
  const reason = nearAB.length > 0 ? NULL_REASONS.UNASSESSED_TRIAGE : NULL_REASONS.NO_AB_NEWS_60M;
  return {
    score: null,
    veto: null,
    raw: {
      clusterId: null,
      importance: nearAB[0] ? nearAB[0].importance : null,
      triageABCount60m: nearAB.length,
      note: reason,
    },
    nullReason: reason,
    evidence: { luong: "news", ref: null, missing: reason },
  };
}

function evaluateDerivsSensor(signal, derivsCtx) {
  const side = String(signal.side || "").toLowerCase();
  const bySignal = derivsCtx && derivsCtx.bySignalId ? derivsCtx.bySignalId.get(signal.id) : null;
  const rawVal = bySignal != null ? bySignal : signal.derivs;
  if (!rawVal || typeof rawVal.score !== "number" || !Number.isFinite(rawVal.score)) {
    return {
      score: null,
      raw: null,
      nullReason: NULL_REASONS.NO_HISTORICAL_DERIVS,
      evidence: { luong: "derivs", ref: null, missing: NULL_REASONS.NO_HISTORICAL_DERIVS },
    };
  }
  const s = Math.max(-1, Math.min(1, rawVal.score));
  const dirPts = side === "long" ? 50 + s * 50 : 50 - s * 50;
  return {
    score: round(dirPts, 2),
    raw: rawVal,
    nullReason: null,
    evidence: {
      luong: "derivs",
      ref: `derivs:${signal.id}:score=${s}`,
    },
  };
}

/* ---------- 4. Calibrate KT AUC & ngưỡng từng cảm biến trên tập Train (60%) ---------- */
function calibratePolicyOnTrain(trainSignals, extractSensorsFn, opts = {}) {
  const defs = PRE_REGISTRATION.definitions;
  const seed = opts.seed != null ? opts.seed : defs.randomSeed;
  const grid = opts.calibrationGrid || defs.calibrationGrid;
  const minN = opts.minSamplesToCalibrateSensor != null ? opts.minSamplesToCalibrateSensor : defs.minSamplesToCalibrateSensor;
  const defaultThr = opts.defaultSensorThreshold != null ? opts.defaultSensorThreshold : defs.defaultSensorThreshold;

  // 1) Kiểm tra cổng thăng cấp KT: ROC-AUC > 0.55 với CI 95% loại trừ 0.5
  const ktPairsGross = [];
  const ktPairsNet = [];
  for (const s of trainSignals) {
    if (typeof s.diem === "number" && s.ketQua && typeof s.ketQua.r === "number") {
      ktPairsGross.push({ score: s.diem, label: s.ketQua.r > 0 ? 1 : 0 });
      if (typeof s.ketQua.netR === "number") {
        ktPairsNet.push({ score: s.diem, label: s.ketQua.netR > 0 ? 1 : 0 });
      }
    }
  }
  const ktBootGross = bootstrapAucCI(ktPairsGross, { seed });
  const ktBootNet = bootstrapAucCI(ktPairsNet, { seed: seed + 101 });
  const ktPromoted =
    ktBootGross.auc != null &&
    ktBootGross.auc > 0.55 &&
    ktBootGross.ci95[0] != null &&
    ktBootGross.ci95[0] > 0.5;

  // 2) Calibrate ngưỡng riêng từng cảm biến trên tập Train (tối đa hóa mean netR với score > 50)
  const sensorNames = ["flow", "news", "derivs"];
  if (ktPromoted) sensorNames.push("kt");

  const sensorSamples = { flow: [], news: [], derivs: [], kt: [] };
  for (const s of trainSignals) {
    const sens = extractSensorsFn(s);
    const netR = s.ketQua && typeof s.ketQua.netR === "number" ? s.ketQua.netR : s.ketQua.r;
    for (const name of sensorNames) {
      const val = name === "kt" ? s.diem : sens[name] && sens[name].score;
      if (typeof val === "number" && Number.isFinite(val) && typeof netR === "number") {
        sensorSamples[name].push({ score: val, netR, win: s.ketQua.r > 0 ? 1 : 0 });
      }
    }
  }

  const thresholds = {};
  const sensorCalibrationMeta = {};
  for (const name of ["flow", "news", "derivs", "kt"]) {
    const arr = sensorSamples[name];
    const aucStat = bootstrapAucCI(
      arr.map((x) => ({ score: x.score, label: x.win })),
      { seed: seed + name.charCodeAt(0) }
    );
    if (name === "kt" && !ktPromoted) {
      thresholds.kt = null;
      sensorCalibrationMeta.kt = {
        status: "weight_0_gate_only",
        nTrain: ktBootGross.n,
        aucGross: round(ktBootGross.auc, 4),
        aucGrossCI95: ktBootGross.ci95.map((v) => round(v, 4)),
        aucNet: round(ktBootNet.auc, 4),
        aucNetCI95: ktBootNet.ci95.map((v) => round(v, 4)),
        promoted: false,
      };
      continue;
    }
    const candidateGrid = name === "kt" ? [75, 80, 85, 90] : grid;
    const fallback = name === "kt" ? 80 : defaultThr;
    if (arr.length < minN) {
      thresholds[name] = fallback;
      sensorCalibrationMeta[name] = {
        status: "fallback_small_sample",
        nTrainPresent: arr.length,
        threshold: fallback,
        aucGross: round(aucStat.auc, 4),
        aucGrossCI95: aucStat.ci95.map((v) => round(v, 4)),
      };
      continue;
    }
    let bestThr = fallback;
    let bestObj = -Infinity;
    for (const thr of candidateGrid) {
      const pass = arr.filter((x) => x.score > 50 && x.score >= thr);
      if (pass.length < Math.max(3, Math.floor(minN / 3))) continue;
      const mNet = meanNums(pass.map((x) => x.netR));
      if (mNet != null && mNet > bestObj) {
        bestObj = mNet;
        bestThr = thr;
      }
    }
    thresholds[name] = bestThr;
    sensorCalibrationMeta[name] = {
      status: bestObj > -Infinity ? "calibrated_train" : "fallback_no_grid_slice",
      nTrainPresent: arr.length,
      threshold: bestThr,
      trainSliceMeanNetR: bestObj > -Infinity ? round(bestObj, 4) : null,
      aucGross: round(aucStat.auc, 4),
      aucGrossCI95: aucStat.ci95.map((v) => round(v, 4)),
    };
  }

  return {
    ktWeight: ktPromoted ? 1 : 0,
    ktPromoted,
    minPresentSensors: opts.minPresentSensors != null ? opts.minPresentSensors : defs.minPresentSensors,
    floorGate: defs.floorGate,
    thresholds,
    sensorCalibrationMeta,
  };
}

/* ---------- 5. Đánh giá 1 tín hiệu theo Luật v1 Present-Only ---------- */
function decideSignalPresentOnly(signal, sensors, calVeto, calibrated, stateCtx = {}) {
  const kt = signal.diem;
  const rr = signal.rr;
  const side = String(signal.side || "").toLowerCase();
  const floorGate = (calibrated && calibrated.floorGate) || PRE_REGISTRATION.definitions.floorGate;
  const minPresent = (calibrated && calibrated.minPresentSensors) || PRE_REGISTRATION.definitions.minPresentSensors;

  const evidence = [
    { luong: "kt", ref: `journal:${signal.id}:diem=${kt}:rr=${rr}:weight=${calibrated.ktWeight}` },
    sensors.flow.evidence,
    sensors.news.evidence,
    sensors.derivs.evidence,
  ];

  const missing = [];
  const nullReasons = {};
  for (const name of ["flow", "news", "derivs"]) {
    if (sensors[name].score == null) {
      missing.push(name);
      nullReasons[name] = sensors[name].nullReason || NULL_REASONS.FEED_MISSING;
    }
  }

  // Mẫu số = số cảm biến CÓ MẶT. KT chỉ được vào mẫu số khi ktPromoted === true (AUC > 0.55, CI > 0.5).
  const candidatePool = ["flow", "news", "derivs"];
  if (calibrated.ktPromoted) candidatePool.push("kt");

  const activeSensors = [];
  for (const name of candidatePool) {
    const sc = name === "kt" ? kt : sensors[name].score;
    if (typeof sc === "number" && Number.isFinite(sc)) {
      activeSensors.push({
        name,
        score: sc,
        sameDirection: name === "kt" ? sc >= floorGate.minKT : sc > 50,
        threshold: calibrated.thresholds[name],
        passedThreshold: sc >= calibrated.thresholds[name] && (name === "kt" ? true : sc > 50),
      });
    }
  }

  const presentCount = activeSensors.length;
  const totalScore = presentCount >= minPresent
    ? round(meanNums(activeSensors.map((x) => x.score)), 1)
    : null;

  const reasons = [];
  const veto = calVeto || sensors.news.veto || null;
  let decision;
  let dropReason = null;

  if (veto) {
    decision = "VETO";
    reasons.push(`VETO (${veto.type}): ${veto.event || veto.clusterId || "sự kiện rủi ro cao"}`);
  } else if (!(kt >= floorGate.minKT && rr >= floorGate.minRR)) {
    decision = "DROP";
    dropReason = "floor_gate_fail";
    reasons.push(`Không đạt cổng sàn: KT=${kt} (cần >=${floorGate.minKT}), RR=${rr} (cần >=${floorGate.minRR})`);
  } else if (presentCount < minPresent) {
    decision = "DROP";
    dropReason = "insufficient_present_sensors";
    reasons.push(
      `Thiếu cảm biến độc lập: có mặt ${presentCount}/${minPresent} (${activeSensors.map((x) => x.name).join(",") || "không có"}); KT đang giữ trọng số 0 (chỉ làm cổng sàn)`
    );
  } else {
    const allSameDir = activeSensors.every((x) => x.sameDirection);
    const allPassThr = activeSensors.every((x) => x.passedThreshold);
    const anyPassThr = activeSensors.some((x) => x.passedThreshold);
    if (allSameDir && allPassThr) {
      decision = "SEND";
      reasons.push(
        `Present-only đạt chuẩn: ${presentCount} cảm biến có mặt cùng chiều & vượt ngưỡng (${activeSensors.map((x) => `${x.name}=${x.score}>=${x.threshold}`).join(", ")})`
      );
    } else if (allSameDir && anyPassThr) {
      decision = "WATCH";
      reasons.push(
        `Present-only cùng chiều nhưng chưa đủ mọi ngưỡng SEND (${activeSensors.map((x) => `${x.name}=${x.score}/${x.threshold}`).join(", ")})`
      );
    } else {
      decision = "DROP";
      dropReason = allSameDir ? "below_calibrated_thresholds" : "sensor_direction_conflict";
      reasons.push(
        `Present-only loại (${dropReason}): ${activeSensors.map((x) => `${x.name}=${x.score}`).join(", ")}`
      );
    }
  }

  // Hậu kiểm vận hành (chống trùng 4h + trần 3 lệnh mở trong 6h) — giữ đúng chuẩn §3.5
  const seenCoinSide = stateCtx.seenCoinSide;
  const allJournal = stateCtx.allJournal;
  if ((decision === "SEND" || decision === "WATCH") && Array.isArray(seenCoinSide)) {
    const dup = seenCoinSide.find(
      (x) => x.coin === signal.coin && x.side === side && signal.tsVao - x.ts < 4 * 3600e3
    );
    if (dup) {
      decision = "DROP";
      dropReason = "anti_dup_4h";
      if (stateCtx.triggers) stateCtx.triggers.antiDupDrop = (stateCtx.triggers.antiDupDrop || 0) + 1;
      reasons.push(`Chống trùng 4h: trùng ${signal.coin} ${side} với ${dup.id}`);
    }
  }
  if (decision === "SEND" && Array.isArray(allJournal)) {
    const open = allJournal.filter(
      (x) =>
        x.loai === "that" &&
        x.tsVao <= signal.tsVao &&
        x.tsVao > signal.tsVao - 6 * 3600e3 &&
        (x.ketQua == null || (x.ketQua.at != null && x.ketQua.at > signal.tsVao))
    );
    if (open.length >= 3) {
      decision = "WATCH";
      if (stateCtx.triggers) stateCtx.triggers.maxOpenDowngrade = (stateCtx.triggers.maxOpenDowngrade || 0) + 1;
      reasons.push(`Đang mở >= 3 (${open.length} tín hiệu trong 6h) -> hạ SEND xuống WATCH`);
    }
  }
  if (Array.isArray(seenCoinSide)) {
    seenCoinSide.push({ coin: signal.coin, side, ts: signal.tsVao, id: signal.id });
  }

  const dongThuan =
    presentCount < minPresent
      ? `${presentCount}/${minPresent} có mặt (insufficient_sensors; KT w=${calibrated.ktWeight})`
      : `${activeSensors.filter((x) => x.passedThreshold).length}/${presentCount} có mặt (${activeSensors.map((x) => x.name).join("+")})`;

  const r = signal.ketQua ? signal.ketQua.r : null;
  const netR = signal.ketQua && typeof signal.ketQua.netR === "number" ? signal.ketQua.netR : null;
  const win = typeof r === "number" ? r > 0 : null;
  const netWin = typeof netR === "number" ? netR > 0 : null;

  return {
    journalId: signal.id,
    ts: signal.tsVao,
    coin: signal.coin,
    side,
    giaVao: signal.giaVao,
    sl: signal.sl,
    tp: signal.tp,
    rr,
    scores: {
      kt,
      flow: sensors.flow.score,
      news: sensors.news.score,
      derivs: sensors.derivs.score,
      total: totalScore,
    },
    activeSensors: activeSensors.map((x) => x.name),
    presentCount,
    dongThuan,
    missing,
    nullReasons,
    evidence,
    flowRaw: sensors.flow.raw,
    newsRaw: sensors.news.raw,
    decision,
    dropReason,
    reasons,
    veto,
    outcome: {
      r,
      netR,
      win,
      netWin,
      ketQua: signal.ketQua ? signal.ketQua.ketQua : null,
    },
  };
}

/* ---------- 6. Tổng hợp thống kê + Counterfactual DROP + Cổng Bước 0 ---------- */
function summarizeDecisions(decisions, opts = {}) {
  const seed = opts.seed != null ? opts.seed : PRE_REGISTRATION.definitions.randomSeed;
  const n = decisions.length;
  const grossWins = decisions.filter((d) => d.outcome.win === true).length;
  const withNetR = decisions.filter((d) => typeof d.outcome.netR === "number");
  const netWins = withNetR.filter((d) => d.outcome.netWin === true).length;
  const falseGrossWins = withNetR.filter((d) => d.outcome.win === true && d.outcome.netWin === false).length;

  const baseGrossCI = wilsonCI(grossWins, n);
  const baseNetWinCI = wilsonCI(netWins, withNetR.length);
  const baseNetRBoot = bootstrapMeanCI(
    withNetR.map((d) => d.outcome.netR),
    { seed }
  );

  const byDecision = {};
  for (const k of ["SEND", "WATCH", "DROP", "VETO"]) {
    const g = decisions.filter((d) => d.decision === k);
    const gNet = g.filter((d) => typeof d.outcome.netR === "number");
    const gw = g.filter((d) => d.outcome.win === true).length;
    const gnw = gNet.filter((d) => d.outcome.netWin === true).length;
    const [wLo, wHi] = wilsonCI(gw, g.length);
    const [nwLo, nwHi] = wilsonCI(gnw, gNet.length);
    const bootNet = bootstrapMeanCI(
      gNet.map((d) => d.outcome.netR),
      { seed: seed + k.charCodeAt(0) }
    );
    byDecision[k] = {
      n: g.length,
      winsGross: gw,
      winRateGrossPct: g.length ? round((gw / g.length) * 100, 1) : null,
      wilson95GrossPct: g.length ? [round(wLo * 100, 1), round(wHi * 100, 1)] : [null, null],
      winsNet: gnw,
      winRateNetPct: gNet.length ? round((gnw / gNet.length) * 100, 1) : null,
      wilson95NetPct: gNet.length ? [round(nwLo * 100, 1), round(nwHi * 100, 1)] : [null, null],
      meanR: g.length ? round(meanNums(g.map((d) => d.outcome.r)), 3) : null,
      meanNetR: gNet.length ? round(bootNet.mean, 3) : null,
      netRBootCI95: gNet.length ? [round(bootNet.ci95[0], 3), round(bootNet.ci95[1], 3)] : [null, null],
    };
  }

  // Counterfactual cho tập DROP (giữ dấu vết các lệnh thắng bị loại và vì sao)
  const drops = decisions.filter((d) => d.decision === "DROP");
  const dropByReason = {};
  for (const d of drops) {
    const key = d.dropReason || "other";
    const b = (dropByReason[key] = dropByReason[key] || { n: 0, winsGross: 0, winsNet: 0, sumNetR: 0, nNetR: 0 });
    b.n++;
    if (d.outcome.win) b.winsGross++;
    if (d.outcome.netWin) b.winsNet++;
    if (typeof d.outcome.netR === "number") {
      b.sumNetR += d.outcome.netR;
      b.nNetR++;
    }
  }
  for (const v of Object.values(dropByReason)) {
    v.meanNetR = v.nNetR ? round(v.sumNetR / v.nNetR, 3) : null;
    delete v.sumNetR;
    delete v.nNetR;
  }

  // Kiểm đếm null-reason từng luồng
  const nullReasonCounts = { flow: {}, news: {}, derivs: {} };
  for (const d of decisions) {
    for (const k of ["flow", "news", "derivs"]) {
      const nr = d.nullReasons ? d.nullReasons[k] || "present" : "legacy_imputed";
      nullReasonCounts[k][nr] = (nullReasonCounts[k][nr] || 0) + 1;
    }
  }

  const sendStat = byDecision.SEND;
  const gatePassed =
    sendStat.n > 0 &&
    sendStat.meanNetR != null &&
    sendStat.meanNetR > 0 &&
    sendStat.netRBootCI95[0] != null &&
    sendStat.netRBootCI95[0] > 0;

  return {
    n,
    baseline: {
      n,
      winsGross: grossWins,
      winRateGrossPct: n ? round((grossWins / n) * 100, 1) : null,
      wilson95GrossPct: n ? [round(baseGrossCI[0] * 100, 1), round(baseGrossCI[1] * 100, 1)] : [null, null],
      nWithNetR: withNetR.length,
      winsNet: netWins,
      winRateNetPct: withNetR.length ? round((netWins / withNetR.length) * 100, 1) : null,
      wilson95NetPct: withNetR.length ? [round(baseNetWinCI[0] * 100, 1), round(baseNetWinCI[1] * 100, 1)] : [null, null],
      falseGrossWins,
      meanR: n ? round(meanNums(decisions.map((d) => d.outcome.r)), 3) : null,
      meanNetR: withNetR.length ? round(baseNetRBoot.mean, 3) : null,
      netRBootCI95: withNetR.length ? [round(baseNetRBoot.ci95[0], 3), round(baseNetRBoot.ci95[1], 3)] : [null, null],
    },
    decisions: byDecision,
    dropCounterfactual: {
      totalDropped: drops.length,
      droppedGrossWins: drops.filter((d) => d.outcome.win === true).length,
      droppedNetWins: drops.filter((d) => d.outcome.netWin === true).length,
      byReason: dropByReason,
    },
    nullReasonCounts,
    shipGateStep0: {
      passed: gatePassed,
      status:
        sendStat.n === 0
          ? "FAIL_NO_SEND_INSUFFICIENT_SENSORS"
          : gatePassed
          ? "PASS_MEAN_NETR_POSITIVE_CI_EXCLUDES_ZERO"
          : "FAIL_MEAN_NETR_OR_CI_NOT_ABOVE_ZERO",
      sendN: sendStat.n,
      sendMeanNetR: sendStat.meanNetR,
      sendNetRBootCI95: sendStat.netRBootCI95,
      sendWinRateGrossPct: sendStat.winRateGrossPct,
      sendWinRateNetPct: sendStat.winRateNetPct,
      noteGrossBreakevenFloor: "55.9% chỉ là hòa vốn GỘP (mean r = 0 trước phí), không phải hòa vốn sau phí.",
    },
  };
}

module.exports = {
  PRE_REGISTRATION,
  NULL_REASONS,
  mulberry32,
  round,
  meanNums,
  wilsonCI,
  rocAuc,
  bootstrapMeanCI,
  bootstrapAucCI,
  splitHoldoutChronological,
  evaluateFlowSensor,
  evaluateNewsSensor,
  evaluateDerivsSensor,
  calibratePolicyOnTrain,
  decideSignalPresentOnly,
  summarizeDecisions,
};
