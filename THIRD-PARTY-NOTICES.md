# Third-party notices (source candidate)

Project-owned code is GPL-3.0-only. Dependencies and assets retain their respective licences.

- libsignal 7.0.1, Baileys 7.3.1 and baileys-core 0.6.1: MIT as declared by upstream. The core has its own Rust/WASM third-party notices; exact upstream MIT text and source are included in the supplements.
- Electron: MIT; [upstream](https://github.com/electron/electron). Electron distributions contain separate Chromium/third-party notices.
- Rubik: SIL Open Font License; see public/fonts/OFL-Rubik.txt.

The dependency lockfiles identify exact declared dependency versions and source origins. This is a preliminary source-review notice, not a complete binary redistribution notice. Before distributing an installer/APK, retain all applicable copyright and licence files, verify corresponding source for covered components and reproducible build scripts, and review dependency licences and security. Do not distribute private configuration, databases, keys, model weights or user chat content.

## Windows Beta 8 audit

Runtime packages are installed from exact locks. Peer-only sharp/libvips is excluded because this read-only app does not generate outgoing media. The packaged engine includes a generated dependency/license inventory (106 npm packages and 266 Rust crates on Windows), Electron/Chromium notices, and the project license. Supplemental upstream texts are tracked under docs/third-party-licenses-supplement with SHA256. Baileys 7.3.1 removes the old whatsapp-rust-bridge dependency. The enum-assoc crate declares MIT OR Apache-2.0; the canonical Apache-2.0 terms are included, with the upstream source and metadata identified. Baileys-core declares MIT and includes its own third-party notices; the same exact monorepo commit supplies the MIT terms. The generated scanner found no missing declared license terms, but this remains a beta review, not a legal opinion. No public Beta 8 binary is attached yet.
