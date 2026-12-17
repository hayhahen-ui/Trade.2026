'use strict';
// node tools/robustness-wave2.js --input FILE --cache DIR [--md FILE]
// Đọc snapshot và cache Wave 1. Không nạp trạm hay chạy lại chiến lược.
const fs = require('node:fs');
const path = require('node:path');

const MIN = 60000, LIMIT = 241, HORIZONS = [60, 120, 240];
const THRESHOLDS = [70, 75, 80, 82, 85, 88, 90];
const STORE = 'trade2026_signal_journal';
const DONE = new Set(['thang', 'thua', 'het_han']);
const WARNINGS = [
  'Exploratory/post-hoc (thăm dò sau khi xem dữ liệu). 63 ô tương quan, không kết luận edge.',
  'CI95 là naive iid descriptive CI — không phải kiểm định ý nghĩa. Mulberry32 seed 20261217, 2.000 vòng.',
  'Chia thời gian chỉ để mô tả (descriptive), không phải out-of-sample.',
  'Chỉ xét độ bền của MARK ≥ 85 điểm, 240 phút, theo all/short/long. Legacy là giá vào khác open nến entry.',
];
const finite = Number.isFinite;
const positive = v => finite(v) && v > 0;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const bump = (map, k) => { map[k] = (map[k] ?? 0) + 1; };
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byTime = (a, b) => a.tsVao - b.tsVao || compare(String(a.id), String(b.id)) || a.index - b.index;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function options(args) {
  const o = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!['--input', '--cache', '--md'].includes(key) || key in o || !value || value.startsWith('-'))
      fail('ARGS', 'Cờ lạ, lặp hoặc thiếu giá trị: ' + key);
    o[key] = value;
  }
  if (!o['--input'] || !o['--cache']) fail('ARGS', 'Cần --input và --cache');
  const now = Number(process.env.WAVE2_NOW_MS ?? Date.now());
  if (!Number.isSafeInteger(now) || now < 0 || process.env.WAVE2_NOW_MS?.trim() === '')
    fail('NOW', 'WAVE2_NOW_MS không hợp lệ');
  if (!fs.statSync(o['--cache'], { throwIfNoEntry: false })?.isDirectory())
    fail('CACHE_DIR', 'Không tìm thấy thư mục cache');
  return { input: o['--input'], cache: fs.realpathSync(o['--cache']), md: o['--md'],
    now, files: new Set(), paths: new Set() };
}

const inode = s => s.dev + ':' + s.ino;
function readProtected(opts, file) {
  opts.paths.add(path.resolve(file));
  const fd = fs.openSync(file, 'r');
  try {
    opts.files.add(inode(fs.fstatSync(fd, { bigint: true })));
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

function writeMarkdown(opts, text) {
  const file = opts.md;
  const conflict = () => fail('SAME_FILE', '--md trùng input hoặc cache');
  const old = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (opts.paths.has(path.resolve(file)) || (old && opts.files.has(inode(old)))) conflict();
  // Không biến một symlink đứt hoặc tên cache còn thiếu thành báo cáo.
  if (!old && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) conflict();
  const dest = old ? fs.realpathSync(file) : path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  if (opts.paths.has(dest) || (path.dirname(dest) === opts.cache && /^[A-Z0-9]+USDT-\d+\.json$/.test(path.basename(dest))))
    conflict();
  if (old && !old.isFile()) fail('MD_TARGET', '--md phải là tệp thường');
  // Mở không truncate. Kiểm lại chính descriptor sẽ ghi, kể cả hard link.
  const fd = fs.openSync(file, old ? 'r+' : 'wx');
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (opts.files.has(inode(stat))) conflict();
    if (!stat.isFile()) fail('MD_TARGET', '--md phải là tệp thường');
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, text);
  } finally { fs.closeSync(fd); }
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

// Dùng giá vào đã lưu cho cả hai chuỗi. Giá open chỉ nhận diện legacy.
function payoff(r, exit) {
  const risk = Math.abs(r.giaVao - r.sl);
  const gross = (r.side === 'long' ? exit - r.giaVao : r.giaVao - exit) / risk;
  const cost = (r.giaVao + exit) * 7 / 10000 / risk;
  return { gross, cost, net: gross - cost };
}

function firstHit(r, bar, i) {
  const long = r.side === 'long';
  if (i > 0 && (long ? bar.open < r.sl : bar.open > r.sl))
    return { type: 'gapQuaSL', exit: bar.open };
  const sl = long ? bar.low <= r.sl : bar.high >= r.sl;
  const tp = long ? bar.high >= r.tp : bar.low <= r.tp;
  if (sl && tp) return { type: 'moHoCungNen' };
  if (sl) return { type: 'sl', exit: r.sl };
  if (tp) return { type: 'tp', exit: r.tp };
  return null;
}

function replay(r, index, bars, windows, dem) {
  if (!bars.length) { dem.thieuNenEntry++; return; }
  if (bars[0].time - r.tsVao > 2 * MIN) { dem.nenEntryLech++; return; }
  const legacy = bars[0].open !== r.giaVao;
  if (legacy) {
    dem.lechGiaVao++;
    if (dem.lechGiaVaoChiTiet.length < 10)
      dem.lechGiaVaoChiTiet.push({ index, id: r.id ?? null, giaVao: r.giaVao, open: bars[0].open });
  }
  let i = 0, hit = null;
  for (const h of HORIZONS) {
    // Không bỏ qua khoảng thiếu, kể cả khi FT đã có kết quả trước đó.
    while (i < h && bars[i] && bars[i].time === bars[0].time + i * MIN) {
      if (!hit) hit = firstHit(r, bars[i], i);
      i++;
    }
    if (i < h) { dem.thieuNen[h]++; continue; }
    const close = bars[h - 1].close;
    const { type, exit } = hit ?? { type: 'chuaCham', exit: close };
    windows[h].push({ index, id: r.id, tsVao: r.tsVao, coin: r.coin, side: r.side, diem: r.diem,
      legacy, ...payoff(r, close), type, ft: type === 'moHoCungNen' ? null : payoff(r, exit) });
  }
}

function collect(opts, rows) {
  const windows = Object.fromEntries(HORIZONS.map(h => [h, []]));
  const dem = {
    giay: 0, khongXong: Object.create(null), xong: 0, khongHopLeDauVao: 0, khongHopLeDauVaoChiTiet: [],
    diemThieu: 0, diemNgoaiKhoang: 0, thieuCache: {}, cacheHong: 0, legacyKhongXacDinh: 0,
    thieuNenEntry: 0, nenEntryLech: 0, lechGiaVao: 0, lechGiaVaoChiTiet: [],
    thieuNen: Object.fromEntries(HORIZONS.map(h => [h, 0])),
  };
  for (const [index, r] of rows.entries()) {
    if (r.loai === 'giay') { dem.giay++; continue; }
    if (!DONE.has(r.trangThai)) { bump(dem.khongXong, r.trangThai ?? 'khong_ro_trang_thai'); continue; }
    dem.xong++;
    const lyDo = invalid(r);
    if (lyDo) {
      dem.khongHopLeDauVao++;
      if (dem.khongHopLeDauVaoChiTiet.length < 10)
        dem.khongHopLeDauVaoChiTiet.push({ index, id: r.id ?? null, lyDo });
      continue;
    }
    // Đếm một lần trên mẫu đầu vào hợp lệ, độc lập với độ phủ nến.
    if (!finite(r.diem)) dem.diemThieu++;
    else if (r.diem < 0 || r.diem > 100) dem.diemNgoaiKhoang++;
    const symbol = r.coin + 'USDT';
    const file = path.join(opts.cache, symbol + '-' + r.tsVao + '.json');
    const data = readCache(opts, file, symbol, r.tsVao);
    if (!data) {
      if (data === undefined) bump(dem.thieuCache, r.coin);
      else dem.cacheHong++;
      dem.legacyKhongXacDinh++;
      continue;
    }
    replay(r, index, data.filter(b => b.time > r.tsVao && b.time + MIN <= opts.now), windows, dem);
  }
  dem.duNen = Object.fromEntries(HORIZONS.map(h => [h, windows[h].length]));
  return { windows, dem };
}

const round = (v, digits = 6) => v === null ? null : (+v.toFixed(digits) || 0);
function mean(values) {
  if (!values.length) return null;
  // Không để sai số cộng lặp làm mất hòa giữa các mẫu hằng có n khác nhau.
  if (values.every(v => v === values[0])) return values[0];
  return values.reduce((s, v) => s + v, 0) / values.length;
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

function netSummary(values) {
  return { n: values.length, netTB: round(mean(values)), ci95Net: bootstrap(values) };
}

function metrics(values) {
  let wins = 0, gain = 0, loss = 0;
  for (const v of values) {
    if (v > 0) { wins++; gain += v; }
    if (v < 0) loss -= v;
  }
  return { ...netSummary(values), wrNet: values.length ? Math.round(wins / values.length * 100) : null,
    pfNet: loss ? round(gain / loss) : null };
}

const nets = rows => rows.map(x => x.net);
const select = (rows, threshold, side) => rows.filter(x =>
  finite(x.diem) && x.diem >= threshold && x.diem <= 100 && (side === 'all' || x.side === side));

function firstTouch(rows) {
  const counts = { tp: 0, sl: 0, gapQuaSL: 0, moHoCungNen: 0, chuaCham: 0 };
  for (const x of rows) counts[x.type]++;
  const ft = rows.filter(x => x.ft !== null);
  return { ...counts, nFirstTouch: ft.length, grossTB: round(mean(ft.map(x => x.ft.gross))),
    netTB: round(mean(ft.map(x => x.ft.net))) };
}

// Mốc cố định trên TOÀN mẫu đủ 240 nến, kể cả thiếu điểm. Chia theo vị trí
// để cùng timestamp vẫn có thể nằm hai phía ranh giới. Chỉ các đoạn này đổi
// thứ tự lấy mẫu bootstrap từ thứ tự input sang thứ tự thời gian.
function split(ordered, parts) {
  let start = 0;
  return Array.from({ length: parts }, (_, i) => {
    const size = Math.floor(ordered.length / parts) + (i < ordered.length % parts ? 1 : 0);
    const block = ordered.slice(start, start + size);
    start += size;
    return block;
  });
}

function bounds(rows) {
  return { n: rows.length, tsVaoDau: rows[0]?.tsVao ?? null, tsVaoCuoi: rows.at(-1)?.tsVao ?? null };
}

function dropTop(rows, k) {
  const ranked = [...rows].sort((a, b) => b.net - a.net || byTime(a, b));
  const removed = new Set(ranked.slice(0, k).map(x => x.index));
  const values = nets(rows.filter(x => !removed.has(x.index)));
  return { k, indexBo: [...removed], values };
}

function dropCoin(rows) {
  const coins = new Set(rows.map(x => x.coin));
  let worst = null;
  for (const coin of coins) {
    const values = nets(rows.filter(x => x.coin !== coin));
    const soBo = rows.length - values.length;
    const avg = mean(values);
    // Không xếp hạng theo TB hiển thị đã làm tròn.
    if (!worst || avg < worst.avg || (avg === worst.avg &&
        (soBo < worst.soBo || (soBo === worst.soBo && coin < worst.coin)))) {
      worst = { coin, soBo, avg, values };
    }
  }
  return { coin: worst?.coin ?? null, soBo: worst?.soBo ?? 0, ...netSummary(worst?.values ?? []) };
}

function mainCell(cell, rows, blocks) {
  const blockValues = block => nets(select(block, 85, cell.side));
  const halves = blocks.haiNua.map(blockValues);
  const thirds = blocks.baDoan.map(blockValues);
  const stressed = [1, 1.5, 2].map(heSo => ({ heSo, values: rows.map(x => x.gross - heSo * x.cost) }));
  const top = [1, 3, 5].map(k => dropTop(rows, k));
  const current = rows.filter(x => !x.legacy);

  // Các điều kiện xét trực tiếp trên số thô. Không để null >= 0 thành true.
  const a = halves.every(v => v.length >= 10);
  const b = halves.every(v => v.length) ? halves.every(v => mean(v) > 0) : null;
  const c = rows.length ? mean(stressed[1].values) >= 0 : null;
  const d = top[1].values.length ? mean(top[1].values) >= 0 : null;
  return {
    ...cell,
    thoiGian: { haiNua: halves.map(netSummary), baDoan: thirds.map(netSummary) },
    stress: stressed.map(({ heSo, values }) => ({ heSo, ...metrics(values) })),
    sensitivity: {
      boTop: top.map(({ k, indexBo, values }) => ({ k, indexBo, ...netSummary(values) })),
      boCoin: dropCoin(rows),
      boLegacy: { soBo: rows.length - current.length, ...netSummary(nets(current)) },
    },
    firstTouch: firstTouch(rows),
    dieuKien: { a, b, c, d }, ben: a ? b && c && d : 'khong_du_mau',
  };
}

function analyze(opts) {
  const { rows, nguon, phamVi } = journal(opts);
  const { windows, dem } = collect(opts, rows);
  const ordered = [...windows[240]].sort(byTime);
  const blocks = { haiNua: split(ordered, 2), baDoan: split(ordered, 3) };
  dem.mocThoiGian = { ...bounds(ordered), haiNua: blocks.haiNua.map(bounds), baDoan: blocks.baDoan.map(bounds) };
  const luoi = [];
  for (const nguong of THRESHOLDS) {
    for (const horizon of HORIZONS) {
      for (const side of ['all', 'long', 'short']) {
        const sample = select(windows[horizon], nguong, side);
        luoi.push({ nguong, horizon, side, grossTB: round(mean(sample.map(x => x.gross))),
          ...metrics(nets(sample)) });
      }
    }
  }
  const oChinh = {};
  for (const side of ['all', 'short', 'long']) {
    const cell = luoi.find(x => x.nguong === 85 && x.horizon === 240 && x.side === side);
    oChinh[side] = mainCell(cell, select(windows[240], 85, side), blocks);
  }
  return { ok: true, nguon, phamVi, tongBanGhi: rows.length, dem, luoi, oChinh, canhBao: WARNINGS };
}

function markdown(report) {
  const { dem, luoi, oChinh } = report;
  const cell = v => String(v ?? '—').replace(/\|/g, '&#124;').replace(/</g, '&lt;').replace(/[\r\n]+/g, ' ');
  const ci = x => x.ci95Net?.join(' … ');
  const lines = ['# Trade.2026 — Độ bền theo horizon', '',
    [report.nguon, report.phamVi, report.tongBanGhi + ' bản ghi'].join(' · '), '',
    ...report.canhBao.map(s => '> ' + s), '',
    'R tính theo giá vào đã lưu. MARK dùng giá đóng cuối cửa sổ. Chi phí cơ sở 7 bps mỗi chiều.', ''];
  function table(header, rows) {
    const line = row => '| ' + row.map(cell).join(' | ') + ' |';
    lines.push(line(header), line(header.map(() => '---')), ...rows.map(line), '');
  }
  const metricRow = x => [x.n, x.grossTB, x.netTB, x.wrNet, x.pfNet, ci(x)];
  const header = ['n', 'Gross TB', 'Net TB', 'WR net %', 'PF net', 'CI95 net'];
  lines.push('## Ô chính MARK ≥ 85 điểm, 240 phút', '');
  table(['Side', ...header, 'a', 'b', 'c', 'd', 'Bền'], Object.values(oChinh).map(x => {
    const { a, b, c, d } = x.dieuKien;
    return [x.side, ...metricRow(x), a, b, c, d, x.ben];
  }));
  lines.push('a. Mỗi nửa có ít nhất 10 mẫu. b. Net TB dương ở cả hai nửa.',
    'c. Net TB không âm khi chi phí ×1,5. d. Net TB không âm sau khi bỏ top 3.',
    'Các điều kiện dùng số chưa làm tròn. Thiếu mẫu ở a được ghi khong_du_mau.', '',
    '## Mốc chung theo thời gian', '',
    'Mốc lấy từ toàn mẫu đủ 240 nến trước khi lọc điểm và side. Thời gian tính bằng ms từ Unix epoch.', '');
  const times = [];
  for (const [key, name] of [['haiNua', 'Nửa'], ['baDoan', 'Đoạn']]) {
    dem.mocThoiGian[key].forEach((m, i) => {
      for (const x of Object.values(oChinh)) {
        const s = x.thoiGian[key][i];
        times.push([name + ' ' + (i + 1), m.tsVaoDau, m.tsVaoCuoi, m.n, x.side, s.n, s.netTB, ci(s)]);
      }
    });
  }
  table(['Kỳ', 'Từ', 'Đến', 'n chung', 'Side', 'n', 'Net TB', 'CI95 net'], times);
  lines.push('## Tăng chi phí', '');
  table(['Side', 'Hệ số', 'n', 'Net TB', 'WR net %', 'PF net', 'CI95 net'], Object.values(oChinh).flatMap(x =>
    x.stress.map(s => [x.side, s.heSo, s.n, s.netTB, s.wrNet, s.pfNet, ci(s)])));
  lines.push('## Độ nhạy', '');
  const sensitivity = [];
  for (const x of Object.values(oChinh)) {
    const { boTop, boCoin, boLegacy } = x.sensitivity;
    const add = (label, removed, s) => sensitivity.push([x.side, label, removed, s.n, s.netTB, ci(s)]);
    for (const s of boTop) add('Top ' + s.k, s.indexBo.length, s);
    add('Coin ' + (boCoin.coin ?? '—'), boCoin.soBo, boCoin);
    add('Legacy', boLegacy.soBo, boLegacy);
  }
  table(['Side', 'Loại', 'Số bỏ', 'n còn', 'Net TB', 'CI95 net'], sensitivity);
  lines.push('## FIRST-TOUCH của ô chính', '');
  table(['Side', 'TP', 'SL', 'Gap SL', 'Mơ hồ', 'Chưa chạm', 'n FT', 'Gross TB', 'Net TB'],
    Object.values(oChinh).map(x => {
      const f = x.firstTouch;
      return [x.side, f.tp, f.sl, f.gapQuaSL, f.moHoCungNen, f.chuaCham, f.nFirstTouch, f.grossTB, f.netTB];
    }));
  lines.push('## Độ phủ dữ liệu', '');
  const counts = [];
  for (const [k, v] of Object.entries(dem)) {
    if (k === 'mocThoiGian' || Array.isArray(v)) continue;
    if (object(v) && Object.keys(v).length) {
      for (const [key, n] of Object.entries(v)) counts.push([k + ' / ' + key, n]);
    } else counts.push([k, object(v) ? 0 : v]);
  }
  table(['Nhóm', 'Số bản ghi'], counts);
  if (dem.khongHopLeDauVao) table(['Index', 'ID', 'Lý do loại'],
    dem.khongHopLeDauVaoChiTiet.map(x => [x.index, x.id, x.lyDo]));
  if (dem.lechGiaVao) table(['Index', 'ID', 'Giá lưu', 'Open'],
    dem.lechGiaVaoChiTiet.map(x => [x.index, x.id, x.giaVao, x.open]));
  lines.push('## Lưới MARK', '');
  table(['Điểm ≥', 'Phút', 'Side', ...header],
    luoi.map(x => [x.nguong, x.horizon, x.side, ...metricRow(x)]));
  return lines.join('\n');
}

try {
  const opts = options(process.argv.slice(2));
  const result = analyze(opts);
  const json = JSON.stringify(result);
  if (opts.md) writeMarkdown(opts, markdown(result));
  console.log(json);
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: err.message, code: err.code || 'ROBUSTNESS' }));
  process.exitCode = 1;
}
