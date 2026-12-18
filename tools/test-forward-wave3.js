'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { clusterCI, decide, evaluate, replay, windowOf } = require('./forward-wave3.js');

const M = 60000, D = 86400000, T = Date.UTC(2026, 11, 18);
const MID = T + 140 * D, END = T + 280 * D;
const sha = data => createHash('sha256').update(data).digest('hex');
const signal = (tsVao = T, extra) => ({
  tsVao, coin: 'BTC', side: 'short', loai: 'that', diem: 85, giaVaoKeHoach: 100, sl: 101, tp: 98, ...extra,
});
const near = (a, b) => assert.ok(Number.isFinite(a) && Math.abs(a - b) < 1e-12, a + ' vs ' + b);

// Chỉ tiến trình con trong fixture thay đồng hồ và nguồn. CLI thật không có cờ mở khóa.
function fixtureMain() {
  Date.now = () => Number(process.env.TEST_TIME);
  const kind = process.env.TEST_KIND;
  globalThis.fetch = async (url, options) => {
    const u = new URL(url), t = Number(u.searchParams.get('startTime'));
    if (kind === 'offline' || u.origin + u.pathname !== 'https://data-api.binance.vision/api/v3/klines' ||
        !/^\?symbol=[A-Z0-9]+USDT&interval=1m&startTime=\d+&limit=241$/.test(u.search) ||
        options.redirect !== 'error' || !options.signal) process.exit(98);
    if (kind === 'error') throw new Error('SENSITIVE_REMOTE_BODY');
    if (kind === 'unknown') return { ok: false, status: 400, json: async () => ({ code: -1121 }) };
    if (kind === 'rate') return { ok: false, status: 429 };
    const start = Math.floor(t / 60000) * 60000;
    const raw = Array.from({ length: 241 }, (_, i) =>
      [start + i * 60000, '100', '100', '98.5', '99', '1', 0, '0', 1, '0', '0', '0']);
    raw[0][2] = '150'; // nến cùng phút bị bỏ
    if (kind === 'brackets' || kind === 'entryChanged') {
      raw[0][1] = '102'; // nếu chọn nhầm nến tại tsVao thì tất cả đều invalid
      const opens = { BELOWUSDT: 97, ATTPUSDT: 98, FLATUSDT: 99, ATSLUSDT: 101, ABOVEUSDT: 102 };
      const open = kind === 'entryChanged' ? 98 : opens[u.searchParams.get('symbol')] ?? 100;
      raw[1].splice(1, 3, String(open), String(Math.max(100, open)), String(Math.min(98.5, open)));
    }
    if (kind === 'hole') raw.splice(137, 1);
    if (kind === 'bad') raw[9][4] = null;
    if (kind === 'changed') raw[42][3] = '98.4'; // cùng MARK và FT nhưng nến đã đổi
    if (kind === 'dual') { raw[1][2] = '101'; raw[1][3] = '98'; }
    return { ok: true, json: async () => raw };
  };
  require('node:module').runMain();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wave3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'run');
  const tool = path.join(root, 'forward-wave3.js');
  const tests = path.join(root, 'test-forward-wave3.js');
  fs.copyFileSync(path.join(__dirname, 'forward-wave3.js'), tool);
  fs.copyFileSync(__filename, tests);
  function run(cmd, time = T, input, kind = 'offline', error, more = []) {
    const child = spawnSync(process.execPath,
      ['-e', '(' + fixtureMain.toString() + ')()', tool, cmd, '--dir', dir, ...more], {
        cwd: root, encoding: 'utf8', timeout: 15000,
        env: { ...process.env, TEST_TIME: String(time), TEST_KIND: kind, WAVE3_NOW_MS: String(END + D) },
        input: typeof input === 'string' ? input : JSON.stringify(input),
      });
    assert.ifError(child.error);
    assert.equal(child.stderr, '');
    assert.equal(child.status, error ? 1 : 0, child.stdout);
    const x = JSON.parse(child.stdout);
    assert.equal(child.stdout, JSON.stringify(x) + '\n');
    if (error) assert.deepEqual(x, { ok: false, code: error, error: 'Wave 3: ' + error });
    else {
      assert.equal(x.ok, true);
      if (cmd !== 'report') {
        assert.deepEqual(Object.keys(x).sort(), [
          'ok', 'integrity', 'manifestHash', 'headHash', 'events', 't0', 't1', 'phase', 'accepted',
          'daysUTC', 'rejected', 'scored', 'excluded', 'pending', 'retryEvents',
        ].sort());
        assert.match(x.headHash, /^[a-f0-9]{64}$/);
        assert.match(x.manifestHash, /^[a-f0-9]{64}$/);
        assert.match(x.phase, /^(OPEN|CLOSED|SEALED)$/);
        for (const [k, v] of Object.entries(x)) {
          if (!['ok', 'integrity', 'headHash', 'manifestHash', 'phase'].includes(k)) assert.ok(Number.isSafeInteger(v));
        }
      }
    }
    return x;
  }
  const file = name => path.join(dir, name);
  const read = name => fs.readFileSync(file(name), 'utf8');
  const lines = () => read('ledger.jsonl').trimEnd().split('\n').map(line => JSON.parse(line));
  const events = () => lines().map(x => x.event);
  return { run, root, dir, tool, tests, file, read, lines, events, init: run('init') };
}

test('init khóa bản đặc tả, hash byte, lịch và thư mục riêng', t => {
  const f = fixture(t);
  const raw = f.read('manifest.json'), m = JSON.parse(raw);
  assert.equal(f.init.manifestHash, sha(raw));
  assert.equal(m.specSha256, sha(JSON.stringify(m.spec)));
  assert.equal(m.toolSha256, sha(fs.readFileSync(f.tool)));
  assert.equal(m.testSha256, sha(fs.readFileSync(f.tests)));
  assert.deepEqual([m.t0, m.mid, m.t1], [T, MID, END]);
  const s = m.spec;
  assert.deepEqual([s.weeks, s.halfWeeks, s.minN, s.minDays, s.side, s.minScore, s.horizonMinutes,
    s.costBpsPerSide, s.stress, s.pfMin, s.dropTop, s.seed, s.rounds, s.cooldownHours],
  [40, 20, 100, 50, 'short', 85, 240, 7, 1.5, 1.2, 3, 20261217, 10000, 6]);
  assert.equal(s.gates.length, 6);
  assert.match(s.entryReplay, /bars\[0\]\.open = bars\[0\]\[1\].*openTime > tsVao/);
  assert.match(s.invalidEntry, /tp < entryReplay < sl.*EXCLUDE khong_hop_le/);
  assert.equal(f.lines()[0].prev, sha(raw));
  f.run('init', T + 1, undefined, 'offline', 'DIR_NOT_EMPTY');
  f.run('report', T, undefined, 'offline', 'ARGS', ['--now', String(END)]);
  f.run('ingest', T, '{SENSITIVE', 'offline', 'INVALID_JSON');
  f.run('ingest', T, [], 'offline', 'EMPTY_BATCH');
  assert.deepEqual(f.run('status'), f.init);
  fs.mkdirSync(f.file('.wave3.lock'));
  f.run('score', T, undefined, 'offline', 'BUSY');
});

test('ingest ghi lý do từng bản ghi, chống trùng 6 giờ trước khi lọc điểm', t => {
  const f = fixture(t);
  const initial = f.read('ledger.jsonl');
  const rows = [null, { loai: 'giay' }, { side: 'long' }, { verdict: 'PREPARE' },
    { coin: 'bad/coin' }, { tsVao: T - 1 }, { tsVao: T + 1 }, { giaVaoKeHoach: 101 }, { tp: 100 },
    { diem: '85' }, { diem: 101 }, { diem: 84.999 }, {}, { side: 'SHORT', coin: 'ETH' }];
  const x = f.run('ingest', T, rows.map(r => r && signal(T, r)));
  assert.deepEqual([x.accepted, x.rejected], [1, 13]);
  assert.ok(f.read('ledger.jsonl').startsWith(initial));
  assert.deepEqual(f.events().slice(1, -1).map(e => e.reason), [
    'BAD_RECORD', 'NOT_REAL', 'NOT_SHORT', 'NOT_SHORT', 'BAD_COIN', 'OUTSIDE_WINDOW', 'OUTSIDE_WINDOW',
    'BAD_BRACKET', 'BAD_BRACKET', 'BAD_SCORE', 'BAD_SCORE', 'BELOW_85', 'DUPLICATE_6H',
  ]);
  const later = T + 360 * M;
  f.run('ingest', later - 1, signal(later - 1, { coin: 'ETH', id: 'new' }));
  assert.equal(f.events().at(-1).reason, 'DUPLICATE_6H');
  assert.equal(f.run('ingest', later, signal(later, { coin: 'ETH' })).accepted, 2);
  f.run('ingest', later + 2 * M, signal(later));
  assert.equal(f.events().at(-1).reason, 'LATE');
  f.run('ingest', END, signal(END - 1));
  assert.equal(f.events().at(-1).reason, 'OUTSIDE_WINDOW');
});

test('sổ giữ hơn 300 tín hiệu, không phụ thuộc journal', t => {
  const f = fixture(t);
  const rows = Array.from({ length: 301 }, (_, i) => signal(T, { coin: 'C' + i }));
  f.run('ingest', T, rows);
  const x = f.run('status');
  assert.deepEqual([x.events, x.accepted, x.daysUTC, x.pending], [302, 301, 1, 301]);
  assert.equal(f.events()[1].signal.coin, 'C0');
});

test('blind từ ingest đến score, status, lỗi và report trước T1', t => {
  const f = fixture(t);
  f.run('ingest', T, signal(T, { ketQua: { netR: 42 }, comment: 'SENSITIVE', giaVao: 999, entryReplay: 999 }));
  assert.equal(f.run('score', T + 241 * M - 1).pending, 1);
  const scored = f.run('score', T + 241 * M, undefined, 'dual');
  assert.deepEqual([scored.scored, scored.pending], [1, 0]);
  assert.deepEqual(f.run('status', END - 1), scored);
  assert.deepEqual(f.run('score', END - 1), scored);
  const ledger = f.read('ledger.jsonl');
  f.run('report', END - 1, undefined, 'offline', 'BLIND');
  assert.equal(f.read('ledger.jsonl'), ledger);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['head.json', 'ledger.jsonl', 'manifest.json']);
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['forward-wave3.js', 'run', 'test-forward-wave3.js']);
  assert.doesNotMatch(ledger + f.read('head.json'), /ketQua|netR|stress|netTB|winRate|pfNet|ci95|moHo|touch|SENSITIVE|"giaVao"|entryReplay/i);
  assert.equal(f.events()[1].signal.giaVaoKeHoach, 100);
  assert.deepEqual(Object.keys(f.events().at(-1)).sort(), ['at', 'commitment', 'ref', 'type']);
  assert.match(f.events().at(-1).commitment, /^[a-f0-9]{64}$/);
  const r = f.run('report', END, undefined, 'dual');
  assert.equal(r.verdict, 'KHONG_DU_MAU');
  assert.deepEqual([r.n, r.nFirstTouch, r.ftNetTB, r.gates.firstTouch], [1, 0, null, false]);
  assert.deepEqual(r.ftExclusions, [{ ref: 1, reason: 'moHoCungNen' }]);
  assert.deepEqual(f.events().at(-1).report, r);
  assert.equal(f.run('status', END).phase, 'SEALED');
});

test('tín hiệu cuối kỳ chờ đủ 240 phút, xác thực lại nến, chỉ chốt một lần', t => {
  const f = fixture(t), now = END + 240 * M;
  f.run('ingest', END - 1, signal(END - 1));
  f.run('report', END, undefined, 'offline', 'PENDING_SCORE');
  assert.equal(f.run('score', now - 1).pending, 1);
  const scored = f.run('score', now, undefined, 'normal');
  f.run('report', now, undefined, 'changed', 'SOURCE_CHANGED');
  f.run('report', now, undefined, 'error', 'SOURCE_UNAVAILABLE');
  assert.deepEqual(f.run('status', now), scored);
  const r = f.run('report', now, undefined, 'normal');
  assert.equal(r.inputHeadHash, scored.headHash);
  assert.deepEqual([r.firstHalf.n, r.secondHalf.n, r.n, r.daysUTC], [0, 1, 1, 1]);
  near(r.netTB, 0.8607);
  near(r.stressNetTB, 0.79105);
  near(r.ftNetTB, 0.8607);
  const sealed = f.read('ledger.jsonl');
  assert.deepEqual(f.run('report', now + D), r);
  for (const cmd of ['score', 'ingest']) f.run(cmd, now + D, signal(), 'offline', 'SEALED');
  assert.equal(f.read('ledger.jsonl'), sealed);
});

test('sự cố nguồn giữ pending, dữ liệu thiếu có lý do và chỉ loại sau hạn', t => {
  const f = fixture(t);
  f.run('ingest', T, [signal(), signal(T, { coin: 'ETH' })]);
  for (const kind of ['error', 'rate', 'bad', 'hole', 'unknown']) {
    const x = f.run('score', T + D, undefined, kind);
    assert.deepEqual([x.excluded, x.pending], [0, 2]);
  }
  assert.deepEqual(f.events().slice(3).map(e => e.reason), ['API_ERROR', 'API_ERROR', 'BAD_DATA', 'BAD_DATA',
    'INCOMPLETE_240', 'INCOMPLETE_240', 'UNKNOWN_SYMBOL', 'UNKNOWN_SYMBOL']);
  assert.equal(f.run('score', END, undefined, 'error').pending, 2);
  f.run('report', END, undefined, 'offline', 'PENDING_SCORE');
  assert.equal(f.run('score', END, undefined, 'hole').excluded, 2);
  assert.deepEqual(f.events().slice(-2).map(e => [e.type, e.ref, e.reason]),
    [['EXCLUDE', 1, 'INCOMPLETE_240'], ['EXCLUDE', 2, 'INCOMPLETE_240']]);
  const r = f.run('report', END);
  assert.deepEqual([r.verdict, r.n, r.daysUTC, r.netTB, r.ci95Net], ['KHONG_DU_MAU', 0, 0, null, null]);
});

test('xích hash phát hiện sửa, xóa giữa/đuôi, chèn, tráo và nối thêm đúng hash nhưng sai head', t => {
  const f = fixture(t);
  const ok = f.run('ingest', T, [signal(), signal(T, { coin: 'ETH' }), signal()]);
  const original = f.read('ledger.jsonl');
  const [a, b, c, d] = original.trimEnd().split('\n');
  let prev = ok.manifestHash;
  for (const [i, line] of f.lines().entries()) {
    assert.equal(line.seq, i);
    assert.equal(line.prev, prev);
    prev = sha(JSON.stringify({ seq: i, prev, event: line.event }));
    assert.equal(line.hash, prev);
  }
  assert.equal(prev, ok.headHash);
  const link = { seq: 4, prev, event: JSON.parse(d).event };
  const forged = JSON.stringify({ ...link, hash: sha(JSON.stringify(link)) });
  for (const bad of [original.replace('"diem":85', '"diem":86'), '', original.slice(0, -1),
    [a, c, d, ''].join('\n'), [a, b, c, ''].join('\n'), [a, b, c, c, d, ''].join('\n'),
    [a, c, b, d, ''].join('\n'), original + forged + '\n', ' ' + original]) {
    fs.writeFileSync(f.file('ledger.jsonl'), bad);
    f.run('status', T, undefined, 'offline', 'INTEGRITY');
    assert.equal(f.read('ledger.jsonl'), bad);
  }
  fs.writeFileSync(f.file('ledger.jsonl'), original);
  assert.deepEqual(f.run('status'), ok);
  fs.writeFileSync(f.file('head.json'), '{}');
  f.run('ingest', T, signal(), 'offline', 'INTEGRITY');
  assert.equal(f.read('ledger.jsonl'), original);
});

test('thay manifest, tool, test hoặc quay ngược thời gian đều bị chặn', t => {
  const f = fixture(t);
  for (const file of [f.tests, f.tool, f.file('manifest.json')]) {
    const old = fs.readFileSync(file, 'utf8');
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, file.endsWith('.js') ? old + '\n// changed\n' : old.replace('"weeks": 40', '"weeks": 39'));
    f.run('status', T, undefined, 'offline', 'MANIFEST_CHANGED');
    fs.writeFileSync(file, old);
    assert.deepEqual(f.run('status'), f.init);
  }
  f.run('ingest', T + M, signal());
  f.run('score', T, undefined, 'offline', 'CLOCK_ROLLBACK');
});

test('240 phút liên tục đã đóng, đầu vào phải đúng mốc và OHLC', () => {
  const raw = Array.from({ length: 241 }, (_, i) => [T + i * M, 100, 101, 99, 100, 1]);
  const w = (a, now = END) => windowOf(a, signal(), now);
  assert.deepEqual(w(raw, T + 241 * M).bars, raw.slice(1).map(r => r.slice(0, 5)));
  assert.equal(w(raw, T + 241 * M - 1).missing, 'INCOMPLETE_240');
  assert.equal(w(raw.filter((_, i) => i !== 173)).missing, 'INCOMPLETE_240');
  assert.equal(w(raw.slice(0, 1)).missing, 'NO_ENTRY');
  assert.equal(w(raw.slice(3)).missing, 'ENTRY_GAP');
  assert.equal(w(raw.map(([time, ...v]) => [time + M, ...v]).slice(1)).bars.length, 240);
  for (const row of [[T + M, 100, 99, 95, 98, 1], [T + M, 100, 101, 99, 97, 1],
    [T + M, 100, 101, null, 99, 1], [T + 1, 100, 101, 99, 100, 1], raw[0]]) {
    assert.equal(w([raw[0], row]).retry, 'BAD_DATA');
  }
});

test('MARK dùng open, FT gồm nến đầu, giữ lần chạm đầu và ưu tiên gap SL', () => {
  const bar = [T + M, 100, 100, 98.5, 99];
  const plan = signal(T, { giaVaoKeHoach: 100.5 });
  const outcome = (...prefix) => replay(plan, prefix.concat(Array(240 - prefix.length).fill(bar)));
  const none = outcome();
  assert.equal(none.touch, 'chuaCham');
  near(none.net, 0.8607);
  near(none.stress, 0.79105);
  near(none.ft, 0.8607);
  const tp = [T + M, 100, 100, 98, 99], sl = [T + M, 100, 102, 99, 100];
  const take = outcome(tp, sl);
  assert.equal(take.touch, 'tp');
  near(take.ft, 1.8614);
  near(take.net, 0.8607);
  const stop = outcome(sl, tp);
  assert.equal(stop.touch, 'sl');
  near(stop.ft, -1.1407);
  const gap = outcome(bar, [T + 2 * M, 102, 103, 97, 98]);
  assert.equal(gap.touch, 'gapQuaSL');
  near(gap.ft, -2.1414);
  const dual = outcome(bar, [T + 2 * M, 101, 103, 97, 98]);
  assert.deepEqual([dual.touch, dual.ft, dual.net], ['moHoCungNen', null, none.net]);
});

test('một đường giá cố định cho cùng kết quả dù kế hoạch sát TP hay sát SL', () => {
  const bars = Array.from({ length: 240 }, (_, i) => [T + (i + 1) * M, 99.5, 100, i ? 98.5 : 98, 99]);
  const results = [98.001, 100.5, 100.999].map(p =>
    replay(Object.freeze(signal(T, { giaVaoKeHoach: p, giaVao: p, entryReplay: p })), bars));
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[1], results[2]);
  // Open 99,5, risk 1,5, close 99, TP 98. Phí lần lượt 0,13895 và 0,13825 đơn vị giá.
  near(results[0].net, 0.2407);
  near(results[0].stress, 0.19438333333333333);
  near(results[0].ft, 0.9078333333333334);
  assert.equal(results[0].touch, 'tp');
});

test('open ngoài hoặc bằng biên bị loại trước xét TP, SL và trước phép chia risk', () => {
  for (const open of [97, 98, 101, 102]) {
    const bar = [T + M, open, Math.max(100, open), Math.min(99, open), 99];
    const result = replay(signal(T, { giaVaoKeHoach: 100.5 }), Array(240).fill(bar));
    assert.deepEqual(result, { exclude: 'khong_hop_le' });
  }
});

test('score ghi EXCLUDE vĩnh viễn, report chỉ dùng hai mẫu hợp lệ cho MARK, FT, PF, CI và gate', t => {
  const f = fixture(t);
  const legacy = signal(T, { giaVao: 100.5 });
  delete legacy.giaVaoKeHoach;
  f.run('ingest', T, legacy);
  assert.equal(f.events()[1].signal.giaVaoKeHoach, 100.5);
  assert.ok(!Object.hasOwn(f.events()[1].signal, 'giaVao'));
  f.run('ingest', T + D, ['BELOW', 'ATTP', 'ATSL', 'ABOVE'].map(coin => signal(T + D, { coin })));
  f.run('ingest', MID, signal(MID, { coin: 'FLAT', giaVaoKeHoach: 98.001 }));
  const s = f.run('score', MID + 241 * M, undefined, 'brackets');
  assert.deepEqual([s.accepted, s.scored, s.excluded, s.pending], [6, 2, 4, 0]);
  const exclusions = f.events().filter(e => e.type === 'EXCLUDE');
  assert.deepEqual(exclusions, [2, 3, 4, 5].map(ref =>
    ({ at: MID + 241 * M, ref, type: 'EXCLUDE', reason: 'khong_hop_le' })));
  assert.deepEqual(f.run('score', END - 1), s);
  f.run('report', END - 1, undefined, 'offline', 'BLIND');
  f.run('report', END, undefined, 'entryChanged', 'SOURCE_CHANGED');
  const r = f.run('report', END, undefined, 'brackets');
  assert.deepEqual([r.n, r.daysUTC, r.nFirstTouch, r.excluded], [2, 2, 2, 4]);
  near(r.firstHalf.netTB, 0.8607);
  near(r.secondHalf.netTB, -0.0693);
  near(r.netTB, 0.3957);
  near(r.stressNetTB, 0.34355);
  near(r.ftNetTB, 0.3957);
  near(r.pfNet, 0.8607 / 0.0693);
  near(r.ci95Net[0], -0.0693);
  near(r.ci95Net[1], 0.8607);
  assert.deepEqual([r.gates.ci95, r.gates.halves, r.verdict], [false, false, 'KHONG_DU_MAU']);
});

test('cluster UTC không tách cùng ngày, nửa đêm mở cụm mới', () => {
  const rows = [{ tsVao: T, net: -50 }, { tsVao: T + D - 1, net: 52 }];
  assert.equal(clusterCI(rows), null);
  assert.deepEqual(clusterCI([...rows, { tsVao: T + D, net: -1 }]), [-1, 1]);
});

test('CI literal 10.000 vòng, seed tươi, kích thước cụm khác nhau, thứ tự ngày UTC', () => {
  const days = [[-31, -19, 11], [91], [28, -14], [0], [145], [-43], [-27, 15, 38, 22], [56], [17], [-23], [86]];
  const rows = days.flatMap((a, i) => a.map((net, j) => ({ tsVao: T + i * D + (j ? D - j : 0), net })));
  // Hai mẫu phân vị ở vị trí 249 và 9749 có (tổng R, n) = (-3, 17), (362, 7).
  assert.deepEqual(clusterCI(rows), [-3 / 17, 362 / 7]);
  assert.deepEqual(clusterCI(rows), [-3 / 17, 362 / 7]);
  assert.deepEqual(clusterCI([...rows].reverse()), [-3 / 17, 362 / 7]);
});

const edge = {
  n: 100, daysUTC: 50, stressNetTB: 1e-12, ci95Net: [1e-12, 1], pfNet: 1.2, pfVoHan: false,
  firstHalf: { netTB: 1e-12 }, secondHalf: { netTB: 1e-12 }, withoutTop3: 0, ftNetTB: 0,
};
test('đúng n=100, 50 ngày, PF=1,2, bỏ top3=0 và FT=0 đều đạt', () => {
  assert.deepEqual(decide(edge), {
    gates: { stress: true, ci95: true, pf: true, halves: true, dropTop3: true, firstTouch: true },
    verdict: 'DAT',
  });
});

test('thiếu lệnh hoặc thiếu ngày ưu tiên KHONG_DU_MAU kể cả khi hỏng gate khác', () => {
  for (const patch of [{ n: 99 }, { daysUTC: 49 }, { n: 99, daysUTC: 49, pfNet: 0 }]) {
    assert.equal(decide({ ...edge, ...patch }).verdict, 'KHONG_DU_MAU');
  }
});

test('sáu gate dùng số thô, không đổi > thành >=, không coi null là 0', () => {
  for (const [gate, patch] of [
    ['stress', { stressNetTB: 0 }], ['ci95', { ci95Net: [0, 0.5] }], ['ci95', { ci95Net: null }],
    ['pf', { pfNet: 1.2 - Number.EPSILON }], ['pf', { pfNet: null }],
    ['halves', { firstHalf: { netTB: 0 } }], ['halves', { secondHalf: { netTB: 0 } }],
    ['halves', { secondHalf: { netTB: null } }], ['dropTop3', { withoutTop3: -1e-12 }],
    ['dropTop3', { withoutTop3: null }], ['firstTouch', { ftNetTB: -1e-12 }], ['firstTouch', { ftNetTB: null }],
  ]) {
    const r = decide({ ...edge, ...patch });
    assert.equal(r.verdict, 'KHONG_DAT');
    assert.deepEqual(Object.keys(r.gates).filter(k => !r.gates[k]), [gate]);
  }
});

test('chia theo lịch, không chia theo n, PF hữu hạn, bỏ đúng 3 lệnh và loại mơ hồ khỏi FT', () => {
  const rows = [6, 6, 6, 6, -9, -6, -5].map((net, i) => ({
    net, stress: net - 1, seq: 7 - i, tsVao: i === 0 ? MID - 1 : MID,
    ft: i === 0 ? null : i % 2 ? 1 : -1, touch: i === 0 ? 'moHoCungNen' : 'chuaCham',
  }));
  const r = evaluate(rows, MID);
  assert.deepEqual(r.firstHalf, { n: 1, netTB: 6 });
  assert.deepEqual(r.secondHalf, { n: 6, netTB: -2 / 6 });
  assert.equal(r.pfNet, 1.2);
  assert.equal(r.gates.pf, true);
  assert.deepEqual(r.droppedRefs, [7, 4, 5]);
  assert.equal(r.withoutTop3, -3.5);
  assert.deepEqual([r.nFirstTouch, r.ftNetTB, r.gates.firstTouch], [6, 0, true]);
  assert.equal(evaluate(rows.slice(0, 3), MID).withoutTop3, null);
  assert.equal(evaluate([{ net: 0, stress: -1, ft: 0, tsVao: T, seq: 1 }], MID).gates.pf, false);
});

test('CLI đủ 100 lệnh trong 50 ngày, vẫn chờ đủ 40 tuần và chốt cả sáu gate', t => {
  const f = fixture(t);
  for (let i = 0; i < 50; i++) {
    const time = i < 25 ? T + i * D : MID + (i - 25) * D;
    const rows = [signal(time, { giaVaoKeHoach: 100.5 }), signal(time, { coin: 'ETH', giaVaoKeHoach: 98.001 })];
    if (i === 0) rows.push(signal(time, { coin: 'ATTP' }), signal(time, { coin: 'ATSL' }));
    f.run('ingest', time, rows);
  }
  const s = f.run('score', END - 1, undefined, 'brackets');
  assert.deepEqual([s.accepted, s.excluded], [102, 2]);
  assert.deepEqual([s.scored, s.daysUTC, s.phase], [100, 50, 'OPEN']);
  f.run('report', END - 1, undefined, 'offline', 'BLIND');
  const r = f.run('report', END, undefined, 'brackets');
  assert.deepEqual([r.n, r.daysUTC, r.firstHalf.n, r.secondHalf.n], [100, 50, 50, 50]);
  assert.equal(r.verdict, 'DAT');
  assert.deepEqual(r.gates, decide(edge).gates);
  assert.deepEqual([r.pfNet, r.pfVoHan, r.nFirstTouch], [null, true, 100]);
  near(r.stressNetTB, 0.79105);
  for (const v of [r.netTB, ...r.ci95Net, r.withoutTop3, r.ftNetTB]) near(v, 0.8607);
});

test('MARK dương và đạt năm gate vẫn KHONG_DAT nếu FT âm', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    seq: i + 1, tsVao: (i < 50 ? T : MID) + Math.floor((i % 50) / 2) * D,
    net: 0.479, stress: 0.3, ft: -0.088, touch: 'sl',
  }));
  const r = evaluate(rows, MID);
  assert.deepEqual(r.gates, { stress: true, ci95: true, pf: true, halves: true, dropTop3: true, firstTouch: false });
  assert.equal(r.verdict, 'KHONG_DAT');
  assert.equal(evaluate(rows.slice(1), MID).verdict, 'KHONG_DU_MAU');
});

test('lỗ nến sát T1 có thể phục hồi trước hạn loại, lần thử không nhân đôi mẫu', t => {
  const f = fixture(t);
  f.run('ingest', END - 1, signal(END - 1));
  const early = f.run('score', END + 240 * M, undefined, 'hole');
  assert.deepEqual([early.pending, early.excluded, early.retryEvents], [1, 0, 1]);
  const done = f.run('score', END + 241 * M, undefined, 'normal');
  assert.deepEqual([done.accepted, done.pending, done.scored], [1, 0, 1]);
  assert.deepEqual(f.events().map(e => e.type), ['OPEN', 'ACCEPT', 'RETRY', 'SCORED']);
  assert.equal(f.run('report', END + D, undefined, 'normal').n, 1);
});
