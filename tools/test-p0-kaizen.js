"use strict";
/* tools/test-p0-kaizen.js - hoi quy P0 (K1 A7, K2 A6, K4 A3, K5 A5/A8/A9).
   Chay: node tools/test-p0-kaizen.js  (khong can server, khong ghi file)
   Nap assets/js/utils.js + assets/js/journal.js vao vm, giong tools/harness_v2.js. */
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

function makeStore() {
  const mem = new Map();
  return {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
  };
}

function loadJournal() {
  const ls = makeStore();
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: ls,
    btoa: (s) => Buffer.from(String(s), "utf8").toString("base64"),
    atob: (s) => Buffer.from(String(s), "base64").toString("utf8"),
  });
  vm.runInContext(read("assets/js/utils.js"), ctx, { filename: "utils.js" });
  vm.runInContext(read("assets/js/journal.js"), ctx, { filename: "journal.js" });
  vm.runInContext("globalThis.__P0__ = { JOURNAL, thongKeJournal, TRANG_THAI_JOURNAL, lamTron, chamDiemLenh };", ctx);
  return { api: ctx.__P0__, ls };
}

console.log("[K1] A7 - tong thang (R>0) == tong thang cac bucket");
{
  const { api } = loadJournal();
  const rec = (id, coin, side, trangThai, r, diem, phien) => ({
    id, coin, side, loai: "that", tsVao: 1796000000000, trangThai,
    ketQua: r == null ? null : { r }, diem, phien,
  });
  const ds = [
    rec("t1", "PEPE", "long", "het_han", 0.5, 80, "us"),
    rec("t2", "XRP", "long", "het_han", 0.3, 75, "eu"),
    rec("t3", "BTC", "long", "het_han", -0.4, 85, "us"),
    rec("t4", "ETH", "short", "thang", 2, 90, "asia"),
    rec("t5", "SOL", "short", "thua", -1, 70, "us"),
    rec("t6", "DOGE", "long", "het_han", 0, 72, "eu"),
    rec("t7", "ADA", "long", "dang_theo_doi", null, 78, "us"),
    rec("t8", "ZEC", "long", "het_han", 0.8, 88, "eu"),
  ];
  ds[7].loai = "giay";
  const st = api.thongKeJournal(ds);
  const sum = (b) => Object.values(b).reduce((s, x) => s + x.thang, 0);
  ok(st.tong === 7, "A7: tong dem dung (7 that, 1 giay tach rieng)", "tong=" + st.tong);
  ok(st.xong === 6, "A7: xong=6 (tru dang_theo_doi + giay)", "xong=" + st.xong);
  ok(st.thang === 3, "A7: tong thang=3 (2 het_han R>0 + 1 thang)", "thang=" + st.thang);
  ok(st.thua === 3, "A7: tong thua=3 (2 R<0 + 1 R=0)", "thua=" + st.thua);
  ok(st.winRate === 50, "A7: winRate=50", "winRate=" + st.winRate);
  ok(sum(st.theo.side) === st.thang, "A7: tong thang bucket side == tong thang", "side=" + sum(st.theo.side));
  ok(sum(st.theo.coin) === st.thang, "A7: tong thang bucket coin == tong thang", "coin=" + sum(st.theo.coin));
  ok(sum(st.theo.nhomDiem) === st.thang, "A7: tong thang bucket nhomDiem == tong thang", "nhomDiem=" + sum(st.theo.nhomDiem));
  ok(sum(st.theo.phien) === st.thang, "A7: tong thang bucket phien == tong thang", "phien=" + sum(st.theo.phien));
  ok(st.theo.side.long.thang === 2, "A7: bucket long thang=2 (het_han long lai duoc tinh)", "long.thang=" + st.theo.side.long.thang);
  ok(st.theo.side.long.wr === 50, "A7: bucket long wr=50 (khong con 0%)", "long.wr=" + st.theo.side.long.wr);
  ok(st.theo.nhomDiem["70–84"].thang === 2, "A7: bucket 70-84 thang=2", JSON.stringify(st.theo.nhomDiem["70–84"]));
  ok(st.theo.nhomDiem["85–100"].thang === 1, "A7: bucket 85-100 thang=1", JSON.stringify(st.theo.nhomDiem["85–100"]));
}

console.log("[K2] A6 - TRANG_THAI_JOURNAL co khoa khong_hop_le");
{
  const { api } = loadJournal();
  const map = api.TRANG_THAI_JOURNAL;
  const canCo = ["dang_theo_doi", "thang", "thua", "het_han", "khong_ro", "khong_hop_le", "thieu_du_lieu"];
  for (const k of canCo) {
    ok(Array.isArray(map[k]) && typeof map[k][0] === "string" && map[k][0] !== "" && map[k][0] !== "?",
      "A6: map co nhan cho trang thai " + k, JSON.stringify(map[k]));
  }
  ok(map["khong_hop_le"][1] === "muted", "A6: khong_hop_le dung class muted", JSON.stringify(map["khong_hop_le"]));
}

console.log("[K4] A3 - RR luu tinh lai tu gia da lam tron");
{
  const { api, ls } = loadJournal();
  const lamTron = api.lamTron;
  // Truong hop that: so lieu that lay tu ban ghi live PEPE-long-1795919879247
  // (giaVaoKeHoach 0.00000338, sl 0.00000333, tp 0.00000347, rr luu 2, tinh lai 1.80).
  const planPepe = {
    side: "long",
    entry: lamTron(0.00000338), sl: lamTron(0.00000333), tp1: lamTron(0.00000347),
    rr1: 2,
  };
  const recPepe = api.JOURNAL.ghiNhan({
    coin: "PEPE", verdict: "LONG", score: 70, time: 1795919879247,
    plan: planPepe, phase: "alert_ready", htf: { bias: "bullish" }, killzone: { ten: "London KZ" },
  });
  ok(recPepe !== null, "A3: ghiNhan PEPE thanh cong", recPepe ? recPepe.id : "null");
  if (recPepe) {
    const rrTinhLai = +(Math.abs(recPepe.tp - recPepe.giaVao) / Math.abs(recPepe.giaVao - recPepe.sl)).toFixed(2);
    ok(recPepe.rr === 1.8, "A3: RR luu = 1.8 (tinh lai tu gia da lam tron), khong phai 2", "rr=" + recPepe.rr);
    ok(Math.abs(recPepe.rr - rrTinhLai) <= 0.01, "A3: |RR luu - RR tinh lai| <= 0.01", "luu=" + recPepe.rr + " tinhLai=" + rrTinhLai);
  }
  // Truong hop phan ky cuc doan: rr1 (chua lam tron) = 2.01 nhung tinh lai tu gia lam tron = 2.75.
  const planLech = {
    side: "long",
    entry: lamTron(0.0000030049), sl: lamTron(0.0000029551), tp1: lamTron(0.0000031051),
    rr1: 2.01,
  };
  const recLech = api.JOURNAL.ghiNhan({
    coin: "XRP", verdict: "LONG", score: 85, time: 1795919879250,
    plan: planLech, phase: "alert_ready", htf: { bias: "bullish" }, killzone: { ten: "London KZ" },
  });
  ok(recLech !== null, "A3: ghiNhan XRP lech thanh cong", recLech ? recLech.id : "null");
  if (recLech) {
    ok(recLech.rr === 2.75, "A3: RR luu = 2.75 (tinh lai), khong phai rr1=2.01", "rr=" + recLech.rr);
  }
  // Truong hop thuong (khong lech): RR giu nguyen.
  const recThuong = api.JOURNAL.ghiNhan({
    coin: "BTC", verdict: "LONG", score: 80, time: 1795919879255,
    plan: { side: "long", entry: 100, sl: 98, tp1: 104, rr1: 2 },
    phase: "alert_ready", htf: { bias: "bullish" }, killzone: { ten: "London KZ" },
  });
  ok(recThuong !== null && recThuong.rr === 2, "A3: RR thuong van = 2", "rr=" + (recThuong && recThuong.rr));
  // GhiNhanGiay cung tinh lai RR.
  ls.clear();
  const recGiay = api.JOURNAL.ghiNhanGiay({
    coin: "PEPE", verdict: "LONG", score: 65, time: 1795919879260,
    plan: planPepe, phase: "alert_ready", htf: { bias: "bullish" }, killzone: { ten: "London KZ" },
  }, "2026-12-02");
  ok(recGiay !== null && recGiay.rr === 1.8, "A3: ghiNhanGiay RR luu = 1.8", "rr=" + (recGiay && recGiay.rr));
}

console.log("[K5] A5/A8/A9 - bat bien dung cua chamDiemLenh");
{
  const { api } = loadJournal();
  const cham = api.chamDiemLenh;
  const nen = (o, h, l, c, t) => ({ openTime: t, open: o, high: h, low: l, close: c });
  // A5: entry mo phong ngoai bracket => khong_hop_le (ca long lan short).
  const k5a = cham([nen(100, 101, 99, 100.5, 1)], { side: "long", entry: 97, sl: 98, tp: 104 });
  ok(k5a.ketQua === "khong_hop_le", "A5: long entry 97 < sl 98 => khong_hop_le", "ketQua=" + k5a.ketQua);
  ok(k5a.r === null, "A5: khong_hop_le co r=null", "r=" + k5a.r);
  const k5b = cham([nen(100, 101, 99, 100.5, 1)], { side: "short", entry: 103, sl: 102, tp: 96 });
  ok(k5b.ketQua === "khong_hop_le", "A5: short entry 103 > sl 102 => khong_hop_le", "ketQua=" + k5b.ketQua);
  // A8: gap qua SL => thua voi R <= -1 (khong phai -1).
  const k8 = cham(
    [nen(100, 101, 99, 100.5, 1), nen(96, 96.5, 95, 95.5, 2)],
    { side: "long", entry: 100, sl: 98, tp: 104 }
  );
  ok(k8.ketQua === "thua", "A8: gap qua SL => thua", "ketQua=" + k8.ketQua);
  ok(k8.r === -2, "A8: gap qua SL cho r = -2 (R <= -1, khong chan duoi)", "r=" + k8.r);
  ok(k8.r < -1, "A8: r < -1", "r=" + k8.r);
  ok(k8.netR < k8.r, "A8: netR < r (chi phi > 0)", "netR=" + k8.netR + " r=" + k8.r);
  // Doi chung: cham SL binh thuong (khong gap) => r = -1 dung.
  const k8c = cham(
    [nen(100, 101, 97.5, 99, 1)],
    { side: "long", entry: 100, sl: 98, tp: 104 }
  );
  ok(k8c.ketQua === "thua" && k8c.r === -1, "A8: cham SL binh thuong => r = -1", "r=" + k8c.r);
  // A9: R thang tinh tu entry MO PHONG, khong phai rr ke hoach.
  const k9 = cham(
    [nen(100.5, 104.5, 100, 103, 1)],
    { side: "long", entry: 100.5, sl: 98, tp: 104 }
  );
  ok(k9.ketQua === "thang", "A9: cham TP => thang", "ketQua=" + k9.ketQua);
  ok(k9.r === 1.4, "A9: R thang = |TP - entry mo phong| / risk = 1.4, khong phai rr ke hoach 2", "r=" + k9.r);
  ok(k9.netR === 1.34, "A9: netR = 1.34 (tru phi/truot)", "netR=" + k9.netR);
}

console.log(`\nP0 kaizen: ${pass} pass, ${fail} fail`);
if (fail) { console.log("FAIL: " + failures.join("; ")); process.exit(1); }
