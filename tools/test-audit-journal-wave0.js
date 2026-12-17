'use strict';
// Chỉ fixture tự tạo. Chạy CLI thật trong thư mục tạm, không đọc store trạm.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const cli = path.join(__dirname, 'audit-journal-wave0.js');
const key = 'trade2026_signal_journal';

function sandbox(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-wave0-'));
  try { return fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function run(dir, args, ok = true) {
  const child = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.stderr, '');
  const data = JSON.parse(child.stdout);
  assert.equal(data.ok, ok, child.stdout.slice(0, 200));
  if (ok) assert.equal(child.status, 0);
  else {
    assert.notEqual(child.status, 0);
    assert.deepEqual(Object.keys(data).sort(), ['code', 'error', 'ok']);
    assert.ok(data.code && data.error);
  }
  return data;
}

function fixture(doc, md = false) {
  return sandbox(dir => {
    const file = path.join(dir, 'journal.json'), text = JSON.stringify(doc);
    fs.writeFileSync(file, text);
    const before = fs.statSync(file, { bigint: true }).mtimeNs;
    const out = run(dir, ['--input', 'journal.json', ...(md ? ['--md', 'audit.md'] : [])]);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, before);
    assert.deepEqual(fs.readdirSync(dir).sort(), md ? ['audit.md', 'journal.json'] : ['journal.json']);
    if (md) {
      const report = fs.readFileSync(path.join(dir, 'audit.md'), 'utf8');
      assert.match(report, /cat_120_khong_so_sanh_duoc/);
      assert.match(report, /Lệch net 0\/1/);
      assert.match(report, /naive iid descriptive CI/);
    }
    return out;
  });
}

const store = rows => fixture({ [key]: rows });
const ended = (r, netR, rest = {}) => ({ trangThai: 'het_han', ketQua: { r, netR }, ...rest });
const long = { id: 'A', coin: 'AAA', trangThai: 'thang', side: 'long', diem: 69,
  giaVao: 100, giaVaoKeHoach: 90, sl: 99, tp: 105, tsVao: 1, phien: '',
  ketQua: { giaKetThuc: 101, giaKT: 199, r: 1, netR: 0.86, gioDenKQ: 0.2 } };
const short = { id: 'B', coin: 'BBB', trangThai: 'thua', side: 'short', diem: 85,
  giaVao: 100, sl: 101, tsVao: 2, ketQua: { giaKT: 101.2, r: -1.2, netR: -1.34, gioDenKQ: 0.1 } };
const stats = { tong: 1, xong: 1, thang: 1, thua: 0, hetHan: 0, winRate: 100, expectancy: 0.86,
  tbGioDenTP: 0.2, tbGioDenSL: 0, theo: { coin: { AAA: { n: 1, thang: 1, wr: 100 } } } };

test('public cắt theo số thật, kiểm tra nội bộ và meta, chỉ ghi --md', () => {
  const out = fixture({
    tinHieu: [long, { ...short, loai: 'giay' }],
    thongKe: { ...stats, tong: 2, xong: 2, thua: 1, winRate: 50, expectancy: -0.24,
      tbGioDenTP: 99, theo: { coin: {} }, giay: { ...stats, thang: 0, thua: 1,
        winRate: 0, expectancy: -1.34, tbGioDenTP: 0, tbGioDenSL: 0.1, theo: {} } },
    meta: { banGhi: 3 },
  }, true);
  assert.equal(out.nguon, 'public');
  assert.equal(out.tong, 2);
  assert.equal(out.that.tong, 1);
  assert.equal(out.giay.tong, 1);
  assert.equal(out.giay.net.tb, -1.34);
  assert.equal(out.doiChieu.that.nhan, 'cat_120_khong_so_sanh_duoc');
  assert.equal(out.doiChieu.that.lech, null);
  assert.deepEqual(out.doiChieu.that.noiBo, { xongBangThangCongThua: true, tongDu: true,
    hetHanHopLe: true, winRateKhop: true });
  assert.equal(out.doiChieu.giay.nhan, 'khop');
  assert.deepEqual(out.doiChieu.meta, { banGhi: 3, tongThongKe: 3, khop: true });
  assert.equal(out.that.congThuc.lech, 0);
  assert.equal(out.bootstrap.phamVi, 'public_cat_120');
  assert.equal(out.bootstrap.ci95, null);
});

test('đủ 120 dòng vẫn phải so tong với số thật riêng và giữ chỉ số gốc', () => {
  const out = fixture({
    tinHieu: [...Array(14).fill({ ...short, loai: 'giay' }),
      { ...long, ketQua: { giaKT: 101, r: 1, netR: 0 } }, ...Array(105).fill(long)],
    thongKe: { ...stats, tong: 110, xong: 110, thang: 110, giay: { ...stats, tong: 15 } },
    meta: { banGhi: 125 },
  });
  assert.equal(out.tong, 120);
  assert.equal(out.that.xong, 106);
  assert.equal(out.giay.xong, 14);
  assert.equal(out.doiChieu.that.nhan, 'cat_120_khong_so_sanh_duoc');
  assert.equal(out.doiChieu.giay.nhan, 'cat_120_khong_so_sanh_duoc');
  assert.equal(out.that.congThuc.chiTiet[0].index, 14);
  assert.equal(out.that.congThuc.lech, 1);
  assert.equal(out.giay.congThuc.lech, 0);
  assert.equal(out.bootstrap.n, 106);
});

test('đủ mẫu đối chiếu cả coin n < 5, giờ chỉ tính TP/SL, tách lỗi thống kê', () => {
  const a = fixture({ tinHieu: [long], thongKe: stats });
  assert.equal(a.doiChieu.that.nhan, 'khop');
  assert.deepEqual(a.that.bucket.coin, {});
  const b = fixture({ tinHieu: [long, ended(0.5, 0.3, { coin: 'AAA',
    ketQua: { r: 0.5, netR: 0.3, gioDenKQ: 9 } })],
    thongKe: { ...stats, tong: 2, xong: 2, thang: 2, hetHan: 1, expectancy: 0.58, tbGioDenSL: 1 } });
  assert.equal(b.doiChieu.that.nhan, 'lech');
  assert.deepEqual(b.doiChieu.that.lech.map(x => x.key),
    ['tbGioDenSL', 'theo.coin.AAA.n', 'theo.coin.AAA.thang']);
  assert.equal(b.that.congThuc.lech, 0);
});

test('cắt vẫn phát hiện nội bộ sai, meta sai và sai công thức của dòng quan sát', () => {
  const out = fixture({ tinHieu: [{ ...long, ketQua: { ...long.ketQua, netR: 0.1 } }],
    thongKe: { ...stats, tong: 172, xong: 180, hetHan: 181, winRate: 42, giay: stats },
    meta: { banGhi: 172 } });
  assert.equal(out.doiChieu.that.nhan, 'cat_120_khong_so_sanh_duoc');
  assert.deepEqual(out.doiChieu.that.noiBo, { xongBangThangCongThua: false,
    tongDu: false, hetHanHopLe: false, winRateKhop: false });
  assert.equal(out.doiChieu.meta.khop, false);
  assert.equal(out.that.congThuc.lech, 1);
  assert.equal(out.that.congThuc.cheo.lech, 1);
  assert.equal(out.that.congThuc.chiTiet[0].netTinhLai, 0.86);
});

test('store chuỗi, giá mô phỏng, short gap, ưu tiên exit, sensitivity chưa làm tròn', () => {
  const out = fixture({ [key]: JSON.stringify([long, short]), other: 'ignored' });
  assert.equal(out.nguon, 'store');
  assert.equal(out.doiChieu.that.nhan, 'khong_co_thongKe');
  assert.equal(out.bootstrap.phamVi, 'toan_store');
  const a = out.that;
  assert.deepEqual(a.congThuc, { n: 2, lech: 0, khong_kiem_duoc: 0, saiSoR: 0.011,
    cheo: { n: 2, lech: 0, khong_kiem_duoc: 0 }, chiTiet: [] });
  // Gross TB = -0,1. Chi phí chưa làm tròn = (0,1407 + 0,14084) / 2 = 0,14077.
  assert.deepEqual(a.sensitivity, { n: 2, netTB: {
    0: -0.1, 0.5: -0.1704, 1: -0.2408, 1.5: -0.3112, 2: -0.3815 } });
  assert.deepEqual(a.gross, { n: 2, tong: -0.2, tb: -0.1, trungVi: -0.1, pf: 0.833333, maxDD: 1.2 });
  assert.equal(a.net.trungVi, -0.24);
  assert.equal(a.costR.top10[0].riskPct, 1);
});

test('legacy, r cấp dòng chỉ cho WR, r=0 không thắng, null thiết kế ngoài xong', () => {
  const a = store([ended(0, null, { r: 4 }), ended(null, null, { r: 2 }),
    { trangThai: 'thang' }, { trangThai: 'thua' }, ended(1, -0.1), ended(-1, 0),
    ended(null, 0.2), { trangThai: 'khong_ro', ketQua: { r: null, netR: null } },
    { trangThai: 'khong_hop_le' }, { trangThai: 'thieu_du_lieu' }, { trangThai: 'dang_theo_doi' }]).that;
  assert.deepEqual(a.trangThai, { thang: 1, thua: 1, het_han: 5, khong_ro: 1,
    khong_hop_le: 1, thieu_du_lieu: 1, dang_theo_doi: 1 });
  assert.equal(a.xong, 7);
  assert.equal(a.nullThietKe, 4);
  assert.equal(a.wrGross, 43);
  assert.equal(a.wrNet, 14);
  assert.deepEqual(a.thieuTrongXong, { netR: 4, r: 4 });
  assert.deepEqual(a.nguonNet, { netR: 3, fallbackR: 1, thieuCaHaiVe0: 3 });
  assert.equal(a.net.tong, 0.1);
  assert.equal(a.expectancy, 0.01);
  assert.equal(a.gross.n, 3);
  assert.equal(a.costR.n, 2);
  assert.equal(a.congThuc.khong_kiem_duoc, 7);
});

test('netR = 0 giữ nguyên, fallback r khác 0, exit null khác exit bằng 0', () => {
  const a = store([ended(1.5, null), ended(-0.5, 0),
    { ...long, ketQua: { giaKetThuc: null, giaKT: 101, r: 1, netR: 0.86 } },
    { ...long, ketQua: { giaKetThuc: 0, giaKT: 101, r: 1, netR: 0.86 } }]).that;
  assert.equal(a.congThuc.n, 1);
  assert.equal(a.congThuc.lech, 0);
  assert.equal(a.net.tong, 3.22);
  assert.equal(a.net.tb, 0.805);
  assert.equal(a.wrNet, 75);
  assert.deepEqual(a.nguonNet, { netR: 3, fallbackR: 1, thieuCaHaiVe0: 0 });
});

test('phân nhóm điểm, em dash, giữ side và ngưỡng coin 5', () => {
  const a = store([69, 70, 84, 85, 100, null, -1, 101, undefined].map((diem, i) =>
    ended(0.2, -0.1, { diem, coin: i < 5 ? 'AA' : 'BB', side: 'LONG', phien: i ? '' : null }))).that;
  assert.equal(a.diemThieu, 2);
  assert.equal(a.diemNgoaiKhoang, 2);
  assert.deepEqual(a.bucket.nhomDiem['<70'], { n: 1, thang: 1, wrGross: 100, wrNet: 0,
    grossTB: 0.2, netTB: -0.1, costTB: 0.3, nGross: 1, nCost: 1 });
  assert.equal(a.bucket.nhomDiem['70–84'].n, 2);
  assert.equal(a.bucket.nhomDiem['85–100'].n, 2);
  assert.equal(a.bucket.side.LONG.n, 9);
  assert.equal(a.bucket.phien['—'].n, 9);
  assert.deepEqual(Object.keys(a.bucket.coin), ['AA']);
});

test('strict bps, giá lỗi, risk bằng 0, thiếu exit không suy từ tp/sl', () => {
  const a = store([99.86, 99.72, 99.87, 99.73, 100, 0, null, '99'].map(sl =>
    ({ ...long, sl, ketQua: { r: 1, netR: 0.3 } })).concat(
    [{ ...short, giaVao: 0 }, { ...long, giaVao: null }])).that;
  assert.deepEqual(a.risk, { n: 4, invalid: 6, lt14bps: 1, lt28bps: 3 });
  assert.equal(a.congThuc.n, 0);
  assert.equal(a.congThuc.khong_kiem_duoc, 10);
  assert.equal(a.sensitivity.netTB[1], null);
  assert.equal(a.costR.n, 10);
});

test('strict costR, nội suy tuyến tính và outlier', () => {
  // 0,35 / 0,50 / 1,00 / 1,10. Không để 0,8 - 0,45 vượt 0,35 do sai số máy.
  const a = store([ended(0.8, 0.45), ended(1, 0.5), ended(0, -1),
    ended(1, -0.1, { coin: 'T', diem: 75, sl: 99, giaVao: 100 })]).that.costR;
  assert.equal(a.gt035, 3);
  assert.equal(a.gt05, 2);
  assert.equal(a.gt1, 1);
  assert.deepEqual([a.p50, a.p75, a.p90, a.p95, a.max], [0.75, 1.025, 1.07, 1.085, 1.1]);
  assert.deepEqual(a.top10[0], { coin: 'T', diem: 75, riskPct: 1, r: 1, netR: -0.1, costR: 1.1 });
});

test('maxDD từ 0, tsVao rồi id rồi chỉ số gốc, PF khi không lỗ', () => {
  const a = store([ended(5, 4, { tsVao: 2, id: 'b' }), ended(-2, -3, { tsVao: 2, id: 'a' }),
    ended(-1, -1, { tsVao: 1, id: 'z' }), ended(5, 4, { tsVao: 2, id: 'a' })]).that;
  assert.equal(a.gross.maxDD, 3);
  assert.equal(a.net.maxDD, 4);
  assert.equal(store([ended(1, 0)]).that.gross.pf, null);
});

test('sai số 0,011, kiểm chéo độc lập và giới hạn 10 chi tiết', () => {
  const a = store([{ ...long, ketQua: { giaKT: 101, netR: 0.849, r: 0.99 } },
    { ...long, ketQua: { giaKT: 101, netR: 0.86, r: 2 } },
    { ...long, ketQua: { giaKT: 101, netR: 0.86 } },
    ...Array(12).fill({ ...long, ketQua: { giaKT: 101, netR: 0.848, r: 1 } })]).that;
  assert.equal(a.congThuc.n, 15);
  assert.equal(a.congThuc.lech, 12);
  assert.deepEqual(a.congThuc.cheo, { n: 14, lech: 13, khong_kiem_duoc: 1 });
  assert.equal(a.congThuc.chiTiet.length, 10);
  assert.equal(a.congThuc.chiTiet[0].lechNet, false);
  assert.equal(a.costR.top10.length, 10);
});

test('bootstrap mulberry32 trên net hiệu dụng theo thứ tự input, không tính giấy', () => {
  const rows = [-0.19, 0.23, 0.48, -0.27, 0.93, -0.51, 0.07, 1.38, -1.1, 0.11, 0.81]
    .map((v, i) => ended(i ? 0 : v, i ? v : null, { tsVao: 20 - i }));
  const b = store([...rows, { ...long, loai: 'giay' }]).bootstrap;
  // Tính độc lập theo đơn vị 0,01R. Tổng sau sắp xếp [49] = -246, [1949] = 635.
  assert.deepEqual(b.ci95, [-0.2236, 0.5773]);
  assert.deepEqual([b.seed, b.m, b.n], [20261217, 2000, 11]);
  assert.match(b.nhan, /naive iid descriptive CI.*không phải kiểm định ý nghĩa/);
});

test('không có thật đã xong, CI và PF rỗng', () => {
  const a = store([{ ...long, loai: 'giay' }]);
  assert.equal(a.bootstrap.ci95, null);
  assert.equal(a.that.net.pf, null);
  assert.equal(a.that.net.tb, null);
  assert.equal(a.that.costR.p95, null);
  assert.equal(a.that.wrGross, 0);
});

for (const [name, content, code] of [
  ['thiếu --input', null, 'INPUT_REQUIRED'],
  ['không đọc được', undefined, 'ENOENT'],
  ['tệp rỗng', '  \n', 'EMPTY_INPUT'],
  ['JSON ngoài hỏng', '{', 'INPUT_JSON'],
  ['store thiếu key', '{}', 'MISSING_KEY'],
  ['store JSON hỏng', JSON.stringify({ [key]: '[' }), 'STORE_JSON'],
  ['store chuỗi mảng rỗng', JSON.stringify({ [key]: '[]' }), 'JOURNAL_ARRAY'],
  ['store mảng rỗng', JSON.stringify({ [key]: [] }), 'JOURNAL_ARRAY'],
  ['store sai kiểu', JSON.stringify({ [key]: '{}' }), 'JOURNAL_ARRAY'],
  ['public rỗng', '{"tinHieu":[]}', 'JOURNAL_ARRAY'],
  ['bản ghi sai cấu trúc', '{"tinHieu":[null]}', 'JOURNAL_ARRAY'],
]) {
  test(name + ' → JSON lỗi, exit khác 0, không ghi md', () => sandbox(dir => {
    const exists = typeof content === 'string';
    if (exists) fs.writeFileSync(path.join(dir, 'in'), content);
    const args = content === null ? [] : ['--input', 'in'];
    assert.equal(run(dir, [...args, '--md', 'out'], false).code, code);
    assert.deepEqual(fs.readdirSync(dir), exists ? ['in'] : []);
    if (exists) assert.equal(fs.readFileSync(path.join(dir, 'in'), 'utf8'), content);
  }));
}

test('không ghi đè input qua đường dẫn khác, không phá md cũ khi JSON hỏng', () => sandbox(dir => {
  const file = path.join(dir, 'in');
  const original = JSON.stringify({ [key]: [long] });
  fs.writeFileSync(file, original);
  fs.linkSync(file, path.join(dir, 'alias'));
  for (const md of ['./in', 'alias']) {
    assert.equal(run(dir, ['--input', 'in', '--md', md], false).code, 'SAME_FILE');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  fs.writeFileSync(path.join(dir, 'bad'), '{');
  run(dir, ['--input', 'bad', '--md', 'in'], false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
}));
