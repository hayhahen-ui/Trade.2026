'use strict';
// Node >= 18. Dùng một thư mục riêng (mới hoặc rỗng) cho một cohort.
// node tools/forward-wave3.js init|ingest|score|status|report --dir DIR
// ingest nhận một object hoặc mảng JSON từ stdin, trước trần lưu trữ của trạm.
// Ví dụ trường: {coin,side:"short",tsVao,diem,giaVaoKeHoach,sl,tp,loai:"that"}.
// score lưu cam kết cửa sổ nến. report đối chiếu lại sau T1 rồi chốt một lần.
// Lưu riêng hash manifest và các checkpoint trả về để phát hiện rollback cả thư mục.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MINUTE = 60000, DAY = 86400000;
const SPEC = Object.freeze({
  version: 'Trade.2026 Wave 3 v3 C',
  base: 'abbab91e55d18f16cdba9a09493d5edee2c3bad0',
  weeks: 40, halfWeeks: 20, expectedN: 132, minN: 100, minDays: 50,
  clock: 'Date.now UTC ms; [t0,mid), [mid,t1); tsVao for day and half; no early stop',
  source: 'stdin JSON object or array; loai absent/that; side short/SHORT; verdict absent/SHORT; coin A-Z0-9',
  fields: 'tsVao integer UTC ms; diem finite [0,100]; numeric giaVaoKeHoach/sl/tp; legacy giaVao is plan only',
  intake: 't0 <= tsVao <= receipt < t1 and receipt before first subsequent 1m candle closes',
  dedup: 'first valid real SHORT per coin in receipt order, before score threshold; no history before t0',
  cooldownHours: 6, side: 'short', minScore: 85, maxScore: 100,
  plan: 'ingest checks 0 < tp < giaVaoKeHoach < sl; keep plan for audit only',
  entryReplay: 'bars[0].open = bars[0][1] at first closed 1m openTime > tsVao; 1R = sl - entryReplay',
  invalidEntry: 'SHORT requires tp < entryReplay < sl; otherwise EXCLUDE khong_hop_le before MARK and FT',
  endpoint: 'https://data-api.binance.vision/api/v3/klines',
  pairSuffix: 'USDT', interval: '1m', limit: 241, timeoutMs: 10000,
  horizonMinutes: 240, maxEntryLagMs: 120000,
  bars: 'first openTime > tsVao; 240 contiguous closed minutes; SHA256 compact JSON {bars:[time,o,h,l,c][],outcome}',
  missing: 'retry on next score; exclude absent symbol/entry/gap only at or after both T1 and latest maturity',
  recovery: 'transport, malformed payload or changed commitment block finalization; no manual skips',
  primary: 'MARK last close; equal weight per completed signal; gate n/days count completed MARK only',
  returns: 'gross=(entryReplay-exit)/risk; cost=(entryReplay+exit)*7/10000/risk; stress changes cost only',
  firstTouch: 'include entry; open > sl after entry takes priority; dual touch excludes FT only; else tp/sl/last close',
  costBpsPerSide: 7, stress: 1.5, pfMin: 1.2, dropTop: 3,
  pf: 'sum positive net / abs(sum negative net); positive only = +Infinity; all zero = undefined',
  topOrder: 'net descending, tsVao ascending, ledger sequence ascending',
  bootstrap: 'UTC days sorted ascending, G draws of whole days with replacement, sum net / sum n',
  rng: 'mulberry32', seed: 20261217, rounds: 10000,
  ci95: 'baseline MARK net, two-sided percentile floor(p*(m-1)), p=0.025/0.975',
  basis: 'baseline net except stress gate; FT mean over unambiguous exits; no minimum per half',
  gates: ['stress net TB > 0', 'CI95 lower > 0', 'PF >= 1.2', 'both halves net TB > 0',
    'net TB after dropping top 3 >= 0', 'first-touch net TB >= 0'],
  decision: 'raw values, missing metric fails; n < 100 or days < 50: KHONG_DU_MAU; else all DAT or KHONG_DAT',
  format: 'SHA256 lowercase hex; spec compact JSON UTF-8 in declaration order; tool/test exact bytes; ledger JSONL v1',
});
const sha = value => createHash('sha256').update(value).digest('hex');
const digest = obj => sha(JSON.stringify(obj));
const day = ts => Math.floor(ts / DAY);
const firstMinute = ts => (Math.floor(ts / MINUTE) + 1) * MINUTE;
const horizon = SPEC.horizonMinutes * MINUTE;
const positive = x => Number.isFinite(x) && x > 0;

function check(ok, code = 'INTEGRITY') {
  if (!ok) throw Object.assign(new Error(code), { waveCode: code });
}

function manifest(t0, wire) {
  return {
    t0, mid: t0 + SPEC.halfWeeks * 7 * DAY, t1: t0 + SPEC.weeks * 7 * DAY,
    spec: SPEC, specSha256: digest(SPEC),
    ...(wire && { wiring: wire.binding }),
    toolSha256: sha(fs.readFileSync(__filename)),
    testSha256: sha(fs.readFileSync(path.join(__dirname, 'test-forward-wave3.js'))),
  };
}

// Một writer cho cả ingest, score và seal. Head riêng để phát hiện mất đuôi.
// Lỗi giữa append và cập nhật head phải dừng, không tự cắt hoặc vá sổ.
function save(file, text, flags, mode = 0o600) {
  const fd = fs.openSync(file, flags, mode);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function openBook(dir, init, now, wire) {
  const config = path.join(dir, 'manifest.json');
  const ledger = path.join(dir, 'ledger.jsonl');
  const head = path.join(dir, 'head.json');
  if (init) {
    check(fs.readdirSync(dir).length === (wire ? 0 : 1), 'DIR_NOT_EMPTY');
    save(config, JSON.stringify(manifest(now, wire), null, 2) + '\n', 'wx', 0o400);
    save(ledger, '', 'wx');
  }
  for (const file of init ? [config, ledger] : [config, ledger, head]) {
    const s = fs.lstatSync(file, { throwIfNoEntry: false });
    check(s?.isFile() && s.nlink === 1);
  }
  const raw = fs.readFileSync(config);
  let m;
  try { m = JSON.parse(raw); } catch { check(false, 'MANIFEST_CHANGED'); }
  check(!m?.wiring || wire, 'WIRED_ONLY');
  check(Number.isSafeInteger(m?.t0) && raw.equals(Buffer.from(JSON.stringify(manifest(m.t0, wire), null, 2) + '\n')),
    'MANIFEST_CHANGED');
  const manifestHash = sha(raw);
  let tail = manifestHash;
  const events = [];
  const checkpoint = () => JSON.stringify({ manifestHash, count: events.length, tail }) + '\n';

  function add(event) {
    const link = { seq: events.length, prev: tail, event };
    tail = digest(link);
    events.push(event);
    return JSON.stringify({ ...link, hash: tail }) + '\n';
  }
  function append(batch) {
    if (!batch.length) return;
    const text = batch.map(add).join('');
    if (wire) return wire.commit(text, JSON.parse(checkpoint()));
    save(ledger, text, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    const tmp = head + '.next';
    save(tmp, checkpoint(), 'wx');
    fs.renameSync(tmp, head);
  }
  if (init) append([{ type: 'OPEN', at: now, manifestHash }]);
  else {
    if (wire) wire.recover(manifestHash);
    check(!fs.existsSync(head + '.next'));
    const bytes = fs.readFileSync(ledger);
    const lines = bytes.toString('utf8').split('\n');
    check(lines.pop() === '' && lines.length > 0);
    let offset = 0;
    for (const line of lines) {
      let event;
      try { event = JSON.parse(line).event; } catch { check(false); }
      const canonical = Buffer.from(add(event));
      check(bytes.subarray(offset, offset + canonical.length).equals(canonical));
      offset += canonical.length;
    }
    check(offset === bytes.length && events[0]?.type === 'OPEN' && events[0].manifestHash === manifestHash);
    check(fs.readFileSync(head, 'utf8') === checkpoint());
  }
  if (wire) wire.verify(JSON.parse(checkpoint()));
  check(now >= events.at(-1).at, 'CLOCK_ROLLBACK');
  return { m, manifestHash, events, append, tail: () => tail };
}

function state(book) {
  const signals = new Map(), ready = new Map(), excluded = new Set(), last = new Map();
  let rejected = 0, attempts = 0, sealed = null;
  for (const [seq, e] of book.events.entries()) {
    switch (e.type) {
      case 'OPEN': break;
      case 'ACCEPT':
        signals.set(seq, { ...e.signal, seq });
        last.set(e.signal.coin, e.signal.tsVao);
        break;
      case 'REJECT':
        rejected++;
        if (e.reserve) last.set(e.reserve.coin, e.reserve.tsVao);
        break;
      case 'RETRY': attempts++; break;
      case 'SCORED': ready.set(e.ref, e.commitment); break;
      case 'EXCLUDE': excluded.add(e.ref); break;
      case 'SEAL': sealed = e.report; break;
      default: check(false);
    }
  }
  const pending = [...signals.values()].filter(s => !ready.has(s.seq) && !excluded.has(s.seq));
  return { signals, ready, excluded, last, pending, rejected, attempts, sealed };
}

// Chỉ xuất các trường vận hành cố định, không trả lại dữ liệu đầu vào.
function status(book, now) {
  const s = state(book);
  return { ok: true, integrity: true, manifestHash: book.manifestHash, headHash: book.tail(),
    events: book.events.length, t0: book.m.t0, t1: book.m.t1,
    phase: s.sealed ? 'SEALED' : now < book.m.t1 ? 'OPEN' : 'CLOSED',
    accepted: s.signals.size, daysUTC: new Set([...s.signals.values()].map(x => day(x.tsVao))).size,
    rejected: s.rejected, scored: s.ready.size, excluded: s.excluded.size,
    pending: s.pending.length, retryEvents: s.attempts };
}

function candidate(r, now, m, last) {
  const reject = (reason, reserve) => ({ type: 'REJECT', at: now, reason, sourceHash: digest(r), reserve });
  if (!r || typeof r !== 'object' || Array.isArray(r)) return reject('BAD_RECORD');
  const { coin, tsVao, diem, sl, tp } = r;
  // Chuẩn hóa tên cũ của stdin ngay tại biên. Sổ chỉ lưu giá kế hoạch.
  const giaVaoKeHoach = Object.hasOwn(r, 'giaVaoKeHoach') ? r.giaVaoKeHoach : r.giaVao;
  if (r.loai !== undefined && r.loai !== 'that') return reject('NOT_REAL');
  if (!['short', 'SHORT'].includes(r.side) || (r.verdict !== undefined && r.verdict !== 'SHORT'))
    return reject('NOT_SHORT');
  if (typeof coin !== 'string' || !/^[A-Z0-9]+$/.test(coin)) return reject('BAD_COIN');
  if (!Number.isSafeInteger(tsVao) || tsVao < m.t0 || tsVao >= m.t1 || tsVao > now || now >= m.t1)
    return reject('OUTSIDE_WINDOW');
  if (now >= firstMinute(tsVao) + MINUTE) return reject('LATE');
  if (![giaVaoKeHoach, sl, tp].every(positive) || !(tp < giaVaoKeHoach && giaVaoKeHoach < sl))
    return reject('BAD_BRACKET');
  if (!Number.isFinite(diem) || diem < 0 || diem > SPEC.maxScore) return reject('BAD_SCORE');
  if (last.has(coin) && tsVao - last.get(coin) < SPEC.cooldownHours * 60 * MINUTE)
    return reject('DUPLICATE_6H');
  last.set(coin, tsVao);
  if (diem < SPEC.minScore) return reject('BELOW_85', { coin, tsVao });
  return { type: 'ACCEPT', at: now, signal: { coin, tsVao, diem, giaVaoKeHoach, sl, tp, side: SPEC.side } };
}

function ingest(book, now, s, input, receipts) {
  const rows = Array.isArray(input) ? input : [input];
  check(rows.length, 'EMPTY_BATCH');
  book.append(rows.map((r, i) => {
    const event = candidate(r, now, book.m, s.last);
    if (!receipts) return event;
    // Cursor theo id và quyết định dùng chung một dòng hash, kể cả khi đã lỡ hạn.
    const missed = event.reason === 'LATE' || event.reason === 'OUTSIDE_WINDOW';
    return { ...event, receipt: receipts[i], missed };
  }));
}

// Không ép null, boolean hay chuỗi rỗng thành giá hoặc thời gian.
function windowOf(raw, r, now) {
  if (!Array.isArray(raw) || raw.length > SPEC.limit) return { retry: 'BAD_DATA' };
  let previous = -1;
  const bars = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 6) return { retry: 'BAD_DATA' };
    const [time, o, h, l, c] = row.slice(0, 5).map(v =>
      typeof v === 'string' && v.trim() ? Number(v) : v);
    if (!Number.isSafeInteger(time) || time % MINUTE || time <= previous ||
        ![o, h, l, c].every(positive) || h < Math.max(o, c) || l > Math.min(o, c))
      return { retry: 'BAD_DATA' };
    previous = time;
    if (time > r.tsVao && time + MINUTE <= now) bars.push([time, o, h, l, c]);
  }
  if (!bars.length) return { missing: 'NO_ENTRY' };
  if (bars[0][0] - r.tsVao > SPEC.maxEntryLagMs) return { missing: 'ENTRY_GAP' };
  for (let i = 0; i < SPEC.horizonMinutes; i++) {
    if (bars[i]?.[0] !== bars[0][0] + i * MINUTE) return { missing: 'INCOMPLETE_240' };
  }
  return { bars: bars.slice(0, SPEC.horizonMinutes) };
}

async function load(r, now) {
  const params = new URLSearchParams({ symbol: r.coin + SPEC.pairSuffix, interval: SPEC.interval,
    startTime: r.tsVao, limit: SPEC.limit });
  try {
    const res = await fetch(SPEC.endpoint + '?' + params, {
      signal: AbortSignal.timeout(SPEC.timeoutMs), redirect: 'error',
    });
    if (!res.ok) {
      if (res.status === 400 && (await res.json()).code === -1121) return { missing: 'UNKNOWN_SYMBOL' };
      await res.body?.cancel();
      return { retry: 'API_ERROR' };
    }
    return windowOf(await res.json(), r, now);
  } catch { return { retry: 'API_ERROR' }; }
}

async function score(book, now, s, limit = Infinity) {
  const batch = [];
  for (const r of s.pending) {
    if (batch.length >= limit) break;
    if (now < firstMinute(r.tsVao) + horizon) continue;
    const data = await load(r, now);
    const event = { at: now, ref: r.seq };
    if (data.bars) {
      // Không ghi giá thoát, đường giá, R hay loại chạm vào sổ trước T1.
      const outcome = replay(r, data.bars);
      if (outcome.exclude) batch.push({ ...event, type: 'EXCLUDE', reason: outcome.exclude });
      else batch.push({ ...event, type: 'SCORED', commitment: digest({ bars: data.bars, outcome }) });
    } else {
      const final = data.missing && now >= book.m.t1 && now >= r.tsVao + SPEC.maxEntryLagMs + horizon;
      batch.push({ ...event, type: final ? 'EXCLUDE' : 'RETRY', reason: data.missing ?? data.retry });
      if (data.retry === 'API_ERROR') break; // tránh tiếp tục dồn yêu cầu khi bị giới hạn
    }
  }
  book.append(batch);
}

function replay({ sl, tp, seq, tsVao }, bars) {
  // windowOf đã bỏ nến cùng phút. Kiểm tra trước khi chia cho risk hoặc xét chạm.
  const entryReplay = bars[0][1];
  if (!(tp < entryReplay && entryReplay < sl)) return { exclude: 'khong_hop_le' };
  const risk = sl - entryReplay;
  const gross = exit => (entryReplay - exit) / risk;
  const cost = exit => (entryReplay + exit) * SPEC.costBpsPerSide / 10000 / risk;
  const close = bars.at(-1)[4];
  let exit = close, touch = 'chuaCham';
  for (const [i, [, open, high, low]] of bars.entries()) {
    if (i > 0 && open > sl) { exit = open; touch = 'gapQuaSL'; break; }
    if (high >= sl && low <= tp) { touch = 'moHoCungNen'; break; }
    if (high >= sl) { exit = sl; touch = 'sl'; break; }
    if (low <= tp) { exit = tp; touch = 'tp'; break; }
  }
  const net = gross(close) - cost(close);
  const stress = gross(close) - SPEC.stress * cost(close);
  const ft = touch === 'moHoCungNen' ? null : gross(exit) - cost(exit);
  check([net, stress].every(Number.isFinite) && (ft === null || Number.isFinite(ft)), 'ARITHMETIC');
  return { seq, tsVao, net, stress, ft, touch };
}

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Tổng và số lệnh đi cùng nhau. Mỗi vòng rút G ngày, không rút từng lệnh
// và không lấy trung bình đơn giản của G trung bình ngày.
function clusterCI(rows) {
  const days = new Map();
  for (const r of rows) {
    const k = day(r.tsVao);
    if (!days.has(k)) days.set(k, { k, sum: 0, n: 0 });
    const block = days.get(k);
    block.sum += r.net;
    block.n++;
  }
  const blocks = [...days.values()].sort((a, b) => a.k - b.k);
  const g = blocks.length;
  if (g < 2) return null;
  const next = mulberry32(SPEC.seed), values = [];
  for (let round = 0; round < SPEC.rounds; round++) {
    let sum = 0, n = 0;
    for (let i = 0; i < g; i++) {
      const block = blocks[Math.floor(next() * g)];
      sum += block.sum;
      n += block.n;
    }
    values.push(sum / n);
  }
  values.sort((a, b) => a - b);
  return [0.025, 0.975].map(p => values[Math.floor(p * (values.length - 1))]);
}

function decide(x) {
  const gates = {
    stress: positive(x.stressNetTB),
    ci95: positive(x.ci95Net?.[0]),
    pf: x.pfVoHan || (Number.isFinite(x.pfNet) && x.pfNet >= SPEC.pfMin),
    halves: positive(x.firstHalf.netTB) && positive(x.secondHalf.netTB),
    dropTop3: Number.isFinite(x.withoutTop3) && x.withoutTop3 >= 0,
    firstTouch: Number.isFinite(x.ftNetTB) && x.ftNetTB >= 0,
  };
  const enough = x.n >= SPEC.minN && x.daysUTC >= SPEC.minDays;
  return { gates, verdict: !enough ? 'KHONG_DU_MAU' : Object.values(gates).every(Boolean) ? 'DAT' : 'KHONG_DAT' };
}

function evaluate(rows, mid) {
  const avg = (a, key = 'net') => a.length ? a.reduce((s, x) => s + x[key], 0) / a.length : null;
  const half = a => ({ n: a.length, netTB: avg(a) });
  const ranked = [...rows].sort((a, b) => b.net - a.net || a.tsVao - b.tsVao || a.seq - b.seq);
  const drop = new Set(ranked.slice(0, SPEC.dropTop).map(r => r.seq));
  const usable = rows.filter(r => r.ft !== null);
  let gain = 0, loss = 0;
  for (const { net } of rows) {
    if (net > 0) gain += net;
    if (net < 0) loss -= net;
  }
  const values = {
    n: rows.length, daysUTC: new Set(rows.map(r => day(r.tsVao))).size,
    netTB: avg(rows), stressNetTB: avg(rows, 'stress'), ci95Net: clusterCI(rows),
    pfNet: loss ? gain / loss : null, pfVoHan: !loss && gain > 0,
    firstHalf: half(rows.filter(r => r.tsVao < mid)), secondHalf: half(rows.filter(r => r.tsVao >= mid)),
    withoutTop3: avg(rows.filter(r => !drop.has(r.seq))), droppedRefs: [...drop],
    nFirstTouch: usable.length, ftNetTB: avg(usable, 'ft'),
    ftExclusions: rows.filter(r => r.ft === null).map(r => ({ ref: r.seq, reason: r.touch })),
  };
  return { ...values, ...decide(values) };
}

async function report(book, now, s) {
  check(now >= book.m.t1, 'BLIND');
  if (s.sealed) return s.sealed;
  check(s.pending.length === 0, 'PENDING_SCORE');
  const rows = [];
  for (const [ref, r] of s.signals) {
    if (s.excluded.has(ref)) continue;
    const { bars } = await load(r, now);
    check(bars, 'SOURCE_UNAVAILABLE');
    const outcome = replay(r, bars);
    check(!outcome.exclude && digest({ bars, outcome }) === s.ready.get(ref), 'SOURCE_CHANGED');
    rows.push(outcome);
  }
  const result = {
    ok: true, manifestHash: book.manifestHash, inputHeadHash: book.tail(),
    t0: book.m.t0, mid: book.m.mid, t1: book.m.t1, sealedAt: now,
    accepted: s.signals.size, rejected: s.rejected, excluded: s.excluded.size,
    ...evaluate(rows, book.m.mid),
  };
  // Ghi quyết định trước khi in. Các lần report sau chỉ đọc lại cùng kết quả.
  book.append([{ type: 'SEAL', at: now, report: result }]);
  return result;
}

// Đường có anchor dùng cùng ingest/score/status/report. Mọi ghi phải đi qua
// commit, kể cả SEAL. Không cho CLI standalone ghi vòng qua anchor.
async function runWired(cmd, wire) {
  const now = Date.now();
  const book = openBook(wire.dir, cmd === 'init', now, wire);
  const seen = new Set(), retry = new Map();
  for (const e of book.events) {
    if (e.receipt) {
      check(!seen.has(e.receipt.id));
      seen.add(e.receipt.id);
    }
    if (e.type === 'RETRY') retry.set(e.ref, e.at);
  }
  const s = state(book);
  if (cmd === 'report') {
    check(!wire.binding.shadow && now >= book.m.t1, 'BLIND');
    check(s.sealed || !wire.read(seen, true).length, 'PENDING_INGEST');
    return report(book, now, s);
  }
  if (cmd === 'once' && !s.sealed) {
    const items = wire.read(seen);
    if (items.length) {
      const at = Date.now();
      check(at >= now && items.every(x => x.receipt.capturedAt <= at), 'CLOCK_ROLLBACK');
      ingest(book, at, s, items.map(x => x.signal), items.map(x => x.receipt));
    }
    // Chỉ một yêu cầu mỗi vòng. Coin lỗi không chặn lần nhận kế tiếp.
    const at = Date.now();
    check(at >= book.events.at(-1).at, 'CLOCK_ROLLBACK');
    s.pending = s.pending.filter(r => !retry.has(r.seq) || at - retry.get(r.seq) >= wire.binding.retryMs);
    await score(book, at, s, 1);
  }
  const result = status(book, Date.now());
  let missed = 0, maxQueueMs = 0;
  for (const e of book.events) {
    if (!e.receipt) continue;
    seen.add(e.receipt.id);
    if (e.missed) missed++;
    maxQueueMs = Math.max(maxQueueMs, e.at - e.receipt.capturedAt);
  }
  return { ...result, cohortId: wire.binding.cohortId, shadow: wire.binding.shadow,
    missed, cursorCount: seen.size, maxQueueMs, queued: s.sealed ? 0 : wire.read(seen).length };
}

async function main(args) {
  const [cmd, flag, dir] = args;
  check(args.length === 3 && ['init', 'ingest', 'score', 'status', 'report'].includes(cmd) &&
    flag === '--dir' && dir && !dir.startsWith('-'), 'ARGS');
  let input;
  if (cmd === 'ingest') {
    try { input = JSON.parse(fs.readFileSync(0, 'utf8')); }
    catch { check(false, 'INVALID_JSON'); }
  }
  if (cmd === 'init') fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  check(fs.lstatSync(dir).isDirectory(), 'DIR');
  const lock = path.join(dir, '.wave3.lock');
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (err) { check(false, err.code === 'EEXIST' ? 'BUSY' : 'LOCK_ERROR'); }
  try {
    const now = Date.now();
    const book = openBook(dir, cmd === 'init', now);
    if (cmd === 'report') return await report(book, now, state(book));
    if (cmd === 'score' || cmd === 'ingest') {
      const s = state(book);
      check(!s.sealed, 'SEALED');
      if (cmd === 'ingest') ingest(book, now, s, input);
      else await score(book, now, s);
    }
    return status(book, now);
  } finally { fs.rmdirSync(lock); }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(data => console.log(JSON.stringify(data))).catch(err => {
    // Chỉ in mã lỗi cố định, không in payload, phản hồi nguồn hoặc stack.
    const code = err.waveCode || 'IO_ERROR';
    console.log(JSON.stringify({ ok: false, code, error: 'Wave 3: ' + code }));
    process.exitCode = 1;
  });
} else {
  module.exports = { clusterCI, decide, evaluate, replay, windowOf, runWired };
}
