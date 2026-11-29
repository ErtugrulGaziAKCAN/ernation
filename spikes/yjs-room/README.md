# Spike: Yjs room on a hibernating SQLite Durable Object

Throwaway. Worker `ernation-spike-yjs` (deleted after the run). `Room extends YServer` (y-partyserver 2.2.0,
partyserver 0.5.10, yjs 13.6.33) with `static options = { hibernate: true }`,
`callbackOptions = { debounceWait: 2000, debounceMaxWait: 30000 }`; Yjs state is one row in DO SQLite
(`onLoad` applies it, `onSave` upserts `Y.encodeStateAsUpdate`). Client: `node test/room.mjs <host> first|after-sleep|after-deploy`
(`y-partyserver/provider` + `ws`).

| check | result |
|---|---|
| A writes 200 chars, B sees them within 2 s | PASS (110 ms) |
| both disconnect, wait 125 s, C reads 200 chars | PASS; DO `onLoad` ran again (start counter 2 -> 3), so it really was evicted |
| redeploy (new version), C reads 200 chars | PASS (twice; start counter 3 -> 4) |

Rows written per save: 1 (`ydoc` upsert, 215 bytes). The spike also bumps a stats counter row per save/start (spike-only).
CPU per event from `wrangler tail` (cpuTime, ms): WebSocket message mean 0.5, max 3 (18 events); close mean 0.25, max 1; HTTP upgrade GET mean 1.9, max 9 (18). No exceptions.

Library API actually used: `import { YServer } from "y-partyserver"`, `routePartykitRequest` from `partyserver`, client `import YProvider from "y-partyserver/provider"`
(`new YProvider(host, room, doc, { party, WebSocketPolyfill, disableBc })`, event `sync`). Route is `/parties/<kebab-class-name>/<room>`.
Findings: the installed `YServer` saves only on the update debounce (the README's "and when the room empties" is not implemented), so the spike overrides `onClose`
to save when the last connection leaves (it saves even if nothing changed; PageRoom should skip unchanged state). `onLoad` runs on every wake from hibernation.
Result: the pattern works; becomes `PageRoom` in Plan 4.
