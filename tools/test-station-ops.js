"use strict";
// node --test tools/test-station-ops.js — tiến trình thật, chỉ mạng và connector giả.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");

const STORE = ".journal-247-store.json";
const PUBLIC = "journal-247.json";
const KEY = "trade2026_signal_journal";
const LOCK = ".paperbot-store.lock";
const STAMP = ".journal-247-push.txt";
const rec = { id: "a", coin: "BTC", side: "long", giaVao: 100, sl: 90, tp: 120 };
const queue = { tinHieu: [rec] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "station-ops-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = name => path.join(root, "data", name);
  const put = (name, value) => fs.writeFileSync(data(name), JSON.stringify(value));
  const get = name => JSON.parse(fs.readFileSync(data(name), "utf8"));
  fs.mkdirSync(data(""));
  fs.mkdirSync(path.join(root, "tools"));
  for (const f of fs.readdirSync(__dirname).filter(f => f.endsWith(".js") && !f.startsWith("test-"))) {
    fs.copyFileSync(path.join(__dirname, f), path.join(root, "tools", f));
  }
  fs.symlinkSync(path.resolve(__dirname, "../assets"), path.join(root, "assets"), "dir");
  put(PUBLIC, { capNhat: new Date().toISOString(), tinHieu: [] });
  put(STORE, { keep: "ok", [KEY]: "[]" });
  const options = { cwd: root, encoding: "utf8", timeout: 12000,
    env: { PATH: process.env.PATH, HOME: root } };
  const run = (script, preload) => {
    fs.writeFileSync(path.join(root, "fake.js"), preload);
    const p = spawnSync(process.execPath, ["-r", "./fake.js", "tools/" + script], options);
    assert.ifError(p.error);
    return { code: p.status, log: p.stdout + p.stderr };
  };
  function bridge(responses) {
    const result = run("bridge-browser.js", `
      const replies = ${JSON.stringify(responses)};
      const calls = [];
      let now = Date.now();
      Date.now = () => now;
      Math.random = () => 0.5;
      global.setTimeout = (fn, ms) => { now += ms; return setImmediate(fn); };
      global.fetch = async (url, opts) => {
        calls.push({ url, headers: Object.fromEntries(new Headers(opts.headers)), now });
        const [status, body, headers] = replies.shift() || [400];
        return new Response(body == null ? null : JSON.stringify(body), { status, headers });
      };
      process.on("exit", () => require("fs").writeFileSync("data/calls", JSON.stringify(calls)));
    `);
    return { ...result, calls: get("calls") };
  }
  const connector = path.join(root, "workspace/skills/github-push/bin/gh_push.py");
  fs.mkdirSync(path.dirname(connector), { recursive: true });
  const fakePush = code => fs.writeFileSync(connector, `import sys, time
with open("data/trace", "a") as trace:
    print(*sys.argv[1:], file=trace)
${code}
`);
  const push = () => {
    const p = spawnSync(process.execPath, ["tools/push-247.js"], options);
    assert.ifError(p.error);
    return p.stdout + p.stderr;
  };
  const trace = () => fs.readFileSync(data("trace"), "utf8").trim().split("\n");
  return { data, put, get, run, bridge, fakePush, push, trace, options };
}

test("bridge: 503, 429 rồi 200 — backoff tăng, jitter, Retry-After và ETag qua cron", t => {
  const f = fixture(t);
  const r = f.bridge([[503], [429, null, { "Retry-After": "10" }], [200, queue, { ETag: '"v1"' }]]);
  assert.equal(r.code, 0, r.log);
  assert.equal(r.calls.length, 3);
  assert.ok(r.calls[1].now - r.calls[0].now > 2000);
  assert.ok(r.calls[2].now - r.calls[1].now >= 10000);
  assert.equal(new Set(r.calls.map(c => c.url)).size, 1);
  assert.ok(r.calls[0].headers["user-agent"]);
  assert.deepEqual(JSON.parse(f.get(STORE)[KEY]).map(r => r.id), ["a"]);
  assert.equal(f.get(PUBLIC).tinHieu[0].id, "a");
  const next = f.bridge([[304]]);
  assert.equal(next.code, 0);
  assert.equal(next.calls[0].headers["if-none-match"], '"v1"');
});

test("bridge: Retry-After HTTP-date dài, cả lượt cron sau không gọi lại", t => {
  const f = fixture(t);
  const until = new Date(Date.now() + 600000).toUTCString();
  const r = f.bridge([[429, null, { "retry-after": until }]]);
  assert.equal(r.code, 75);
  assert.match(r.log, /429.*Retry-After/i);
  assert.equal(r.calls.length, 1);
  const next = f.bridge([[200, queue]]);
  assert.equal(next.code, 75);
  assert.equal(next.calls.length, 0);
  assert.equal(f.get(STORE)[KEY], "[]");
});

test("bridge: 503 liên tiếp có giới hạn và nghỉ qua cron", t => {
  const f = fixture(t);
  const r = f.bridge([[503], [503], [503]]);
  assert.equal(r.code, 75);
  assert.equal(r.calls.length, 3);
  assert.ok(r.calls[2].now - r.calls[1].now > r.calls[1].now - r.calls[0].now);
  assert.equal(f.bridge([[503]]).calls.length, 0);
});

test("bridge: không retry lỗi thật, 404 bình thường, sai schema báo lỗi", t => {
  const f = fixture(t);
  const r = f.bridge([[403]]);
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 1);
  assert.equal(f.bridge([[404]]).code, 0);
  assert.equal(f.bridge([[200, {}]]).code, 1);
});

test("bridge: bận khóa hoặc đầy thì không đánh dấu đã nhận hay chốt ETag", t => {
  const f = fixture(t);
  f.put(LOCK, { pid: process.pid, ts: Date.now() });
  const replies = [[200, queue, { ETag: '"new"' }]];
  assert.equal(f.bridge(replies).code, 75);
  assert.equal(f.get(STORE)[KEY], "[]");
  fs.unlinkSync(f.data(LOCK));
  const old = Array.from({ length: 300 }, (_, id) => ({ id: String(id) }));
  f.put(STORE, { [KEY]: JSON.stringify(old) });
  assert.match(f.bridge(replies).log, /KHO ĐẦY/);
  assert.doesNotMatch(f.bridge(replies).log, /KHO ĐẦY/);
  assert.deepEqual(JSON.parse(f.get(STORE)[KEY]), old);
  f.put(STORE, { [KEY]: "[]" });
  const r = f.bridge(replies);
  assert.equal(r.calls[0].headers["if-none-match"], undefined);
  assert.equal(f.get(PUBLIC).tinHieu.length, 1);
});

test("bridge: không ghi đè store hỏng", t => {
  const f = fixture(t);
  f.put(STORE, { [KEY]: "{" });
  assert.equal(f.bridge([[200, queue]]).code, 1);
  assert.equal(f.get(STORE)[KEY], "{");
});

test("bridge: 429 thiếu Retry-After thì nghỉ qua cron, không dồn request", t => {
  const f = fixture(t);
  const r = f.bridge([[429], [200, queue]]);
  assert.equal(r.code, 75);
  assert.equal(r.calls.length, 1);
  assert.equal(f.bridge([[200, queue]]).calls.length, 0);
});

test("bridge: dừng khi kho 1MB dù chưa đủ 300 và không làm mất tín hiệu chờ", t => {
  const f = fixture(t);
  f.put(STORE, { [KEY]: "[]", large: "a".repeat(1024 * 1024) });
  assert.match(f.bridge([[200, queue]]).log, /KHO ĐẦY/);
  assert.equal(f.get(STORE)[KEY], "[]");
  assert.deepEqual(f.get(PUBLIC).tinHieu, []);
  f.put(STORE, { [KEY]: "[]" });
  assert.equal(f.bridge([[200, queue]]).code, 0);
  assert.equal(f.get(PUBLIC).tinHieu.length, 1);
});

for (const status of [401, 403]) {
  test("push: ngắt ngay HTTP " + status + ", một dòng, giữ dữ liệu và nghỉ qua vòng sau", t => {
    const f = fixture(t);
    const payload = f.get(PUBLIC);
    f.fakePush(`print("HTTP Error ${status}: PRIVATE_DETAIL", file=sys.stderr, flush=True)
time.sleep(0.4)
print("retry", file=open("data/retried", "w"))
sys.exit(1)`);
    const log = f.push() + f.push();
    assert.match(log, /PAT thiếu quyền repo hayhahen-ui\/Trade\.2026/);
    assert.equal(log.match(/PAT thiếu quyền/g).length, 1);
    assert.doesNotMatch(log, /PRIVATE_DETAIL/);
    assert.equal(f.trace().length, 1);
    assert.ok(!fs.existsSync(f.data("retried")));
    assert.ok(!fs.existsSync(f.data(STAMP)));
    assert.deepEqual(f.get(PUBLIC), payload);
  });
}

test("push: launcher thoát khi connector còn chạy, chống chạy trùng", async t => {
  const f = fixture(t);
  f.fakePush(`time.sleep(1)
print("done", file=open("data/done", "w"))`);
  const launch = () => spawn(process.execPath, ["tools/push-247.js"], { ...f.options, stdio: "ignore" });
  const first = launch();
  await once(first, "exit");
  const early = !fs.existsSync(f.data("done"));
  await once(launch(), "exit");
  for (let i = 0; i < 80 && !fs.existsSync(f.data(STAMP)); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(early);
  assert.ok(fs.existsSync(f.data(STAMP)));
  assert.equal(f.trace().length, 1);
});

test("push: mỗi capNhat mới đi ngay, gói flow vẫn theo giờ, lỗi thường không chốt stamp", t => {
  const f = fixture(t);
  f.put("flow-247.json", {});
  f.fakePush("sys.exit(1)");
  f.push();
  assert.ok(!fs.existsSync(f.data(STAMP)));
  f.fakePush("sys.exit(0)");
  f.push();
  f.put(PUBLIC, { capNhat: new Date(Date.now() + 900000).toISOString(), tinHieu: [] });
  f.push();
  f.push();
  assert.equal(f.trace().length, 3);
  assert.match(f.trace()[1], /flow-247/);
  assert.match(f.trace()[2], /journal-247/);
  assert.doesNotMatch(f.trace()[2], /flow-247/);
});

test("collector thật: ticker treo, nến lỗi, vẫn ghi payload, đo từng bước và nhả khóa", t => {
  const f = fixture(t);
  f.put(".universe-cache.json", { at: 1, coins: ["BTC"] });
  const r = f.run("collector-247.js", `
    global.fetch = async (url, opts) => {
      if (url.includes("ticker/24hr")) {
        if (!opts?.signal) throw Error("missing signal");
        return new Promise(() => {});
      }
      return new Response(null, { status: 503 });
    };
  `);
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, /universe.*timeout/i);
  assert.match(r.log, /scan.*ms/);
  assert.match(r.log, /store.*ms/);
  assert.equal(f.get(PUBLIC).tram, "collector-247");
  assert.deepEqual(f.get(PUBLIC).vongQuet, ["BTC:LỖI"]);
  assert.equal(f.get(STORE).keep, "ok");
  assert.ok(!fs.existsSync(f.data(LOCK)));
});

test("collector: body treo khi chấm, ngắt từng nguồn, giữ nguyên bản ghi đang chờ", t => {
  const f = fixture(t);
  const pending = Array.from({ length: 10 }, (_, i) => ({
    ...rec, id: "pending" + i, tsVao: Date.now() - 120000, trangThai: "dang_theo_doi",
  }));
  f.put(STORE, { [KEY]: JSON.stringify(pending) });
  f.put(".universe-cache.json", { at: Date.now(), coins: ["BTC"] });
  const r = f.run("collector-247.js", `
    const delay = setTimeout;
    global.setTimeout = (fn, ms) => delay(fn, ms === 5000 || ms === 250 ? 2 : 100);
    global.fetch = async url => {
      if (!/startTime=|after=/.test(url)) return new Response(null, { status: 503 });
      return { ok: true, json: () => new Promise(() => {}) };
    };
  `);
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, /score .*requests=9 timeout=9 skip=21/);
  assert.deepEqual(JSON.parse(f.get(STORE)[KEY]), pending);
  assert.ok(!fs.existsSync(f.data(LOCK)));
});

test("collector: hết ngân sách mạng thì bỏ request mới nhưng vẫn đến bước ghi", t => {
  const f = fixture(t);
  f.put(".universe-cache.json", { at: Date.now(), coins: ["BTC"] });
  const r = f.run("collector-247.js", `
    let now = 0;
    Object.defineProperty(performance, "now", { value: () => now });
    global.fetch = async () => {
      if (now > 0) process.exit(91);
      now += 121000;
      return new Response(null, { status: 503 });
    };
  `);
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, /scan .*requests=0 .*skip=[1-9]/);
  assert.equal(f.get(PUBLIC).tram, "collector-247");
  assert.ok(!fs.existsSync(f.data(LOCK)));
});
