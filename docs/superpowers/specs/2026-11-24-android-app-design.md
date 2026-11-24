# Android app for WhatsApp Summary — design

Date: 2026-11-24. Status: approved by the owner on 2026-11-24 (including both accounts below).

## Intent

The desktop app is the owner's main tool for the day: instead of opening WhatsApp to 1,000 messages, he reads
the summary of what matters. He needs the same thing on his Android phone, **at home and outside**, always on.

Today the phone reaches the PC through Tailscale. That has to go: on Android only one VPN can run at a time,
and Tailscale takes the slot, so the owner can't use his own VPN. The new way must not use the VPN slot and must
not need any other app installed, on the phone or on the PC.

## Goals

- An Android app (APK) that shows everything the desktop dashboard shows and can do what it does
  (summaries, events, tasks, care trackers with "✓ given", questions to the AI, chat settings).
- Works on any network: home Wi-Fi, 4G/5G, other Wi-Fi, with the owner's VPN on.
- Pairing once, by scanning a QR code shown on the PC. After that it just opens.
- Only paired phones get in. Every phone can be removed from the PC.
- Notifications on the phone for what the desktop already sends to Telegram (care reminders, daily digest,
  new events), so Telegram becomes optional for the owner.
- Same Hebrew RTL look as the desktop.

## Non-goals (for now)

- iPhone.
- Google Play Store listing (APK from the GitHub release, sideloaded, is enough for close people).
- Using the phone without the PC: the PC stays the only place the data lives. If the PC is off, the app says so.
- Direct LAN shortcut at home (possible later on top of the relay; not needed for v1).

## Anti-goals (would make this a failure even if it works)

- Anything in the middle (relay, Google, Cloudflare) that can read messages, summaries or names.
- Taking the Android VPN slot, or asking the user to configure the router.
- A second copy of the dashboard UI to maintain: new desktop features must appear on the phone without
  rewriting screens.
- Weakening the PC side: the engine stays read-only towards WhatsApp, settings limited to "this computer only"
  stay that way, and secrets never leave the PC.

## Constraints

- Desktop: Electron shell + Node engine (`web.js` serves `ui.html` and ~22 `/api/...` endpoints on 127.0.0.1).
  The UI calls the engine through one helper `api()` (ui.html ~line 776), plus `fetch('/api/version')`,
  `fetch('/api/wa/status')`, and `<img>/<audio>` tags pointing at `/media/...`.
- Close people only; each person runs their own PC app. One relay serves all of them.
- Owner's personal data stays out of the repo and the shipped app (existing rule).
- No new third-party installs without asking the owner (existing rule). Building the APK needs a JDK and the
  Android SDK on the build PC — ask before installing them.

## Approaches considered

| | How it works | Trade-off |
|---|---|---|
| **A. Encrypted relay (chosen)** | PC keeps an outbound WebSocket to a small relay; the phone connects to the same relay; everything is end-to-end encrypted with keys made at QR pairing. | Works on every network and with a VPN on, no router setup. Needs a relay, but it only sees ciphertext. |
| B. Direct through the router | PC opens a port (UPnP), phone connects to the home IP. | No server at all, but blocked by many Israeli fiber ISPs (CGNAT), UPnP often off, home IP changes, PC exposed to scans. Too fragile for a tool used all day. |
| C. Direct at home + relay outside | Both of the above. | More code, no real gain for v1. Can be added later on top of A. |

The owner handed the choice to me ("תחשוב על פיתרון"). A is my call: it is the only one that always works, and
end-to-end encryption keeps the relay blind, which is the real meaning of "no third party" here.

## Design

### 1. Pieces

```
 Phone app (Kotlin + WebView)          Relay (Cloudflare Worker)          PC app (existing engine)
 ui.html from the PC, fetch shim  <==>  WebSocket rooms, forwards  <==>   relay client in the engine,
 native crypto + connection             opaque encrypted frames           feeds requests into web.js
```

### 2. Relay

- A Cloudflare Worker with one Durable Object per PC ("room"), WebSockets with hibernation. Free plan is
  expected to be enough for a handful of users (builder: confirm current free-plan limits for Durable Objects).
- Room id = a random 128-bit id the PC makes at first start. The PC connects as `pc`, phones as `phone`.
- The relay forwards binary frames between the PC and the phones of that room. It never sees keys or plaintext.
- Abuse limits: max frame size (e.g. 1 MB, media is chunked), max phones per room (e.g. 5), rate limit per
  connection, rooms idle for 90 days are dropped.
- Deployed once, under the owner's own Cloudflare account. The relay URL is a setting in the PC app with the
  owner's relay as the default in builds he makes; the URL itself is not secret.
- Source lives in the repo (`relay/`), with a short deploy guide.

### 3. Pairing (once per phone)

1. PC settings → tab "טלפון" → "חבר טלפון". The PC creates a one-time pairing secret (valid 5 minutes) and shows
   a QR with: relay URL, room id, PC public key (X25519), pairing secret.
2. The phone app scans it, makes its own long-term X25519 key pair (kept in Android Keystore-protected storage),
   connects to the room and sends its public key + device name, authenticated with the pairing secret.
3. The PC shows "הטלפון *Pixel 8* מבקש להתחבר — לאשר?" and on approval stores the phone's public key.
   The pairing secret is burned after one use or on timeout.
4. Paired phones are listed in the same tab, each with "נתק" (revoke). Revoking drops its key; the phone shows
   "החיבור בוטל" and must pair again.

### 4. Encrypted session

- Each connection does a fresh handshake using both long-term keys plus ephemeral keys (Noise `IK` pattern or
  an equivalent built from libsodium `crypto_kx` + ephemeral keys), so old traffic stays safe if a key leaks
  later (forward secrecy) and the PC knows exactly which paired phone is talking.
- After the handshake: authenticated encryption per frame (ChaCha20-Poly1305 or AES-GCM) with counters
  (replay protection).
- A phone whose key is not in the PC's list is refused during the handshake.
- Builder picks the libraries (well-known ones only, e.g. libsodium on both sides); no home-made primitives.

### 5. What runs inside the tunnel

- A tiny request/response protocol: `{id, method, path, headers, body}` → `{id, status, headers, body}`,
  with chunking for large bodies (images, audio).
- On the PC, the relay client hands each request to the same request handler `web.js` uses (in-process, no
  extra port), tagged as a **paired phone** identity. It is treated like today's remote Tailscale requests:
  - "this computer only" actions (phone access settings, pairing, revoking, anything already limited to local)
    are refused;
  - everything else in the dashboard works.
- The PC also pushes events down the tunnel (see Notifications).

### 6. Phone app

- Kotlin, single activity, min Android 8 (API 26) (builder may adjust), Hebrew RTL.
- Screens: first-run "סרוק את הקוד מהמחשב" (camera QR scan), then a full-screen WebView with the dashboard.
- The dashboard HTML/CSS/JS is fetched **from the PC through the tunnel** at start (so desktop updates show up
  without a new APK), cached for when the PC is unreachable.
- A small JS shim injected into the WebView replaces `fetch` for same-origin paths and routes it to native code
  through a JS bridge → tunnel. `/media/...` loads go through `shouldInterceptRequest` (GET only).
- Connection states shown in a thin bar: "מחובר", "המחשב כבוי או לא מחובר לאינטרנט", "מתחבר…".
- Reconnects with back-off; keeps no WebSocket open in the background except as needed for notifications.
- Signed with a release key kept outside the repo; APK attached to GitHub releases next to the PC installer.

### 7. Notifications

- Exact-time items (care reminders) must not arrive late, and Android kills background sockets. So the relay
  sends a **content-free wake-up** through Firebase Cloud Messaging (built into Android, nothing extra to
  install): the push carries no text, only "something new". The app wakes, connects through the tunnel,
  fetches the pending notices and shows them as local notifications.
- Google sees only that a wake-up happened, never what it is about.
- The PC sends the same notices it sends to Telegram today (care reminder, daily digest, new event/task).
  Telegram keeps working for whoever wants it.
- Fallback if FCM is unavailable on a phone: periodic check (Android WorkManager, ~15 minutes) while the app is
  not open.

### 8. PC side changes

- New module `mobile.js`: room id + PC key pair (stored in the data folder, never in the repo), relay client
  (outbound WebSocket, reconnect), handshake, request bridge into `web.js`, notice queue per phone.
- Settings tab "טלפון" redesigned: "חבר טלפון" (QR), list of paired phones with revoke, relay status.
  Tailscale stays as an "advanced / other way" option for people who already use it.
- System status gets a line for the relay connection.

### 9. Testing

- Unit tests for the handshake, framing, replay rejection, revoke, and that "this computer only" endpoints are
  refused for a paired-phone identity.
- A local relay (Miniflare / `wrangler dev`) for end-to-end tests PC ↔ relay ↔ test client in Node.
- Manual check on a real phone: home Wi-Fi, 4G, owner's VPN on, PC off, revoke.

### 10. Details settled during the builder read

- Every paired phone sees everything on that PC (including the partner section). The owner decides whom to pair;
  per-phone limits can come later.
- Requests from the tunnel carry an internal origin, so the CSRF/Host checks in `web.js` don't apply to them;
  the paired-phone identity check replaces them.
- New endpoints for pairing, approving and revoking phones are "this computer only".
- The engine restarts with exit code 3 after some settings; the relay client simply reconnects and phones
  see "מתחבר…" for a few seconds.

## Owner decisions (approved 2026-11-24)

1. **Relay account:** the relay runs free on Cloudflare but needs a Cloudflare account in the owner's name
   (deployed once). Alternative: a small server of his own (~15 ₪/month).
2. **Notifications:** on-time reminders need the content-free Firebase wake-up, which needs a free Firebase
   project in the owner's Google account. Without it, notices arrive up to ~15 minutes late.

## Left to the builder

- Exact crypto library and handshake framing (within section 4's requirements).
- Android libraries (QR scanning, WebView bridge details), min SDK.
- Relay limits' exact numbers, chunk size, back-off timings.
- How the app caches the dashboard when the PC is unreachable.

## Calls I made (owner can overrule)

- Relay on Cloudflare under the owner's account rather than a paid server of our own.
- The phone app reuses the desktop dashboard inside a WebView instead of native screens.
- Notifications through a content-free FCM wake-up.
- Tailscale stays available as an advanced option instead of being removed.
- APK from GitHub releases, no Play Store.
