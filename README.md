# WhatsApp Summary — local-first, read-only WhatsApp assistant

**Beta 8 Windows preview · Hebrew / RTL · Windows desktop · local AI**

Summarize selected WhatsApp conversations on your own computer, organize explicit tasks and events, and keep an opt-in, source-backed memory separately for groups and contacts. The app uses local models by default; cloud providers are optional and require configuration. It does not send messages or automatically mark them as read. This project is independent of WhatsApp and Meta.

**Status:** the Windows Beta 8 security-updated candidate was built locally (unsigned) with Electron 45.8.2 and Baileys 7.3.1; 321 JavaScript tests and 15 Rust bridge tests passed, one known Windows stand-in test skipped. The browser-rendered desktop and mobile responsive UI below was checked with invented data, not an actual WhatsApp account. Android companion 0.3.1 is a separate existing release; compatibility with Beta 8 still needs a paired-device test. macOS Beta 8 is not yet verified. See [releases](../../releases) for available downloads, [contribution guide](CONTRIBUTING.md), [security and privacy](SECURITY.md), and [release notes](docs/release-notes/v0.3.0-beta.8.md). Do not treat this beta as a production-ready encrypted archive.

## Screenshots — Beta 8 build, simulated data

| Desktop dashboard | Group and contact memory |
| --- | --- |
| ![Desktop dashboard with fictional examples](docs/images/beta8/desktop-dashboard.png) | ![Separate group and contact knowledge](docs/images/beta8/desktop-memory.png) |

<img src="docs/images/beta8/mobile-responsive.png" width="300" alt="Responsive dashboard in a 390-pixel browser viewport with fictional data (not an Android device screenshot)">

## Development history

This candidate uses the direct peer-to-peer phone bridge. The earlier experimental relay is preserved in prior Git history, not included in this candidate; existing releases are unchanged.

## What contributors can help with

- Improve Hebrew summaries and action extraction with synthetic tests and exact provenance.
- Test local model selection on different GPUs/CPUs and memory limits.
- Verify Android and macOS builds, accessibility, data migrations and backups.
- Review scoped memory, deletion/retention, transport authentication and storage encryption.
- Improve documentation, dependency audit and reproducible packaging.

Please do not attach real messages, identifiers, QR codes, API keys or screenshots containing personal information when reporting an issue.

<div dir="rtl">

## וואטסאפ סיכומים – עוזר מקומי בעברית

יישום לא רשמי של וואטסאפ לקריאה בלבד: סיכומים, משימות, אירועים ושאלות פתוחות מתוך שיחות שבחרתם. הממשק בעברית, עם תמיכה במסך מחשב ובמסך צר. ניתן לבחור ללמוד עובדות על קבוצה או איש קשר, בנפרד, ולערוך או לשכוח עובדות שנשמרו.

### התחלת עבודה

1. בדקו ב[גרסאות](../../releases) איזו חבילה זמינה למערכת ההפעלה שלכם. בטא 8 עדיין מועמדת לשחרור; מתקין Windows מקומי נבנה אך אינו חתום. אין לעקוף אזהרת אבטחה.
2. פתחו את האפליקציה, הפעילו את אשף ההגדרה ובחרו מנוע מקומי ומודל המתאים לחומרה. ההמלצות נותנות עדיפות למודלי DictaLM בעברית; אפשר לבחור חלופה תואמת. הורדות מודלים דורשות הסכמה.
3. חברו את חשבון וואטסאפ שלכם באמצעות מסך הצימוד ובחרו את השיחות שברצונכם לסכם. האפליקציה אינה שולחת הודעות.
4. בחרו סיכום קצר או מפורט, ועיינו במקור לפני ביצוע פעולה. אין להפוך דעה או אירוע שעבר למשימה פתוחה.
5. במסך הזיכרון, הפעילו למידה רק לקבוצה או לאיש הקשר הרצויים. אפשר לאשר, לתקן, להסיר או להפסיק למידה. עובדות נשלפות רק להקשר המתאים.
6. לחיבור הטלפון, השתמשו באפליקציית הליווי דרך מסך הצימוד במחשב. גרסת Android 0.3.1 היא שחרור נפרד קיים; התאימות לבטא 8 עדיין לא נבדקה על מכשיר מצומד אמיתי.

### פרטיות ומגבלות

- ברירת המחדל היא עיבוד מקומי. ספקי ענן הם אופציונליים ומחייבים הגדרה מפורשת.
- מסדי הנתונים והגיבויים המקומיים אינם מוצפנים על ידי האפליקציה; גיבויים קודמים עשויים לשמור עובדות ששכחתם עד למחזור הגיבוי.
- בטא 8: בדיקות מקור סינתטיות וממשק בדפדפן מבודד עברו. עדיין נדרשות בדיקות התקנה ושדרוג אמיתיות, תאימות עם Android, macOS ואיכות הסיכום במודלים שונים.
- אין לצרף הודעות אמיתיות, מספרי טלפון, קודי QR או מידע אישי לדיווח ציבורי.

הצעות ושיפורים מתקבלים ב־[Issues](../../issues) וב־[Pull Requests](../../pulls). ראו את [הנחיות התרומה](CONTRIBUTING.md), [הפרטיות והאבטחה](SECURITY.md) ואת [השינויים בבטא 8](docs/release-notes/v0.3.0-beta.8.md).

</div>

## Technical notes (English)

A desktop app for Windows and macOS (Electron shell + Node engine) that reads WhatsApp through a **read-only** layer on
[Baileys](https://github.com/WhiskeySockets/Baileys), keeps everything in local SQLite files, and summarizes the chats
the user marks with a local model (built-in llama.cpp, LM Studio, Ollama) or an OpenAI-compatible cloud API.

### Build from source

Requires Node.js 22 or newer on Windows or macOS, and [Rust](https://rustup.rs) (stable) for the phone bridge.

```bash
npm install
```

```bash
cd wa && npm ci --omit=peer --ignore-scripts
```

```bash
npm run build:p2p
```

```bash
cd app && npm install && npm run dist
```

`npm run dist` (Windows) collects the engine into `build/engine` (`scripts/build-engine.js`), including `p2p-bridge.exe`, and builds
the installer into `dist/`. On a Mac run `npm run dist:mac` instead: same engine folder with the `p2p-bridge` binary, and
`dist/WhatsApp-Summary-<version>-mac-<arch>.dmg` for the Mac's own processor (`arm64` on Apple Silicon, `x64` on Intel).
Native parts (sqlite3, the bridge) are built for the machine you build on, so each architecture is built on its own Mac;
the release workflow does that on `macos-latest` (arm64) and `macos-15-intel` (x64). Instead of building the bridge yourself you can download it from the `p2p-bridge` GitHub
Actions run and point `P2P_BRIDGE_EXE` at it. The phone app has its own guide: [`mobile/README.md`](mobile/README.md).

### macOS specifics

- The dmg is **not signed with an Apple Developer ID and not notarized** (ad-hoc signature only; that needs a paid Apple
  Developer account). Gatekeeper therefore asks for confirmation on first launch (right-click > Open, or System Settings >
  Privacy & Security > Open Anyway on macOS 15+). It is not distributed through the Mac App Store.
- Data lives in `~/Library/Application Support/WhatsApp Summary/data` (Electron `userData`). The window hides on close, the
  Dock icon and the menu-bar icon bring it back, and quitting (menu bar > Quit or Cmd+Q) stops the engine.
- Autostart is a macOS login item (`app.setLoginItemSettings`); a launch at login starts hidden (menu-bar icon only).
- Built-in local AI downloads llama.cpp's `llama-<build>-bin-macos-<arch>.tar.gz` from its GitHub releases (checked against
  the SHA-256 GitHub publishes). On Apple Silicon it runs on the GPU through Metal and treats about 2/3 of the RAM
  (3/4 above 36 GB) as graphics memory when it recommends models; the "CPU only" choice runs the same build with `-ngl 0`.

### Tests

Install the packages of the root and of `wa/` first (see above): the engine's tests load the WhatsApp layer. They use
invented data in temporary folders, and need no WhatsApp account, model or network.

```bash
npm test
```

```bash
cd wa && npm test
```

```bash
cd app && npm test
```

```bash
npm run test:p2p
```

```bash
cd mobile/src-tauri && cargo test
```

The phone-app tests drive the real bridge, so build it first (`cargo build` in `p2p-bridge/`).

### Layout

| Path | What |
|---|---|
| `app/` | Electron shell: window, tray / menu-bar icon, autostart (login item on macOS), engine supervisor |
| `index.js` | the engine: message handling, summaries, partner card, care trackers, reminders, backups |
| `web.js`, `ui.html`, `public/` | local dashboard server (127.0.0.1 only) and its UI, settings window and tracker cards |
| `db.js` | SQLite storage (work database) |
| `wa/` | read-only WhatsApp layer on Baileys (pinned version) and the 30-day archive |
| `localai.js` | built-in local AI: hardware scan, live model catalog from Hugging Face, verified downloads, llama.cpp servers |
| `modelscan.js`, `localmodels.js`, `models-curated.js` | finds models already on the computer; the pinned list of suggested ones |
| `providers.js`, `router.js`, `roles.js` | cloud providers with privacy rules; small "agent" model for simple jobs; optional model per job |
| `summarize.js`, `synthesis.js`, `textfacts.js`, `llmtext.js` | summaries, and the word rules that check a model's answer against the messages |
| `knowledge.js`, `chattype.js` | opt-in memory of groups and contacts (`knowledge.db`); group or person, decided by the WhatsApp ID |
| `backups.js` | daily local copies of the work database and the memory |
| `care.js`, `feeding.js` | trackers (medicines, feeding, pets, plants) and the meal-message parser |
| `p2p.js` | phone access through the built-in bridge: starts and supervises `p2p-bridge`, pairing, devices |
| `p2p-bridge/` | Rust + [Iroh](https://iroh.computer): QUIC/TLS 1.3 tunnel from paired phones to the dashboard ([details](p2p-bridge/README.md)) |
| `mobile/` | phone app (Tauri v2, Android + iOS): QR pairing, local proxy, the dashboard in a WebView ([details](mobile/README.md)) |
| `remote.js` | the other way: phone access through `tailscale serve` (only the owner's Tailscale login is let in) |
| `scripts/build-engine.js` | collects what the installed app needs into `build/engine` |

### Security model

- The dashboard listens on 127.0.0.1 only. Requests must carry an allowed `Host` (blocks DNS rebinding), non-GET
  requests must be same-origin JSON (blocks CSRF). Phone access goes through `tailscale serve`, and only the
  owner's Tailscale login (`WEB_ALLOWED_TS_USER`) is accepted. Any relayed request (a `*.ts.net` Host or
  forwarding headers) counts as remote whatever its `Host` says, is refused while phone access is off, and can
  never change settings that are limited to the computer itself.
- Built-in phone access: `p2p-bridge` accepts Iroh connections (QUIC + TLS 1.3, end to end encrypted, relays never
  see content) only from phone keys in its allowlist (`p2p/paired_devices.json`). A phone is added by scanning a QR code
  with a one-time token that expires after 2 minutes. For every request the bridge drops any proxy/identity headers the
  phone sent, refuses a `Host` that is not the phone's own loopback, and adds `X-Remote-Peer-Id` (the key proven by the
  handshake) and `X-P2P-Proxy-Secret` (made fresh on every engine start and passed to the bridge in its environment only).
  `web.js` treats such requests as remote: wrong or missing secret = refused, phone access off = refused, and they
  cannot change computer-only settings (AI keys and providers, Telegram, WhatsApp linking, phone access, AI installs,
  deleting data). Revoking a phone closes its open connections at once.
- The phone app serves the dashboard to its WebView from `127.0.0.1` on the phone. Because other apps on the phone can
  reach that address too, the app's proxy requires its exact `Host` and a per-launch HttpOnly cookie that only the
  WebView receives, and strips that cookie before anything leaves the phone. Only the bundled pairing screen can call
  the app's own commands; the dashboard page cannot.
- Secrets (API keys, Telegram token, WhatsApp login keys, the bridge's and the phone's Iroh keys) live in per-user data
  folders, never in the repository.
- Privacy mode `local` blocks every request to a non-local model, including the main model and cloud transcription.
- The databases and their backups are **not encrypted by the app**. See [SECURITY.md](SECURITY.md).

### Contributing and licence

See [CONTRIBUTING.md](CONTRIBUTING.md); report security problems as described in [SECURITY.md](SECURITY.md).

The project-owned source is licensed under [GPL-3.0-only](LICENSE). Third-party components retain their original licences, including MIT Baileys 7.3.1 and libsignal 7.0.1, and the SIL Open Font License for Rubik. See [third-party notices](THIRD-PARTY-NOTICES.md). Beta 8 is a Windows preview candidate, with packaging notices and exact dependency locks included. Automated build workflows must be validated before creating a multi-platform v-prefixed release tag. Android and macOS compatibility is not yet verified. The runtime dependency audit reported no findings on 29 December 2026; six moderate build-tool findings remain. Packaged runtime and responsive synthetic UI checks passed.

### Notes

This is a personal project and is not affiliated with WhatsApp, Meta, Telegram, Tailscale or n0 (Iroh). It uses an unofficial
client library (Baileys); using unofficial clients may be against WhatsApp's terms of service, so use it at your own risk.
