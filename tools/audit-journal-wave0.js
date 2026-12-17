'use strict';
// node tools/audit-journal-wave0.js --input journal.json [--md audit.md]
// Chỉ đọc snapshot. Không nạp engine, store trạm hay cấu hình giao dịch.
const fs = require('node:fs');

const STORE_KEY = 'trade2026_signal_journal';
const DONE = ['thang', 'thua', 'het_han'];
const STATES = [...DONE, 'khong_hop_le', 'khong_ro', 'thieu_du_lieu', 'dang_theo_doi'];
const CUT = 'cat_120_khong_so_sanh_duoc';
const FACTORS = [0, 0.5, 1, 1.5, 2];
const TOLERANCE = 0.011;
const finite = Number.isFinite;
const positive = x => finite(x) && x > 0;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const round = (x, places = 4) => +x.toFixed(places);
const sum = a => a.reduce((s, x) => s + x, 0);
const mean = (a, places = 4) => a.length ? round(sum(a) / a.length, places) : null;
const wr = (wins, n) => n ? Math.round(wins / n * 100) : 0;
const count = (a, fn) => a.filter(fn).length;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function options(args) {
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!['--input', '--md'].includes(flag) || !value || value.startsWith('--') || opts[flag])
      fail('ARGS', 'Cách dùng: --input <file> [--md <file>]');
    opts[flag] = value;
  }
  if (!opts['--input']) fail('INPUT_REQUIRED', 'Thiếu --input');
  return opts;
}

function parse(text, code) {
  try { return JSON.parse(text); }
  catch { fail(code, 'JSON không hợp lệ'); }
}

function readJournal(file) {
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) fail('EMPTY_INPUT', 'Tệp rỗng');
  const doc = parse(text, 'INPUT_JSON');
  if (!object(doc)) fail('FORMAT', 'Cần đối tượng public hoặc store');
  const store = Object.hasOwn(doc, STORE_KEY);
  if (!store && !Object.hasOwn(doc, 'tinHieu')) fail('MISSING_KEY', 'Thiếu khóa journal');
  let rows = store ? doc[STORE_KEY] : doc.tinHieu;
  if (store && typeof rows === 'string') rows = parse(rows, 'STORE_JSON');
  if (!Array.isArray(rows) || !rows.length || !rows.every(object))
    fail('JOURNAL_ARRAY', 'Journal phải là mảng bản ghi không rỗng');
  return { rows, nguon: store ? 'store' : 'public', st: doc.thongKe, meta: doc.meta };
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * p, j = Math.floor(i);
  return round(sorted[j] + (sorted[Math.ceil(i)] - sorted[j]) * (i - j), 6);
}

// Chỉ maxDD cần thứ tự thời gian. Giữ nguyên thứ tự input cho bootstrap.
function byTime(a, b) {
  const time = (a.row.tsVao ?? 0) - (b.row.tsVao ?? 0);
  const x = String(a.row.id ?? ''), y = String(b.row.id ?? '');
  return time || (x < y ? -1 : x > y ? 1 : a.index - b.index);
}

function distribution(ordered, key) {
  const values = ordered.map(x => x[key]).filter(finite);
  let equity = 0, peak = 0, maxDD = 0, gain = 0, loss = 0;
  for (const v of values) {
    equity += v;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
    if (v > 0) gain += v;
    else loss -= v;
  }
  return {
    n: values.length, tong: round(equity, 6), tb: mean(values, 6),
    trungVi: quantile(values.sort((a, b) => a - b), 0.5),
    pf: loss ? round(gain / loss, 6) : null, maxDD: round(maxDD, 6),
  };
}

function measure(row, index) {
  const k = row.ketQua || {};
  const r = finite(k.r) ? k.r : null, netR = finite(k.netR) ? k.netR : null;
  const rCua = r ?? (finite(row.r) ? row.r : row.trangThai === 'thang' ? 1 : -1);
  const entry = row.giaVao, exit = k.giaKetThuc ?? k.giaKT;
  const risk = positive(entry) && positive(row.sl) ? Math.abs(entry - row.sl) : 0;
  // Loại nhiễu nhị phân ngay biên 14/28 bps và 0,35/0,5/1R.
  const riskBps = risk > 0 ? round(risk / entry * 10000, 10) : null;
  const costR = r !== null && netR !== null ? round(r - netR, 12) : null;
  return { row, index, r, netR, net: netR ?? r ?? 0, win: rCua > 0,
    entry, exit, risk, riskBps, riskPct: riskBps === null ? null : round(riskBps / 100, 8), costR };
}

function costs(done) {
  const pairs = done.filter(x => x.costR !== null).sort((a, b) => b.costR - a.costR);
  const values = pairs.map(x => x.costR).reverse();
  return {
    n: values.length, luongTuR: 0.01, tb: mean(values, 6),
    p50: quantile(values, 0.5), p75: quantile(values, 0.75),
    p90: quantile(values, 0.9), p95: quantile(values, 0.95), max: quantile(values, 1),
    gt035: count(values, v => v > 0.35), gt05: count(values, v => v > 0.5),
    gt1: count(values, v => v > 1),
    top10: pairs.slice(0, 10).map(({ row, riskPct, r, netR, costR }) =>
      ({ coin: row.coin ?? null, diem: row.diem ?? null, riskPct, r, netR, costR })),
  };
}

function formulas(done) {
  const valid = [], errors = [];
  let lech = 0, checkedCost = 0, badCost = 0;
  for (const x of done) {
    const { row, entry, exit, risk, netR, costR } = x;
    if (!risk || !positive(exit) || netR === null || !['long', 'short'].includes(row.side)) continue;
    const gross = (row.side === 'long' ? exit - entry : entry - exit) / risk;
    const cost = (entry + exit) * 7 / 10000 / risk;
    valid.push({ gross, cost });
    const calculated = round(gross - cost, 2);
    const netMismatch = round(Math.abs(calculated - netR), 12) > TOLERANCE;
    const costMismatch = costR !== null && round(Math.abs(costR - cost), 12) > TOLERANCE;
    if (netMismatch) lech++;
    if (costR !== null) checkedCost++;
    if (costMismatch) badCost++;
    if ((netMismatch || costMismatch) && errors.length < 10) {
      errors.push({ index: x.index, id: row.id ?? null, coin: row.coin ?? null,
        netR, netTinhLai: calculated, lechNet: netMismatch, costR,
        costFormula: round(cost, 8), lechCost: costMismatch });
    }
  }
  const n = valid.length;
  return {
    congThuc: { n, lech, khong_kiem_duoc: done.length - n, saiSoR: TOLERANCE,
      cheo: { n: checkedCost, lech: badCost, khong_kiem_duoc: done.length - checkedCost },
      chiTiet: errors },
    sensitivity: { n, netTB: Object.fromEntries(FACTORS.map(f =>
      [String(f), mean(valid.map(x => x.gross - f * x.cost))])) },
  };
}

const scoreGroup = v => v >= 85 ? '85–100' : v >= 70 ? '70–84' : '<70';
const validScore = x => finite(x.row.diem) && x.row.diem >= 0 && x.row.diem <= 100;

function group(rows, key, min = 1) {
  const groups = new Map();
  for (const x of rows) {
    const k = String(key(x.row));
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(x);
  }
  const entries = [];
  for (const [k, a] of groups) {
    const n = a.length;
    if (n < min) continue;
    const thang = count(a, x => x.win);
    const gross = a.map(x => x.r).filter(finite), cost = a.map(x => x.costR).filter(finite);
    entries.push([k, { n, thang, wrGross: wr(thang, n), wrNet: wr(count(a, x => x.net > 0), n),
      grossTB: mean(gross, 6), netTB: mean(a.map(x => x.net), 6), costTB: mean(cost, 6),
      nGross: gross.length, nCost: cost.length }]);
  }
  return Object.fromEntries(entries);
}

function summarize(rows, paper) {
  const trangThai = Object.create(null);
  for (const k of STATES) trangThai[k] = 0;
  const done = [];
  let tong = 0, nullThietKe = 0;
  rows.forEach((row, i) => {
    if ((row.loai === 'giay') !== paper) return;
    tong++;
    const status = row.trangThai ?? 'khong_co_trang_thai';
    trangThai[status] = (trangThai[status] ?? 0) + 1;
    if (DONE.includes(status)) done.push(measure(row, i));
    else if (row.ketQua?.netR == null && row.ketQua?.r == null) nullThietKe++;
  });
  const ordered = [...done].sort(byTime);
  const n = done.length, wins = count(done, x => x.win);
  const risk = done.map(x => x.riskBps).filter(finite);
  const net = done.map(x => x.net);
  const scored = done.filter(validScore);
  const report = {
    tong, xong: n, trangThai, nullThietKe,
    thieuTrongXong: { netR: count(done, x => x.netR === null), r: count(done, x => x.r === null) },
    nguonNet: { netR: count(done, x => x.netR !== null),
      fallbackR: count(done, x => x.netR === null && x.r !== null),
      thieuCaHaiVe0: count(done, x => x.netR === null && x.r === null) },
    thang: wins, thua: n - wins, wrGross: wr(wins, n), wrNet: wr(count(net, v => v > 0), n),
    expectancy: mean(net, 2) ?? 0,
    gross: distribution(ordered, 'r'), net: distribution(ordered, 'net'), costR: costs(done),
    risk: { n: risk.length, invalid: n - risk.length,
      lt14bps: count(risk, v => v < 14), lt28bps: count(risk, v => v < 28) },
    diemThieu: count(done, x => !finite(x.row.diem)),
    diemNgoaiKhoang: count(done, x => finite(x.row.diem) && !validScore(x)),
    bucket: { nhomDiem: group(scored, r => scoreGroup(r.diem)),
      phien: group(done, r => r.phien || '—'), side: group(done, r => r.side),
      coin: group(done, r => r.coin, 5) },
    ...formulas(done),
  };
  return { report, done, net };
}

// So sánh với _thongKeCore trên đủ mẫu, kể cả coin nhỏ và cách xếp điểm cũ.
function compare(st, { report: a, done }) {
  if (!object(st)) return { nhan: 'khong_co_thongKe' };
  const { tong, xong, thang, thua, hetHan, winRate, expectancy } = st;
  const nonnegative = v => Number.isInteger(v) && v >= 0;
  const noiBo = {
    xongBangThangCongThua: [xong, thang, thua].every(nonnegative) && xong === thang + thua,
    tongDu: nonnegative(tong) && nonnegative(xong) && tong >= xong,
    hetHanHopLe: nonnegative(hetHan) && nonnegative(xong) && hetHan <= xong,
    winRateKhop: nonnegative(xong) && nonnegative(thang) && winRate === wr(thang, xong),
  };
  const result = { luu: { tong, xong, thang, thua, hetHan, winRate, expectancy }, noiBo };
  if (tong > a.tong) return { ...result, nhan: CUT, lech: null };

  const lech = [];
  function check(key, value, expected) {
    if (value !== expected) lech.push({ key, luu: value ?? null, tinhLai: expected ?? null });
  }
  function hours(status, won) {
    const values = done.filter(x => x.row.trangThai === status && x.win === won)
      .map(x => x.row.ketQua?.gioDenKQ).filter(finite);
    return mean(values, 1) ?? 0;
  }
  const refs = { tong: a.tong, xong: a.xong, thang: a.thang, thua: a.thua,
    hetHan: a.trangThai.het_han, dangTheoDoi: a.trangThai.dang_theo_doi,
    winRate: a.wrGross, expectancy: a.expectancy,
    tbGioDenTP: hours('thang', true), tbGioDenSL: hours('thua', false) };
  for (const [k, v] of Object.entries(refs)) {
    if (Object.hasOwn(st, k)) check(k, st[k], v);
  }
  if (object(st.theo)) {
    const full = { ...a.bucket, coin: group(done, r => r.coin),
      nhomDiem: group(done, r => scoreGroup(r.diem)) };
    for (const [kind, computed] of Object.entries(full)) {
      const saved = st.theo[kind];
      if (!object(saved)) continue;
      for (const key of new Set([...Object.keys(saved), ...Object.keys(computed)])) {
        const b = computed[key];
        for (const field of ['n', 'thang', 'wr']) {
          check(['theo', kind, key, field].join('.'), saved[key]?.[field],
            field === 'wr' ? b?.wrGross : b?.[field]);
        }
      }
    }
  }
  const ok = !lech.length && Object.values(noiBo).every(Boolean);
  return { ...result, nhan: ok ? 'khop' : 'lech', lech };
}

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrap(values, phamVi) {
  const n = values.length, seed = 20261217, m = 2000;
  const info = { n, seed, m, phamVi,
    nhan: 'naive iid descriptive CI — không phải kiểm định ý nghĩa', ci95: null };
  if (n < 2) return info;
  const random = mulberry32(seed);
  const samples = [];
  for (let i = 0; i < m; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += values[Math.floor(random() * n)];
    samples.push(s / n);
  }
  samples.sort((a, b) => a - b);
  info.ci95 = [0.025, 0.975].map(p => round(samples[Math.floor(p * (m - 1))]));
  return info;
}

function audit({ nguon, rows, st, meta }) {
  const that = summarize(rows, false);
  const giay = summarize(rows, true);
  const doiChieu = { that: compare(st, that), giay: compare(st?.giay, giay) };
  const total = finite(st?.tong) && finite(st?.giay?.tong) ? st.tong + st.giay.tong : null;
  const banGhi = meta?.banGhi ?? null;
  doiChieu.meta = { banGhi, tongThongKe: total,
    khop: total !== null && finite(banGhi) ? banGhi === total : null };
  const scope = nguon === 'store' ? 'toan_store'
    : doiChieu.that.nhan === CUT ? 'public_cat_120' : 'public_tinHieu';
  return { ok: true, nguon, tong: rows.length, that: that.report, giay: giay.report,
    doiChieu, bootstrap: bootstrap(that.net, scope) };
}

function markdown(report) {
  const { nguon, tong, bootstrap: b, doiChieu: d } = report;
  const cell = v => String(v ?? '—').replace(/\|/g, '&#124;').replace(/</g, '&lt;').replace(/[\r\n]+/g, ' ');
  const list = o => Object.entries(o).map(([k, v]) => cell(k) + ' = ' + cell(v)).join(' · ');
  const lines = ['# Trade.2026 — Kiểm toán journal Wave 0', '',
    'Nguồn ' + nguon + ' · ' + tong + ' bản ghi · nhóm chính **thật**.', '',
    'Net hiệu dụng dùng netR, sau đó dùng r trong ketQua, cuối cùng dùng 0. WR net tính trên cùng mẫu.',
    'Gross chỉ dùng ketQua.r hữu hạn. Chi phí quan sát có lượng tử 0,01R. Mô hình giả định 7 bps mỗi chiều.', '',
    '## Đối chiếu toàn kho', '', list(d.meta), ''];
  function table(headers, rows) {
    const line = row => '| ' + row.map(cell).join(' | ') + ' |';
    lines.push(line(headers), line(headers.map(() => '---')), ...rows.map(line), '');
  }
  for (const [key, name] of [['that', 'Thật'], ['giay', 'Giấy']]) {
    const c = d[key];
    lines.push('**' + name + '** — ' + c.nhan, '');
    if (!c.luu) continue;
    lines.push(list(c.luu), '', 'Kiểm tra nội bộ · ' + list(c.noiBo), '');
    if (c.nhan === CUT) lines.push('Mẫu công khai bị cắt. Không đối chiếu chỉ số toàn kho với mẫu này.', '');
    if (c.lech?.length) table(['Trường', 'Lưu', 'Tính lại'], c.lech.map(x => [x.key, x.luu, x.tinhLai]));
  }
  lines.push('## Bootstrap trung bình net R của nhóm thật đã xong', '',
    b.nhan + ' · ' + b.phamVi + ' · n = ' + b.n + ' · seed = ' + b.seed + ' · ' + b.m + ' vòng', '',
    'CI 95% ' + (b.ci95 ? '[' + b.ci95.join(', ') + ']' : '— (n < 2)'), '');
  for (const [key, name] of [['that', 'Thật'], ['giay', 'Giấy']]) {
    const a = report[key], f = a.congThuc, cost = a.costR;
    lines.push('## ' + name + ' — ' + a.xong + '/' + a.tong + ' đã xong', '',
      list(a.trangThai), '', 'Null theo thiết kế ngoài nhóm xong = ' + a.nullThietKe,
      '', 'Thiếu trong nhóm xong · ' + list(a.thieuTrongXong), '', 'Nguồn net · ' + list(a.nguonNet), '',
      'WR gross ' + a.wrGross + '% · WR net ' + a.wrNet + '% · Expectancy ' + a.expectancy + ' R', '');
    table(['R', 'n', 'Tổng', 'TB', 'Trung vị', 'PF', 'Max DD (R)'],
      ['gross', 'net'].map(k => [k, ...Object.values(a[k])]));
    lines.push('### Chi phí và rủi ro', '');
    table(['n', 'TB costR', 'p50', 'p75', 'p90', 'p95', 'Max'],
      [[cost.n, cost.tb, cost.p50, cost.p75, cost.p90, cost.p95, cost.max]]);
    lines.push('Số costR vượt 0,35 / 0,5 / 1 R lần lượt là ' + [cost.gt035, cost.gt05, cost.gt1].join(' / ') + '.',
      '', 'Risk hợp lệ ' + a.risk.n + ' · loại ' + a.risk.invalid +
      ' · dưới 14 bps ' + a.risk.lt14bps + ' · dưới 28 bps ' + a.risk.lt28bps, '');
    if (cost.top10.length) table(['Coin', 'Điểm', 'Risk %', 'r', 'netR', 'costR'], cost.top10.map(x => Object.values(x)));
    lines.push('### Công thức', '', 'Lệch net ' + f.lech + '/' + f.n +
      ' · không kiểm được ' + f.khong_kiem_duoc + ' · ngưỡng sai số 0,011 R', '',
      'Kiểm tra chéo chi phí · ' + list(f.cheo), '');
    if (f.chiTiet.length) table(['ID', 'Coin', 'netR', 'Net tính lại', 'costR', 'Chi phí tính lại'],
      f.chiTiet.map(x => [x.id, x.coin, x.netR, x.netTinhLai, x.costR, x.costFormula]));
    table(['Net TB', ...FACTORS.map(v => '×' + v)],
      [['n = ' + a.sensitivity.n, ...FACTORS.map(v => a.sensitivity.netTB[v])]]);
    lines.push('### Phân nhóm', '', 'Thiếu điểm = ' + a.diemThieu +
      ' · ngoài khoảng = ' + a.diemNgoaiKhoang + ' · chỉ hiện coin có n ≥ 5.', '');
    for (const [kind, groups] of Object.entries(a.bucket)) {
      if (!Object.keys(groups).length) continue;
      table([kind, 'n', 'WR gross %', 'WR net %', 'Gross TB', 'Net TB', 'Cost TB'],
        Object.entries(groups).map(([k, v]) => [k, v.n, v.wrGross, v.wrNet, v.grossTB, v.netTB, v.costTB]));
    }
  }
  return lines.join('\n');
}

// Mở không truncate rồi so inode trước khi ghi, kể cả hard link và symlink.
function writeMarkdown(input, file, text) {
  const source = fs.statSync(input, { bigint: true });
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT);
  try {
    const target = fs.fstatSync(fd, { bigint: true });
    if (target.dev === source.dev && target.ino === source.ino)
      fail('SAME_FILE', '--md trùng tệp đầu vào');
    if (!target.isFile()) fail('MD_TARGET', '--md phải là tệp thông thường');
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, text);
  } finally { fs.closeSync(fd); }
}

try {
  const args = options(process.argv.slice(2));
  const input = args['--input'], md = args['--md'];
  const report = audit(readJournal(input));
  const json = JSON.stringify(report);
  if (md) writeMarkdown(input, md, markdown(report));
  console.log(json);
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: err.message, code: err.code || 'AUDIT_ERROR' }));
  process.exitCode = 1;
}
