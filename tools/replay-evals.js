// replay-evals.js — Replay evals Wave 2 gate cho đội agent tự build Trade.2026.
// Chạy lại 30 tín hiệu `that` đã ngã ngũ gần nhất qua đúng luật quyết định
// spec Wave 1 §3 (KT/Flow/Tin, cổng KT>=70 & RR>=2, VETO, luật xung đột)
// và so với baseline. CHỈ ĐỌC dữ liệu — không ghi/sửa bất kỳ file dữ liệu nào.
// Kết quả in ra stdout (JSON + bảng tóm tắt).
//
// Cách chạy: node tools/replay-evals.js [--n 30]
//
// GIỚI HẠN ĐÃ BIẾT (ghi rõ, không bịa):
//  - Tin tức: không có file news-assessment.jsonl / news-feed.jsonl /
//    news-triage.jsonl ở local -> Tin = 50 trung tính cho mọi tín hiệu,
//    VETO tin tức không kiểm chứng được.
//  - Derivs (funding/OI): không có dữ liệu lịch sử funding/OI trong data/
//    -> luật derivs bỏ qua.
//  - Lịch kinh tế: file economic_calendar_data.json hiện chỉ phủ từ
//    05/12/2026 trở đi -> VETO lịch chỉ kiểm chứng được với tín hiệu
//    từ 05/12; tín hiệu trước đó ghi vetoCheck="unknown".
//  - Flow: live store chỉ từ 01/12; để phủ đủ cửa sổ 30' của các tín
//    hiệu tháng 11, script đọc thêm archive tháng 11 cùng thư mục data/
//    (cùng định dạng JSONL, cùng nguồn). Báo cáo ghi rõ bao nhiêu ca
//    phải nhờ archive và bao nhiêu ca vẫn thiếu dữ liệu flow.
//
// Tái hiện trung thực DataHub.flowScore (assets/js/datahub.js:562):
//   cửa sổ [tsVao-30', tsVao], whale (buy-sell)/(buy+sell)*70 +
//   thanh lý contrarian ((liqLong-liqShort)/(liqLong+liqShort))*30,
//   kẹp [-100,100], làm tròn. Không có whale/liq -> 0.
//   LIQ_CONTRARIAN mặc định bật (cờ undefined -> contrarian).

'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const JOURNAL_STORE = path.join(DATA, '.journal-247-store.json');
const FLOW_LIVE = path.join(DATA, '.flow-247-store.json');
const CALENDAR = path.join(DATA, 'economic_calendar_data.json');

const N = parseInt((process.argv.find((a) => a.startsWith('--n=')) || '--n=30').split('=')[1], 10) || 30;
const W30 = 30 * 60 * 1000; // cửa sổ flow 30 phút (ms)
const VETO_PRE = 30 * 60 * 1000; // veto 30' trước sự kiện

function fmtVN(ms) {
  return new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}
function round1(x) { return Math.round(x * 10) / 10; }

// ---------- 1. Journal ----------
function loadJournal() {
  const outer = JSON.parse(fs.readFileSync(JOURNAL_STORE, 'utf8'));
  const arr = JSON.parse(outer.trade2026_signal_journal);
  arr.sort((a, b) => a.tsVao - b.tsVao);
  return arr;
}

// ---------- 2. Flow (live store + mọi archive tháng có trong data/) ----------
async function loadFlow() {
  const files = [FLOW_LIVE];
  for (const f of fs.readdirSync(DATA)) {
    if (/^\.flow-247-archive-\d{4}-\d{2}\.jsonl$/.test(f)) files.push(path.join(DATA, f));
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
      // dòng watermark `last` / dòng không phải whale-liq -> bỏ qua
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
  return { byCoin, stats: { files: perFile, lines, bad, skipped, dup } };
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
  if (!g) return { score: 0, hasData: false, nWhales: 0, nLiqs: 0 };
  const t0 = tsVao - W30;
  const w = g.w.slice(lowerBound(g.w, t0)).filter((x) => x.ts <= tsVao);
  const l = g.l.slice(lowerBound(g.l, t0)).filter((x) => x.ts <= tsVao);
  if (!w.length && !l.length) return { score: 0, hasData: false, nWhales: 0, nLiqs: 0 };
  const buy = w.reduce((s, x) => s + (x.side === 'BUY' ? x.usd : 0), 0);
  const sell = w.reduce((s, x) => s + (x.side === 'SELL' ? x.usd : 0), 0);
  const flow = buy + sell ? ((buy - sell) / (buy + sell)) * 70 : 0;
  const lg = l.reduce((s, x) => s + (x.huong === 'LONG' ? x.usd : 0), 0);
  const ls = l.reduce((s, x) => s + (x.huong === 'SHORT' ? x.usd : 0), 0);
  const liq = lg + ls ? ((lg - ls) / (lg + ls)) * 30 : 0; // dauLiq=+1 (contrarian mặc định)
  return {
    score: Math.max(-100, Math.min(100, Math.round(flow + liq))),
    hasData: true, nWhales: w.length, nLiqs: l.length,
    whaleBuy: Math.round(buy), whaleSell: Math.round(sell), liqLong: Math.round(lg), liqShort: Math.round(ls),
  };
}

// ---------- 3. Lịch kinh tế (VETO FOMC/CPI/NFP, 30' trước sự kiện) ----------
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

// Sự kiện veto: chỉ của Mỹ; loại trừ "Nonfarm Productivity" (không phải payrolls)
// và "Cleveland CPI MoM" (nowcast vùng, không phải kỳ công bố CPI).
function isVetoEvent(ev) {
  if ((ev.Country || '') !== 'United States') return false;
  const e = ev.Event || '';
  if (/FOMC/i.test(e)) return true;
  if (/Fed Interest Rate Decision/i.test(e)) return true;
  if (/Nonfarm Payrolls/i.test(e)) return true;
  if (/^CPI(\s|$)/i.test(e) || /Core CPI/i.test(e)) return true;
  return false;
}

function loadCalendar() {
  const c = JSON.parse(fs.readFileSync(CALENDAR, 'utf8'));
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

// Wilson 95% CI cho tỉ lệ (mẫu nhỏ)
function wilson(k, n, z = 1.96) {
  if (!n) return [null, null];
  const p = k / n, d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

async function main() {
  const journal = loadJournal();
  // "Đã ngã ngũ" = có ketQua với r là số. LOẠI khong_hop_le: bản ghi này có
  // ketQua object nhưng r/netR = null, ghiChu ghi rõ "loại khỏi train"
  // (giá entry mô phỏng nằm ngoài [SL,TP] — lệnh không vào được).
  // thang/thua/het_han đều có r số và được giữ lại.
  const excludedInvalid = journal.filter((s) => s.loai === 'that' && s.ketQua != null && typeof s.ketQua.r !== 'number');
  const settledThat = journal.filter((s) => s.loai === 'that' && s.ketQua != null && typeof s.ketQua.r === 'number');
  const sample = settledThat.slice(-N);
  const { byCoin, stats: flowStats } = await loadFlow();
  const cal = loadCalendar();
  const calMinTs = cal.minDate ? Date.parse(cal.minDate + 'T00:00:00Z') : null;

  const liveCutoff = Date.parse('2026-11-30T17:05:31Z'); // live store bắt đầu ~01/12 00:05 VN
  let nLiveOnly = 0; // số ca trong live-store window (không cần archive)

  const decisions = [];
  const seenCoinSide = []; // chống trùng 4h: [{coin, side, ts}]
  const triggers = { gateFail: 0, antiDupDrop: 0, maxOpenDowngrade: 0, conflictMinus15: 0, vetoCal: 0 };

  for (let i = 0; i < sample.length; i++) {
    const s = sample[i];
    const side = (s.side || '').toLowerCase();
    const kt = s.diem;
    const rr = s.rr;
    const reasons = [];
    let veto = null;

    // --- Flow ---
    const fr = flowScore(byCoin, s.coin, s.tsVao);
    const flowPts = side === 'long' ? 50 + fr.score / 2 : 50 - fr.score / 2;
    if (!fr.hasData) reasons.push(`Flow: không có whale/liq ${s.coin} trong 30' trước tín hiệu -> Flow=50 trung tính`);
    if (s.tsVao >= liveCutoff) nLiveOnly++;

    // --- Tin: không có dữ liệu lịch sử -> 50 trung tính ---
    const newsPts = 50;
    const newsRaw = { clusterId: null, importance: null, direction: null, confidence: null, note: 'KHONG_CO_DU_LIEU_LICH_SU' };

    // --- Derivs: không có dữ liệu funding/OI -> bỏ qua ---
    const derivs = null;

    // --- Điểm tổng + luật xung đột (§3.3) ---
    let total = 0.6 * kt + 0.25 * flowPts + 0.15 * newsPts;
    if (flowPts <= 20 && kt >= 80) {
      total -= 15;
      triggers.conflictMinus15++;
      reasons.push(`Xung đột: Flow ${round1(flowPts)} <= 20 trong khi KT ${kt} >= 80 -> -15 điểm`);
    }
    total = round1(total);

    // --- VETO lịch kinh tế (§3.4): 30' trước FOMC/CPI/NFP ---
    let vetoCheck = 'checked';
    if (calMinTs != null && s.tsVao < calMinTs) vetoCheck = 'unknown'; // file lịch không phủ ngày này
    let vetoEvent = null;
    if (vetoCheck === 'checked') {
      vetoEvent = cal.events.find((e) => s.tsVao >= e.ts - VETO_PRE && s.tsVao < e.ts) || null;
    }
    if (vetoEvent) {
      veto = { type: 'lich_kinh_te', event: vetoEvent.event, eventTs: vetoEvent.ts, eventTsVN: fmtVN(vetoEvent.ts) };
      triggers.vetoCal++;
      reasons.push(`VETO lịch: tín hiệu trong 30' trước ${vetoEvent.event} (${fmtVN(vetoEvent.ts)})`);
    }

    // --- Quyết định (§3.3 + §3.4 + §3.5), thứ tự: VETO > cổng tối thiểu > điểm tổng ---
    let decision;
    if (veto) {
      decision = 'VETO';
    } else if (!(kt >= 70 && rr >= 2)) {
      decision = 'DROP';
      triggers.gateFail++;
      reasons.push(`Không đạt cổng tối thiểu: KT ${kt} (cần >=70), RR ${rr} (cần >=2)`);
    } else if (total >= 75) {
      decision = 'SEND';
    } else if (total >= 65) {
      decision = 'WATCH';
    } else {
      decision = 'DROP';
    }
    if (decision === 'SEND' || decision === 'WATCH') {
      // chống trùng 4h cùng coin + cùng chiều (§3.5)
      const dup = seenCoinSide.find((x) => x.coin === s.coin && x.side === side && s.tsVao - x.ts < 4 * 3600e3);
      if (dup) {
        decision = 'DROP';
        triggers.antiDupDrop++;
        reasons.push(`Chống trùng: cùng ${s.coin} ${side} trong 4h (tín hiệu ${dup.id} lúc ${fmtVN(dup.ts)})`);
      }
    }
    if (decision === 'SEND') {
      // tối đa 3 đang mở (§3.5): bản ghi that có tsVao trong 6h trước và chưa ngã ngũ tại tsVao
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
    if (decision === 'SEND' || decision === 'WATCH') reasons.push(`KT ${kt} đạt cổng; Flow ${round1(flowPts)}; Tin 50 (trung tính, thiếu dữ liệu); tổng ${total}`);

    const win = s.ketQua.r > 0;
    decisions.push({
      id: `SYN-20261206-${String(i + 1).padStart(4, '0')}`,
      ts: s.tsVao, tsVN: fmtVN(s.tsVao),
      journalId: s.id, coin: s.coin, side, giaVao: s.giaVao, sl: s.sl, tp: s.tp, rr,
      scores: { kt, flow: round1(flowPts), news: newsPts, total },
      flowRaw: { flowScore: fr.score, hasData: fr.hasData, nWhales: fr.nWhales, nLiqs: fr.nLiqs,
        whaleBuy: fr.whaleBuy ?? null, whaleSell: fr.whaleSell ?? null, liqLong: fr.liqLong ?? null, liqShort: fr.liqShort ?? null, derivs },
      newsRaw, decision, reasons, veto, vetoCheck,
      outcome: { r: s.ketQua.r, netR: s.ketQua.netR, win, ketQua: s.ketQua.ketQua },
    });
  }

  // ---------- Tổng hợp ----------
  const wins = sample.filter((s) => s.ketQua.r > 0).length;
  // mean chỉ trên giá trị số; bản ghi cũ (vd DYDX 30/09) có r số nhưng
  // netR undefined (ghi trước khi có netR) -> bỏ khỏi mẫu netR, đếm riêng.
  const meanR = (arr) => {
    const nums = arr.filter((v) => typeof v === 'number');
    return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
  };
  const baseR = meanR(sample.map((s) => s.ketQua.r));
  const baseNetR = meanR(sample.map((s) => s.ketQua.netR));
  const netRMissing = sample.filter((s) => typeof s.ketQua.netR !== 'number').map((s) => s.id);
  const kt70 = sample.filter((s) => s.diem >= 70);
  const kt70wins = kt70.filter((s) => s.ketQua.r > 0).length;

  const byDec = {};
  for (const d of ['SEND', 'WATCH', 'DROP', 'VETO']) {
    const g = decisions.filter((x) => x.decision === d);
    byDec[d] = {
      n: g.length,
      wins: g.filter((x) => x.outcome.win).length,
      winRate: g.length ? round1((g.filter((x) => x.outcome.win).length / g.length) * 100) : null,
      meanR: g.length ? round1(meanR(g.map((x) => x.outcome.r)) * 100) / 100 : null,
      meanNetR: g.length ? round1(meanR(g.map((x) => x.outcome.netR)) * 100) / 100 : null,
    };
  }
  const send = decisions.filter((x) => x.decision === 'SEND');
  const sendWins = send.filter((x) => x.outcome.win).length;
  const [sendLo, sendHi] = wilson(sendWins, send.length);
  const [baseLo, baseHi] = wilson(wins, sample.length);

  // SEND sai: luồng nào cho điểm cao nhất
  const wrongSend = send.filter((x) => !x.outcome.win);
  const liarTally = { KT: 0, Flow: 0, Tin: 0, tie: 0 };
  for (const x of wrongSend) {
    const m = Math.max(x.scores.kt, x.scores.flow, x.scores.news);
    const top = ['kt', 'flow', 'news'].filter((k) => x.scores[k] === m);
    if (top.length > 1) liarTally.tie++;
    else if (top[0] === 'kt') liarTally.KT++;
    else if (top[0] === 'flow') liarTally.Flow++;
    else liarTally.Tin++;
  }
  const rightSend = send.filter((x) => x.outcome.win);

  const flowMissing = decisions.filter((x) => !x.flowRaw.hasData).length;
  const vetoUnknown = decisions.filter((x) => x.vetoCheck === 'unknown').length;

  const summary = {
    meta: {
      generatedAt: new Date().toISOString(),
      generatedAtVN: fmtVN(Date.now()),
      sampleN: sample.length,
      rangeVN: `${fmtVN(sample[0].tsVao)} -> ${fmtVN(sample[sample.length - 1].tsVao)}`,
      journalTotal: journal.length,
      settledThatTotal: settledThat.length,
      excludedInvalid: {
        n: excludedInvalid.length,
        note: 'Bản ghi loai=that có ketQua nhưng r=null (khong_hop_le: giá entry mô phỏng nằm ngoài [SL,TP], ghiChu "loại khỏi train") — loại khỏi mẫu, không tính là thua.',
      },
    },
    ruleTriggers: triggers,
    baseline: {
      n: sample.length, wins, winRate: round1((wins / sample.length) * 100),
      meanR: round1(baseR * 100) / 100, meanNetR: round1(baseNetR * 100) / 100,
      wilson95: [round1(baseLo * 1000) / 10, round1(baseHi * 1000) / 10],
    },
    baselineKT70: {
      n: kt70.length, wins: kt70wins,
      winRate: kt70.length ? round1((kt70wins / kt70.length) * 100) : null,
      note: 'Cổng KT>=70 & RR>=2: mọi tín hiệu trong mẫu đều đạt (engine chỉ ghi diem>=70, RR=2) nên cổng không tách được mẫu.',
    },
    decisions: byDec,
    sendAccuracy: {
      n: send.length, wins: sendWins,
      accuracy: send.length ? round1((sendWins / send.length) * 100) : null,
      wilson95: send.length ? [round1(sendLo * 1000) / 10, round1(sendHi * 1000) / 10] : [null, null],
      meanR: byDec.SEND.meanR, meanNetR: byDec.SEND.meanNetR,
    },
    verdict: {
      // Cổng spec §10 Wave 2: chỉ ship nếu replay không tệ hơn baseline.
      sendVsBaselinePP: send.length ? round1(((sendWins / send.length) - (wins / sample.length)) * 1000) / 10 : null,
      shipWave2: null, // điền bằng tay sau khi xem số liệu + khoảng tin cậy (mẫu n=30 nhỏ)
    },
    diagnostics: {
      netRMissing: { n: netRMissing.length, ids: netRMissing, note: 'Bản ghi có r số nhưng netR thiếu (ghi trước khi engine tính netR); meanNetR tính trên các bản ghi còn lại.' },
      flowMissing: { n: flowMissing, pct: round1((flowMissing / sample.length) * 100) },
      flowNeedsArchive: {
        n: sample.length - nLiveOnly,
        note: `Số ca rơi trước mốc live-store 01/12 00:05 VN (phải đọc archive tháng 11 mới có dữ liệu flow). Nếu chỉ dùng live store, ${sample.length - nLiveOnly}/${sample.length} ca sẽ bị tính Flow=50 thiếu dữ liệu.`,
      },
      vetoCheckUnknown: { n: vetoUnknown, note: 'File lịch hiện chỉ phủ từ 05/12/2026; tín hiệu trước đó không kiểm chứng được VETO lịch.' },
      wrongSendLiar: liarTally,
      wrongSendMeanKT: wrongSend.length ? round1(meanR(wrongSend.map((x) => x.scores.kt)) * 10) / 10 : null,
      wrongSendMeanFlow: wrongSend.length ? round1(meanR(wrongSend.map((x) => x.scores.flow)) * 10) / 10 : null,
      rightSendMeanKT: rightSend.length ? round1(meanR(rightSend.map((x) => x.scores.kt)) * 10) / 10 : null,
      rightSendMeanFlow: rightSend.length ? round1(meanR(rightSend.map((x) => x.scores.flow)) * 10) / 10 : null,
      newsLimitation: 'Tin = 50 trung tính cho 100% mẫu (không có dữ liệu assessment lịch sử); Tin không bao giờ là luồng cao nhất trong SEND sai vì KT>=70 luôn lớn hơn 50. Phân tích "luồng nói dối" thực chất chỉ so KT với Flow.',
      derivsLimitation: 'Không có dữ liệu funding/OI lịch sử; luật derivs cực đoan (§3.3) không áp dụng được cho ca nào.',
    },
    flowLoad: flowStats,
    calendar: { generatedAt: cal.generatedAt, minDate: cal.minDate, vetoEventsInFile: cal.events.length },
  };

  // ---------- In kết quả ----------
  console.log('===== REPLAY EVALS — WAVE 2 GATE (Trade.2026 agent team) =====');
  console.log(JSON.stringify(summary, null, 2));
  console.log('\n===== DECISION LOG (format spec Wave 1 §7) =====');
  for (const d of decisions) console.log(JSON.stringify(d));
  console.log('\n===== BẢNG TỪNG TÍN HIỆU =====');
  console.log('tsVao(VN)            | coin side | KT Flow Tin | total | QĐ    | r     | đúng?');
  for (const d of decisions) {
    const r = d.outcome.r >= 0 ? `+${d.outcome.r}` : `${d.outcome.r}`;
    console.log(`${d.tsVN.padEnd(21)}| ${d.coin.padEnd(5)} ${d.side.padEnd(5)}| ${String(d.scores.kt).padEnd(2)} ${String(d.scores.flow).padEnd(4)} ${d.scores.news}  | ${String(d.scores.total).padEnd(5)} | ${d.decision.padEnd(5)} | ${r.padEnd(5)} | ${d.outcome.win ? 'THẮNG' : 'thua'}${d.flowRaw.hasData ? '' : ' (thiếu flow)'}`);
  }
}

main().catch((e) => { console.error('REPLAY FAILED:', e); process.exit(1); });
