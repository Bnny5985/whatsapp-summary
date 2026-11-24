# Phone link (PC side + relay) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The PC app can pair phones by QR and serve its whole dashboard to them through an end-to-end encrypted
relay, proven end to end by a Node test "phone" — before any Android code exists.

**Architecture:** A Noise IK handshake (built on `node:crypto`) gives each phone↔PC connection its own keys. A
dumb relay (Cloudflare Durable Object in production, a Node `ws` server in tests) forwards opaque binary frames
between the PC and its phones. Inside the tunnel, phone requests are replayed by the engine as loopback HTTP
requests into the existing `web.js`, marked with a per-process secret so they get a "paired phone" identity.

**Tech Stack:** Node (engine, CommonJS), `node:crypto` (X25519, ChaCha20-Poly1305, SHA-256, HKDF), global
`WebSocket` client (Node ≥ 22), `ws` 8.x (test relay), `qrcode` (QR as SVG), Cloudflare Workers + Durable
Objects (`wrangler`), `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-24-android-app-design.md`

This is plan 1 of 3. Plan 2: the Android app (needs JDK + Android SDK — ask the owner before installing).
Plan 3: Firebase wake-ups + deploying the relay to the owner's Cloudflare account (needs his accounts).

## Global Constraints

- The relay must never see keys or plaintext; it only forwards binary frames.
- No home-made crypto primitives: X25519, ChaCha20-Poly1305, SHA-256, HKDF from `node:crypto` only; the Noise
  handshake follows the Noise spec (rev 34) pattern `Noise_IK_25519_ChaChaPoly_SHA256` exactly.
- Relay limits: max frame 1 MB (1,048,576 bytes), max 5 phones per room, rooms idle 90 days are dropped.
- Pairing secret valid 5 minutes, single use; the PC owner must approve each new phone on the PC.
- A paired-phone request is never "local": everything limited to "this computer only" stays refused.
- Keys, room id and the device list live in the data folder (`paths.dataPath('mobile.json')`), never in the repo.
- All new user-facing text in Hebrew; the engine stays read-only towards WhatsApp.
- Ask the owner before adding the npm dependencies `qrcode`, `ws` (root devDependency) and `wrangler` (relay
  devDependency).

## Review Focus

1. Relay or internet goes down while the PC runs → the engine keeps working and reconnects with back-off
   (1 s doubling to 60 s), never crashes or spins.
2. Two phones connected at once → each response reaches only the phone that asked.
3. A response bigger than one relay frame (photos, voice notes of several MB) → arrives whole, in chunks.
4. A replayed, reordered or tampered frame → dropped and that phone's session closed, other phones unaffected.
5. The engine restarts (exit code 3) while a phone waits → the phone's request fails within 30 s instead of
   hanging, and the phone reconnects.

---

## File Structure

| File | Responsibility |
|---|---|
| `mobile/noise.js` | Noise IK handshake + cipher states |
| `mobile/frames.js` | tunnel messages (request / response / chunk / notice) and relay envelope |
| `mobile/devices.js` | PC identity, pairing sessions, paired-phone list, persisted in `mobile.json` |
| `mobile/link.js` | engine side: relay client, per-phone sessions, bridge into `web.js`, notices |
| `mobile/phone-client.js` | Node reference "phone" used by tests (and as the protocol reference for plan 2) |
| `relay/room.js` | pure routing logic of one room (shared by both relays) |
| `relay/worker.js`, `relay/wrangler.toml`, `relay/README.md` | Cloudflare Worker + Durable Object, deploy guide |
| `relay/dev-server.js` | Node `ws` relay for tests |
| `web.js` | paired-phone identity, `/api/mobile/*` endpoints |
| `public/settings.js`, `public/settings.css` | redesigned "גישה מהטלפון" tab |
| `index.js` | start the link, notices from `notifyOwner`, system status line |
| `scripts/build-engine.js` | ship `mobile/` |
| `test/mobile-*.test.js` | tests |

---

### Task 1: Noise IK handshake

**Files:**
- Create: `mobile/noise.js`
- Create: `test/fixtures/noise-ik-vectors.json` (subset of the public cacophony test vectors: every
  `Noise_IK_25519_ChaChaPoly_SHA256` entry). Downloading it is a file download: ask the owner first.
- Test: `test/mobile-noise.test.js`

**Interfaces:**
- Produces:
  - `generateKeyPair() -> { publicKey: Buffer(32), privateKey: Buffer(32) }` (raw X25519 keys)
  - `createInitiator({ s, rs, prologue = Buffer.alloc(0), e = null }) -> Handshake` (`e` only for vectors)
  - `createResponder({ s, prologue = Buffer.alloc(0), e = null }) -> Handshake`
  - `Handshake.writeMessage(payload: Buffer) -> Buffer`, `Handshake.readMessage(msg: Buffer) -> Buffer`
    (throws `Error('noise: decrypt failed')` on any auth failure)
  - `Handshake.remoteStatic -> Buffer | null` (responder knows it after reading message 1)
  - `Handshake.complete -> boolean`; `Handshake.split() -> { send: CipherState, recv: CipherState }`
  - `CipherState.encrypt(plaintext: Buffer) -> Buffer` / `CipherState.decrypt(ciphertext: Buffer) -> Buffer`;
    nonce is an internal counter, so a replayed or reordered frame fails to decrypt and throws.

- [ ] **Step 1: Write the failing tests** in `test/mobile-noise.test.js`:
  - `vectors: every IK vector reproduces its messages and handshake hash` — for each fixture, feed the fixed
    keys/ephemerals/prologue, assert each `writeMessage` output equals the vector's `ciphertext` hex, and the
    peer's `readMessage` returns the vector's `payload`.
  - `round trip: initiator and responder exchange transport messages both ways`.
  - `wrong responder key: readMessage on the responder throws 'noise: decrypt failed'`.
  - `tamper: flipping one byte of a transport frame makes decrypt throw`.
  - `replay: decrypting the same frame twice throws the second time`.
  - `responder learns remoteStatic equal to the initiator's public key`.
- [ ] **Step 2: Run** `node --test test/mobile-noise.test.js` → FAIL (`Cannot find module '../mobile/noise'`).
- [ ] **Step 3: Implement `mobile/noise.js`** following the Noise spec sections 5 (CipherState, SymmetricState,
  HandshakeState) and 7 (IK: `<- s`, `-> e, es, s, ss`, `<- e, ee, se`). X25519 via `crypto.createPrivateKey`
  / `createPublicKey` with raw keys wrapped in their PKCS8/SPKI DER prefixes and `crypto.diffieHellman`;
  ChaCha20-Poly1305 with a 12-byte nonce of 4 zero bytes + 64-bit little-endian counter; HKDF as defined in
  the spec (HMAC-SHA256), not `crypto.hkdfSync`.
- [ ] **Step 4: Run** `node --test test/mobile-noise.test.js` → PASS (all vectors).
- [ ] **Step 5: Commit** `git add mobile/noise.js test/mobile-noise.test.js test/fixtures/noise-ik-vectors.json && git commit -m "Phone link: Noise IK handshake"`

### Task 2: Tunnel messages and relay envelope

**Files:**
- Create: `mobile/frames.js`
- Test: `test/mobile-frames.test.js`

**Interfaces:**
- Produces:
  - Relay envelope (what the relay reads; outside the encryption):
    `envelope(kind: 'hello'|'data'|'bye', connId: Buffer(16), payload: Buffer) -> Buffer` and
    `openEnvelope(buf) -> { kind, connId, payload }`. Byte 0 = kind (1 hello, 2 data, 3 bye),
    bytes 1–16 = connId (the relay's id of the phone connection), rest = payload. Phones send with an all-zero
    connId; the relay fills it in towards the PC.
  - Tunnel messages (inside the encryption), JSON + binary:
    `encodeMessage(obj: object, body?: Buffer) -> Buffer` (4-byte big-endian JSON length, JSON, body) and
    `decodeMessage(buf) -> { msg: object, body: Buffer }`.
    Message shapes: `{ t: 'req', id, method, path, headers }` + body; `{ t: 'res', id, status, headers, more }`
    + first body part; `{ t: 'chunk', id, more }` + body part; `{ t: 'notice', id, text, at }`;
    `{ t: 'ack', id }`.
  - `CHUNK_SIZE = 512 * 1024`; `splitBody(body: Buffer) -> Buffer[]` (at least one part, possibly empty).
- [ ] **Step 1: Write the failing tests**: envelope round trip for each kind; `openEnvelope` throws on a frame
  shorter than 17 bytes; message round trip with a 3 MB body split into 6 parts and re-joined byte-identical;
  an empty body yields one empty part.
- [ ] **Step 2: Run** `node --test test/mobile-frames.test.js` → FAIL.
- [ ] **Step 3: Implement** `mobile/frames.js` with the exact layouts above.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Phone link: tunnel message framing"` (with the two files).

### Task 3: Relay (shared room logic, test relay, Cloudflare Worker)

**Files:**
- Create: `relay/room.js`, `relay/dev-server.js`, `relay/worker.js`, `relay/wrangler.toml`, `relay/package.json`
  (`wrangler` devDependency), `relay/README.md` (Hebrew deploy guide for plan 3)
- Modify: `package.json` (root devDependency `ws@^8.23.0`; test script also runs `relay/` tests)
- Test: `test/relay-room.test.js`

**Interfaces:**
- Consumes: `envelope`, `openEnvelope` from Task 2.
- Produces:
  - `createRoom({ now = Date.now }) -> Room` with
    `Room.attachPc(send: (buf) => void) -> { onFrame(buf), onClose() }` and
    `Room.attachPhone(send) -> { connId: Buffer(16), onFrame(buf), onClose() } | null` (null when 5 phones are
    attached). A new PC connection replaces the old one; the caller closes the old socket.
  - Routing: phone frame → PC as `data` with that phone's connId; PC `data` frame → only the phone with that
    connId; phone attach/close → PC gets `hello` / `bye` with the connId; frames over 1,048,576 bytes are
    dropped and the sender's socket closed; frames for an unknown connId are dropped.
  - `Room.idleSince -> number` (for the 90-day cleanup in the Worker's alarm).
  - Dev relay: `startDevRelay({ port = 0 }) -> Promise<{ url: string, close(): Promise<void> }>`, WebSocket path
    `/room/<roomId>?role=pc|phone`, room id must match `/^[0-9a-f]{32}$/` (else 400).
  - Worker: same URL shape; one Durable Object per room id using the WebSocket hibernation API; an alarm drops
    rooms idle 90 days.
- [ ] **Step 1: Write the failing tests** in `test/relay-room.test.js` (pure `Room`, fake `send` functions):
  `phone frame reaches the PC with its connId`, `PC frame reaches only the addressed phone` (two phones),
  `sixth phone is refused`, `oversized frame is dropped and the sender closed`, `PC sees hello and bye`,
  `frame for unknown connId is dropped`; plus one dev-relay smoke test: two real WebSocket clients exchange a
  frame through `startDevRelay()`.
- [ ] **Step 2: Run** `node --test test/relay-room.test.js` → FAIL.
- [ ] **Step 3: Implement** `relay/room.js` (no I/O), `relay/dev-server.js` on `ws`, then `relay/worker.js` +
  `wrangler.toml` wrapping the same `room.js` (CommonJS, no Node built-ins; wrangler's bundler accepts it, and
  random connIds come from `crypto.getRandomValues`, which exists in both runtimes).
- [ ] **Step 4: Run** `node --test test/relay-room.test.js` → PASS; `cd relay && npx wrangler deploy --dry-run`
  → builds without errors.
- [ ] **Step 5: Commit** `git commit -m "Phone link: relay (room logic, test relay, Cloudflare Worker)"`.

### Task 4: PC identity, pairing and the phone list

**Files:**
- Create: `mobile/devices.js`
- Test: `test/mobile-devices.test.js`

**Interfaces:**
- Consumes: `generateKeyPair` (Task 1).
- Produces: `createDevices({ file, now = Date.now }) -> Devices` with
  - `identity() -> { roomId: string(32 hex), publicKey: Buffer, privateKey: Buffer }` (made on first call, saved)
  - `startPairing({ relayUrl }) -> { code: string, expiresAt: number, qr: string }` — `qr` is the text put in
    the QR: `wasum://pair?r=<relayUrl>&room=<roomId>&k=<base64url pubkey>&c=<code>`; `code` = 16 random bytes
    base64url. Starting a new pairing cancels the previous one.
  - `checkPairing(code: string, phoneKey: Buffer, name: string) -> 'pending' | 'bad'` — timing-safe compare,
    `bad` when expired, used, or wrong; on success the code is burned and the phone is held as pending.
  - `pending() -> { key: string, name, at } | null`, `approve() -> Device`, `reject()`
  - `list() -> Device[]` where `Device = { id: string, name, key: string(base64url), paired_at, last_seen }`;
    `isPaired(key: Buffer) -> Device | null`; `revoke(id) -> boolean`; `touch(id)` (last_seen)
  - File written with `fs.writeFileSync(file, json, { mode: 0o600 })`.
- [ ] **Step 1: Write the failing tests**: identity is stable across two `createDevices` on the same file;
  `checkPairing` with the right code → `pending`, reused code → `bad`, after 5 minutes (fake `now`) → `bad`;
  `approve()` makes `isPaired(key)` return the device; `revoke(id)` makes it return null; a second
  `startPairing` invalidates the first code.
- [ ] **Step 2: Run** `node --test test/mobile-devices.test.js` → FAIL.
- [ ] **Step 3: Implement** `mobile/devices.js`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Phone link: PC identity, pairing and phone list"`.

### Task 5: Engine link (relay client, sessions, bridge) + paired-phone identity in web.js

**Files:**
- Create: `mobile/link.js`, `mobile/phone-client.js`
- Modify: `web.js` (identity check before the proxied/origin checks, ~line 56–80; `/api/mobile/*` endpoints next
  to `/api/remote`)
- Test: `test/mobile-link.test.js` (end to end: dev relay + `startWebServer` + link + phone client)

**Interfaces:**
- Consumes: Tasks 1–4; `startDevRelay`; `startWebServer` from `web.js`.
- Produces:
  - `createLink({ devices, relayUrl, port, log, logError, WebSocketImpl = globalThis.WebSocket }) -> Link`:
    `start()`, `stop()`, `status() -> { state: 'off'|'connecting'|'online', relay: string, phones_online: number }`,
    `notify(text: string)` (queue a notice for every paired phone; deliver now to connected ones, the rest on
    their next connect; keep at most 100 per phone, 7 days), `token` (random 32-byte hex, per process).
  - Per phone connection: Noise responder with the PC identity; the handshake payload of message 1 is JSON
    `{ name, pair?: code }`. Known key → session; unknown key + `pair` → `devices.checkPairing`; if pending,
    reply with transport message `{ t: 'pending' }` and keep the session open until `approve()` / `reject()`
    (then `{ t: 'paired' }` or close); anything else → `bye`.
  - Bridge: each `req` becomes `http.request` to `127.0.0.1:<port>` with the phone's method/path/headers/body plus
    `X-Mobile-Token: <link.token>` and `X-Mobile-Device: <device id>`. Before that the bridge drops every
    phone-sent `Host`, `Origin`, `Forwarded`, `X-Forwarded-*`, `Tailscale-*` and `X-Mobile-*` header and sets
    `Host: 127.0.0.1:<port>`. The response is streamed back as `res` +
    `chunk` messages. Upstream timeout 25 s → `{ t: 'res', status: 504 }`.
  - Reconnect: back-off 1 s doubling to 60 s, reset after 60 s online.
  - `createPhoneClient({ relayUrl, roomId, pcKey, name, keyPair, WebSocketImpl }) -> PhoneClient`:
    `connect({ pairCode? }) -> Promise<'online'|'pending'>`, `request(method, path, { headers, body }) ->
    Promise<{ status, headers, body: Buffer }>` (rejects after 30 s), `onNotice(fn)`, `onPaired(fn)`, `close()`.
  - `web.js`: `startWebServer({ ..., mobile = null })` where `mobile = { link, devices }`. A request whose
    `X-Mobile-Token` equals `mobile.link.token` (constant-time) and comes from a loopback socket is a
    paired-phone request: skip the Tailscale and Origin checks, `isLocalRequest()` is false for it, and the
    `Content-Type: application/json` rule for non-GET still applies. A wrong or present-but-unexpected token →
    403. Endpoints (changes only from `isLocalRequest`):
    `GET /api/mobile` → `{ ...link.status(), devices: devices.list(), pending: devices.pending(), local }`;
    `POST /api/mobile/pair` → `{ qr_svg, expires_at }` (SVG from `qrcode.toString(qr, { type: 'svg' })`);
    `POST /api/mobile/approve`, `POST /api/mobile/reject`, `POST /api/mobile/revoke {id}`,
    `POST /api/mobile/relay {url}` (saved as `MOBILE_RELAY_URL` in the data-folder `.env`).
- [ ] **Step 1: Write the failing tests** in `test/mobile-link.test.js` (each with its own dev relay, temp data
  file, and web server on a random port):
  - `pairing: phone with the QR code waits, PC approves, phone gets paired and then GET /api/version → 200`
  - `unknown phone without a code is refused`
  - `paired phone cannot use a this-computer-only endpoint: POST /api/mobile/pair → 403`
  - `revoked phone is refused on its next connect`
  - `two phones: concurrent requests each get their own response` (Review Focus 2)
  - `3 MB media file arrives byte-identical` (put a file under the test data dir's `media/`) (Review Focus 3)
  - `tampered frame closes only that phone's session` (Review Focus 4)
  - `relay restart: link goes connecting → online again within 5 s (back-off shortened via option)`
    (Review Focus 1)
  - `PC goes away mid-request: phone request rejects within 30 s` (use a 1 s timeout option) (Review Focus 5)
  - `notice reaches a connected phone, and a phone that connects later gets the queued one`
  - `forged X-Mobile-Token from a Tailscale-relayed request → 403`
- [ ] **Step 2: Run** `node --test test/mobile-link.test.js` → FAIL.
- [ ] **Step 3: Implement** `mobile/link.js`, `mobile/phone-client.js` and the `web.js` changes (add `qrcode`
  after the owner agrees). Timeouts/back-off take optional overrides so tests stay fast.
- [ ] **Step 4: Run** `npm test` → all tests PASS (old ones included).
- [ ] **Step 5: Commit** `git commit -m "Phone link: engine relay client, encrypted sessions and web bridge"`.

### Task 6: Wire into the app: settings tab, notices, status, packaging

**Files:**
- Modify: `index.js` (create `devices` + `link` after the web server starts; pass `mobile` to `startWebServer`;
  `notifyOwner` also calls `link.notify(stripHtml(text))`; `systemStatus` adds `{ key: 'mobile', ... }` with the
  link state), `public/settings.js` (`RENDER.phone`), `public/settings.css`, `scripts/build-engine.js`
  (`ENGINE_FILES` += `mobile/`, `relay/` is not shipped), `appsettings.js` (`MOBILE_RELAY_URL` in
  `publicSettings()`), `README.md` (phone section: new way first, Tailscale as "דרך מתקדמת")
- Test: `test/mobile-wiring.test.js`

**Interfaces:**
- Consumes: `createDevices`, `createLink`, `/api/mobile/*` from Task 5.
- Produces: the tab "גישה מהטלפון" shows, in order: relay state ("מחובר לשרת הממסר" / "אין חיבור לשרת
  הממסר"), button "חבר טלפון" → QR (`qr_svg`) with "סרוק עם האפליקציה בטלפון · תקף ל-5 דקות", a pending
  request card "הטלפון ‹name› מבקש להתחבר" with "אשר" / "דחה" (poll `/api/mobile` every 2 s while the QR is
  open), the paired list with "נתק", and a collapsed "דרך מתקדמת: Tailscale" section holding today's UI.
  Without a relay URL set, the tab shows a field "כתובת שרת הממסר" instead of the button.
- [ ] **Step 1: Write the failing test** `test/mobile-wiring.test.js`: `notifyOwner text reaches link.notify
  with HTML tags removed` (extract `stripHtml` into `mobile/link.js` exports and unit-test it:
  `'<b>a</b> &amp; b' -> 'a & b'`), and `build-engine ENGINE_FILES includes mobile/`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the wiring and the tab.
- [ ] **Step 4: Run** `npm test` → PASS. Then manual check in the browser on the dev engine: open settings →
  "גישה מהטלפון", start pairing, pair `mobile/phone-client.js` from a terminal against a local dev relay,
  approve, see the phone listed, revoke it.
- [ ] **Step 5: Commit** `git commit -m "Phone link: settings tab, notices and status"`.

---

## Self-review notes

- Spec sections 2–5, 8, 9 and 10 are covered by Tasks 1–6; section 6 (Android app) is plan 2; section 7
  (Firebase wake-ups) and the real relay deployment are plan 3. The notice queue in Task 5 is what plan 3's
  wake-up will fetch.
