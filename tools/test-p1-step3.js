"use strict";
/* P1 Step 3 — append-only kho flow: test hồi quy cho tools/flow-store.js
 * + wiring text-check cho 4 consumer. Chạy: node tools/test-p1-step3.js
 * (không cần mạng, không đụng store thật). */
const fs = require("fs");
const os = require("os");
const path = require("path");

let pass = 0, fail = 0;
function ok(cond, ten, chiTiet) {
  if (cond) { pass++; console.log(`  ✅ ${ten}`); }
  else { fail++; console.log(`  ❌ ${ten}${chiTiet ? " — " + chiTiet : ""}`); }
}
const ROOT = path.join(__dirname, "..");
const { docKhoFlow, ghiThemStore } = require("./flow-store");
const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), "flowstore-"));
const khoPath = path.join(tmpd, ".flow-247-store.json");

const W = (id, coin, usd, ts) => ({ id, san: "OKX", coin, price: 67000, qty: 2, usd, side: "BUY", ts });
const L = (id, coin, usd, ts, huong) => ({ id, san: "OKX", coin, price: 67000, qty: 1, usd, huong, ts });

console.log("\n[1] docKhoFlow đọc file JSON cũ");
const legacy = { last: { okxTBTC: 100, hlTETH: 5 }, whales: [W("okx-BTC-1", "BTC", 150000, 1000), W("hl-ETH-2", "ETH", 200000, 2000)], liqs: [L("okxl-3000-BTC-1", "BTC", 50000, 3000, "LONG")] };
fs.writeFileSync(khoPath, JSON.stringify(legacy));
const doc1 = docKhoFlow(khoPath);
ok(doc1 && doc1.whales.length === 2 && doc1.liqs.length === 1, "JSON cũ: đủ 2 whales + 1 liq");
ok(doc1.last.okxTBTC === 100 && doc1.last.hlTETH === 5, "JSON cũ: con trỏ last giữ nguyên");
ok(doc1.whales[0].id === "okx-BTC-1" && doc1.whales[0].san === "OKX", "JSON cũ: field bản ghi không đổi");

console.log("\n[2] append nhiều vòng rồi đọc lại đủ dữ liệu");
const st1 = { last: { okxTBTC: 102, hlTETH: 5 }, whales: [...legacy.whales, W("okx-BTC-3", "BTC", 120000, 3000), W("okx-BTC-4", "BTC", 130000, 4000)], liqs: legacy.liqs };
ok(ghiThemStore(khoPath, st1, { whales: st1.whales.slice(-2), liqs: [] }) === true, "vòng 1: ghiThemStore trả true");
const raw1 = fs.readFileSync(khoPath, "utf8");
ok(raw1.startsWith('{"t":"w"'), "vòng 1: file đã là JSONL (dòng đầu là {\"t\":\"w\"...)");
const doc2 = docKhoFlow(khoPath);
ok(doc2.whales.length === 4 && doc2.liqs.length === 1, "vòng 1: đọc lại đủ 4 whales + 1 liq (cũ + mới)");
ok(doc2.last.okxTBTC === 102, "vòng 1: last mới thắng (102)");
let st = doc2;
for (let v = 2; v <= 4; v++) {
  const wMoi = W(`okx-BTC-${10 + v}`, "BTC", 100000 + v, 5000 + v);
  const lMoi = L(`okxl-${4000 + v}-BTC-1`, "BTC", 60000 + v, 6000 + v, "SHORT");
  st = { last: { ...st.last, okxTBTC: 102 + v }, whales: [...st.whales, wMoi], liqs: [...st.liqs, lMoi] };
  ok(ghiThemStore(khoPath, st, { whales: [wMoi], liqs: [lMoi] }) === true, `vòng ${v}: ghiThemStore trả true`);
}
const doc3 = docKhoFlow(khoPath);
ok(doc3.whales.length === 7 && doc3.liqs.length === 4, "vòng 2-4: đọc lại đủ 7 whales + 4 liqs");
ok(doc3.last.okxTBTC === 106, "vòng 2-4: last cuối = 106");
ok(JSON.stringify(doc3.whales.map((r) => r.id)) === JSON.stringify(["okx-BTC-1", "hl-ETH-2", "okx-BTC-3", "okx-BTC-4", "okx-BTC-12", "okx-BTC-13", "okx-BTC-14"]), "thứ tự cũ→mới giữ nguyên");
ok(!("t" in doc3.whales[0]) && !("t" in doc3.liqs[0]), "bản ghi đọc lại không còn field t (chỉ dùng trong file)");

console.log("\n[3] append-only: file chỉ tăng đúng cỡ dòng mới");
const truoc = fs.statSync(khoPath).size;
const wMoi = W("okx-ETH-99", "ETH", 110000, 9000);
const st4 = { last: { ...doc3.last }, whales: [...doc3.whales, wMoi], liqs: doc3.liqs };
ok(ghiThemStore(khoPath, st4, { whales: [wMoi], liqs: [] }) === true, "append 1 whale trả true");
const sau = fs.statSync(khoPath).size;
const dongMoi = JSON.stringify({ t: "w", ...wMoi }) + "\n" + JSON.stringify({ t: "last", last: st4.last }) + "\n";
ok(sau - truoc === Buffer.byteLength(dongMoi, "utf8"), `file tăng đúng ${sau - truoc} byte = cỡ dòng mới + dòng last (không ghi đè toàn bộ)`);

console.log("\n[4] dedup: trùng id + dòng cuối dở do crash");
fs.appendFileSync(khoPath, '{"t":"w","id":"okx-BTC-1","san":"OKX","coin":"BTC","price":1,"qty":1,"usd":999,\n');
const doc4 = docKhoFlow(khoPath);
ok(doc4.whales.length === 8 && doc4.liqs.length === 4, "dòng cuối dở bị bỏ qua, đủ 8 whales + 4 liqs");
ok(doc4.whales.find((r) => r.id === "okx-BTC-1").usd === 150000, "trùng id: giữ bản đầu (usd 150000), không ghi đè bằng bản trùng");
fs.appendFileSync(khoPath, JSON.stringify({ t: "w", ...W("okx-BTC-1", "BTC", 999999, 9999) }) + "\n");
const doc5 = docKhoFlow(khoPath);
ok(doc5.whales.length === 8 && doc5.whales.find((r) => r.id === "okx-BTC-1").usd === 150000, "dòng trùng id hợp lệ vẫn bị loại khi replay");

console.log("\n[5] file thiếu / hỏng / rỗng");
ok(docKhoFlow(path.join(tmpd, "khong-co.json")) === null, "file thiếu → null");
fs.writeFileSync(khoPath, "không phải json\ncũng không phải jsonl\n");
ok(docKhoFlow(khoPath) !== null && docKhoFlow(khoPath).whales.length === 0, "file rác toàn dòng hỏng → store rỗng (không throw)");
fs.writeFileSync(khoPath, "");
const docRong = docKhoFlow(khoPath);
ok(docRong && docRong.whales.length === 0 && docRong.liqs.length === 0 && Object.keys(docRong.last).length === 0, "file rỗng → store rỗng");
ok(ghiThemStore(khoPath, { last: { okxTBTC: 1 }, whales: [W("okx-BTC-1", "BTC", 150000, 1000)], liqs: [] }, { whales: [W("okx-BTC-1", "BTC", 150000, 1000)], liqs: [] }) === true, "ghi vào file rỗng trả true");

console.log("\n[6] wiring: consumer dùng flow-store, không còn JSON.parse kho");
const doc = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const fc = doc("tools/flow-collector.js");
ok(fc.includes('require("./flow-store")') && fc.includes("ghiThemStore(STORE_PATH, st,"), "flow-collector: require flow-store + gọi ghiThemStore");
ok(!/napStore\(\) \{\n  try \{ return JSON\.parse/.test(fc), "flow-collector: napStore không còn JSON.parse toàn file");
const cc = doc("tools/collector-247.js");
ok(cc.includes('require("./flow-store")') && cc.includes("sandbox.__docKhoFlow = () => docKhoFlow(FLOW_STORE_PATH);"), "collector-247: __docKhoFlow qua docKhoFlow");
ok(!cc.includes("JSON.parse(fs.readFileSync(FLOW_STORE_PATH"), "collector-247: không còn JSON.parse kho flow");
const sn = doc("tools/snapshot-12h.js");
ok(sn.includes("docKhoFlow(STORE)"), "snapshot-12h: đọc store qua docKhoFlow");
const sr = doc("tools/station-run.js");
ok(sr.includes("docKhoFlow(FLOW_STORE)"), "station-run: bước 6 đọc kho qua docKhoFlow");
ok(typeof require("./flow-collector").luuStore === "function", "flow-collector: luuStore vẫn export (primitive ghi đè cho compaction)");

console.log("\n[7] B-20: meta.bytes 1 lần ghi = stat cũ");
const payload = { tram: "flow-247", capNhat: "2026-12-02T00:00:00.000Z", nguon: ["OKX", "Hyperliquid"], nguong: 100000, whales: [W("okx-BTC-1", "BTC", 150000, 1000)], liqs: [] };
const pubPath = path.join(tmpd, "flow-247.json");
fs.writeFileSync(pubPath, JSON.stringify(payload));
const statCu = fs.statSync(pubPath).size;
const bytesMoi = Buffer.byteLength(JSON.stringify(payload), "utf8");
ok(bytesMoi === statCu, `meta.bytes mới (${bytesMoi}) = stat file chưa meta (${statCu})`);
payload.meta = { bytes: bytesMoi, storeBytes: 0, whales: 1, liqs: 0, hetBoNho: false, chinhSach: "không tự xóa; đầy 50MB thì dừng ghi và nhắc user", chuThich: "x" };
fs.writeFileSync(pubPath, JSON.stringify(payload));
const docPub = JSON.parse(fs.readFileSync(pubPath, "utf8"));
ok(docPub.meta.bytes === statCu && fs.statSync(pubPath).size > statCu, "payload 1 lần ghi: meta.bytes giữ số cũ, file gồm meta nên lớn hơn");

console.log("\n[8] kho cũ có id trùng: di trú xong đọc lại chỉ giữ 1 bản (sửa của Muse)");
const dup = { last: {}, whales: [], liqs: [L("okxl-100-BTC-1", "BTC", 1000, 100, "LONG"), L("okxl-100-BTC-1", "BTC", 1000, 100, "LONG"), L("okxl-101-BTC-1", "BTC", 2000, 200, "SHORT")] };
fs.writeFileSync(khoPath, JSON.stringify(dup));
ok(ghiThemStore(khoPath, { last: {}, whales: [], liqs: dup.liqs }, { whales: [], liqs: [] }) === true, "di trú kho có trùng trả true");
const doc8 = docKhoFlow(khoPath);
ok(doc8.liqs.length === 2, "đọc lại: 3 dòng trùng id còn 2 (giữ bản đầu, bỏ trùng)");
ok(doc8.liqs[0].id === "okxl-100-BTC-1" && doc8.liqs[1].id === "okxl-101-BTC-1", "thứ tự + id giữ nguyên sau dedup");

fs.rmSync(tmpd, { recursive: true, force: true });
console.log(`\nKết quả: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
