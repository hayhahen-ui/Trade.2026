"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dot = require("../exception/news-dot.js");
const watcher = require("../exception/watcher.js");
const { formatHeadsUp } = require("../exception/message.js");
const { readJsonl, appendJsonl } = require("../exception/log.js");
const notify = require("../exception/notify.js");
const candles = require("../exception/testdata/case-night-15m-okx.json");
const config = require("../exception/config.json");
const cfg = { ...config, EXCEPTION_ENABLED: true };
const fixture = path.join(__dirname, "../data/exception/extra-alerts.dot.json");
const ts = candles.BTC[84].ts * 1000;
const { events } = dot.loadDotNews(fixture);
const ids = (rows) => rows.map((row) => row.id);
const id = (n) => "DOT-20261125-00" + n;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dot-news-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tickAt(index, rows, config = cfg, state = watcher.freshState(ts)) {
  const series = Object.fromEntries(cfg.coins.map((c) => [c, candles[c].slice(0, index + 1)]));
  return watcher.processTick(state, series, null, config, {
    nowMs: candles.BTC[index].ts * 1000 + 900000, cal: null, dotNews: { events: rows },
  });
}

test("loader counts malformed JSON and schema errors, preserves duplicate IDs", (t) => {
  const file = path.join(tempDir(t), "news");
  assert.deepEqual(dot.loadDotNews(file), { events: [], skipped: 0 });
  const [row] = readJsonl(fixture);
  const bad = [null, { ...row, tsMs: "1" }, { ...row, coins: [] }, { ...row, mucDo: 4 },
    { ...row, nguon: "https://" }, { ...row, doTinCay: undefined }];
  const normalized = { ...row, coins: ["btc"] };
  for (const item of [normalized, ...bad, normalized]) appendJsonl(file, item);
  fs.appendFileSync(file, "\n{\n");
  const loaded = dot.loadDotNews(file);
  assert.equal(loaded.skipped, bad.length + 1);
  assert.deepEqual(ids(loaded.events), [row.id, row.id]);
  assert.deepEqual(loaded.events[0], events[0]);
  assert.deepEqual(Object.keys(events[0]).sort(),
    ["id", "tsMs", "loaiSuKien", "coins", "mucDo", "tomTat", "nguon", "doTinCay"].sort());
});

test("past window includes both endpoints, ALL and matching symbols only", () => {
  assert.deepEqual(ids(dot.findRelevant(events, ts, 60, ["btc"])), [id(3), id(1)]);
  assert.deepEqual(ids(dot.findRelevant(events, ts, 60, ["usdc"])), [id(7), id(3)]);
  assert.deepEqual(ids(dot.findRelevant(events, ts, 60, ["SOL"])), [id(3), id(4)]);
  assert.equal(dot.isRelevantForCoin({ coins: ["all"] }, "eth"), true);
  assert.deepEqual(dot.findRelevant(events, ts, 60, []), []);
});

test("price alert attaches sorted events at candle open and respects configured window", () => {
  const [alert] = tickAt(84, events).alerts;
  assert.equal(alert.tsMs, ts);
  assert.deepEqual(ids(alert.dotNews), [id(2), id(3), id(4), id(1)]);
  const narrow = { ...cfg, gate: { ...cfg.gate, newsWindowMin: 22 } };
  assert.deepEqual(tickAt(84, events, narrow).alerts[0].dotNews, []);
  assert.deepEqual(tickAt(80, events).alerts, []);
  const first = tickAt(84, []);
  assert.deepEqual(tickAt(84, events, cfg, first.state).alerts, []);
});

test("Tin nóng immediately follows Tin, including with multiple TE events", () => {
  const [alert] = tickAt(84, events).alerts;
  for (const newsEvents of [[], [{ Event: "GDP", _ts: ts }, { Event: "PCE", _ts: ts }]]) {
    const base = { ...alert, newsEvents, dotNews: [] };
    const original = formatHeadsUp(base).split("\n");
    assert.ok(original.every((line) => !line.startsWith("Tin nóng:")));
    const lines = formatHeadsUp({ ...base, dotNews: alert.dotNews }).split("\n");
    const afterTE = original.findIndex((line) => line.startsWith("Tin:")) + 1;
    assert.ok(afterTE > 0);
    assert.deepEqual(lines.splice(afterTE, 1),
      ["Tin nóng: [★★★] Bản tin mô phỏng 002 — example.org (-23ph) (+3 tin nóng khác trong ±60 ph)"]);
    assert.deepEqual(lines, original);
  }
  alert.dotNews = [{ ...events[0], tsMs: ts, tomTat: "Một\r\nhai\nba\rbốn" }];
  assert.equal(formatHeadsUp(alert).split("\n").pop(), "Tin nóng: [★] Một hai ba bốn — example.org (0ph)");
});

test("running watcher reloads on size or mtime, retains good data and retries failed reads", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "news");
  const paths = { dotNews: file, stateFile: path.join(dir, "state"), headsUpLog: path.join(dir, "alerts") };
  const mem = { series15: {}, series1m: {}, cal: null };
  let state = watcher.freshState(ts);
  let index = 84;
  t.mock.method(Date, "now", () => candles.BTC[index].ts * 1000 + 900000);
  t.mock.method(globalThis, "fetch", async (url) => {
    const q = new URL(url).searchParams;
    const bars = q.get("interval") === "15m" ? candles[q.get("symbol").slice(0, -4)].slice(0, index + 1) : [];
    return { json: async () => bars.map((b) => [b.ts * 1000, b.open, b.high, b.low, b.close, b.vol, b.ts * 1000 + 899999]) };
  });
  const dispatch = t.mock.method(notify, "dispatch", async () => []);
  const reads = t.mock.method(dot, "loadDotNews");
  const warnings = t.mock.method(console, "warn", () => {});
  const poll = async () => { state = await watcher.tick({ ...cfg, paths }, mem, state, []); };
  await poll();
  assert.deepEqual(readJsonl(paths.headsUpLog)[0].dotNews, []);
  fs.writeFileSync(file, "{");
  await poll();
  assert.deepEqual(mem.dotNews.events, []);
  assert.equal(warnings.mock.callCount(), 1);
  fs.copyFileSync(fixture, file);
  const fixed = new Date(ts);
  fs.utimesSync(file, fixed, fixed);
  await poll();
  assert.deepEqual(mem.dotNews.events, events);
  const n = reads.mock.callCount();
  await poll();
  assert.equal(reads.mock.callCount(), n);

  index = 85; // Next real candle reverses direction and can fire within cooldown.
  const latest = { ...events[0], id: id(8), tsMs: candles.BTC[index].ts * 1000 };
  appendJsonl(file, latest);
  fs.utimesSync(file, fixed, fixed); // Size alone changed.
  await poll();
  const alerts = readJsonl(paths.headsUpLog).filter((r) => r.kind === "alert");
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts[1].dotNews[0], latest);
  assert.equal(dispatch.mock.calls[1].arguments[0].text, alerts[1].text);
  assert.match(alerts[1].text, /Tin nóng: \[★\].*example\.org \(0ph\)/);

  const valid = fs.readFileSync(file);
  const changed = valid.toString().replace(latest.id, id(9));
  fs.writeFileSync(file, changed);
  fs.utimesSync(file, new Date(ts + 1000), new Date(ts + 1000)); // Same size, new mtime.
  await poll();
  assert.equal(mem.dotNews.events.at(-1).id, id(9));
  fs.writeFileSync(file, "{\n" + valid); // A bad row before the new valid event.
  fs.utimesSync(file, fixed, fixed);
  await poll();
  assert.deepEqual(mem.dotNews, { events: [...events, latest], skipped: 1 });
  assert.match(warnings.mock.calls.at(-1).arguments[0], /skipped 1 invalid row/);
  const mixedReads = reads.mock.callCount();
  await poll();
  assert.equal(reads.mock.callCount(), mixedReads);

  fs.writeFileSync(file, changed);
  reads.mock.mockImplementationOnce(() => { throw new Error("simulated read failure"); });
  await poll();
  assert.equal(mem.dotNews.events.at(-1).id, id(8));
  await poll(); // Retry without any further change to size or mtime.
  assert.equal(mem.dotNews.events.at(-1).id, id(9));
  fs.unlinkSync(file);
  await poll();
  assert.equal(mem.dotNews.events.at(-1).id, id(9));
  assert.equal(warnings.mock.callCount(), 4);
});
