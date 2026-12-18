'use strict';
// node tools/test-robustness-wave2.js — chỉ dùng fixture trong thư mục tạm.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, 'robustness-wave2.js');
const T = 1740000000000, M = 60000, KEY = 'trade2026_signal_journal';
const signal = (coin, extra = {}) => ({ id: coin, coin, side: 'long', tsVao: T,
  giaVao: 100, giaVaoKeHoach: 80, sl: 99, tp: 102, trangThai: 'het_han', diem: 85, ...extra });
const short = { side: 'short', sl: 101, tp: 98 };
const candle = (i, o = 100, h = 100, l = 100, c = 100) =>
  [T + i * M, o, h, l, c, 1, T + (i + 1) * M - 1, 0, 1, 0, 0, 0].map(String);
const bars = (n = 240, start = 1) => Array.from({ length: n }, (_, i) => candle(i + start));
function prices(close, entry = 100) {
  const a = Array.from({ length: 240 }, (_, i) => candle(i + 1, entry, entry, entry, entry));
  for (const i of [60, 120, 240])
    a[i - 1] = candle(i, entry, Math.max(entry, close), Math.min(entry, close), close);
  return a;
}
const grid = (x, nguong, horizon, side = 'all') =>
  x.luoi.find(c => c.nguong === nguong && c.horizon === horizon && c.side === side);

// Kiểm cả nội dung và mtime từng tệp sau MỖI lần chạy, kể cả CLI trả lỗi.
function snapshot(file) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file, { bigint: true });
  const data = stat.isDirectory() ? fs.readdirSync(file).sort().map(name => [name, snapshot(path.join(file, name))])
    : fs.readFileSync(file);
  return [stat.mtimeNs, data];
}

function fixture(t, doc) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-wave2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'input.json'), cache = path.join(root, 'cache'), md = path.join(root, 'report.md');
  fs.mkdirSync(cache);
  const data = Array.isArray(doc) ? { tinHieu: doc } : doc;
  fs.writeFileSync(input, typeof data === 'string' ? data : JSON.stringify(data));
  const file = r => path.join(cache, r.coin + 'USDT-' + r.tsVao + '.json');
  function put(r, nen = bars(), extra = {}) {
    fs.writeFileSync(file(r), JSON.stringify({ symbol: r.coin + 'USDT', interval: '1m',
      startTime: r.tsVao, limit: 241, layLuc: T + 300 * M, nen, ...extra }));
    return file(r);
  }
  const flags = ['--input', input, '--cache', cache];
  function run({ args = flags, output, now = T + 300 * M, error } = {}) {
    const argv = [CLI, ...args, ...(output ? ['--md', output] : [])];
    const old = [snapshot(input), snapshot(cache)];
    const p = spawnSync(process.execPath, argv, { cwd: root, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, WAVE2_NOW_MS: String(now) } });
    assert.deepEqual([snapshot(input), snapshot(cache)], old);
    assert.ifError(p.error);
    assert.equal(p.signal, null);
    assert.equal(p.stderr, '');
    const result = JSON.parse(p.stdout);
    if (error) {
      assert.notEqual(p.status, 0);
      assert.deepEqual(Object.keys(result).sort(), ['code', 'error', 'ok']);
      assert.equal(result.ok, false);
      assert.ok(result.error);
      assert.equal(result.code, error);
    } else {
      assert.equal(p.status, 0, p.stdout.slice(0, 200));
      assert.equal(result.ok, true);
      assert.doesNotMatch(p.stdout, /:-0(?=[,}])/);
    }
    return result;
  }
  return { input, cache, md, flags, put, file, run };
}

test('63 ô duy nhất, đúng biên điểm và tổng hai side, tách giấy và ngoài xong', t => {
  const rows = [84.999, 85, 89.999, 90, undefined, -1, 101, '90', 70, 100].map((diem, i) =>
    signal('A' + i, { diem, ...(i % 2 ? short : {}) }));
  const f = fixture(t, { tinHieu: [...rows, { loai: 'giay', trangThai: 'thang' },
    { trangThai: 'khong_ro' }, { trangThai: 'dang_theo_doi' }],
    thongKe: { tong: 12, giay: { tong: 2 } }, meta: { banGhi: 14 } });
  for (const r of rows) f.put(r);
  const x = f.run(), d = x.dem;
  assert.deepEqual([x.nguon, x.phamVi, x.tongBanGhi], ['public', 'public_cat_120', 13]);
  assert.deepEqual([d.giay, d.xong, d.diemThieu, d.diemNgoaiKhoang], [1, 10, 2, 2]);
  assert.deepEqual(d.khongXong, { khong_ro: 1, dang_theo_doi: 1 });
  assert.equal(x.luoi.length, 63);
  assert.deepEqual(Object.keys(x.oChinh).sort(), ['all', 'long', 'short']);
  for (const h of [60, 120, 240]) {
    for (const [k, n] of [[70, 6], [75, 5], [80, 5], [82, 5], [85, 4], [88, 3], [90, 2]]) {
      const cell = grid(x, k, h);
      assert.equal(cell.n, n);
      assert.equal(grid(x, k, h, 'long').n + grid(x, k, h, 'short').n, n);
      assert.equal('ben' in cell, false);
    }
  }
  assert.equal(x.oChinh.short.n, 3);
  assert.equal(x.oChinh.long.n, 1);
  assert.deepEqual(grid(x, 85, 240, 'long'), { nguong: 85, horizon: 240, side: 'long',
    n: 1, grossTB: 0, netTB: -0.14, wrNet: 0, pfNet: 0, ci95Net: null });
  assert.equal(d.mocThoiGian.n, 10);
});

test('store dạng chuỗi, giá trị sai bị loại trước khi đọc cache, tối đa 10 lý do', t => {
  const bad = [{ coin: '../X', id: null }, { side: 'LONG' }, { tsVao: -1 }, { tsVao: T + 0.5 },
    { giaVao: '100' }, { sl: 0 }, { tp: null }, { sl: 100 }, { tp: 100 },
    { ...short, tp: 100 }, { coin: 'abc' }, { side: 'short' }];
  const good = signal('Z9', { trangThai: 'thang' });
  const rows = [good, ...bad.map(x => signal('X', x))];
  const f = fixture(t, { [KEY]: JSON.stringify(rows) });
  f.put(good);
  const x = f.run(), d = x.dem;
  assert.deepEqual([x.nguon, x.phamVi, x.tongBanGhi], ['store', 'toan_store', 13]);
  assert.equal(d.khongHopLeDauVao, 12);
  assert.deepEqual(d.khongHopLeDauVaoChiTiet[0], { index: 1, id: null, lyDo: 'coin' });
  assert.deepEqual(d.khongHopLeDauVaoChiTiet.map(v => v.lyDo),
    ['coin', 'side', 'tsVao', 'tsVao', 'giaVao', 'sl', 'tp', 'risk', 'bracket', 'bracket']);
  assert.deepEqual(d.thieuCache, {});
  assert.equal(x.oChinh.all.n, 1);
});

test('bỏ nến bằng tsVao, nhận đúng 120000 ms, bỏ entry trễ và thiếu', t => {
  const rows = ['A', 'B', 'C', 'D'].map(k => signal(k));
  const f = fixture(t, rows);
  const a = bars(241, 0);
  a[0] = candle(0, 85, 110, 70);
  a[60] = candle(60, 100, 101, 100, 101);
  a[120] = candle(120, 100, 100, 99.5, 99.5);
  a[240] = candle(240, 100, 100.25, 100, 100.25);
  f.put(rows[0], a);
  f.put(rows[1], bars(240, 2));
  f.put(rows[2], bars(240, 3));
  f.put(rows[3], bars(1, 0));
  const x = f.run();
  assert.equal(x.phamVi, 'public_tinHieu');
  assert.deepEqual([x.dem.thieuNenEntry, x.dem.nenEntryLech, x.dem.lechGiaVao], [1, 1, 0]);
  assert.deepEqual([60, 120, 240].map(h => grid(x, 85, h).grossTB), [0.5, -0.25, 0.125]);
  assert.equal(x.oChinh.all.firstTouch.chuaCham, 2);
});

test('thiếu nến giữa loại horizon liên quan, cả khi đã chạm TP trước đó', t => {
  const rows = ['A', 'B', 'C'].map(k => signal(k));
  const f = fixture(t, rows);
  rows.forEach((r, i) => {
    const a = bars(241);
    a[0] = candle(1, 100, 102, 100);
    a.splice([59, 60, 120][i], 1);
    f.put(r, a);
  });
  const x = f.run();
  assert.deepEqual(x.dem.thieuNen, { 60: 1, 120: 2, 240: 3 });
  assert.deepEqual(x.dem.duNen, { 60: 2, 120: 1, 240: 0 });
  assert.equal(x.oChinh.all.firstTouch.nFirstTouch, 0);
  assert.equal(x.oChinh.all.firstTouch.netTB, null);
});

test('đóng đúng hạn, thiếu 1 ms không được dùng nến cuối', t => {
  const r = signal('X'), f = fixture(t, [r]);
  f.put(r);
  assert.equal(f.run({ now: T + 241 * M }).oChinh.all.n, 1);
  assert.deepEqual(f.run({ now: T + 241 * M - 1 }).dem.thieuNen, { 60: 0, 120: 0, 240: 1 });
  assert.equal(f.run({ now: T + M }).dem.thieuNenEntry, 1);
});

test('FT giữ chạm đầu từ nến entry, gap chỉ i>0, mơ hồ chỉ loại FT, MARK độc lập', t => {
  const rows = ['TP', 'SL', 'GAP', 'NONE', 'BOTH'].map(k => signal(k));
  const f = fixture(t, rows);
  const a = bars(), b = bars(), c = bars(), d = bars();
  a[0] = candle(1, 100, 102, 100);
  a[150] = candle(151, 97, 100, 97);
  b[60] = candle(61, 99, 100, 99);
  c[119] = candle(120, 98, 103, 97);
  d[0] = candle(1, 98, 102, 98);
  [a, b, c, bars(), d].forEach((v, i) => f.put(rows[i], v));
  const x = f.run().oChinh.all;
  assert.equal(x.n, 5);
  assert.equal(x.netTB, -0.14);
  assert.deepEqual(x.firstTouch, { tp: 1, sl: 1, gapQuaSL: 1, chuaCham: 1, moHoCungNen: 1,
    nFirstTouch: 4, grossTB: -0.25, netTB: -0.389825 });
});

test('FT short gap và TP, MARK theo chiều short và đúng exit', t => {
  const rows = [signal('S1', short), signal('S2', short)];
  const f = fixture(t, rows);
  const a = prices(99), b = prices(99);
  a[1] = candle(2, 102, 103, 97);
  b[0] = candle(1, 100, 100, 98);
  f.put(rows[0], a);
  f.put(rows[1], b);
  const x = f.run().oChinh.short;
  assert.equal(x.netTB, 0.8607);
  assert.deepEqual(x.firstTouch, { tp: 1, sl: 0, gapQuaSL: 1, chuaCham: 0, moHoCungNen: 0,
    nFirstTouch: 2, grossTB: 0, netTB: -0.14 });
});

test('legacy giữ baseline, bỏ đúng dòng lệch, thiếu và hỏng cache đếm riêng', t => {
  const good = signal('A'), old = signal('B', { id: '<B|X>\nY' });
  const rows = [good, ...Array(12).fill(old), signal('C'), signal('C'), signal('D')];
  const f = fixture(t, rows);
  f.put(good, prices(101));
  const a = prices(99);
  a[0] = candle(1, 100.001, 100.001, 100);
  f.put(old, a);
  fs.writeFileSync(f.file(rows[15]), '{');
  const x = f.run({ output: f.md }), d = x.dem, main = x.oChinh.all;
  assert.equal(main.n, 13);
  assert.equal(main.grossTB, -0.846154);
  assert.equal(d.lechGiaVao, 12);
  assert.equal(d.lechGiaVaoChiTiet.length, 10);
  assert.equal(d.lechGiaVaoChiTiet[0].index, 1);
  assert.equal(d.legacyKhongXacDinh, 3);
  assert.equal(d.cacheHong, 1);
  assert.deepEqual(d.thieuCache, { C: 2 });
  assert.deepEqual(main.sensitivity.boLegacy, { soBo: 12, n: 1, netTB: 0.8593, ci95Net: null });
  const md = fs.readFileSync(f.md, 'utf8');
  assert.match(md, /&lt;B&#124;X> Y/);
  for (const text of [x.canhBao.join(' '), md]) {
    assert.match(text, /exploratory\/post-hoc/i);
    assert.match(text, /63 ô tương quan/);
    assert.match(text, /không kết luận edge/);
    assert.match(text, /naive iid descriptive CI/);
    assert.match(text, /không phải out-of-sample/);
  }
  assert.equal(md.split('## Lưới MARK')[1].split('\n').filter(s => /^\| \d+ \|/.test(s)).length, 63);
});

test('mốc toàn cục trước lọc, n lẻ, 3 đoạn dư sớm, hòa timestamp theo String(id) rồi index', t => {
  // Thứ tự gốc sau sắp: 4, 2, 6, 0, 1, 3, 5. Hai nửa 4/3, ba đoạn 3/2/2.
  const rows = [signal('A', { id: 2 }), signal('B', { id: 3, ...short }),
    signal('C', { id: 10, diem: 84 }), signal('D', { tsVao: T + 1 }),
    signal('E', { tsVao: T - 1, diem: null }), signal('F', { tsVao: T + 2, ...short }),
    signal('G', { id: 10 }), signal('Z', { tsVao: T - 2 })];
  const f = fixture(t, rows);
  rows.forEach((r, i) => f.put(r, i === 7 ? bars(120) : prices([100, 99, 101, 100, 101, 99, 101][i])));
  const x = f.run(), m = x.dem.mocThoiGian;
  assert.deepEqual(m.haiNua, [{ n: 4, tsVaoDau: T - 1, tsVaoCuoi: T },
    { n: 3, tsVaoDau: T, tsVaoCuoi: T + 2 }]);
  assert.deepEqual(m.baDoan.map(v => v.n), [3, 2, 2]);
  assert.deepEqual(x.oChinh.all.thoiGian.haiNua.map(v => v.n), [2, 3]);
  assert.deepEqual(x.oChinh.short.thoiGian.haiNua.map(v => v.n), [0, 2]);
  assert.deepEqual(x.oChinh.long.thoiGian.baDoan.map(v => v.netTB), [0.8593, -0.14, -0.14]);
  assert.equal(x.oChinh.all.ben, 'khong_du_mau');
  assert.equal(x.oChinh.short.thoiGian.haiNua[0].netTB, null);
});

test('bootstrap literal theo input, đổi sang thứ tự thời gian chỉ trong từng đoạn', t => {
  const offsets = [-19, 23, 48, -27, 93, -51, 7, 138, -90, 11, 81];
  const rows = offsets.map((v, i) => signal('Q' + i, { tsVao: T - i, diem: 90 }));
  const f = fixture(t, rows);
  rows.forEach((r, i) => f.put(r, prices(100 + offsets[i] / 100)));
  const x = f.run(), main = x.oChinh.all;
  // Tính độc lập bằng số nguyên 0,01R. Tổng tại 49/1949 là -187 và 639.
  // Net TB = 0,9993 * tổng / 1100 - 0,14. Nếu đảo input sẽ ra [-0,3171, 0,4523].
  for (const cell of x.luoi.filter(c => c.side !== 'short'))
    assert.deepEqual(cell.ci95Net, [-0.3099, 0.4405]);
  assert.deepEqual(main.thoiGian.haiNua.map(v => v.ci95Net), [[-0.5414, 0.6128], [-0.2779, 0.4696]]);
  assert.deepEqual(main.thoiGian.baDoan.map(v => v.ci95Net),
    [[-0.6122, 0.9542], [-0.5297, 0.4896], [-0.3299, 0.3397]]);
  assert.deepEqual(main.sensitivity.boTop[0].ci95Net, [-0.3818, 0.2607]);
  assert.deepEqual(main.sensitivity.boTop[1].ci95Net, [-0.5622, 0.0086]);
  assert.deepEqual(main.sensitivity.boLegacy, { soBo: 0, n: 11, netTB: main.netTB, ci95Net: [-0.3099, 0.4405] });
  assert.equal(main.sensitivity.boCoin.coin, 'Q7');
  assert.deepEqual(main.sensitivity.boCoin.ci95Net, [-0.3818, 0.2607]);
  assert.deepEqual(x.dem.mocThoiGian.baDoan.map(v => v.n), [4, 4, 3]);
  for (const c of Object.values(x.oChinh)) {
    const { n, netTB, wrNet, pfNet, ci95Net } = c;
    assert.deepEqual(c.stress[0], { heSo: 1, n, netTB, wrNet, pfNet, ci95Net });
  }
});

test('stress tăng chi phí theo từng exit, PF, WR và CI n = 1, ô rỗng toàn null', t => {
  const r = signal('A'), f = fixture(t, [r]);
  f.put(r, prices(101));
  const { all, short: empty } = f.run().oChinh;
  assert.deepEqual(all.stress.map(s => [s.heSo, s.netTB, s.wrNet, s.pfNet, s.ci95Net]),
    [[1, 0.8593, 100, null, null], [1.5, 0.78895, 100, null, null], [2, 0.7186, 100, null, null]]);
  assert.deepEqual(all.sensitivity.boCoin, { coin: 'A', soBo: 1, n: 0, netTB: null, ci95Net: null });
  for (const k of ['grossTB', 'netTB', 'pfNet', 'wrNet', 'ci95Net']) assert.equal(empty[k], null);
  assert.deepEqual(empty.dieuKien, { a: false, b: null, c: null, d: null });
  assert.equal(empty.ben, 'khong_du_mau');
  assert.deepEqual(empty.sensitivity.boCoin, { coin: null, soBo: 0, n: 0, netTB: null, ci95Net: null });
});

test('bỏ top kể cả toàn âm, hòa theo tsVao, id và index. k >= n trả null', t => {
  const rows = [signal('A', { id: 'b' }), signal('B', { id: 'a' }),
    signal('C', { id: 'z', tsVao: T - 1 }), signal('D', { id: 'a' })];
  const f = fixture(t, rows);
  rows.forEach(r => f.put(r, prices(99)));
  const x = f.run().oChinh.all;
  assert.deepEqual([x.wrNet, x.pfNet], [0, 0]);
  assert.deepEqual(x.sensitivity.boTop, [
    { k: 1, indexBo: [2], n: 3, netTB: -1.1393, ci95Net: [-1.1393, -1.1393] },
    { k: 3, indexBo: [2, 1, 3], n: 1, netTB: -1.1393, ci95Net: null },
    { k: 5, indexBo: [2, 1, 3, 0], n: 0, netTB: null, ci95Net: null },
  ]);
  const g = fixture(t, rows.slice(0, 3));
  for (const r of rows.slice(0, 3)) g.put(r);
  assert.deepEqual(g.run().oChinh.all.sensitivity.boTop[1],
    { k: 3, indexBo: [2, 1, 0], n: 0, netTB: null, ci95Net: null });
});

test('leave-one-coin-out hòa ưu tiên ít dòng rồi tên A-Z', t => {
  // 0,8593 lặp 3 lần rồi chia 3 có thể nhỏ hơn chính nó một đơn vị máy.
  const rows = ['Z', 'A', 'A', 'B', 'C'].map(k => signal(k));
  const f = fixture(t, rows);
  rows.forEach(r => f.put(r, prices(101)));
  assert.deepEqual(f.run().oChinh.all.sensitivity.boCoin,
    { coin: 'B', soBo: 1, n: 4, netTB: 0.8593, ci95Net: [0.8593, 0.8593] });
  // Đổi A thành hai lệnh lời lớn. Bỏ cả A sẽ cho TB còn lại thấp nhất.
  f.put(rows[1], prices(102));
  assert.deepEqual(f.run().oChinh.all.sensitivity.boCoin,
    { coin: 'A', soBo: 2, n: 3, netTB: 0.8593, ci95Net: [0.8593, 0.8593] });
});

test('PF cộng riêng lãi và lỗ, chọn coin theo net thô ngay khi số hiển thị trùng nhau', t => {
  const rows = [signal('A'), signal('B')], f = fixture(t, rows);
  f.put(rows[0], prices(99));
  f.put(rows[1], prices(101));
  const a = f.run().oChinh.all;
  assert.deepEqual([a.n, a.netTB, a.pfNet, a.wrNet], [2, -0.14, 0.754235, 50]);
  f.put(rows[0], prices(100.9999998));
  const b = f.run().oChinh.all;
  assert.equal(b.sensitivity.boCoin.coin, 'B');
  assert.deepEqual([b.netTB, b.sensitivity.boCoin.netTB], [0.8593, 0.8593]);
});

test('đủ 10 mỗi nửa, bỏ top 3 làm net âm dù cả hai nửa và stress đạt', t => {
  const rows = Array.from({ length: 20 }, (_, i) => signal('R' + i, { tsVao: T - 20 + i }));
  const f = fixture(t, rows);
  rows.forEach((r, i) => f.put(r, prices([1, 10, 11].includes(i) ? 102 : 100)));
  const x = f.run().oChinh;
  assert.deepEqual(x.all.dieuKien, { a: true, b: true, c: true, d: false });
  assert.equal(x.all.ben, false);
  assert.equal(x.long.ben, false);
  assert.equal(x.short.ben, 'khong_du_mau');
  assert.equal(x.all.sensitivity.boTop[1].netTB, -0.14);
});

test('điều kiện b, c, d dùng số thô, WR net 0 không thắng, biên stress bằng 0', t => {
  const r = signal('A', { giaVao: 9993, sl: 9992, tp: 10020 });
  const f = fixture(t, Array(20).fill(r));
  // 10007 - 9993 = 14 = (10007 + 9993) * 7 / 10000.
  f.put(r, prices(10007, 9993));
  const zero = f.run().oChinh.all;
  assert.deepEqual([zero.wrNet, zero.pfNet, zero.netTB], [0, null, 0]);
  assert.deepEqual(zero.dieuKien, { a: true, b: false, c: false, d: true });
  f.put(r, prices(10007.0000002, 9993));
  const tiny = f.run().oChinh.all;
  assert.deepEqual([tiny.netTB, tiny.wrNet, tiny.dieuKien.b], [0, 100, true]);
  f.put(r, prices(10006.9999998, 9993));
  const neg = f.run().oChinh.all;
  assert.equal(neg.sensitivity.boTop[1].netTB, 0);
  assert.equal(neg.dieuKien.d, false);

  const s = signal('B', { giaVao: 9989.5, sl: 9988.5, tp: 10020 });
  const g = fixture(t, Array(20).fill(s));
  g.put(s, prices(10010.5, 9989.5));
  const pass = g.run().oChinh.all;
  assert.deepEqual(pass.dieuKien, { a: true, b: true, c: true, d: true });
  assert.equal(pass.stress[1].netTB, 0);
  assert.equal(pass.ben, true);
  g.put(s, prices(10010.4999998, 9989.5));
  const fail = g.run().oChinh.all;
  assert.equal(fail.stress[1].netTB, 0);
  assert.equal(fail.dieuKien.c, false);
  assert.equal(fail.ben, false);
});

test('19 bản ghi tốt vẫn thiếu mẫu ở nửa sau', t => {
  const r = signal('A'), f = fixture(t, Array(19).fill(r));
  f.put(r, prices(101));
  const x = f.run().oChinh.all;
  assert.deepEqual(x.thoiGian.haiNua.map(v => v.n), [10, 9]);
  assert.deepEqual(x.dieuKien, { a: false, b: true, c: true, d: true });
  assert.equal(x.ben, 'khong_du_mau');
});

test('cache sai cấu trúc, thời gian, giá và cache thiếu chỉ bị đếm. Không tự sửa', t => {
  const bad = [{ symbol: 'X' }, { interval: '5m' }, { startTime: T + 1 }, { limit: 240 },
    { nen: [] }, { nen: bars(242) }, { nen: [[T, 1, 1, 1, 1]] }, { nen: [candle(0.5)] },
    { nen: [candle(1), candle(1)] }, { nen: [candle(2), candle(1)] },
    { nen: [candle(1, 0)] }, { nen: [candle(1, 100, 99, 98)] },
    { nen: [candle(1, 100, 101, 100.5)] }, { nen: [candle(1, 100, 102, 99, 103)] },
    { nen: [candle(1, 100, 101, 99, 98)] }, { nen: [candle(1, 100, Infinity)] },
    { nen: [candle(1, 100, 95, 105)] }, { layLuc: null }];
  const rows = bad.map((_, i) => signal('C' + i)), ok = signal('GOOD');
  const f = fixture(t, [...rows, signal('MISS'), ok]);
  rows.forEach((r, i) => f.put(r, bars(1), bad[i]));
  f.put(ok, bars().map(r => r.slice(0, 6).map(Number)));
  const x = f.run();
  assert.deepEqual([x.dem.cacheHong, x.dem.legacyKhongXacDinh, x.oChinh.all.n], [18, 19, 1]);
  assert.deepEqual(x.dem.thieuCache, { MISS: 1 });
  assert.equal(x.dem.lechGiaVao, 0);
});

test('thư mục cache thiếu là lỗi, không tạo lại và giữ báo cáo cũ', t => {
  const f = fixture(t, [signal('A')]);
  fs.rmdirSync(f.cache);
  fs.writeFileSync(f.md, 'keep');
  f.run({ error: 'CACHE_DIR', output: f.md });
  assert.equal(fs.existsSync(f.cache), false);
  assert.equal(fs.readFileSync(f.md, 'utf8'), 'keep');
});

test('SAME_FILE bảo vệ đường dẫn, symlink và hard link tới input, cache tốt và cache hỏng', t => {
  const a = signal('A'), b = signal('B'), c = signal('C');
  const f = fixture(t, [a, b, c]);
  f.put(a);
  fs.writeFileSync(f.file(b), '{bad');
  for (const file of [f.input, f.file(a), f.file(b)]) {
    f.run({ output: file, error: 'SAME_FILE' });
    fs.symlinkSync(file, f.md);
    f.run({ output: f.md, error: 'SAME_FILE' });
    assert.equal(fs.readlinkSync(f.md), file);
    fs.unlinkSync(f.md);
    fs.linkSync(file, f.md);
    f.run({ output: f.md, error: 'SAME_FILE' });
    fs.unlinkSync(f.md);
  }
  f.run({ output: f.file(c), error: 'SAME_FILE' });
  assert.equal(fs.existsSync(f.file(c)), false);
});

test('cờ thiếu/lạ/lặp, kể cả --offline và --api-base, now không nguyên', t => {
  const f = fixture(t, [signal('A')]);
  fs.writeFileSync(f.md, 'keep');
  for (const args of [[], ['--input', f.input], ['--cache', f.cache], [...f.flags, '--offline'],
    [...f.flags, '--api-base', 'stub'], [...f.flags, '--unknown', 'X'], [...f.flags, '--cache', f.cache],
    [...f.flags, '--input', f.input], [...f.flags, '--md', 'other'], ['--input', '--cache', f.cache]]) {
    f.run({ args, error: 'ARGS', output: f.md });
  }
  for (const flag of ['--md', '--cache', '--input']) f.run({ args: [...f.flags, flag], error: 'ARGS' });
  f.run({ output: f.md, now: 0.5, error: 'NOW' });
  assert.equal(fs.readFileSync(f.md, 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(path.dirname(f.md), 'other')), false);
});

for (const [name, doc, code] of [['JSON lỗi', '{', 'INPUT_JSON'], ['tệp trống', '', 'INPUT_JSON'],
  ['store JSON hỏng', { [KEY]: '[' }, 'STORE_JSON'], ['store thiếu khóa', {}, 'INPUT'],
  ['mảng rỗng', { tinHieu: [] }, 'INPUT'], ['sai cấu trúc', { tinHieu: [null] }, 'INPUT']]) {
  test(name + ' trả JSON lỗi và không ghi md', t => {
    const f = fixture(t, doc);
    f.run({ output: f.md, error: code });
    assert.equal(fs.existsSync(f.md), false);
  });
}
