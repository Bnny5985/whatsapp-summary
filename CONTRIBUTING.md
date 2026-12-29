# Contributing

Bug reports, fixes and documentation are welcome. For a larger change, please open an issue first, so nobody works in vain.

## Setup

You need Node.js 22 or newer. Rust is needed only for the phone bridge and the installer.

```bash
npm ci
npm --prefix wa ci --omit=peer --ignore-scripts
npm test
npm --prefix wa test
npm --prefix app test
```

The phone bridge has its own tests: `npm run test:p2p`. To build an installer, see "Build from source" in the [README](README.md); the
phone app has its own guide in [mobile/README.md](mobile/README.md).

`node index.js` connects to WhatsApp and writes to a data folder. For development set `BOT_DATA_DIR` to an empty folder, and never point
it at the data of an app you really use.

## Rules

- **Invented data only.** No real messages, names, phone numbers, group IDs, screenshots, databases, logs or keys, in code, tests,
  issues or pull requests. Use names like "דנה" and numbers like `972500000001`.
- **WhatsApp stays read-only.** A change that sends, deletes, reacts or marks as read will not be accepted. `wa/test/static.test.js`
  checks this.
- **Privacy is the default.** Nothing new may leave the computer, listen outside `127.0.0.1`, or be turned on without the user's choice.
- **Tests come with the change**, and must pass without a network, a model or a WhatsApp account.
- **A new engine file** must be added to `ENGINE_FILES` in `scripts/build-engine.js`, or the installed app will not start.
- **`UI_VERSION` (`ui.html`) and `SERVER_VERSION` (`web.js`)** go up together when the page and the server must match.
- **The interface is Hebrew and right-to-left.** The visual design (glass panels, icons, Rubik) is maintained by the project owner. Please
  discuss visual changes in an issue before sending them, and check that the page works at 360 px width.
- **New dependencies** need a reason and a licence that is stated in the pull request.

## Licence

Project-owned contributions are offered under [GPL-3.0-only](LICENSE). Preserve third-party copyright and licence notices, and only submit code you are authorized to contribute. See [third-party notices](THIRD-PARTY-NOTICES.md).
