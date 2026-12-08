"use strict";
const log = require("./log.js");

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function parseEvent(row) {
  if (!row || !Number.isFinite(row.tsMs) || !Number.isInteger(row.mucDo) ||
      row.mucDo < 1 || row.mucDo > 3) return null;
  const { id, tsMs, loaiSuKien, mucDo, tomTat, nguon, doTinCay } = row;
  if (![id, loaiSuKien, tomTat, nguon, doTinCay].every(nonEmpty)) return null;
  if (!Array.isArray(row.coins) || !row.coins.length || !row.coins.every(nonEmpty)) return null;
  if (!nguon.startsWith("https://") || !URL.canParse(nguon)) return null;
  const coins = row.coins.map((coin) => coin.trim().toUpperCase());
  return { id, tsMs, loaiSuKien, coins, mucDo, tomTat, nguon, doTinCay };
}

function loadDotNews(filePath) {
  let skipped = 0;
  const rows = log.readJsonl(filePath, () => { skipped++; });
  const events = [];
  for (const row of rows) {
    const event = parseEvent(row);
    if (event) events.push(event);
    else skipped++;
  }
  return { events, skipped };
}

function isRelevantForCoin(ev, coin) {
  const symbol = coin.toUpperCase();
  return ev.coins.some((entry) => {
    const normalized = entry.toUpperCase();
    return normalized === "ALL" || normalized === symbol;
  });
}

function findRelevant(events, tsMs, windowMin, coins) {
  const start = tsMs - windowMin * 60000;
  // Watcher alerts carry { coin, chgPct, volX, close }; callers can also pass symbols.
  const symbols = coins.map((item) => typeof item === "string" ? item : item.coin);
  return events.filter((ev) => ev.tsMs >= start && ev.tsMs <= tsMs &&
    symbols.some((coin) => isRelevantForCoin(ev, coin)))
    .sort((a, b) => b.tsMs - a.tsMs || b.mucDo - a.mucDo || a.id.localeCompare(b.id));
}

module.exports = { loadDotNews, findRelevant, isRelevantForCoin };
