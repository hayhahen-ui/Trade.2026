'use strict';
// node tools/test-horizon-wave1.js — dữ liệu tự tạo, chỉ kết nối HTTP loopback.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const CLI = path.join(__dirname, 'horizon-wave1.js');
const T = 1740000000000, M = 60000, KEY = 'trade2026_signal_journal';
const signal = (coin = 'BTC', extra = {}) => ({
  id: coin, coin, side: 'long', tsVao: T, giaVao: 100, giaVaoKeHoach: 90, sl: 99, tp: 102,
  trangThai: 'het_han', diem: 69, ketQua: { r: 0 }, ...extra,
});
const candle = (t, o = 100, h = 100.25, l = 99.75, c = 100) =>
  [t, o, h, l, c, 1, t + M - 1, 0, 1, 0, 0, 0].map(String);
const bars = (n = 15, first = 1) => Array.from({ length: n }, (_, i) => candle(T + (first + i) * M));
function atClose(price, n = 15) {
  const a = bars(n);
  a[n - 1] = candle(T + n * M, 100, Math.max(price, 100), Math.min(price, 100), price);
  return a;
}

function setup(t, doc = { tinHieu: [signal()] }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-horizon-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'journal.json'), cache = path.join(root, 'cache');
  const md = path.join(root, 'report.md');
  fs.mkdirSync(cache);
  const original = typeof doc === 'string' ? doc : JSON.stringify(doc);
  fs.writeFileSync(input, original);
  const before = fs.statSync(input, { bigint: true }).mtimeNs;
  const cachePath = r => path.join(cache, r.coin + 'USDT-' + r.tsVao + '.json');
  function put(r, nen, extra = {}) {
    const item = { symbol: r.coin + 'USDT', interval: '1m', startTime: r.tsVao, limit: 241,
      layLuc: T + 300 * M, nen, ...extra };
    fs.writeFileSync(cachePath(r), JSON.stringify(item));
    return cachePath(r);
  }
  async function run({ args = ['--input', input, '--cache', cache], base, offline = !base,
    output, now = T + 300 * M, error = false } = {}) {
    const argv = [CLI, ...args, '--api-base', base || 'http://127.0.0.1:1'];
    if (offline) argv.push('--offline');
    if (output) argv.push('--md', output);
    let p;
    try {
      p = await exec(process.execPath, argv, { cwd: root, timeout: 25000,
        env: { ...process.env, WAVE1_NOW_MS: String(now) } });
    } catch (e) { p = e; }
    assert.equal(p.stderr, '');
    assert.equal(fs.readFileSync(input, 'utf8'), original);
    assert.equal(fs.statSync(input, { bigint: true }).mtimeNs, before);
    const result = JSON.parse(p.stdout);
    if (error) {
      assert.ok(Number.isInteger(p.code) && p.code !== 0);
      assert.equal(result.ok, false);
      assert.deepEqual(Object.keys(result).sort(), ['code', 'error', 'ok']);
      assert.ok(result.error && result.code);
    } else {
      assert.equal(p.code ?? 0, 0, p.stdout.slice(0, 200));
      assert.equal(result.ok, true);
    }
    return result;
  }
  return { root, input, cache, md, cachePath, put, run };
}

async function stub(t, reply) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const data = reply(requests.length, req.url);
    if (data.drop) return req.socket.destroy();
    res.writeHead(data.status ?? 200, { 'Content-Type': 'application/json', ...data.headers });
    res.end(data.text ?? JSON.stringify(data.body ?? {}));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { base: 'http://127.0.0.1:' + server.address().port, requests };
}

test('bỏ nến bằng tsVao, chạm ngay nến entry, dùng giá lưu và MAE/MFE đủ cửa sổ', async t => {
  const r = signal('BTC', { trangThai: 'thang', ketQua: { r: 2 }, phien: '<A|B>\nC' });
  const f = setup(t, { tinHieu: [r], thongKe: { tong: 1, giay: { tong: 1 } }, meta: { banGhi: 2 } });
  const a = bars(241, 0);
  a[0] = candle(T, 100, 110, 80);
  a[1] = candle(T + M, 100.125, 102, 99.5);
  a[2] = candle(T + 2 * M, 100, 105.5, 97);
  a[15] = candle(T + 15 * M, 100, 100.5, 100, 100.5);
  f.put(r, a);
  const x = await f.run({ output: f.md }), h = x.horizon[15];
  assert.equal(x.nguon, 'public');
  assert.equal(x.phamVi, 'public_cat_120');
  assert.equal(x.dem.lechGiaVao, 1);
  assert.deepEqual(x.dem.lechGiaVaoChiTiet, [{ index: 0, id: 'BTC', giaVao: 100, open: 100.125 }]);
  assert.deepEqual([h.nMark, h.nFirstTouch, h.maeTB, h.mfeTB], [1, 1, 3, 5.5]);
  assert.deepEqual(h.mark, { grossTB: 0.5, netTB: 0.35965, trungViNet: 0.35965,
    wrGross: 100, wrNet: 100, pfGross: null, pfNet: null, maxDDNet: 0, bootstrapCI95Net: null });
  assert.deepEqual(h.firstTouch, { tp: 1, sl: 0, gapQuaSL: 0, moHoCungNen: 0, chuaCham: 0,
    grossTB: 2, netTB: 1.8586, wrNet: 100, pfNet: null, maxDDNet: 0, bootstrapCI95Net: null });
  assert.equal(x.horizon[240].firstTouch.tp, 1);
  assert.equal(x.horizon[240].mark.netTB, -0.14);
  assert.equal(x.sanity15.firstTouch.lech, 0);
  assert.equal(x.sanity15.hetHanMark.n, 0);
  const md = fs.readFileSync(f.md, 'utf8');
  assert.match(md, /&lt;A&#124;B> C/);
  assert.match(md, /FIRST-TOUCH/);
  assert.match(md, /naive iid descriptive CI/);
  assert.match(md, /Đối chiếu 15 phút/);
});

test('store chuỗi, giấy và trạng thái ngoài xong được tách trước validation', async t => {
  const rows = [signal('BAD!', { loai: 'giay' }), { trangThai: 'khong_ro' },
    { trangThai: 'dang_theo_doi' }, signal(), signal('ABC1', { tsVao: T + 1 })];
  const f = setup(t, { [KEY]: JSON.stringify(rows) });
  f.put(rows[3], bars());
  f.put(rows[4], bars());
  const x = await f.run();
  assert.deepEqual([x.nguon, x.phamVi, x.tongBanGhi], ['store', 'toan_store', 5]);
  assert.deepEqual([x.dem.giay, x.dem.xong, x.dem.khongHopLeDauVao], [1, 2, 0]);
  assert.deepEqual(x.dem.khongXong, { khong_ro: 1, dang_theo_doi: 1 });
  assert.equal(x.horizon[15].nMark, 2);
  assert.equal(x.horizon[15].firstTouch.chuaCham, 2);
});

test('đầu vào sai bị loại, index gốc và tối đa 10 lý do', async t => {
  const bad = [{ coin: '../X', id: null }, { side: 'LONG' }, { tsVao: 0 }, { tsVao: T + 0.5 },
    { giaVao: '100' }, { sl: 0 }, { tp: null }, { sl: 100 }, { tp: 100 },
    { side: 'short', sl: 101, tp: 100 }, { coin: 'btc' }, { side: 'short' }];
  const f = setup(t, { tinHieu: [{ loai: 'giay' }, ...bad.map(x => signal('X', x))] });
  const { dem } = await f.run();
  assert.equal(dem.khongHopLeDauVao, 12);
  assert.deepEqual(dem.khongHopLeDauVaoChiTiet[0], { index: 1, id: null, lyDo: 'coin' });
  assert.deepEqual(dem.khongHopLeDauVaoChiTiet.map(v => v.lyDo),
    ['coin', 'side', 'tsVao', 'tsVao', 'giaVao', 'sl', 'tp', 'risk', 'bracket', 'bracket']);
  assert.deepEqual(dem.thieuCache, {});
});

test('neo 120000 ms được nhận, vượt 120000 ms hoặc không có entry bị loại', async t => {
  const rows = ['A', 'B', 'C'].map(k => signal(k));
  const f = setup(t, { tinHieu: rows });
  f.put(rows[0], bars(15, 2));
  f.put(rows[1], bars(15, 3));
  f.put(rows[2], bars(1, 0));
  const x = await f.run();
  assert.deepEqual([x.dem.thieuNenEntry, x.dem.nenEntryLech, x.horizon[15].nMark], [1, 1, 1]);
});

test('lỗ tại phút 16 không ảnh hưởng phút 15, không cho FT thoát sớm qua lỗ', async t => {
  const f = setup(t), a = bars(241);
  a[0] = candle(T + M, 100, 102, 100);
  a.splice(15, 1);
  f.put(signal(), a);
  const x = await f.run();
  assert.equal(x.horizon[15].firstTouch.tp, 1);
  for (const h of [30, 60, 120, 240]) {
    const w = x.horizon[h];
    assert.deepEqual([w.thieuNen, w.nMark, w.nFirstTouch], [1, 0, 0]);
    assert.equal(w.mark.pfNet, null);
    assert.equal(w.mark.netTB, null);
  }
});

test('gap qua SL ưu tiên trước dual touch, open bằng SL là SL thường, mơ hồ chỉ loại FT', async t => {
  const rows = [signal('A'), signal('B'), signal('C'), signal('D', { ketQua: {} })];
  const f = setup(t, { tinHieu: rows });
  const gap = bars(), both = bars(), stop = bars();
  gap[1] = candle(T + 2 * M, 98, 103, 97);
  both[0] = candle(T + M, 98, 102, 98);
  stop[1] = candle(T + 2 * M, 99, 100, 99);
  f.put(rows[0], gap);
  f.put(rows[1], both);
  f.put(rows[2], stop);
  f.put(rows[3], bars());
  const x = await f.run(), h = x.horizon[15], s = x.sanity15.firstTouch;
  assert.deepEqual([h.nMark, h.nFirstTouch, h.firstTouch.gapQuaSL, h.firstTouch.moHoCungNen,
    h.firstTouch.sl, h.firstTouch.chuaCham], [4, 3, 1, 1, 1, 1]);
  assert.equal(h.firstTouch.grossTB, -1);
  assert.equal(h.firstTouch.netTB, -1.1393);
  assert.deepEqual([s.n, s.lech, s.khongKiemDuoc], [3, 3, 1]);
  assert.deepEqual(s.nguyenNhan, { gapQuaSL: 1, moHo: 1, khac: 1 });
  assert.deepEqual(s.chiTiet.map(v => [v.index, v.tinhLai]), [[0, -2], [1, null], [2, -1]]);
  assert.deepEqual(x.sanity15.hetHanMark, { n: 3, lech: 0, khongKiemDuoc: 1, chiTiet: [] });
});

test('short, gap ở phút 16, chưa chạm dùng đúng close từng horizon', async t => {
  const r = signal('S', { side: 'short', sl: 101, tp: 98, ketQua: { r: 0.5 } });
  const f = setup(t, { tinHieu: [r] }), a = bars(30);
  a[14] = candle(T + 15 * M, 100, 100.5, 99, 99.5);
  a[15] = candle(T + 16 * M, 102, 103, 97);
  a[29] = candle(T + 30 * M, 100, 100, 99, 99);
  f.put(r, a);
  const x = await f.run();
  const p = x.horizon[15], q = x.horizon[30];
  assert.deepEqual([p.firstTouch.chuaCham, p.firstTouch.netTB, p.maeTB, p.mfeTB], [1, 0.36035, 0.5, 1]);
  assert.deepEqual([q.firstTouch.gapQuaSL, q.firstTouch.netTB, q.mark.netTB], [1, -2.1414, 0.8607]);
  assert.equal(x.sanity15.hetHanMark.lech, 0);
});

test('short chạm TP trước khi chạm SL, không trộn giá thoát với MARK', async t => {
  const r = signal('S', { side: 'short', sl: 101, tp: 98, trangThai: 'thang', ketQua: { r: 2 } });
  const f = setup(t, { tinHieu: [r] }), a = bars();
  a[0] = candle(T + M, 100, 100.5, 97);
  a[1] = candle(T + 2 * M, 100, 102, 100);
  f.put(r, a);
  const x = await f.run(), h = x.horizon[15];
  assert.equal(x.sanity15.firstTouch.lech, 0);
  assert.deepEqual([h.firstTouch.tp, h.firstTouch.netTB, h.mark.netTB, h.mfeTB, h.maeTB],
    [1, 1.8614, -0.14, 3, 2]);
});

test('sanity round 2dp rồi strict 0,011, thống kê giữ số gốc và giới hạn chi tiết', async t => {
  const rows = [0.131, 0.132, ...Array(11).fill(9)].map((r, i) => signal('B', { id: i, ketQua: { r } }));
  const f = setup(t, { tinHieu: rows });
  f.put(rows[0], atClose(100.1249));
  const x = await f.run();
  assert.equal(x.horizon[15].mark.grossTB, 0.1249);
  assert.equal(x.horizon[15].firstTouch.netTB, -0.015187);
  for (const v of Object.values(x.sanity15)) {
    assert.equal(v.lech, 12);
    assert.equal(v.chiTiet.length, 10);
    assert.deepEqual(v.chiTiet.map(o => o.index), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  }
});

test('nhóm điểm, phien falsy, WR gross R=0, giá trị dương rất nhỏ vẫn thắng', async t => {
  const rows = [69, 70, 84, 85, 100, -1, 101, null, undefined].map((diem, i) =>
    signal('Q' + i, { diem, phien: i ? '' : false }));
  const f = setup(t, { tinHieu: rows });
  for (const r of rows) f.put(r, bars());
  const x = await f.run(), h = x.horizon[15];
  assert.equal(x.phamVi, 'public_tinHieu');
  assert.deepEqual([h.diemThieu, h.diemNgoaiKhoang, h.mark.wrGross, h.mark.pfGross], [2, 2, 0, null]);
  assert.deepEqual(h.bucket.nhomDiem['<70'], { n: 1, grossTB: 0, netTB: -0.14, wrNet: 0 });
  assert.equal(h.bucket.nhomDiem['70–84'].n, 2);
  assert.equal(h.bucket.nhomDiem['85–100'].n, 2);
  assert.equal(h.bucket.phien['—'].n, 9);
  assert.equal(h.bucket.side.long.n, 9);
  f.put(rows[0], atClose(100.0000001));
  assert.equal((await f.run()).horizon[15].mark.wrGross, 11);
});

test('net đúng 0 không thắng ở cả hai chuỗi', async t => {
  const r = signal('ZERO', { giaVao: 9993, sl: 9992, tp: 10020 });
  const f = setup(t, { tinHieu: [r] });
  f.put(r, bars().map((_, i) => candle(T + (i + 1) * M, 9993, 10007, 9993, 10007)));
  const h = (await f.run()).horizon[15];
  assert.deepEqual([h.mark.wrGross, h.mark.wrNet, h.firstTouch.wrNet, h.firstTouch.pfNet], [100, 0, 0, null]);
});

test('maxDD bắt đầu 0, xếp tsVao, id, index gốc. PF và trung vị chẵn', async t => {
  const rows = ['b', 'a', 'z', 'a'].map((id, i) => signal('C' + i, { id, tsVao: i === 2 ? T - 1 : T }));
  const f = setup(t, { tinHieu: rows });
  rows.forEach((r, i) => f.put(r, atClose([101, 99, 99, 101][i])));
  const h = (await f.run()).horizon[15];
  assert.deepEqual([h.mark.maxDDNet, h.firstTouch.maxDDNet, h.mark.pfGross, h.mark.pfNet, h.mark.trungViNet],
    [2.2786, 2.2786, 1, 0.754235, -0.14]);
});

test('CI literal 49/1949 theo thứ tự input, seed mới từng chuỗi và horizon', async t => {
  const offsets = [-19, 23, 48, -27, 93, -51, 7, 138, -90, 11, 81];
  const rows = offsets.map((v, i) => signal('X' + i, { tsVao: T - i }));
  const f = setup(t, { tinHieu: rows });
  rows.forEach((r, i) => {
    const a = bars(240);
    if (i === 7) a[0] = candle(T + M, 100, 102, 100);
    for (const h of [15, 30, 60, 120, 240]) a[h - 1] = atClose(100 + offsets[i] / 100, h)[h - 1];
    f.put(r, a);
  });
  const x = await f.run();
  // Tổng gross theo 0,01R ở vị trí 49/1949: MARK -187/639, FT -181/804.
  // Trung bình net = 0,9993 * tổng / 1100 - 0,14.
  for (const h of Object.values(x.horizon)) {
    assert.deepEqual(h.mark.bootstrapCI95Net, [-0.3099, 0.4405]);
    assert.deepEqual(h.firstTouch.bootstrapCI95Net, [-0.3044, 0.5904]);
  }
  assert.match(x.bootstrap.nhan, /naive iid descriptive CI — không phải kiểm định ý nghĩa/);
});

test('offline thiếu cache đếm theo coin, không gọi API', async t => {
  const f = setup(t, { tinHieu: [signal('X'), signal('X'), signal('Y')] });
  const api = await stub(t, () => ({ status: 400 }));
  const x = await f.run({ base: api.base, offline: true });
  assert.deepEqual(x.dem.thieuCache, { X: 2, Y: 1 });
  assert.equal(api.requests.length, 0);
  assert.deepEqual(fs.readdirSync(f.cache), []);
});

test('cache hỏng không fetch lại, không ghi đè hoặc xóa', async t => {
  const bad = [
    { symbol: 'OTHERUSDT' }, { interval: '5m' }, { startTime: T + 1 }, { limit: 999 },
    { nen: [] }, { nen: [[T, 1, 1, 1, 1]] }, { nen: [candle(T + 1)] },
    { nen: [candle(T), candle(T)] }, { nen: [candle(T + M), candle(T)] },
    { nen: [candle(T, 0)] }, { nen: [candle(T, 100, 99, 98)] },
    { nen: [candle(T, 100, 101, 100.5)] }, { nen: [candle(T, 100, 102, 99, 103)] },
    { nen: [candle(T, 100, 101, 99, 98)] }, { nen: [candle(T, 100, Infinity)] },
    { nen: [candle(T, 100, 95, 105)] }, null,
  ];
  const rows = bad.map((_, i) => signal('C' + i));
  const f = setup(t, { tinHieu: rows });
  const snapshot = rows.map((r, i) => {
    const file = f.put(r, bars(), bad[i]);
    if (!bad[i]) fs.writeFileSync(file, '{');
    return fs.readFileSync(file, 'utf8');
  });
  const api = await stub(t, () => ({ body: bars() }));
  const x = await f.run({ base: api.base });
  assert.equal(x.dem.cacheHong, 17);
  assert.equal(x.horizon[15].nMark, 0);
  assert.equal(api.requests.length, 0);
  assert.deepEqual(rows.map(r => fs.readFileSync(f.cachePath(r), 'utf8')), snapshot);
});

test('GET đúng Binance, cache 241 nến đóng, chạy lại offline từ cache', async t => {
  const f = setup(t);
  const api = await stub(t, () => ({ body: bars(241, 0).map(r => r.map(Number)) }));
  const x = await f.run({ base: api.base, now: T + 241 * M });
  assert.deepEqual(api.requests, [{ method: 'GET',
    url: '/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime=1740000000000&limit=241' }]);
  assert.equal(x.dem.ghiCache, 1);
  const file = f.cachePath(signal());
  assert.deepEqual(fs.readdirSync(f.cache), ['BTCUSDT-1740000000000.json']);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(data, { symbol: 'BTCUSDT', interval: '1m', startTime: T, limit: 241,
    layLuc: T + 241 * M, nen: bars(241, 0) });
  const y = await f.run();
  assert.equal(y.dem.docCache, 1);
  assert.equal(y.horizon[240].nMark, 1);
  assert.deepEqual(x.horizon, y.horizon);
});

test('nến cuối chưa đóng không dùng và không cache, cả khi đã qua 240 phút', async t => {
  const f = setup(t);
  const api = await stub(t, () => ({ body: bars(241, 0) }));
  const x = await f.run({ base: api.base, now: T + 241 * M - 1 });
  assert.equal(x.dem.chuaDuTuoi, 1);
  assert.equal(x.horizon[120].nMark, 1);
  assert.equal(x.horizon[240].thieuNen, 1);
  assert.deepEqual(fs.readdirSync(f.cache), []);
  f.put(signal(), bars(241, 0));
  const y = await f.run({ now: T + 16 * M - 1 });
  assert.deepEqual([y.horizon[15].nMark, y.horizon[15].thieuNen], [0, 1]);
});

test('response ngắn đã đóng, chặn cache trước 240m rồi cho phép tại biên', async t => {
  const f = setup(t);
  const api = await stub(t, () => ({ body: bars() }));
  const x = await f.run({ base: api.base, now: T + 240 * M - 1 });
  assert.deepEqual([x.dem.chuaDuTuoi, x.horizon[15].nMark], [1, 1]);
  assert.deepEqual(fs.readdirSync(f.cache), []);
  const y = await f.run({ base: api.base, now: T + 240 * M });
  assert.deepEqual([y.dem.ghiCache, y.dem.chuaDuTuoi], [1, 0]);
  assert.equal(api.requests.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(f.cachePath(signal()), 'utf8')).nen.length, 15);
});

test('400, 403, rỗng, JSON hỏng, body và OHLC sai không retry, coin kế tiếp vẫn chạy', async t => {
  const rows = ['BAD', 'DENY', 'EMPTY', 'JSON', 'OBJECT', 'OHLC', 'GOOD'].map(k => signal(k));
  const f = setup(t, { tinHieu: rows });
  const replies = [{ status: 400 }, { status: 403 }, { body: [] }, { text: '{' },
    { body: { data: [] } }, { body: [candle(T, 100, 99, 101)] }, { body: bars() }];
  const api = await stub(t, n => replies[n - 1] || { status: 400 });
  const x = await f.run({ base: api.base });
  assert.equal(api.requests.length, 7);
  assert.deepEqual(x.dem.khongCoNen, { BAD: 1, EMPTY: 1 });
  assert.deepEqual(x.dem.loiApi, { DENY: 1, JSON: 1, OBJECT: 1, OHLC: 1 });
  assert.deepEqual(fs.readdirSync(f.cache), ['GOODUSDT-1740000000000.json']);
  assert.equal(x.horizon[15].nMark, 1);
});

test('429 và 500 retry rồi thành công ở lần thứ ba', async t => {
  const f = setup(t);
  const api = await stub(t, n => n === 1 ? { status: 429, headers: { 'Retry-After': '1' } }
    : n === 2 ? { status: 500 } : { body: bars() });
  const x = await f.run({ base: api.base });
  assert.equal(api.requests.length, 3);
  assert.equal(x.dem.ghiCache, 1);
  assert.deepEqual(x.dem.loiApi, {});
  assert.equal(x.horizon[15].nFirstTouch, 1);
});

test('mất kết nối, 500, 429 hết retry chuyển loiApi, không ghi cache', async t => {
  const f = setup(t);
  const api = await stub(t, n => n === 1 ? { drop: true } : { status: n === 2 ? 500 : 429 });
  const x = await f.run({ base: api.base });
  assert.equal(api.requests.length, 3);
  assert.deepEqual(x.dem.loiApi, { BTC: 1 });
  assert.deepEqual(fs.readdirSync(f.cache), []);
});

test('no-clobber khi tiến trình khác tạo đích trong lúc GET, chỉ dọn tạm của mình', async t => {
  const f = setup(t);
  const other = path.join(f.cache, 'other.tmp');
  fs.writeFileSync(other, 'keep');
  let original;
  const api = await stub(t, () => {
    const file = f.put(signal(), atClose(101));
    original = fs.readFileSync(file, 'utf8');
    return { body: atClose(99) };
  });
  const x = await f.run({ base: api.base, output: f.md });
  assert.equal(x.dem.ghiCache, 0);
  assert.equal(x.horizon[15].mark.grossTB, 1);
  assert.match(fs.readFileSync(f.md, 'utf8'), /FIRST-TOUCH/);
  assert.equal(fs.readFileSync(f.cachePath(signal()), 'utf8'), original);
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep');
  assert.deepEqual(fs.readdirSync(f.cache).sort(), ['BTCUSDT-1740000000000.json', 'other.tmp']);
});

test('--md không được trùng inode input, cache hợp lệ hoặc cache hỏng', async t => {
  const f = setup(t);
  const file = f.put(signal(), bars());
  const alias = path.join(f.root, 'alias.md');
  fs.linkSync(file, alias);
  fs.linkSync(f.input, f.md);
  const before = fs.readFileSync(file, 'utf8');
  for (const output of [f.input, f.md, file, alias]) {
    const x = await f.run({ output, error: true });
    assert.equal(x.code, 'SAME_FILE');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  fs.writeFileSync(file, '{bad');
  assert.equal((await f.run({ output: alias, error: true })).code, 'SAME_FILE');
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad');
});

test('--md trùng đích cache chuẩn bị ghi không tạo file, alias cache mới không truncate', async t => {
  const f = setup(t);
  const api = await stub(t, () => ({ body: bars() }));
  const file = f.cachePath(signal());
  const early = await f.run({ base: api.base, output: file, error: true });
  assert.equal(early.code, 'SAME_FILE');
  assert.equal(fs.existsSync(file), false);
  assert.equal(api.requests.length, 0);
  fs.symlinkSync(file, f.md);
  const late = await f.run({ base: api.base, output: f.md, error: true });
  assert.equal(late.code, 'SAME_FILE');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).nen, bars());
});

test('cờ bắt buộc, cờ lạ, cờ lặp và thiếu giá trị đều lỗi trước khi ghi', async t => {
  const f = setup(t);
  const flags = ['--input', f.input, '--cache', f.cache];
  for (const args of [[], ['--input', f.input], ['--cache', f.cache], [...flags, '--xyz'],
    [...flags, '--cache', f.cache], [...flags, '--offline'], [...flags, '--input'],
    ['--input', '--cache', f.cache], [...flags, '--md'], [...flags, '--api-base']]) {
    assert.equal((await f.run({ args, output: f.md, error: true })).code, 'ARGS');
    assert.equal(fs.existsSync(f.md), false);
  }
  assert.deepEqual(fs.readdirSync(f.cache), []);
});

for (const [name, doc] of [['public JSON hỏng', '{'], ['tệp trống', ' '], ['store JSON hỏng', { [KEY]: '[' }],
  ['store thiếu khóa', {}], ['store mảng rỗng', { [KEY]: '[]' }], ['public sai kiểu', { tinHieu: {} }]]) {
  test(name + ' → exit khác 0, giữ nguyên input và Markdown cũ', async t => {
    const f = setup(t, doc);
    fs.writeFileSync(f.md, 'keep');
    await f.run({ output: f.md, error: true });
    assert.equal(fs.readFileSync(f.md, 'utf8'), 'keep');
    assert.deepEqual(fs.readdirSync(f.cache), []);
  });
}
