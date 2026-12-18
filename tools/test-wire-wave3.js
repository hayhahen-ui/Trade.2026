'use strict';
// Không dùng đồng hồ thật, nguồn thật, sổ thật hay tùy chọn sửa giờ trong CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawnSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const T = Date.UTC(2026, 0, 1), M = 60000, END = T + 280 * 86400000;
const sha = s => createHash('sha256').update(s).digest('hex');
const read = f => fs.readFileSync(f, 'utf8');
const json = f => JSON.parse(read(f));
const signal = (id = 'A', tsVao = T, extra = {}) => ({
  id, tsVao, coin: 'BTC', side: 'short', diem: 85, loai: 'that', planEntry: 100, sl: 101, tp: 98,
  trangThai: 'dang_theo_doi', ketQua: null, nn: 'SENSITIVE', ...extra,
});

// Inject lỗi chỉ trong tiến trình con. SIGKILL không chạy finally.
function fixtureMain() {
  const fs = require('node:fs'), path = require('node:path');
  const env = process.env, mode = env.FIX_MODE;
  Date.now = () => Number(env.FIX_TIME);
  const die = () => process.kill(process.pid, 'SIGKILL');
  const rename = fs.renameSync, write = fs.writeFileSync;
  fs.renameSync = (a, b) => {
    if (mode === 'disk' && b.endsWith('/pending.json')) throw new Error('SENSITIVE_DISK');
    rename(a, b);
    if (mode === path.basename(b)) die();
  };
  fs.writeFileSync = (fd, data, ...rest) => {
    if (typeof fd === 'number' && fs.readlinkSync('/proc/self/fd/' + fd).endsWith('/ledger.jsonl')) {
      if (mode === 'partial') { write(fd, data.subarray(0, 29)); die(); }
      if (mode === 'ledger') { write(fd, data); die(); }
    }
    return write(fd, data, ...rest);
  };
  globalThis.fetch = async url => {
    if (mode === 'hold') {
      process.stdout.write('LOCKED\n');
      await new Promise(() => setInterval(() => {}, 1000));
    }
    if (!['price', 'entry'].includes(mode) || !url.startsWith('https://data-api.binance.vision/api/v3/klines?'))
      process.exit(89);
    const ts = +new URL(url).searchParams.get('startTime');
    if (mode === 'entry') {
      const symbol = new URL(url).searchParams.get('symbol');
      const open = { BTCUSDT: 100, ETHUSDT: 98, SOLUSDT: 101 }[symbol];
      const raw = Array.from({ length: 241 }, (_, i) => [ts + i * 60000, '100', '100', '98.5', '99', '1']);
      raw[0][1] = '98.1';
      raw[0][3] = '98';
      raw[1] = [ts + 60000, String(open), '101', '98', '99', '1'];
      if (symbol === 'BTCUSDT') raw[1][2] = '100';
      return { ok: true, json: async () => raw };
    }
    const raw = Array.from({ length: 241 }, (_, i) => [ts + i * 60000, '100', '101', '97', '99', '1']);
    return { ok: true, json: async () => raw };
  };
  if (process.argv[2] === 'hook') {
    const src = fs.readFileSync('./collector-247.js', 'utf8');
    const a = src.indexOf('const kq = await phanTichCoin(coin, ctxQuet, { ghiJournal: false });');
    const b = src.indexOf('return { coin, kq };', a);
    if (a < 0 || b <= a || b >= src.indexOf('await botTram.sauTinHieu(kq)') ||
        b >= src.indexOf('const rec = JOURNAL.ghiNhan(kq);') ||
        b >= src.indexOf('await JOURNAL.chamDiemTatCa()')) process.exit(90);
    const accept = new Function('kq', 'require', 'console', src.slice(src.indexOf(';', a) + 1, b));
    const rows = JSON.parse(fs.readFileSync(0, 'utf8'));
    for (const rec of rows) {
      const kq = rec ? { coin: rec.coin, id: rec.id, time: rec.tsVao, score: rec.diem,
        verdict: rec.side.toUpperCase(), plan: { entry: rec.planEntry, sl: rec.sl, tp1: rec.tp },
        giaVaoKeHoach: rec.giaVaoKeHoach, ketQua: rec.ketQua, source: rec.source, nn: rec.nn
      } : { verdict: 'PREPARE' };
      const before = JSON.stringify(kq);
      accept(kq, require, { error: console.error });
      if (JSON.stringify(kq) !== before) process.exit(91);
      if (rec) { kq.plan.entry = 555; kq.ketQua = { netR: 99 }; }
    }
    process.stdout.write('RETURNED\n');
    return;
  }
  if (mode === 'loop') {
    let ticks = 0;
    globalThis.setTimeout = (callback, ms) => {
      if (ms !== 15000) process.exit(85);
      if (++ticks === 1) setImmediate(callback);
    };
  }
  require('node:module').runMain();
}

function setup(t, shadow = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wire3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [dir, spool, anchor] = ['ledger', 'spool', 'external'].map(n => {
    const d = path.join(root, n);
    fs.mkdirSync(d, { mode: 0o700 });
    return d;
  });
  const tool = path.join(root, 'wire-wave3.js');
  for (const name of ['collector-247', 'forward-wave3', 'test-forward-wave3', 'wire-wave3', 'test-wire-wave3']) {
    fs.copyFileSync(path.join(__dirname, name + '.js'), path.join(root, name + '.js'));
  }
  const ledger = path.join(dir, 'ledger.jsonl'), head = path.join(dir, 'head.json');
  const pin = path.join(anchor, 'anchor.json'), pending = path.join(anchor, 'pending.json');
  const events = () => read(ledger).trimEnd().split('\n').map(x => JSON.parse(x).event);
  const spoolFile = id => path.join(spool, sha(id) + '.json');
  function args(cmd, time, mode, more) {
    return [process.execPath, ['-e', '(' + fixtureMain.toString() + ')()', tool, cmd], {
      cwd: root, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, DRY_RUN: '0', WAVE3_SOURCE: 'linode-collector', WAVE3_DIR: dir,
        WAVE3_SPOOL: spool, WAVE3_ANCHOR: anchor, FIX_TIME: String(time), FIX_MODE: mode || '', ...more },
    }];
  }
  function run(cmd, time = T, mode, code, more) {
    const r = spawnSync(...args(cmd, time, mode, more));
    assert.ifError(r.error);
    assert.equal(r.stderr, '');
    if (code === 'SIGKILL') {
      assert.equal(r.signal, 'SIGKILL');
      assert.equal(r.stdout, '');
      return;
    }
    assert.equal(r.status, code ? 1 : 0, [r.stdout, cmd, code].join(' '));
    const v = JSON.parse(r.stdout);
    assert.equal(r.stdout, JSON.stringify(v) + '\n');
    if (code) assert.deepEqual(v, { ok: false, code, error: 'Wave 3: ' + code });
    else {
      assert.equal(v.ok, true);
      if (cmd !== 'report') {
        assert.doesNotMatch(r.stdout, /net|winrate|pfNet|ci95|firstTouch|moHo|gross|SENSITIVE|giaVao|verdict/i);
        assert.deepEqual(json(pin), { cohortId: v.cohortId, t0: T, manifestHash: v.manifestHash,
          eventCount: v.events, headHash: v.headHash });
        assert.deepEqual(json(head), { manifestHash: v.manifestHash, count: v.events, tail: v.headHash });
        assert.equal(v.events, events().length);
        assert.equal(fs.existsSync(pending), false);
      }
    }
    return v;
  }
  function hook(rows, time = T, reason, more) {
    const argv = args('hook', time, '', more);
    argv[2].input = JSON.stringify(rows);
    const r = spawnSync(...argv);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'RETURNED\n');
    assert.equal(r.stderr, reason ? '[wave3] STOP ' + reason + '\n' : '');
  }
  const initial = run(shadow ? 'shadow-init' : 'forward-init');
  return { dir, spool, anchor, ledger, head, pin, pending, events, spoolFile, hook, args, run, initial, root };
}

test('hook thật chụp đúng ex-ante, bỏ PREPARE, poll sau 15s, khóa kỳ shadow', t => {
  const f = setup(t), ts = T + M - 1;
  f.hook([null, signal('A', ts)], ts);
  const event = json(f.spoolFile('A')).event;
  assert.deepEqual(event.signal, { id: 'A', coin: 'BTC', side: 'short', loai: 'that',
    diem: 85, tsVao: ts, giaVaoKeHoach: 100, sl: 101, tp: 98 });
  assert.equal(event.capturedAt, ts);
  assert.equal(f.run('status', ts).queued, 1);
  const r = f.run('once', ts + 15000);
  assert.deepEqual([r.queued, r.maxQueueMs], [0, 15000]);
  assert.deepEqual([r.shadow, r.accepted, r.missed, r.cursorCount], [true, 1, 0, 1]);
  assert.equal(f.events()[1].signal.giaVaoKeHoach, 100);
  assert.equal(f.events()[1].receipt.id, 'A');
  assert.equal(json(path.join(f.dir, 'manifest.json')).wiring.periodMs, 15000);
  f.run('report', END, '', 'BLIND');
  f.run('forward-init', END, '', 'DIR_NOT_EMPTY');
});

test('mốc nghiêm ngặt, missed vĩnh viễn, replay/restart không nhân đôi hay đổi entry', t => {
  const f = setup(t), ts = T + M - 1;
  f.hook([signal('A', ts)], ts);
  assert.equal(f.run('once', T + 2 * M - 1).accepted, 1);
  const b = signal('B', T + 3 * M, { coin: 'ETH' });
  f.hook([b], b.tsVao);
  const r = f.run('once', T + 5 * M);
  assert.deepEqual([r.missed, r.accepted, r.rejected, r.cursorCount], [1, 1, 1, 2]);
  assert.deepEqual([f.events()[2].reason, f.events()[2].missed], ['LATE', true]);
  const old = read(f.ledger), bytes = read(f.spoolFile('B'));
  f.hook([signal('A', ts), b, b], T + 6 * M);
  f.run('once', T + 7 * M);
  assert.equal(read(f.ledger), old);
  assert.equal(read(f.spoolFile('B')), bytes);
  fs.unlinkSync(f.spoolFile('B')); // kể cả khi file được phát lại sau mất spool
  f.hook([b], T + 8 * M);
  assert.equal(f.run('once', T + 8 * M).events, 3);
  f.hook([signal('B', b.tsVao, { coin: 'ETH', planEntry: 100.5 })], T + 9 * M, 'ID_CONFLICT');
  f.run('once', T + 9 * M, '', 'SPOOL_STOP');
  assert.equal(read(f.ledger), old);
});

test('từ chối mirror, sai host, ex-post và ingest vòng qua CLI cũ', t => {
  const f = setup(t);
  const mirror = { WAVE3_SOURCE: 'mirror' };
  f.hook([signal('mirror-2')], T, 'NON_CANONICAL', mirror);
  assert.equal(fs.existsSync(f.spoolFile('mirror-2')), false);
  f.run('once', T, '', 'NON_CANONICAL', mirror);
  f.hook([signal('ordinary')], T);
  const file = f.spoolFile('ordinary'), entry = json(file);
  entry.event.origin.host = 'other-host';
  entry.hash = sha(JSON.stringify(entry.event) + '\n');
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, JSON.stringify(entry));
  f.run('once', T, '', 'NON_CANONICAL');
  const direct = spawnSync(process.execPath, ['./forward-wave3.js', 'ingest', '--dir', f.dir],
    { cwd: f.root, input: JSON.stringify(signal()), encoding: 'utf8' });
  assert.equal(direct.status, 1);
  assert.equal(JSON.parse(direct.stdout).code, 'WIRED_ONLY');
  f.hook([signal('mutated', T, { giaVaoKeHoach: 98 })], T, 'NOT_EX_ANTE');
  assert.equal(f.events().length, 1);
});

test('mất spool vẫn trả quyền cho collector, đặt STOP ngoài và giữ cursor', t => {
  const f = setup(t);
  fs.renameSync(f.spool, f.spool + '-away');
  f.hook([signal()], T, 'SPOOL_ERROR');
  assert.equal(json(path.join(f.anchor, 'STOP')).reason, 'SPOOL_ERROR');
  fs.renameSync(f.spool + '-away', f.spool);
  f.run('once', T, '', 'SPOOL_STOP');
  assert.equal(f.events().length, 1);
});

test('lỗi trước giao dịch giữ nguyên cursor, khởi động lại muộn ghi missed', t => {
  const f = setup(t);
  f.hook([signal()]);
  f.run('once', T, 'disk', 'IO_ERROR');
  assert.equal(f.events().length, 1);
  assert.equal(json(f.pin).eventCount, 1);
  assert.equal(f.run('once', T + 2 * M).missed, 1);
  assert.equal(f.events()[1].reason, 'LATE');
});

for (const mode of ['pending.json', 'partial', 'ledger', 'head.json', 'anchor.json']) {
  test('SIGKILL tại ' + mode + ' → hoàn tất đúng giao dịch và chỉ một cursor', t => {
    const f = setup(t);
    f.hook([signal()]);
    f.run('once', T + 1, mode, 'SIGKILL');
    assert.equal(fs.existsSync(f.pending), true);
    assert.equal(json(f.pin).eventCount, mode === 'anchor.json' ? 2 : 1);
    const r = f.run('status', T + 3 * M);
    assert.deepEqual([r.events, r.accepted, r.cursorCount, r.missed], [2, 1, 1, 0]);
    assert.equal(f.events()[1].at, T + 1);
    assert.equal(json(path.join(f.anchor, 'recovery.jsonl')).type, 'LOCK_RECOVERED');
    assert.equal(f.run('once', T + 4 * M).headHash, r.headHash);
  });
}

test('không cướp khóa sống dù đồng hồ nhảy xa, SIGKILL nhả khóa', async t => {
  const f = setup(t);
  f.hook([signal()]);
  f.run('once');
  const child = spawn(...f.args('once', T + 241 * M, 'hold'));
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  const [ready] = await once(child.stdout, 'data');
  assert.equal(ready.toString(), 'LOCKED\n');
  const owner = path.join(f.anchor, 'owner.json');
  assert.equal(json(owner).pid, child.pid);
  f.run('once', END, '', 'BUSY');
  f.run('status', END, '', 'BUSY');
  assert.equal(json(owner).pid, child.pid);
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
  const r = f.run('once', T + 242 * M, 'price');
  assert.deepEqual([r.scored, r.accepted, r.cursorCount], [1, 1, 1]);
  const log = read(path.join(f.anchor, 'recovery.jsonl'));
  assert.equal(JSON.parse(log).old.pid, child.pid);
  assert.doesNotMatch(log + read(f.ledger), /netR|ftNet|moHo|SENSITIVE|ci95|winRate/i);
  assert.equal(f.run('status', END).scored, 1);
});

test('xóa đuôi, rollback đồng thời cả sổ lẫn head, thay anchor hoặc xóa anchor đều dừng', t => {
  const f = setup(t);
  const snapshot = [read(f.ledger), read(f.head)];
  f.hook([signal()]);
  f.run('once');
  const final = [read(f.ledger), read(f.head), read(f.pin)];
  fs.writeFileSync(f.ledger, snapshot[0]);
  f.run('status', T, '', 'INTEGRITY');
  fs.writeFileSync(f.head, snapshot[1]);
  f.run('once', T, '', 'ANCHOR_MISMATCH');
  assert.equal(read(f.pin), final[2]);
  fs.writeFileSync(f.ledger, final[0]);
  fs.writeFileSync(f.head, final[1]);
  const a = JSON.parse(final[2]);
  for (const patch of [{ eventCount: 1 }, { headHash: '0'.repeat(64) }, { manifestHash: '1'.repeat(64) },
    { t0: T + 1 }, { cohortId: 'different' }]) {
    const bad = JSON.stringify({ ...a, ...patch }) + '\n';
    fs.writeFileSync(f.pin, bad);
    f.run('once', T, '', 'ANCHOR_MISMATCH');
    assert.equal(read(f.pin), bad);
    assert.equal(read(f.ledger), final[0]);
  }
  fs.unlinkSync(f.pin);
  f.run('status', T, '', 'ANCHOR_MISMATCH');
  assert.equal(fs.existsSync(f.pin), false);
});

test('chỉ phục hồi giao dịch đã chuẩn bị, không vá tiền tố sai hoặc đuôi đã công bố', t => {
  for (const [mode, code] of [['partial', 'PREFIX_MISMATCH'], ['anchor.json', 'TAIL_LOSS']]) {
    const f = setup(t);
    f.hook([signal()]);
    f.run('once', T, mode, 'SIGKILL');
    const bad = mode === 'partial' ? read(f.ledger).replace('OPEN', 'EDIT') : read(f.ledger).slice(0, -1);
    fs.writeFileSync(f.ledger, bad);
    const pin = read(f.pin);
    f.run('status', T, '', code);
    assert.equal(read(f.pin), pin);
    assert.equal(read(f.ledger), bad);
  }
});

test('không tự nhận sổ khác, không cho lồng thư mục hoặc dùng anchor qua symlink', t => {
  const f = setup(t);
  const nested = path.join(f.dir, 'nested'), alias = path.join(f.root, 'alias');
  fs.mkdirSync(nested);
  fs.symlinkSync(f.anchor, alias);
  f.run('status', T, '', 'DIR_OVERLAP', { WAVE3_ANCHOR: nested });
  f.run('status', T, '', 'BAD_DIR', { WAVE3_ANCHOR: alias });
  fs.appendFileSync(path.join(f.root, 'collector-247.js'), '\n// changed\n');
  f.run('once', T, '', 'MANIFEST_CHANGED');
  assert.equal(json(f.pin).eventCount, 1);
});

test('shadow chấm mù từng lượt, tiếp nhận ưu tiên trước khi gọi nguồn chậm', t => {
  const f = setup(t);
  f.hook([signal(), signal('B', T, { coin: 'ETH' }), signal('L', T, { side: 'long' }),
    signal('D', T, { coin: 'XRP', diem: 84.999 })]);
  const first = f.run('once');
  assert.deepEqual([first.accepted, first.rejected, first.pending], [2, 2, 2]);
  const later = T + 241 * M;
  f.hook([signal('C', later, { coin: 'BNB' })], later);
  const second = f.run('once', later + 15000, 'price');
  assert.deepEqual([second.accepted, second.pending, second.scored], [3, 2, 1]);
  assert.deepEqual(f.events().slice(-2).map(e => e.type), ['ACCEPT', 'SCORED']);
  const third = f.run('once', later + 30000, 'price');
  assert.deepEqual([third.scored, third.cursorCount], [2, 5]);
  assert.deepEqual(f.run('status', later + 30000), third);
  f.run('report', END, '', 'BLIND');
});

test('cohort forward giả lập từ clock fixture, chặn sớm, seal cũng cập nhật anchor', t => {
  const f = setup(t, false);
  assert.equal(f.initial.shadow, false);
  f.hook([signal()]);
  f.run('once');
  f.run('report', END - 1, '', 'BLIND');
  f.run('once', END - 1, 'price');
  const before = json(f.pin);
  const r = f.run('report', END, 'price');
  assert.equal(r.verdict, 'KHONG_DU_MAU');
  assert.equal(r.inputHeadHash, before.headHash);
  assert.equal(json(f.pin).eventCount, before.eventCount + 1);
  assert.equal(f.run('status', END).phase, 'SEALED');
  assert.deepEqual(f.run('report', END + 1), r);
});

test('spool giữ kế hoạch, worker dùng open, loại đúng hai biên và giữ nguyên anchor khi replay', t => {
  const f = setup(t, false);
  f.hook([signal('A', T, { planEntry: 100.5 }), signal('B', T, { coin: 'ETH', planEntry: 98.001 }),
    signal('C', T, { coin: 'SOL' })]);
  const files = ['A', 'B', 'C'].map(f.spoolFile), before = files.map(read);
  assert.deepEqual(files.map(file => json(file).event.signal.giaVaoKeHoach), [100.5, 98.001, 100]);
  assert.equal(f.run('once').accepted, 3);
  const accepts = f.events().slice(1);
  for (const [i, e] of accepts.entries()) {
    assert.equal(e.signal.giaVaoKeHoach, json(files[i]).event.signal.giaVaoKeHoach);
    assert.ok(!Object.hasOwn(e.signal, 'giaVao'));
  }
  const due = T + 241 * M;
  for (let i = 0; i < 3; i++) f.run('once', due + i, 'entry');
  const s = f.run('status', due + 3);
  assert.deepEqual([s.scored, s.excluded, s.pending, s.cursorCount], [1, 2, 0, 3]);
  assert.deepEqual(f.events().filter(e => e.type === 'EXCLUDE').map(e => [e.ref, e.reason]),
    [[2, 'khong_hop_le'], [3, 'khong_hop_le']]);
  assert.doesNotMatch(read(f.ledger), /entryReplay|netTB|ftNet|touch|ci95|pfNet/i);
  assert.deepEqual(f.run('once', END - 1), s);
  f.run('report', END - 1, '', 'BLIND');
  const result = f.run('report', END, 'entry');
  assert.deepEqual([result.n, result.nFirstTouch, result.excluded], [1, 1, 2]);
  assert.ok(Math.abs(result.netTB - 0.8607) < 1e-12);
  assert.ok(Math.abs(result.ftNetTB - 1.8614) < 1e-12);
  assert.equal(result.inputHeadHash, s.headHash);
  assert.deepEqual(files.map(read), before);
  assert.deepEqual(f.events().slice(1, 4), accepts);
});

test('run lặp đúng lịch 15s trên đồng hồ giả, hai lượt vẫn chỉ một mẫu', t => {
  const f = setup(t);
  f.hook([signal()]);
  const r = spawnSync(...f.args('run', T + 15000, 'loop'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const results = r.stdout.trim().split('\n').map(s => JSON.parse(s));
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[1].cursorCount, 1);
  assert.equal(results[1].headHash, json(f.pin).headHash);
});

test('không seal khi spool còn tín hiệu chưa quyết định ở T1', t => {
  const f = setup(t, false);
  f.hook([signal('last', END - 1)], END - 1);
  f.run('report', END, '', 'PENDING_INGEST');
  const r = f.run('once', END);
  assert.deepEqual([r.missed, r.accepted, r.cursorCount, r.queued], [1, 0, 1, 0]);
  assert.equal(f.events()[1].reason, 'OUTSIDE_WINDOW');
});

test('journal thật chạm trần 300 và trả null, spool vẫn có giá gốc và id ổn định', t => {
  const f = setup(t);
  const storage = JSON.stringify(Array.from({ length: 300 }, () => ({ coin: 'SOL' })));
  const journal = require('node:vm').runInNewContext(
    read(path.join(__dirname, '../assets/js/journal.js')) + '\nJOURNAL',
    { localStorage: { getItem: () => storage, setItem: () => assert.fail('không ghi journal') } });
  const row = signal('unused', T, { id: undefined });
  f.hook([row]);
  const rec = journal.ghiNhan({ verdict: 'SHORT', coin: 'BTC', time: T, score: 85,
    plan: { entry: 100, sl: 101, tp1: 98 } });
  assert.equal(rec, null);
  assert.equal(journal.hetBoNho(), true);
  const id = 'BTC-short-' + T;
  const original = read(f.spoolFile(id));
  assert.equal(f.run('once', T + 15000).accepted, 1);
  f.hook([row], T + 30000);
  const r = f.run('once', T + 30000);
  assert.deepEqual([r.cursorCount, r.accepted, r.missed], [1, 1, 0]);
  assert.equal(read(f.spoolFile(id)), original);
  assert.equal(f.events()[1].receipt.id, id);
  assert.equal(f.events()[1].signal.giaVaoKeHoach, 100);
});

test('đóng nguồn đúng T1, từ chối tín hiệu gắn nhãn mirror dù chạy tại host chuẩn', t => {
  const f = setup(t);
  f.hook([signal('bad', T, { source: 'mirror' })], T, 'NON_CANONICAL');
  f.hook([signal('out', END)], END);
  assert.equal(fs.existsSync(f.spoolFile('out')), false);
  assert.equal(f.run('once', END).cursorCount, 0);
});
