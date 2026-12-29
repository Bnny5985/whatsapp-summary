# Third-party notices (source candidate)

Project-owned code is GPL-3.0-only. Dependencies and assets retain their respective licences.

- libsignal 6.0.0: GPL-3.0, Open Whisper Systems / contributors; [upstream](https://github.com/WhiskeySockets/libsignal-node). Exact source and licence are in the wa package dependency resolved by wa/package-lock.json.
- @whiskeysockets/baileys 7.0.0-rc14: MIT; [upstream](https://github.com/WhiskeySockets/Baileys).
- Electron: MIT; [upstream](https://github.com/electron/electron). Electron distributions contain separate Chromium/third-party notices.
- Rubik: SIL Open Font License; see public/fonts/OFL-Rubik.txt.

The dependency lockfiles identify exact declared dependency versions and source origins. This is a preliminary source-review notice, not a complete binary redistribution notice. Before distributing an installer/APK, retain all applicable copyright and licence files, verify corresponding source for covered components and reproducible build scripts, and review dependency licences and security. Do not distribute private configuration, databases, keys, model weights or user chat content.

## Windows Beta 8 audit

Runtime packages are installed from exact locks. Peer-only sharp/libvips is excluded because this read-only app does not generate outgoing media. The packaged engine includes a generated dependency/license inventory (123 npm packages and 266 Rust crates on Windows), Electron/Chromium notices, and the project license. Supplemental upstream texts are tracked under docs/third-party-licenses-supplement with SHA256. Two packages (whatsapp-rust-bridge 0.5.4 and enum-assoc 1.4.2) declare standard permissive licenses but omit a license text file in their published package and exact source commit; flagged for redistribution review. No public Beta 8 binary is attached yet.
