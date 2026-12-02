"use strict";
/* tools/test-p1-step2.js - hoi quy P1 buoc 2 (song song hoa coin: collector-247 + flow-collector + quetTatCa).
   Chay: node tools/test-p1-step2.js (khong can server, khong ghi file)
   Tach ham that chaySongSong tu tools/collector-247.js (giong ham extractFunction cua harness_v2.js)
   roi test: giu thu tu, gioi han dong thoi, loi 1 item khong hong ca nhom. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, ten, chiTiet) {
  if (cond) { pass++; console.log("  PASS " + ten); }
  else { fail++; failures.push(ten); console.log("  FAIL " + ten + (chiTiet != null ? " - " + chiTiet : "")); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Tach nguyen van 1 function tu source (brace-matching), giong harness_v2.js. */
function extractFunction(src, name) {
  let start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error("không tìm thấy " + name);
  if (src.slice(start - 6, start) === "async ") start -= 6; // giữ từ khóa async
  let depthP = 0, i = src.indexOf("(", start);
  for (; i < src.length; i++) {
    if (src[i] === "(") depthP++;
    else if (src[i] === ")") { depthP--; if (!depthP) break; }
  }
  let depth = 0;
  i = src.indexOf("{", i);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}

function loadChaySongSong() {
  const src = extractFunction(read("tools/collector-247.js"), "chaySongSong");
  const ctx = vm.createContext({ console });
  vm.runInContext(src + "\n;globalThis.__ss = chaySongSong;", ctx, { filename: "chaySongSong.js" });
  return ctx.__ss;
}

(async () => {
  console.log("[P1-2] chaySongSong: giu thu tu, gioi han dong thoi, loi 1 item khong hong nhom");
  const chaySongSong = loadChaySongSong();
  ok(typeof chaySongSong === "function", "tach duoc chaySongSong that tu tools/collector-247.js");

  // 1. Giu thu tu ket qua theo items du fn xong nguoc thu tu.
  {
    const out = await chaySongSong(["A", "B", "C", "D", "E"], async (x) => {
      await sleep({ A: 30, B: 20, C: 10, D: 0, E: 25 }[x]);
      return x + "!";
    }, 2);
    ok(out.join(",") === "A!,B!,C!,D!,E!", "ket qua giu dung thu tu items", out.join(","));
  }

  // 2. Gioi han dong thoi: toi da 2 fn chay cung luc, va thuc su song song (>1).
  {
    let dangChay = 0, toiDa = 0, batDau = [];
    const out = await chaySongSong([1, 2, 3, 4, 5, 6], async (x) => {
      dangChay++; if (dangChay > toiDa) toiDa = dangChay;
      batDau.push(x);
      await sleep(20);
      dangChay--;
      return x * 10;
    }, 2);
    ok(toiDa <= 2, "toi da 2 fn dong thoi (gioi han 2)", "toiDa=" + toiDa);
    ok(toiDa > 1, "thuc su chay song song (khong tuan tu)", "toiDa=" + toiDa);
    ok(out.join(",") === "10,20,30,40,50,60", "ket qua dung thu tu khi gioi han 2", out.join(","));
    ok(batDau.join(",") === "1,2,3,4,5,6", "fn bat dau theo thu tu items", batDau.join(","));
  }

  // 3. Chia nhom: 5 items, gioi han 2 -> 3 nhom (2+2+1); nhom sau chi bat dau khi nhom truoc xong.
  {
    const thuTu = [];
    await chaySongSong(["a", "b", "c", "d", "e"], async (x) => {
      thuTu.push("start:" + x);
      await sleep(15);
      thuTu.push("done:" + x);
      return x;
    }, 2);
    const iDoneB = thuTu.indexOf("done:b");
    const iStartC = thuTu.indexOf("start:c");
    const iDoneD = thuTu.indexOf("done:d");
    const iStartE = thuTu.indexOf("start:e");
    ok(iStartC > iDoneB, "nhom 2 (c,d) chi bat dau sau khi nhom 1 (a,b) xong", thuTu.join(","));
    ok(iStartE > iDoneD, "nhom 3 (e) chi bat dau sau khi nhom 2 (c,d) xong", thuTu.join(","));
  }

  // 4. Loi 1 item (tra gia tri loi, khong reject) khong hong cac item khac — mau collector {coin, loi}.
  {
    const out = await chaySongSong(["BTC", "ETH", "SOL"], async (coin) => {
      try {
        if (coin === "ETH") throw new Error("het du lieu");
        return { coin, kq: coin + "-ok" };
      } catch (e) { return { coin, loi: e }; }
    }, 5);
    ok(out.length === 3 && out[0].kq === "BTC-ok" && out[1].loi instanceof Error && out[2].kq === "SOL-ok",
      "1 coin loi van tra du ket qua 3 coin, dung thu tu", JSON.stringify(out.map((r) => r.coin)));
  }

  // 5. Ranh gioi: danh sach rong va gioi han lon hon so items.
  {
    ok((await chaySongSong([], async (x) => x, 5)).length === 0, "danh sach rong -> []");
    const out = await chaySongSong(["x", "y"], async (v) => v.toUpperCase(), 10);
    ok(out.join(",") === "X,Y", "gioi han > so items -> 1 nhom duy nhat", out.join(","));
  }

  // 6. Mau quetTatCa (app.js): chunk allSettled voi quetCoin mock — toi da 6 dong thoi, du 15 coin.
  {
    let dangChay = 0, toiDa = 0, daQuet = 0;
    const QUET_SONG_SONG = 6;
    const coins = Array.from({ length: 15 }, (_, i) => "C" + (i + 1));
    for (let i = 0; i < coins.length; i += QUET_SONG_SONG) {
      await Promise.allSettled(coins.slice(i, i + QUET_SONG_SONG).map(async (coin) => {
        dangChay++; if (dangChay > toiDa) toiDa = dangChay;
        await sleep(10);
        dangChay--; daQuet++;
        return coin;
      }));
    }
    ok(daQuet === 15, "quet du 15 coin", "daQuet=" + daQuet);
    ok(toiDa <= 6 && toiDa > 1, "toi da 6 coin dong thoi, thuc su song song", "toiDa=" + toiDa);
  }

  // 7. Mau flow-collector: fetch song song tra rows nguoc thu tu -> ghi kho theo thu tu COINS.
  {
    const COINS = ["BTC", "ETH", "SOL"];
    const fetchMock = async (coin) => {
      await sleep({ BTC: 30, ETH: 10, SOL: 20 }[coin]);
      return { coin, rows: [coin + "-1", coin + "-2"], maxId: coin + "-max" };
    };
    const ketQua = await chaySongSong(COINS, fetchMock, 5);
    const st = { whales: [], last: {} };
    for (const { coin, rows, maxId } of ketQua) {
      for (const r of rows) st.whales.push(r);
      st.last["okxT" + coin] = maxId;
    }
    ok(st.whales.join(",") === "BTC-1,BTC-2,ETH-1,ETH-2,SOL-1,SOL-2",
      "ghi kho theo thu tu COINS du fetch xong nguoc thu tu", st.whales.join(","));
    ok(st.last.okxTBTC === "BTC-max" && st.last.okxTETH === "ETH-max" && st.last.okxTSOL === "SOL-max",
      "st.last dung cho tung coin", JSON.stringify(st.last));
  }

  console.log(`\nP1-2: ${pass} pass, ${fail} fail${fail ? " - " + failures.join("; ") : ""}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("P1-2 crash:", e); process.exit(1); });
