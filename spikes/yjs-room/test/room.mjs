// usage: node test/room.mjs <host> <phase>   (phase: first | quick | after-sleep | after-deploy)
import * as Y from "yjs";
import WebSocket from "ws";
import YProvider from "y-partyserver/provider";

const host = process.argv[2];
const phase = process.argv[3] ?? "first";
const room = process.argv[4] ?? "spike-room";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXPECT = "0123456789".repeat(20); // 200 characters

function client() {
  const doc = new Y.Doc();
  const provider = new YProvider(host, room, doc, { WebSocketPolyfill: WebSocket, party: "room", disableBc: true, protocol: host.startsWith("localhost") ? "ws" : "wss" });
  return { doc, provider, text: doc.getText("t") };
}
const synced = (c) => new Promise((res, rej) => { if (c.provider.synced) return res(); const t = setTimeout(() => rej(new Error("sync timeout")), 15000); c.provider.on("sync", (s) => { if (s) { clearTimeout(t); res(); } }); });
let failed = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`); if (!ok) failed++; };

if (phase === "quick") {
  // write and disconnect well before the 2 s debounce
  const a = client();
  await synced(a);
  a.text.insert(0, EXPECT);
  await sleep(300);
  a.provider.destroy();
  await sleep(500);
} else if (phase === "first") {
  const a = client(), b = client();
  await Promise.all([synced(a), synced(b)]);
  a.text.insert(0, EXPECT);
  const t0 = Date.now();
  let seen = -1;
  while (Date.now() - t0 < 2000) { if (b.text.toString() === EXPECT) { seen = Date.now() - t0; break; } await sleep(20); }
  check("B sees A's 200 chars within 2 s", seen >= 0, `(${seen} ms)`);
  await sleep(3000); // let the 2 s debounce save run
  a.provider.destroy(); b.provider.destroy();
} else {
  const c = client();
  await synced(c);
  await sleep(300);
  check(`C (${phase}) reads the same 200 chars`, c.text.toString() === EXPECT, `(len ${c.text.length})`);
  c.provider.destroy();
}
process.exit(failed ? 1 : 0);
