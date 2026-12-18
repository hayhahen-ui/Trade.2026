'use strict';
// Linux, Node >=18, util-linux flock. Ba thư mục riêng, bền vững, tuyệt đối.
// WAVE3_SOURCE=linode-collector WAVE3_DIR=... WAVE3_SPOOL=... WAVE3_ANCHOR=...
// node tools/wire-wave3.js shadow-init | run | once | status
// Sau shadow 24–48h và duyệt: forward-init với 3 thư mục MỚI. report chỉ sau T1.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SOURCE = 'linode-collector', PERIOD = 15000;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = x => JSON.stringify(x) + '\n';
const digest = x => sha(json(x));
const read = f => fs.readFileSync(f, 'utf8');
const join = path.join;
const check = (ok, code) => {
  if (!ok) throw Object.assign(new Error(code), { waveCode: code });
};

function regular(f) {
  const s = fs.lstatSync(f, { throwIfNoEntry: false });
  if (!s) return false;
  check(s.isFile() && s.nlink === 1, 'UNSAFE_FILE');
  return true;
}

function load(f, code) {
  check(regular(f), code);
  try { return JSON.parse(read(f)); } catch { check(false, code); }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function write(f, data, flags, mode = 0o600) {
  const fd = fs.openSync(f, flags, mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

// No-clobber cho spool. Rename chỉ cho checkpoint có một writer giữ flock.
function atomic(f, value, createOnly = false) {
  const dir = path.dirname(f), tmp = join(dir, '.part-' + randomUUID());
  write(tmp, json(value), 'wx', createOnly ? 0o400 : 0o600);
  if (createOnly) {
    try { fs.linkSync(tmp, f); } finally { fs.unlinkSync(tmp); }
  } else fs.renameSync(tmp, f);
  syncDir(dir);
}

function paths(producer = false) {
  check(process.env.WAVE3_SOURCE === SOURCE && process.env.DRY_RUN !== '1', 'NON_CANONICAL');
  const dirs = ['DIR', 'SPOOL', 'ANCHOR'].map(key => {
    const value = process.env['WAVE3_' + key];
    check(value && path.isAbsolute(value) && value !== '/', 'BAD_DIR');
    return value;
  });
  const ids = new Set();
  for (const d of dirs) {
    check(!dirs.some(other => other.startsWith(d + '/')), 'DIR_OVERLAP');
    // Đường nóng của collector chỉ mở spool local, không đợi đĩa anchor.
    if (producer && d !== dirs[1]) continue;
    const s = fs.statSync(d);
    check(fs.realpathSync(d) === d && s.isDirectory(), 'BAD_DIR');
    ids.add(s.dev + ':' + s.ino);
  }
  check(new Set(dirs).size === 3 && (producer || ids.size === 3), 'DIR_OVERLAP');
  const [dir, spool, anchor] = dirs;
  return { dir, spool, anchor, route: digest(dirs),
    host: digest([os.hostname(), read('/etc/machine-id').trim()]) };
}

function identity(p, cohortId, shadow) {
  return { cohortId, shadow, source: SOURCE, host: p.host, route: p.route };
}

function binding(p, id) {
  check(id && typeof id.shadow === 'boolean' && /^[0-9a-f-]{36}$/.test(id.cohortId) &&
    json(id) === json(identity(p, id.cohortId, id.shadow)), 'NON_CANONICAL');
  const fileHash = name => sha(fs.readFileSync(join(__dirname, name)));
  return { ...id, periodMs: PERIOD, retryMs: 900000, cursor: 'receipt.id in ACCEPT/REJECT; late permanent',
    intake: 'collector real verdict before journal; giaVao=plan.entry; tsVao=time; id or coin-side-time',
    wireSha256: fileHash('wire-wave3.js'), wireTestSha256: fileHash('test-wire-wave3.js'),
    collectorSha256: fileHash('collector-247.js') };
}

function healthy(p) {
  for (const d of [p.spool, p.anchor]) check(!regular(join(d, 'STOP')), 'SPOOL_STOP');
}

// Cùng ánh xạ với JOURNAL.ghiNhan trước chấm. Engine chưa cấp id thì dùng
// kq.time gốc, tuyệt đối không thay bằng đồng hồ khi replay hoặc poll.
function capture(kq) {
  try {
    const p = paths(true);
    check(!regular(join(p.spool, 'STOP')), 'SPOOL_STOP');
    const { id, bindingHash, t1 } = load(join(p.spool, 'binding.json'), 'UNBOUND');
    check(kq.source === undefined || kq.source === SOURCE, 'NON_CANONICAL');
    check(digest([binding(p, id), t1]) === bindingHash, 'BINDING_CHANGED');
    const { coin, time: tsVao, score: diem, plan, verdict } = kq;
    check(['LONG', 'SHORT'].includes(verdict) && (!kq.loai || kq.loai === 'that') &&
      !kq.trangThai && kq.ketQua == null && kq.giaVaoKeHoach == null &&
      typeof coin === 'string' && Number.isSafeInteger(tsVao), 'NOT_EX_ANTE');
    const capturedAt = Date.now();
    if (capturedAt >= t1 && tsVao >= t1) return;
    const side = verdict.toLowerCase();
    const key = kq.id ?? [coin, side, tsVao].join('-');
    check(typeof key === 'string' && key.length, 'BAD_ID');
    const signal = { id: key, coin, side, loai: 'that', diem, tsVao,
      giaVao: plan?.entry, sl: plan?.sl, tp: plan?.tp1 };
    const file = join(p.spool, sha(key) + '.json');
    const event = { origin: id, capturedAt, signal };
    try { atomic(file, { event, hash: digest(event) }, true); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const old = load(file, 'SPOOL_CORRUPT');
      check(old.hash === digest(old.event) && json(old.event.origin) === json(id) &&
        json(old.event.signal) === json(signal), 'ID_CONFLICT');
    }
  } catch (e) {
    // Lỗi ghi trên nguồn chuẩn phải báo cả khi chính đĩa spool đã đầy.
    // Không cho mirror tạo mẫu hay đặt cờ dừng trên trạm chuẩn.
    if (e.waveCode !== 'NON_CANONICAL' && e.waveCode !== 'SPOOL_STOP') {
      for (const key of ['WAVE3_SPOOL', 'WAVE3_ANCHOR']) {
        const dir = process.env[key];
        try {
          if (dir && path.isAbsolute(dir) && dir !== '/' && fs.realpathSync(dir) === dir)
            atomic(join(dir, 'STOP'), { at: Date.now(), reason: e.waveCode || 'SPOOL_ERROR' }, true);
        } catch { /* collector vẫn báo STOP trên stderr */ }
      }
    }
    throw e;
  }
}

function incoming(p, id, seen, closing) {
  const done = new Set([...seen].map(key => sha(key) + '.json'));
  const batch = [];
  for (const name of fs.readdirSync(p.spool)) {
    if (name === 'binding.json' || done.has(name)) continue;
    const file = join(p.spool, name);
    if (name.startsWith('.part-')) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      check(!stat || (!closing && Date.now() - stat.mtimeMs < 30000), 'INCOMPLETE_SPOOL');
      continue;
    }
    check(/^[a-f0-9]{64}\.json$/.test(name), 'SPOOL_CORRUPT');
    // linkSync đã công bố file nhưng producer chưa kịp unlink tên tạm.
    const st = fs.lstatSync(file);
    if (!closing && st.nlink === 2 && Date.now() - st.ctimeMs < 30000) continue;
    const { event, hash } = load(file, 'SPOOL_CORRUPT');
    check(event && json(event.origin) === json(id), 'NON_CANONICAL');
    const { signal, capturedAt } = event;
    check(hash === digest(event) && Number.isSafeInteger(capturedAt) && typeof signal?.id === 'string' &&
      sha(signal.id) + '.json' === name, 'SPOOL_CORRUPT');
    batch.push({ signal, receipt: { id: signal.id, capturedAt, hash, source: SOURCE } });
  }
  return batch.sort((a, b) => a.receipt.capturedAt - b.receipt.capturedAt ||
    a.signal.tsVao - b.signal.tsVao || (a.signal.id < b.signal.id ? -1 : 1));
}

// flock(2) gắn với open file description mà con kế thừa ở fd 3.
// Cha giữ fd cho đến hết lệnh. SIGKILL cũng giải phóng khóa, PID/TTL không
// bao giờ dùng để cưỡng đoạt. Khóa cả hai thư mục, không unlink inode khóa.
async function exclusive(p, init, work) {
  const fds = [];
  const owner = join(p.anchor, 'owner.json');
  let acquired = false;
  try {
    for (const d of [p.dir, p.anchor]) {
      const fd = fs.openSync(d, 'r');
      fds.push(fd);
      const r = spawnSync('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      check(r.status === 0, r.status === 1 ? 'BUSY' : 'LOCK_ERROR');
    }
    if (init) {
      for (const d of [p.dir, p.anchor, p.spool]) check(!fs.readdirSync(d).length, 'DIR_NOT_EMPTY');
    }
    const me = { pid: process.pid, hostname: os.hostname(), at: Date.now() };
    if (regular(owner)) {
      const old = load(owner, 'OWNER_CORRUPT');
      write(join(p.anchor, 'recovery.jsonl'), json({ type: 'LOCK_RECOVERED', old, owner: me }), 'a');
    }
    atomic(owner, me);
    acquired = true;
    return await work();
  } finally {
    try {
      if (acquired) { fs.unlinkSync(owner); syncDir(p.anchor); }
    } finally { for (const fd of fds) fs.closeSync(fd); }
  }
}

// Redo nằm ngoài sổ. Không nhận một đuôi mới chỉ vì chuỗi hash nội bộ hợp lệ.
// Chỉ hoàn tất đúng byte đã chuẩn bị từ checkpoint ngoài đã xác minh.
function transaction(p, id, init) {
  const ledger = join(p.dir, 'ledger.jsonl'), head = join(p.dir, 'head.json');
  const anchor = join(p.anchor, 'anchor.json'), pending = join(p.anchor, 'pending.json');
  const manifest = join(p.dir, 'manifest.json');
  const local = a => ({ manifestHash: a.manifestHash, count: a.eventCount, tail: a.headHash });
  const external = h => ({ cohortId: id.cohortId, t0: load(manifest, 'MANIFEST_CHANGED').t0,
    manifestHash: h.manifestHash, eventCount: h.count, headHash: h.tail });
  let current = null, publishedHere = false;

  function verify(h) {
    const target = external(h);
    check(regular(anchor) && read(anchor) === json(target), 'ANCHOR_MISMATCH');
    check(regular(head) && read(head) === json(h), 'HEAD_MISMATCH');
    current = target;
  }

  function finish(tx) {
    const { before, after, size, prefixHash, text } = tx;
    check(after.cohortId === id.cohortId && json(after) === json(external(local(after))), 'BAD_INTENT');
    const actual = regular(anchor) ? read(anchor) : null;
    const published = actual === json(after);
    check(published || (before ? actual === json(before) : init && actual === null), 'ANCHOR_MISMATCH');
    const old = before ? json(local(before)) : null, next = json(local(after));
    const disk = regular(head) ? read(head) : null;
    check(disk === next || (!published && disk === old), 'HEAD_MISMATCH');
    const bytes = fs.readFileSync(ledger), suffix = Buffer.from(text);
    const n = bytes.length - size;
    check(n >= 0 && n <= suffix.length && sha(bytes.subarray(0, size)) === prefixHash &&
      bytes.subarray(size).equals(suffix.subarray(0, n)), 'PREFIX_MISMATCH');
    check(n === suffix.length || (!published && disk === old), 'TAIL_LOSS');
    if (!published) {
      write(ledger, suffix.subarray(n), fs.constants.O_APPEND | fs.constants.O_WRONLY);
      atomic(head, local(after));
      atomic(anchor, after);
      publishedHere = true;
    }
    verify(local(after));
    fs.unlinkSync(pending);
    syncDir(p.anchor);
  }

  function recover(manifestHash) {
    if (!regular(pending)) return;
    const { tx, hash } = load(pending, 'BAD_INTENT');
    check(tx && hash === digest(tx) && tx.after.manifestHash === manifestHash, 'BAD_INTENT');
    finish(tx);
  }

  function commit(text, h) {
    healthy(p);
    if (current) verify(local(current));
    else check(init && !regular(anchor), 'ANCHOR_MISMATCH');
    check(!regular(pending), 'BAD_INTENT');
    const prefix = fs.readFileSync(ledger);
    const tx = { before: current, after: external(h), size: prefix.length, prefixHash: sha(prefix), text };
    atomic(pending, { tx, hash: digest(tx) });
    finish(tx);
  }
  function confirm() {
    verify(local(current));
    if (!publishedHere) atomic(anchor, current);
  }
  return { dir: p.dir, binding: binding(p, id), verify, commit, recover, confirm,
    read: (seen, closing) => incoming(p, id, seen, closing) };
}

async function execute(cmd) {
  const p = paths(), init = cmd === 'shadow-init' || cmd === 'forward-init';
  return exclusive(p, init, async () => {
    healthy(p);
    const file = join(p.spool, 'binding.json');
    const origin = init ? null : load(file, 'UNBOUND');
    const id = init ? identity(p, randomUUID(), cmd === 'shadow-init') : origin.id;
    const wire = transaction(p, id, init);
    if (!init) check(origin.bindingHash === digest([wire.binding, origin.t1]) &&
      origin.t1 === load(join(p.dir, 'manifest.json'), 'MANIFEST_CHANGED').t1, 'MANIFEST_CHANGED');
    const result = await require('./forward-wave3.js').runWired(init ? 'init' : cmd, wire);
    if (init) atomic(file, { id, bindingHash: digest([wire.binding, result.t1]), t1: result.t1 }, true);
    healthy(p);
    wire.confirm();
    return result;
  });
}

async function main(args) {
  const [cmd] = args;
  check(args.length === 1 && ['shadow-init', 'forward-init', 'once', 'run', 'status', 'report'].includes(cmd), 'ARGS');
  do {
    const start = Date.now();
    try {
      const result = await execute(cmd === 'run' ? 'once' : cmd);
      console.log(JSON.stringify(result));
    } catch (err) {
      if (cmd !== 'run' || err.waveCode !== 'BUSY') throw err;
      console.log(JSON.stringify({ ok: false, code: 'BUSY' }));
    }
    if (cmd !== 'run') return;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, PERIOD - (Date.now() - start))));
  } while (true);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(e => {
    const code = e.waveCode || 'IO_ERROR';
    console.log(JSON.stringify({ ok: false, code, error: 'Wave 3: ' + code }));
    process.exitCode = 1;
  });
} else module.exports = { capture };
