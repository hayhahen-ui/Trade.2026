// replay-evals.js — Replay evals (Bước 0 + Bước 1: Cổng mean netR + KT=0 + Present-Only + Null-Reason).
// CHỈ ĐỌC dữ liệu — tuyệt đối không ghi/sửa bất kỳ file dữ liệu nào trong data/.
//
// Cách chạy:
//   node tools/replay-evals.js                         # mặc định: n=30, policy=v1, freeze=2026-12-07
//   node tools/replay-evals.js --n=141 --freeze=2026-12-06
//   node tools/replay-evals.js --n=144 --freeze=2026-12-07
//   node tools/replay-evals.js --n=144 --policy=wave1  # chạy lại đúng luật Wave 1 cũ để đối chiếu
//   node tools/replay-evals.js --n=144 --summary-only  # chỉ in JSON summary (bỏ bảng chi tiết)

'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const policy = require('./present-only-policy.js');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const JOURNAL_STORE = path.join(DATA, '.journal-247-store.json');
const FLOW_LIVE = path.join(DATA, '.flow-247-store.json');
const CALENDAR = path.join(DATA, 'economic_calendar_data.json');

const W30 = 30 * 60 * 1000; // cửa sổ flow 30 phút (ms)
const VETO_PRE = 30 * 60 * 1000; // veto 30' trước sự kiện

function fmtVN(ms) {
  return new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}
function round1(x) { return Math.round(x * 10) / 10; }

function parseCliArgs(argv) {
  const getVal = (prefix, def) => {
    const idx = argv.findIndex((a) => a === prefix || a.startsWith(prefix + '='));
    if (idx < 0) return def;
    if (argv[idx].includes('=')) return argv[idx].split('=').slice(1).join('=');
    return argv[idx + 1] != null ? argv[idx + 1] : def;
  };
  const nRaw = getVal('--n', '30');
  const n = nRaw === 'all' ? null : (parseInt(nRaw, 10) || 30);
  const pol = String(getVal('--policy', 'v1')).toLowerCase();
  const freeze = String(getVal('--freeze', '2026-12-07'));
  const summaryOnly = argv.includes('--summary-only');
  return { n, policy: pol, freeze, summaryOnly };
}

// ---------- 1. Journal ----------
function loadJournal(storePath = JOURNAL_STORE) {
  const outer = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const arr = JSON.parse(outer.trade2026_signal_journal);
  arr.sort((a, b) => a.tsVao - b.tsVao);
  return arr;
}

// ---------- 2. Flow (live store + mọi archive tháng có trong data/) ----------
async function loadFlow(dataDir = DATA) {
  const liveFile = path.join(dataDir, '.flow-247-store.json');
  if (!fs.existsSync(liveFile)) {
    return { byCoin: new Map(), feedDead: true, stats: { files: [], lines: 0, bad: 0, skipped: 0, dup: 0 } };
  }
  const files = [liveFile];
  for (const f of fs.readdirSync(dataDir)) {
    if (/^\.flow-247-archive-\d{4}-\d{2}\.jsonl$/.test(f)) files.push(path.join(dataDir, f));
  }
  const byCoin = new Map(); // coin -> {w:[], l:[]}
  const seen = new Set();
  let lines = 0, bad = 0, skipped = 0, dup = 0;
  const perFile = [];
  for (const file of files) {
    let n = 0;
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      n++; lines++;
      let o;
      try { o = JSON.parse(line); } catch (e) { bad++; continue; }
      if (!o || (o.t !== 'w' && o.t !== 'l') || typeof o.ts !== 'number' || !o.coin || typeof o.usd !== 'number') { skipped++; continue; }
      if (seen.has(o.id)) { dup++; continue; }
      seen.add(o.id);
      const coin = String(o.coin).toUpperCase();
      if (!byCoin.has(coin)) byCoin.set(coin, { w: [], l: [] });
      byCoin.get(coin)[o.t === 'w' ? 'w' : 'l'].push(o);
    }
    perFile.push({ file: path.basename(file), lines: n });
  }
  for (const { w, l } of byCoin.values()) { w.sort((a, b) => a.ts - b.ts); l.sort((a, b) => a.ts - b.ts); }
  return { byCoin, feedDead: byCoin.size === 0, stats: { files: perFile, lines, bad, skipped, dup, coins: [...byCoin.keys()] } };
}

// Binary search: chỉ số đầu tiên có ts >= t0
function lowerBound(arr, t0) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid].ts < t0) lo = mid + 1; else hi = mid; }
  return lo;
}

// flowScore y hệt datahub.js:562 (không loại trừ sàn, contrarian mặc định bật)
function flowScore(byCoin, coin, tsVao) {
  const g = byCoin.get(String(coin).toUpperCase());
  if (!g) return { score: 0, hasData: false, coinTracked: false, nWhales: 0, nLiqs: 0 };
  const t0 = tsVao - W30;
  const w = g.w.slice(lowerBound(g.w, t0)).filter((x) => x.ts <= tsVao);
  const l = g.l.slice(lowerBound(g.l, t0)).filter((x) => x.ts <= tsVao);
  if (!w.length && !l.length) return { score: 0, hasData: false, coinTracked: true, nWhales: 0, nLiqs: 0 };
  const buy = w.reduce((s, x) => s + (x.side === 'BUY' ? x.usd : 0), 0);
  const sell = w.reduce((s, x) => s + (x.side === 'SELL' ? x.usd : 0), 0);
  const flow = buy + sell ? ((buy - sell) / (buy + sell)) * 70 : 0;
  const lg = l.reduce((s, x) => s + (x.huong === 'LONG' ? x.usd : 0), 0);
  const ls = l.reduce((s, x) => s + (x.huong === 'SHORT' ? x.usd : 0), 0);
  const liq = lg + ls ? ((lg - ls) / (lg + ls)) * 30 : 0;
  return {
    score: Math.max(-100, Math.min(100, Math.round(flow + liq))),
    hasData: true, coinTracked: true, nWhales: w.length, nLiqs: l.length,
    whaleBuy: Math.round(buy), whaleSell: Math.round(sell), liqLong: Math.round(lg), liqShort: Math.round(ls),
  };
}

/* ===== 10/12/2026 (P1) — CHẤM FLOW TỪ COVERAGE ĐÃ GHI, KHÔNG SUY LẠI =====
 * Tín hiệu từ trạm mang `flowCoverage` (collector ghi lúc tín hiệu sinh): dựng
 * thẳng flow sensor input từ số đó. Tín hiệu cũ không có trường → giữ nguyên
 * đường file-based (flowCtx của loadFlow) như trước, chỉ đổi NHÃN thống kê.
 * Công thức y hệt flowScore; chỉ khác nguồn số (coverage.at thay vì file hiện tại). */
function docCoverageHopLe(cov, tsVao = cov?.at) {
  if (!cov || typeof cov !== 'object' || Array.isArray(cov)) return false;
  if (!Number.isFinite(cov.at) || cov.at <= 0 || cov.at !== tsVao || cov.windowMin !== 30) return false;
  if (![cov.coinTracked, cov.feedDead, cov.stale].every(v => typeof v === 'boolean')) return false;
  if (![cov.nWhales, cov.nLiqs].every(v => Number.isSafeInteger(v) && v >= 0)) return false;
  if (![cov.whaleBuyUsd, cov.whaleSellUsd, cov.liqLongUsd, cov.liqShortUsd].every(v => Number.isFinite(v) && v >= 0)) return false;
  if (cov.feedDead && (cov.coinTracked || cov.stale)) return false;
  if ((cov.nWhales || cov.nLiqs) && (!cov.coinTracked || cov.stale)) return false;
  return (cov.nWhales > 0 || cov.whaleBuyUsd + cov.whaleSellUsd === 0) &&
    (cov.nLiqs > 0 || cov.liqLongUsd + cov.liqShortUsd === 0);
}

function coverageToFlowScore(cov) {
  const nW = Math.max(0, Math.round(+cov.nWhales || 0));
  const nL = Math.max(0, Math.round(+cov.nLiqs || 0));
  if (!nW && !nL) return { score: 0, hasData: false, coinTracked: !!cov.coinTracked, nWhales: 0, nLiqs: 0 };
  const buy = +cov.whaleBuyUsd || 0;
  const sell = +cov.whaleSellUsd || 0;
  const flow = buy + sell ? ((buy - sell) / (buy + sell)) * 70 : 0;
  const lg = +cov.liqLongUsd || 0;
  const ls = +cov.liqShortUsd || 0;
  const liq = lg + ls ? ((lg - ls) / (lg + ls)) * 30 : 0;
  return {
    score: Math.max(-100, Math.min(100, Math.round(flow + liq))),
    hasData: true, coinTracked: true, nWhales: nW, nLiqs: nL,
    whaleBuy: Math.round(buy), whaleSell: Math.round(sell), liqLong: Math.round(lg), liqShort: Math.round(ls),
  };
}

/* flowCtx cùng shape với flowCtx file-based để evaluateFlowSensor không phải đổi:
 * byCoin chỉ cần `has(coin)` đúng (coinTracked), flowScoreFn trả số đã ghi.
 * staleAtMs = at - 45' - 1ms → điều kiện tsVao - staleAtMs > 45' đúng như lúc ghi. */
function flowCtxFromCoverage(cov, coin) {
  const byCoin = new Map();
  if (cov.coinTracked) byCoin.set(String(coin || '').toUpperCase(), { w: [], l: [] });
  return {
    byCoin,
    feedDead: !!cov.feedDead,
    staleAtMs: cov.stale ? +cov.at - 45 * 60e3 - 1 : null,
    flowScoreFn: () => coverageToFlowScore(cov),
    source: 'flow_coverage',
  };
}

// ---------- 3. Luồng Tin (đọc chỉ-đọc news-triage.jsonl & news-assessment.jsonl nếu có) ----------
function readJsonlSafe(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* bỏ dòng rách cuối file */ }
  }
  return out;
}

function loadNews(dataDir = DATA) {
  const feedRows = readJsonlSafe(path.join(dataDir, 'news-feed.jsonl'));
  const triageRows = readJsonlSafe(path.join(dataDir, 'news-triage.jsonl'));
  const assessments = readJsonlSafe(path.join(dataDir, 'news-assessment.jsonl'));
  const realAssessments = assessments.filter((a) => a && a.dryRun !== true && a.model !== 'dry-run');
  const tsList = [
    ...triageRows.map((r) => r && r.ts).filter(Number.isFinite),
    ...realAssessments.map((r) => r && r.ts).filter(Number.isFinite),
  ];
  const coverageStartTs = tsList.length ? Math.min(...tsList) : null;
  const coverageEndTs = tsList.length ? Math.max(...tsList) : null;
  return {
    hasFeedOrTriage: feedRows.length > 0 || triageRows.length > 0,
    hasAssessments: realAssessments.length > 0,
    coverageStartTs,
    coverageEndTs,
    feedCount: feedRows.length,
    triageCount: triageRows.length,
    assessmentTotalCount: assessments.length,
    assessmentRealCount: realAssessments.length,
    triageRows,
    assessments,
  };
}

// ---------- 4. Lịch kinh tế (VETO FOMC/CPI/NFP, 30' trước sự kiện) ----------
function parseCalTime(dateStr, timeStr) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((timeStr || '').trim());
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ap = m[3].toUpperCase();
  if (ap === 'PM' && h !== 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  const [y, mo, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, mo - 1, d, h, min);
}

function isVetoEvent(ev) {
  if ((ev.Country || '') !== 'United States') return false;
  const e = ev.Event || '';
  if (/FOMC/i.test(e)) return true;
  if (/Fed Interest Rate Decision/i.test(e)) return true;
  if (/Nonfarm Payrolls/i.test(e)) return true;
  if (/^CPI(\s|$)/i.test(e) || /Core CPI/i.test(e)) return true;
  return false;
}

function loadCalendar(calPath = CALENDAR) {
  const c = JSON.parse(fs.readFileSync(calPath, 'utf8'));
  const seen = new Set();
  const events = [];
  let minDate = null;
  for (const sheet of Object.values(c.sheets || {})) {
    for (const r of sheet) {
      if (!r.Date) continue;
      if (!minDate || r.Date < minDate) minDate = r.Date;
      const key = [r.Date, r.Time, r.Event, r.Country].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const ts = parseCalTime(r.Date, r.Time);
      if (ts == null) continue;
      if (isVetoEvent(r)) events.push({ ts, date: r.Date, time: r.Time, event: r.Event, impact: r.Impact });
    }
  }
  events.sort((a, b) => a.ts - b.ts);
  return { events, minDate, generatedAt: c.generatedAt };
}

function checkCalendarVeto(signal, cal, calMinTs) {
  let vetoCheck = 'checked';
  if (calMinTs != null && signal.tsVao < calMinTs) vetoCheck = 'unknown';
  let veto = null;
  if (vetoCheck === 'checked') {
    const vetoEvent = cal.events.find((e) => signal.tsVao >= e.ts - VETO_PRE && signal.tsVao < e.ts) || null;
    if (vetoEvent) {
      veto = { type: 'lich_kinh_te', event: vetoEvent.event, eventTs: vetoEvent.ts, eventTsVN: fmtVN(vetoEvent.ts) };
    }
  }
  return { vetoCheck, veto };
}

// ---------- 5. Luật cũ Wave 1 (giữ nguyên để đối chiếu lùi) ----------
function runWave1Legacy(sample, journal, byCoin, cal, calMinTs) {
  const liveCutoff = Date.parse('2026-11-30T17:05:31Z');
  let nLiveOnly = 0;
  const decisions = [];
  const seenCoinSide = [];
  const triggers = { gateFail: 0, antiDupDrop: 0, maxOpenDowngrade: 0, conflictMinus15: 0, vetoCal: 0 };

  for (let i = 0; i < sample.length; i++) {
    const s = sample[i];
    const side = (s.side || '').toLowerCase();
    const kt = s.diem;
    const rr = s.rr;
    const reasons = [];

    const fr = flowScore(byCoin, s.coin, s.tsVao);
    const flowPts = side === 'long' ? 50 + fr.score / 2 : 50 - fr.score / 2;
    if (!fr.hasData) reasons.push(`Flow: không có whale/liq ${s.coin} trong 30' trước tín hiệu -> Flow=50 trung tính`);
    if (s.tsVao >= liveCutoff) nLiveOnly++;

    const newsPts = 50;
    const newsRaw = { clusterId: null, importance: null, direction: null, confidence: null, note: 'KHONG_CO_DU_LIEU_LICH_SU' };
    const derivs = null;

    let total = 0.6 * kt + 0.25 * flowPts + 0.15 * newsPts;
    if (flowPts <= 20 && kt >= 80) {
      total -= 15;
      triggers.conflictMinus15++;
      reasons.push(`Xung đột: Flow ${round1(flowPts)} <= 20 trong khi KT ${kt} >= 80 -> -15 điểm`);
    }
    total = round1(total);

    const { vetoCheck, veto } = checkCalendarVeto(s, cal, calMinTs);
    if (veto) {
      triggers.vetoCal++;
      reasons.push(`VETO lịch: tín hiệu trong 30' trước ${veto.event} (${veto.eventTsVN})`);
    }

    let decision;
    if (veto) decision = 'VETO';
    else if (!(kt >= 70 && rr >= 2)) {
      decision = 'DROP';
      triggers.gateFail++;
      reasons.push(`Không đạt cổng tối thiểu: KT ${kt} (cần >=70), RR ${rr} (cần >=2)`);
    } else if (total >= 75) decision = 'SEND';
    else if (total >= 65) decision = 'WATCH';
    else decision = 'DROP';

    if (decision === 'SEND' || decision === 'WATCH') {
      const dup = seenCoinSide.find((x) => x.coin === s.coin && x.side === side && s.tsVao - x.ts < 4 * 3600e3);
      if (dup) {
        decision = 'DROP';
        triggers.antiDupDrop++;
        reasons.push(`Chống trùng: cùng ${s.coin} ${side} trong 4h (tín hiệu ${dup.id} lúc ${fmtVN(dup.ts)})`);
      }
    }
    if (decision === 'SEND') {
      const open = journal.filter((x) =>
        x.loai === 'that' && x.tsVao <= s.tsVao && x.tsVao > s.tsVao - 6 * 3600e3 &&
        (x.ketQua == null || (x.ketQua.at != null && x.ketQua.at > s.tsVao)));
      if (open.length >= 3) {
        decision = 'WATCH';
        triggers.maxOpenDowngrade++;
        reasons.push(`Đang mở >= 3 (${open.length} tín hiệu chưa ngã ngũ trong 6h) -> SEND hạ thành WATCH`);
      }
    }
    seenCoinSide.push({ coin: s.coin, side, ts: s.tsVao, id: s.id });
    if (decision === 'SEND' || decision === 'WATCH') {
      reasons.push(`KT ${kt} đạt cổng; Flow ${round1(flowPts)}; Tin 50 (trung tính, thiếu dữ liệu); tổng ${total}`);
    }

    const win = s.ketQua.r > 0;
    const netWin = typeof s.ketQua.netR === 'number' ? s.ketQua.netR > 0 : null;
    decisions.push({
      id: `SYN-20261206-${String(i + 1).padStart(4, '0')}`,
      ts: s.tsVao, tsVN: fmtVN(s.tsVao),
      journalId: s.id, coin: s.coin, side, giaVao: s.giaVao, sl: s.sl, tp: s.tp, rr,
      scores: { kt, flow: round1(flowPts), news: newsPts, total },
      flowRaw: {
        flowScore: fr.score, hasData: fr.hasData, coinTracked: fr.coinTracked, nWhales: fr.nWhales, nLiqs: fr.nLiqs,
        whaleBuy: fr.whaleBuy ?? null, whaleSell: fr.whaleSell ?? null, liqLong: fr.liqLong ?? null, liqShort: fr.liqShort ?? null, derivs,
      },
      newsRaw, decision, reasons, veto, vetoCheck,
      outcome: { r: s.ketQua.r, netR: s.ketQua.netR, win, netWin, ketQua: s.ketQua.ketQua },
    });
  }

  return { decisions, triggers, nLiveOnly };
}

// ---------- 6. Chạy Replay Bước 0 + Bước 1 (v1 Present-Only + Holdout 60/40 + Bootstrap) ----------
async function runReplay(opts = {}) {
  const dataDir = opts.dataDir || DATA;
  const journal = opts.journal || loadJournal(path.join(dataDir, '.journal-247-store.json'));
  const flowBundle = opts.flowBundle || await loadFlow(dataDir);
  const newsCtx = opts.newsCtx || loadNews(dataDir);
  const cal = opts.cal || loadCalendar(path.join(dataDir, 'economic_calendar_data.json'));
  const calMinTs = cal.minDate ? Date.parse(cal.minDate + 'T00:00:00Z') : null;

  const freezeKey = opts.freeze != null ? opts.freeze : '2026-12-07';
  const freezeCfg = policy.PRE_REGISTRATION.snapshots[freezeKey] || null;

  const excludedInvalid = journal.filter((s) => s.loai === 'that' && s.ketQua != null && typeof s.ketQua.r !== 'number');
  let settledThat = journal.filter((s) => s.loai === 'that' && s.ketQua != null && typeof s.ketQua.r === 'number');
  const settledUnfrozenTotal = settledThat.length;
  if (freezeCfg && typeof freezeCfg.maxTsVao === 'number') {
    settledThat = settledThat.filter((s) => s.tsVao <= freezeCfg.maxTsVao);
  }
  const sample = opts.n ? settledThat.slice(-opts.n) : settledThat.slice();

  const flowCtx = {
    byCoin: flowBundle.byCoin,
    feedDead: !!flowBundle.feedDead,
    flowScoreFn: flowScore,
  };
  const derivsCtx = opts.derivsCtx || { bySignalId: new Map() };
  const flowCtxFor = (sig) => (docCoverageHopLe(sig.flowCoverage, sig.tsVao)
    ? flowCtxFromCoverage(sig.flowCoverage, sig.coin)
    : flowCtx);
  const extractSensors = (sig) => ({
    flow: policy.evaluateFlowSensor(sig, flowCtxFor(sig)),
    news: policy.evaluateNewsSensor(sig, newsCtx),
    derivs: policy.evaluateDerivsSensor(sig, derivsCtx),
  });

  // Chia Holdout 60/40 theo thời gian + purge biên
  const split = policy.splitHoldoutChronological(sample);
  const calibrated = policy.calibratePolicyOnTrain(split.train, extractSensors);

  const evalSet = (subset) => {
    const seenCoinSide = [];
    const triggers = { antiDupDrop: 0, maxOpenDowngrade: 0, vetoCal: 0, vetoNews: 0 };
    const out = [];
    for (let i = 0; i < subset.length; i++) {
      const s = subset[i];
      const sens = extractSensors(s);
      const { vetoCheck, veto: calVeto } = checkCalendarVeto(s, cal, calMinTs);
      if (calVeto) triggers.vetoCal++;
      if (sens.news.veto) triggers.vetoNews++;
      const d = policy.decideSignalPresentOnly(s, sens, calVeto, calibrated, {
        seenCoinSide,
        allJournal: journal,
        triggers,
      });
      d.id = `SYN-V1-${String(i + 1).padStart(4, '0')}`;
      d.tsVN = fmtVN(s.tsVao);
      d.vetoCheck = vetoCheck;
      /* 10/12/2026 (P1): tín hiệu có coverage → nhãn "stored" (số trạm thấy lúc sinh).
       * Tín hiệu cũ không có trường → giữ đường file-based, nhưng nhãn nullReason của
       * flow là legacy_imputed: trạng thái kho lúc sinh KHÔNG được quan sát, chỉ suy lại
       * từ file hiện tại. Quyết định/điểm/verdict không đổi. */
      if (docCoverageHopLe(s.flowCoverage, s.tsVao)) {
        d.flowCoverageSource = 'stored';
      } else {
        d.flowCoverageSource = 'legacy_imputed';
        if (d.nullReasons && d.nullReasons.flow) d.nullReasons.flow = 'legacy_imputed';
      }
      out.push(d);
    }
    return { decisions: out, triggers, stats: policy.summarizeDecisions(out) };
  };

  const trainEval = evalSet(split.train);
  const holdoutEval = evalSet(split.holdout);
  const fullEval = evalSet(sample);

  // Đối chiếu song song với Wave 1 cũ trên cùng mẫu để thấy rõ hiệu ứng bỏ điền 50 + KT=0
  const wave1 = runWave1Legacy(sample, journal, flowBundle.byCoin, cal, calMinTs);
  const wave1Stats = policy.summarizeDecisions(wave1.decisions);

  // Đo KT AUC toàn mẫu để tham khảo chẩn đoán (không dùng để quyết định thăng cấp — thăng cấp chỉ xét trên train/holdout)
  const ktFullAucGross = policy.bootstrapAucCI(
    sample.map((s) => ({ score: s.diem, label: s.ketQua.r > 0 ? 1 : 0 }))
  );
  const ktHoldoutAucGross = policy.bootstrapAucCI(
    split.holdout.map((s) => ({ score: s.diem, label: s.ketQua.r > 0 ? 1 : 0 }))
  );

  const summary = {
    meta: {
      generatedAt: new Date().toISOString(),
      generatedAtVN: fmtVN(Date.now()),
      policyMode: opts.policy === 'wave1' ? 'wave1-legacy' : 'v1-present-only',
      freezeKey: freezeCfg ? freezeKey : 'none',
      frozenMaxTsVao: freezeCfg ? freezeCfg.maxTsVao : null,
      frozenLastId: freezeCfg ? freezeCfg.lastId : null,
      sampleN: sample.length,
      rangeVN: sample.length ? `${fmtVN(sample[0].tsVao)} -> ${fmtVN(sample[sample.length - 1].tsVao)}` : null,
      journalTotal: journal.length,
      settledThatFrozenTotal: settledThat.length,
      settledThatUnfrozenTotal: settledUnfrozenTotal,
      excludedInvalid: {
        n: excludedInvalid.length,
        note: 'Bản ghi loai=that có ketQua nhưng r=null (khong_hop_le: giá entry mô phỏng nằm ngoài [SL,TP]) — loại khỏi mẫu.',
      },
    },
    preRegistration: policy.PRE_REGISTRATION,
    calibrationTrain60: {
      trainN: split.train.length,
      holdoutN: split.holdout.length,
      purgedBoundaryN: split.purgedBoundaryN,
      trainRangeVN: split.train.length ? `${fmtVN(split.train[0].tsVao)} -> ${fmtVN(split.train[split.train.length - 1].tsVao)}` : null,
      holdoutRangeVN: split.holdout.length ? `${fmtVN(split.holdout[0].tsVao)} -> ${fmtVN(split.holdout[split.holdout.length - 1].tsVao)}` : null,
      ktWeight: calibrated.ktWeight,
      ktPromoted: calibrated.ktPromoted,
      minPresentSensors: calibrated.minPresentSensors,
      thresholds: calibrated.thresholds,
      sensorCalibrationMeta: calibrated.sensorCalibrationMeta,
      ktDiagnostics: {
        holdoutAucGross: policy.round(ktHoldoutAucGross.auc, 4),
        holdoutAucCI95: ktHoldoutAucGross.ci95.map((v) => policy.round(v, 4)),
        fullSampleAucGross: policy.round(ktFullAucGross.auc, 4),
        fullSampleAucCI95: ktFullAucGross.ci95.map((v) => policy.round(v, 4)),
      },
    },
    holdout40Gate: holdoutEval.stats,
    train60Stats: trainEval.stats,
    fullSampleV1Stats: fullEval.stats,
    comparisonVsWave1Legacy: {
      fullSampleN: sample.length,
      wave1LegacySend: wave1Stats.decisions.SEND,
      v1PresentOnlySend: fullEval.stats.decisions.SEND,
      holdout40V1Send: holdoutEval.stats.decisions.SEND,
      primaryGateVerdictHoldout40: holdoutEval.stats.shipGateStep0,
    },
    dataSources: {
      flowLoad: flowBundle.stats,
      newsLoad: {
        hasFeedOrTriage: newsCtx.hasFeedOrTriage,
        hasRealAssessments: newsCtx.hasAssessments,
        feedCount: newsCtx.feedCount,
        triageCount: newsCtx.triageCount,
        assessmentRealCount: newsCtx.assessmentRealCount,
        coverageStartVN: newsCtx.coverageStartTs ? fmtVN(newsCtx.coverageStartTs) : null,
        coverageEndVN: newsCtx.coverageEndTs ? fmtVN(newsCtx.coverageEndTs) : null,
        note: newsCtx.hasAssessments
          ? 'Đã nạp nhận định news-assessment.jsonl thật.'
          : newsCtx.hasFeedOrTriage
          ? 'Đã có news-feed.jsonl + news-triage.jsonl từ trạm (từ 30/11), nhưng chưa có news-assessment.jsonl từ model Wave 2 thật -> Tin giữ null kèm nullReason chi tiết.'
          : 'Chưa có dữ liệu Tin -> Tin chưa đo được (nullReason=feed_missing).',
      },
      calendar: { generatedAt: cal.generatedAt, minDate: cal.minDate, vetoEventsInFile: cal.events.length },
    },
  };

  return {
    summary,
    decisionsV1: fullEval.decisions,
    decisionsHoldout: holdoutEval.decisions,
    decisionsWave1: wave1.decisions,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const res = await runReplay(args);
  const activeDecisions = args.policy === 'wave1' ? res.decisionsWave1 : res.decisionsV1;

  console.log('===== REPLAY EVALS — STEP 0 + STEP 1 GATE (Trade.2026) =====');
  console.log(JSON.stringify(res.summary, null, 2));

  if (!args.summaryOnly) {
    console.log(`\n===== DECISION LOG (${args.policy === 'wave1' ? 'Wave 1 Legacy' : 'v1 Present-Only + Null-Reason'}) =====`);
    for (const d of activeDecisions) console.log(JSON.stringify(d));
    console.log('\n===== BẢNG TỪNG TÍN HIỆU =====');
    console.log('tsVao(VN)            | coin  side  | KT Flow  Tin   | present | QĐ    | r     | netR  | gộp/ròng | nullReasons');
    for (const d of activeDecisions) {
      const r = d.outcome.r >= 0 ? `+${d.outcome.r}` : `${d.outcome.r}`;
      const nr = typeof d.outcome.netR === 'number' ? (d.outcome.netR >= 0 ? `+${d.outcome.netR}` : `${d.outcome.netR}`) : 'null';
      const fl = d.scores.flow == null ? 'null' : String(d.scores.flow);
      const nw = d.scores.news == null ? 'null' : String(d.scores.news);
      const pr = d.presentCount != null ? `${d.presentCount}` : '—';
      const winTag = `${d.outcome.win ? 'W' : 'L'}/${d.outcome.netWin == null ? '?' : d.outcome.netWin ? 'W' : 'L'}`;
      const nulls = d.nullReasons ? Object.entries(d.nullReasons).map(([k, v]) => `${k}:${v}`).join(',') : '';
      console.log(
        `${d.tsVN.padEnd(21)}| ${String(d.coin).padEnd(5)} ${String(d.side).padEnd(5)} | ${String(d.scores.kt).padEnd(2)} ${fl.padEnd(5)} ${nw.padEnd(5)} | ${pr.padEnd(7)} | ${d.decision.padEnd(5)} | ${r.padEnd(5)} | ${nr.padEnd(5)} | ${winTag.padEnd(8)} | ${nulls}`
      );
    }
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('REPLAY FAILED:', e); process.exit(1); });
}

module.exports = {
  parseCliArgs,
  loadJournal,
  loadFlow,
  loadNews,
  loadCalendar,
  flowScore,
  docCoverageHopLe,
  coverageToFlowScore,
  flowCtxFromCoverage,
  checkCalendarVeto,
  runWave1Legacy,
  runReplay,
};
