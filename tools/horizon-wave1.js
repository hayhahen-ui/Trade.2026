'use strict';
// Node >= 18. node tools/horizon-wave1.js --input FILE --cache DIR [--offline] [--md FILE]
// Chỉ đọc journal. Không nạp trạm, không chạy engine, không cập nhật kết quả đã lưu.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const MIN = 60000, LIMIT = 241, HORIZONS = [15, 30, 60, 120, 240];
const STORE = 'trade2026_signal_journal';
const DONE = new Set(['thang', 'thua', 'het_han']);
const finite = Number.isFinite;
const positive = x => finite(x) && x > 0;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const round = (x, digits = 6) => +x.toFixed(digits);
const bump = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function options(args) {
  const o = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!['--input', '--cache', '--md', '--api-base', '--offline'].includes(flag) || flag in o)
      fail('ARGS', 'Cờ lạ hoặc lặp: ' + flag);
    if (flag === '--offline') o[flag] = true;
    else {
      const value = args[++i];
      if (!value || value.startsWith('-')) fail('ARGS', 'Thiếu giá trị ' + flag);
      o[flag] = value;
    }
  }
  if (!o['--input'] || !o['--cache']) fail('ARGS', 'Cần --input và --cache');
  const base = new URL(o['--api-base'] || 'https://data-api.binance.vision');
  if (!['http:', 'https:'].includes(base.protocol) || base.search || base.hash || base.username || base.password)
    fail('ARGS', '--api-base không hợp lệ');
  const now = Number(process.env.WAVE1_NOW_MS ?? Date.now());
  if (!Number.isSafeInteger(now) || now < 0) fail('NOW', 'WAVE1_NOW_MS không hợp lệ');
  return { input: o['--input'], cache: o['--cache'], md: o['--md'], offline: !!o['--offline'],
    endpoint: base.href.replace(/\/+$/, '') + '/api/v3/klines', now, protected: new Set() };
}

function parse(text, code) {
  try { return JSON.parse(text); }
  catch { fail(code, 'JSON không hợp lệ'); }
}

function journal(opts) {
  const doc = parse(readProtected(opts, opts.input).trim(), 'INPUT_JSON');
  if (!object(doc)) fail('INPUT', 'Cần journal public hoặc store');
  const store = Object.hasOwn(doc, STORE);
  let rows = store ? doc[STORE] : doc.tinHieu;
  if (store && typeof rows === 'string') rows = parse(rows, 'STORE_JSON');
  if (!Array.isArray(rows) || !rows.length || !rows.every(object))
    fail('INPUT', 'Cần mảng bản ghi journal không rỗng');
  const total = (doc.thongKe?.tong ?? 0) + (doc.thongKe?.giay?.tong ?? 0);
  return { rows, nguon: store ? 'store' : 'public',
    phamVi: store ? 'toan_store' : total > rows.length ? 'public_cat_120' : 'public_tinHieu' };
}

function invalid(r) {
  if (typeof r.coin !== 'string' || !/^[A-Z0-9]+$/.test(r.coin)) return 'coin';
  if (r.side !== 'long' && r.side !== 'short') return 'side';
  if (!Number.isInteger(r.tsVao) || r.tsVao <= 0) return 'tsVao';
  for (const key of ['giaVao', 'sl', 'tp']) if (!positive(r[key])) return key;
  if (r.giaVao === r.sl) return 'risk';
  const inside = r.side === 'long' ? r.sl < r.giaVao && r.giaVao < r.tp
    : r.tp < r.giaVao && r.giaVao < r.sl;
  return inside ? null : 'bracket';
}

const inode = stat => stat.dev + ':' + stat.ino;
function readProtected(opts, file) {
  const fd = fs.openSync(file, 'r');
  try {
    opts.protected.add(inode(fs.fstatSync(fd, { bigint: true })));
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

function writeMarkdown(opts, text) {
  // So cả trước và sau open để phát hiện cả tệp chỉ đọc và liên kết đổi đích.
  const old = fs.statSync(opts.md, { bigint: true, throwIfNoEntry: false });
  if (old && opts.protected.has(inode(old))) fail('SAME_FILE', '--md trùng input hoặc cache');
  const fd = fs.openSync(opts.md, fs.constants.O_WRONLY | fs.constants.O_CREAT);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (opts.protected.has(inode(stat))) fail('SAME_FILE', '--md trùng input hoặc cache');
    if (!stat.isFile()) fail('MD_TARGET', '--md phải là tệp thông thường');
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, text);
  } finally { fs.closeSync(fd); }
}

// Kiểm tra chung cho cache và HTTP. Chưa loại chuỗi bị thiếu nến ở giữa
// vì các cửa sổ kết thúc trước khoảng thiếu vẫn dùng được.
function candles(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > LIMIT) return null;
  const result = [];
  let prev = -1;
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 6) return null;
    const [time, open, high, low, close] = row.slice(0, 5).map(v =>
      typeof v === 'string' && v.trim() ? Number(v) : v);
    if (!Number.isSafeInteger(time) || time % MIN !== 0 || time <= prev ||
        ![open, high, low, close].every(positive) ||
        high < Math.max(open, close) || low > Math.min(open, close)) return null;
    result.push({ time, open, high, low, close });
    prev = time;
  }
  return result;
}

function readCache(opts, file, symbol, startTime) {
  let text;
  try { text = readProtected(opts, file); }
  catch (err) {
    if (err.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
    return null;
  }
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (data?.symbol !== symbol || data.interval !== '1m' || data.startTime !== startTime ||
      data.limit !== LIMIT || data.layLuc == null) return null;
  return candles(data.nen);
}

function saveCache(opts, file, data) {
  fs.mkdirSync(opts.cache, { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx');
  let key;
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
      key = inode(fs.fstatSync(fd, { bigint: true }));
    } finally { fs.closeSync(fd); }
    try { fs.linkSync(temp, file); }
    catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
    opts.protected.add(key);
    return true;
  } finally { fs.unlinkSync(temp); }
}

async function download(opts, symbol, startTime) {
  const query = new URLSearchParams({ symbol, interval: '1m', startTime, limit: LIMIT });
  for (let attempt = 0; attempt < 3; attempt++) {
    let retryAfter = 0;
    try {
      const res = await fetch(opts.endpoint + '?' + query, {
        signal: AbortSignal.timeout(10000), redirect: 'manual',
      });
      if (res.ok) {
        const text = await res.text();
        let raw;
        try { raw = JSON.parse(text); } catch { return { error: 'loiApi' }; }
        if (Array.isArray(raw) && !raw.length) return { error: 'khongCoNen' };
        const bars = candles(raw);
        return bars ? { raw, bars } : { error: 'loiApi' };
      }
      await res.body?.cancel().catch(() => {});
      if (res.status === 400) return { error: 'khongCoNen' };
      if (res.status !== 429 && (res.status < 500 || res.status >= 600)) return { error: 'loiApi' };
      const seconds = Number(res.headers.get('retry-after'));
      if (positive(seconds)) retryAfter = Math.min(5, seconds) * 1000;
    } catch (e) {
      // fetch: lỗi kết nối, đứt body hoặc hết thời hạn 10s.
      if (!(e instanceof TypeError) && !['TimeoutError', 'AbortError'].includes(e.name)) throw e;
    }
    if (attempt < 2) {
      const jitter = (startTime + symbol.charCodeAt(0) + 31 * attempt) % 101;
      await wait(Math.max(retryAfter, 500 * 2 ** attempt + jitter));
    }
  }
  return { error: 'loiApi' };
}

async function load(opts, row, dem) {
  const { coin, tsVao: startTime } = row;
  const symbol = coin + 'USDT';
  const file = path.join(opts.cache, symbol + '-' + startTime + '.json');
  if (opts.md && path.resolve(opts.md) === path.resolve(file))
    fail('SAME_FILE', '--md trùng đường dẫn cache');
  const cached = readCache(opts, file, symbol, startTime);
  if (cached === null) { dem.cacheHong++; return null; }
  if (cached) { dem.docCache++; return cached; }
  if (opts.offline) { bump(dem.thieuCache, coin); return null; }

  const { raw, bars, error } = await download(opts, symbol, startTime);
  if (error) { bump(dem[error], coin); return null; }
  const closed = bars.at(-1).time + MIN <= opts.now;
  if (!closed || (bars.length < LIMIT && opts.now - startTime < 240 * MIN)) {
    dem.chuaDuTuoi++;
    return bars;
  }
  const data = { symbol, interval: '1m', startTime, limit: LIMIT, layLuc: opts.now,
    nen: raw.map(r => Array.from({ length: 12 }, (_, i) => String(r[i] ?? ''))) };
  if (saveCache(opts, file, data)) { dem.ghiCache++; return bars; }
  // Tiến trình khác đã thắng cuộc đua. Dùng đúng bản được giữ cho lần offline.
  const winner = readCache(opts, file, symbol, startTime);
  if (!winner) dem.cacheHong++;
  return winner;
}

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrap(values) {
  const n = values.length;
  if (n < 2) return null;
  const next = mulberry32(20261217), samples = [];
  for (let i = 0; i < 2000; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += values[Math.floor(next() * n)];
    samples.push(s / n);
  }
  samples.sort((a, b) => a - b);
  return [round(samples[49], 4), round(samples[1949], 4)];
}

const mean = values => values.length ? round(values.reduce((s, x) => s + x, 0) / values.length) : null;
const wr = values => values.length ? Math.round(values.filter(v => v > 0).length / values.length * 100) : null;

function pf(values) {
  let gain = 0, loss = 0;
  for (const v of values) {
    if (v > 0) gain += v;
    if (v < 0) loss -= v;
  }
  return loss ? round(gain / loss) : null;
}

function maxDD(rows) {
  const ordered = [...rows].sort((a, b) => {
    const x = String(a.row.id), y = String(b.row.id);
    return a.row.tsVao - b.row.tsVao || (x < y ? -1 : x > y ? 1 : a.index - b.index);
  });
  let peak = 0, equity = 0, dd = 0;
  for (const x of ordered) {
    equity += x.net;
    peak = Math.max(peak, equity);
    dd = Math.max(dd, peak - equity);
  }
  return round(dd);
}

function metrics(rows, mark) {
  const gross = rows.map(x => x.gross), net = rows.map(x => x.net);
  const result = { grossTB: mean(gross), netTB: mean(net), wrNet: wr(net),
    pfNet: pf(net), maxDDNet: maxDD(rows), bootstrapCI95Net: bootstrap(net) };
  if (mark) {
    const sorted = [...net].sort((a, b) => a - b);
    const mid = (sorted.length - 1) / 2;
    result.trungViNet = sorted.length ? round((sorted[Math.floor(mid)] + sorted[Math.ceil(mid)]) / 2) : null;
    result.wrGross = wr(gross);
    result.pfGross = pf(gross);
  }
  return result;
}

function group(rows, key) {
  const groups = new Map();
  for (const x of rows) {
    const k = key(x.row);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(x);
  }
  return Object.fromEntries(Array.from(groups, ([k, list]) => {
    const net = list.map(x => x.net);
    return [k, { n: list.length, grossTB: mean(list.map(x => x.gross)), netTB: mean(net), wrNet: wr(net) }];
  }));
}

function summarize(h) {
  const scored = h.mark.filter(x => finite(x.row.diem));
  const valid = scored.filter(x => x.row.diem >= 0 && x.row.diem <= 100);
  return {
    nMark: h.mark.length, nFirstTouch: h.ft.length, thieuNen: h.thieuNen,
    mark: metrics(h.mark, true), firstTouch: { ...h.counts, ...metrics(h.ft, false) },
    maeTB: mean(h.mark.map(x => x.mae)), mfeTB: mean(h.mark.map(x => x.mfe)),
    diemThieu: h.mark.length - scored.length, diemNgoaiKhoang: scored.length - valid.length,
    bucket: {
      nhomDiem: group(valid, r => r.diem >= 85 ? '85–100' : r.diem >= 70 ? '70–84' : '<70'),
      phien: group(h.mark, r => r.phien || '—'), side: group(h.mark, r => r.side),
    },
  };
}

function returns(row, index, exit) {
  const entry = row.giaVao, risk = Math.abs(entry - row.sl);
  const gross = (row.side === 'long' ? exit - entry : entry - exit) / risk;
  return { row, index, gross, net: gross - (entry + exit) * 7 / 10000 / risk };
}

function sanity(result, row, index, gross, cause) {
  const saved = row.ketQua?.r;
  if (!finite(saved)) { result.khongKiemDuoc++; return; }
  result.n++;
  const replay = gross == null ? null : round(gross, 2);
  if (replay !== null && round(Math.abs(replay - saved), 12) <= 0.011) return;
  result.lech++;
  if (cause) result.nguyenNhan[cause]++;
  if (result.chiTiet.length < 10)
    result.chiTiet.push({ index, id: row.id ?? null, r: saved, tinhLai: replay, lyDo: cause ?? 'khac' });
}

// Giữ lần chạm đầu, kể cả trường hợp mơ hồ. MAE/MFE vẫn đi hết h nến
// của MARK. Chỉ nhận các cửa sổ liên tục, kể cả khi lệnh đã chạm sớm.
function replay(row, index, bars, windows, sanity15) {
  const { giaVao: entry, sl, tp } = row;
  const long = row.side === 'long', risk = Math.abs(entry - sl);
  let i = 0, mae = 0, mfe = 0, touch = null;
  for (const h of HORIZONS) {
    const w = windows[h];
    while (i < h && bars[i] && bars[i].time === bars[0].time + i * MIN) {
      const { open, high, low } = bars[i];
      if (!touch && i > 0 && (long ? open < sl : open > sl))
        touch = { type: 'gapQuaSL', exit: open };
      mfe = Math.max(mfe, (long ? high - entry : entry - low) / risk);
      mae = Math.max(mae, (long ? entry - low : high - entry) / risk);
      if (!touch) {
        const hitSL = long ? low <= sl : high >= sl;
        const hitTP = long ? high >= tp : low <= tp;
        if (hitSL && hitTP) touch = { type: 'moHoCungNen' };
        else if (hitSL) touch = { type: 'sl', exit: sl };
        else if (hitTP) touch = { type: 'tp', exit: tp };
      }
      i++;
    }
    if (i < h) { w.thieuNen++; continue; }
    const close = bars[h - 1].close, mark = returns(row, index, close);
    w.mark.push({ ...mark, mae, mfe });
    const { type, exit } = touch ?? { type: 'chuaCham', exit: close };
    w.counts[type]++;
    const ft = type === 'moHoCungNen' ? null : returns(row, index, exit);
    if (ft) w.ft.push(ft);
    if (h === 15) {
      if (row.trangThai === 'het_han') sanity(sanity15.hetHanMark, row, index, mark.gross);
      sanity(sanity15.firstTouch, row, index, ft?.gross,
        !ft ? 'moHo' : type === 'gapQuaSL' ? 'gapQuaSL' : 'khac');
    }
  }
}

function emptyWindow() {
  return { mark: [], ft: [], thieuNen: 0,
    counts: { tp: 0, sl: 0, gapQuaSL: 0, moHoCungNen: 0, chuaCham: 0 } };
}

async function analyze(opts) {
  const { rows, nguon, phamVi } = journal(opts);
  const dem = {
    giay: 0, khongXong: Object.create(null), xong: 0, khongHopLeDauVao: 0, khongHopLeDauVaoChiTiet: [],
    docCache: 0, ghiCache: 0, cacheHong: 0, thieuCache: {}, khongCoNen: {}, loiApi: {},
    chuaDuTuoi: 0, thieuNenEntry: 0, nenEntryLech: 0, lechGiaVao: 0, lechGiaVaoChiTiet: [],
  };
  const sanity15 = {
    hetHanMark: { n: 0, lech: 0, khongKiemDuoc: 0, chiTiet: [] },
    firstTouch: { n: 0, lech: 0, khongKiemDuoc: 0, chiTiet: [], nguyenNhan: { gapQuaSL: 0, moHo: 0, khac: 0 } },
  };
  const windows = Object.fromEntries(HORIZONS.map(h => [h, emptyWindow()]));
  for (const [index, row] of rows.entries()) {
    if (row.loai === 'giay') { dem.giay++; continue; }
    if (!DONE.has(row.trangThai)) { bump(dem.khongXong, row.trangThai ?? 'khong_ro_trang_thai'); continue; }
    dem.xong++;
    const lyDo = invalid(row);
    if (lyDo) {
      dem.khongHopLeDauVao++;
      if (dem.khongHopLeDauVaoChiTiet.length < 10)
        dem.khongHopLeDauVaoChiTiet.push({ index, id: row.id ?? null, lyDo });
      continue;
    }
    const data = await load(opts, row, dem);
    if (!data) continue;
    const bars = data.filter(b => b.time > row.tsVao && b.time + MIN <= opts.now);
    if (!bars.length) { dem.thieuNenEntry++; continue; }
    if (bars[0].time - row.tsVao > 2 * MIN) { dem.nenEntryLech++; continue; }
    if (bars[0].open !== row.giaVao) {
      dem.lechGiaVao++;
      if (dem.lechGiaVaoChiTiet.length < 10)
        dem.lechGiaVaoChiTiet.push({ index, id: row.id ?? null, giaVao: row.giaVao, open: bars[0].open });
    }
    replay(row, index, bars, windows, sanity15);
  }
  const horizon = Object.fromEntries(HORIZONS.map(h => [h, summarize(windows[h])]));
  return { ok: true, nguon, phamVi, tongBanGhi: rows.length, dem, sanity15, horizon,
    bootstrap: { nhan: 'naive iid descriptive CI — không phải kiểm định ý nghĩa', seed: 20261217, m: 2000 } };
}

function markdown(report) {
  const { dem, sanity15, horizon } = report;
  const cell = v => String(v ?? '—').replace(/\|/g, '&#124;').replace(/</g, '&lt;').replace(/[\r\n]+/g, ' ');
  const lines = ['# Trade.2026 — Horizon replay Wave 1', '',
    [report.nguon, report.phamVi, report.tongBanGhi + ' bản ghi'].join(' · '), '',
    'R theo giá vào đã lưu, chi phí 7 bps mỗi chiều. MAE và MFE tính trên toàn cửa sổ MARK.',
    'Mỗi horizon chỉ nhận đủ nến liên tục đã đóng. Cùng nến chạm cả TP và SL bị loại khỏi FIRST-TOUCH.',
    '', report.bootstrap.nhan + ' · seed 20261217 · 2.000 vòng.', ''];
  function table(headers, rows) {
    const line = row => '| ' + row.map(cell).join(' | ') + ' |';
    lines.push(line(headers), line(headers.map(() => '---')), ...rows.map(line), '');
  }
  function series(x) {
    return [x.grossTB, x.netTB, x.wrNet, x.pfNet, x.maxDDNet, x.bootstrapCI95Net?.join(' … ')];
  }
  const names = ['Gross TB', 'Net TB', 'WR net %', 'PF net', 'DD net', 'CI95 net'];
  lines.push('## MARK', '');
  table(['Phút', 'n', 'Thiếu nến', ...names, 'Trung vị net', 'WR gross %', 'PF gross', 'MAE', 'MFE'],
    Object.entries(horizon).map(([h, w]) => [h, w.nMark, w.thieuNen, ...series(w.mark),
      w.mark.trungViNet, w.mark.wrGross, w.mark.pfGross, w.maeTB, w.mfeTB]));
  lines.push('## FIRST-TOUCH', '');
  table(['Phút', 'n', ...names, 'TP', 'SL', 'Gap SL', 'Mơ hồ', 'Chưa chạm'],
    Object.entries(horizon).map(([h, w]) => {
      const t = w.firstTouch;
      return [h, w.nFirstTouch, ...series(t), t.tp, t.sl, t.gapQuaSL, t.moHoCungNen, t.chuaCham];
    }));
  lines.push('## Đếm', '');
  const counts = [];
  for (const [k, v] of Object.entries(dem)) {
    if (Array.isArray(v)) continue;
    if (object(v)) {
      if (!Object.keys(v).length) counts.push([k, 0]);
      for (const [name, n] of Object.entries(v)) counts.push([k + ' / ' + name, n]);
    } else counts.push([k, v]);
  }
  table(['Nhóm', 'Số bản ghi'], counts);
  if (dem.khongHopLeDauVao) table(['Index', 'ID', 'Lý do loại'],
    dem.khongHopLeDauVaoChiTiet.map(x => [x.index, x.id, x.lyDo]));
  if (dem.lechGiaVao) table(['Index', 'ID', 'Giá lưu', 'Open'],
    dem.lechGiaVaoChiTiet.map(x => [x.index, x.id, x.giaVao, x.open]));
  lines.push('## Đối chiếu 15 phút', '');
  table(['Chuỗi', 'Kiểm tra', 'Lệch', 'Thiếu r'],
    Object.entries(sanity15).map(([k, v]) => [k, v.n, v.lech, v.khongKiemDuoc]));
  const reasons = sanity15.firstTouch.nguyenNhan;
  lines.push('Lệch FIRST-TOUCH · Gap SL ' + reasons.gapQuaSL + ' · Mơ hồ ' + reasons.moHo + ' · Khác ' + reasons.khac, '');
  for (const [k, v] of Object.entries(sanity15)) {
    if (v.chiTiet.length) table([k, 'ID', 'r lưu', 'Tính lại', 'Lý do'],
      v.chiTiet.map(x => [x.index, x.id, x.r, x.tinhLai, x.lyDo]));
  }
  lines.push('## Phân nhóm MARK', '');
  for (const [h, w] of Object.entries(horizon)) {
    lines.push('### ' + h + ' phút', '', 'Thiếu điểm ' + w.diemThieu + ' · Ngoài khoảng ' + w.diemNgoaiKhoang, '');
    const rows = Object.entries(w.bucket).flatMap(([k, groups]) =>
      Object.entries(groups).map(([key, v]) => [k, key, v.n, v.grossTB, v.netTB, v.wrNet]));
    if (rows.length) table(['Nhóm', 'Giá trị', 'n', 'Gross TB', 'Net TB', 'WR net %'], rows);
  }
  return lines.join('\n');
}

async function main() {
  const opts = options(process.argv.slice(2));
  const report = await analyze(opts);
  const json = JSON.stringify(report);
  if (opts.md) writeMarkdown(opts, markdown(report));
  console.log(json);
}

main().catch(err => {
  console.log(JSON.stringify({ ok: false, error: err.message, code: err.code || 'HORIZON' }));
  process.exitCode = 1;
});
