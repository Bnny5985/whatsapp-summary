# Security

## Reporting a problem

Please do not describe a vulnerability in a public issue. Use **Security → Report a vulnerability** on the GitHub page of this
repository. If that button is not there, open an issue that only asks for a private way to get in touch, without details.

Never attach real data to a report or an issue: no messages, contact names, phone numbers, QR codes, database files, `.env`, or
anything from `wa-auth/` or `p2p/`. Log files can contain chat names, so check them first. Reproduce with invented data.

Only the newest version gets fixes. This is a volunteer beta project, so there is no promised response time.

## What is protected, and what is not

- The dashboard listens on `127.0.0.1` only. Phones get in through the paired-device bridge (`p2p-bridge/`) or the owner's own
  Tailscale login. The README describes the details under "Security model".
- The WhatsApp layer (`wa/`) is read-only: sending, deleting and marking as read are blocked in code and covered by tests.
- **Nothing is encrypted on disk by the app.** This includes the messages (`whatsapp_history.db`, `archive.db`), the memory
  (`knowledge.db`), all backups in `backups/`, the WhatsApp login (`wa-auth/`) and the keys in `.env`. They are protected only by the
  permissions of your user account. Any program running as you can read them, and so can anyone holding a disk without BitLocker or
  FileVault. Turn on disk encryption.
- The memory of groups and contacts is off until you turn it on, for each group or contact separately. It is left out of a request
  that a cloud model could answer, unless that chat is marked as local only.
- "Forget" clears the live memory, not existing backups. Those copies go away after 7 newer memory backups, about a week.
- A paired phone acts as the owner on most screens. It can read chats, change the memory, change the privacy mode and start a backup. It cannot change AI keys,
  Telegram, the WhatsApp link, phone access, or delete the stored data. Revoke a lost phone on the computer.
- The Windows installer is not signed. The macOS build has an ad-hoc signature only and is not notarized. Compare the SHA-256 published
  with a release before installing. That detects a damaged download, but does not prove who built the file.
- The app uses an unofficial WhatsApp client library. That may be against WhatsApp's terms.

## Restoring a backup

There is no restore button. The files are in `backups/` inside the data folder (Settings → system status → open the data folder).

1. Quit the app completely, and copy the whole data folder somewhere safe.
2. Copy `work-<time>.db` over `whatsapp_history.db`.
3. If you used the memory, copy `knowledge-<time>.db` with the same time over `knowledge.db`.
4. Delete the `-wal` and `-shm` files next to both databases, then start the app.

Facts you removed after that time come back, and memory you turned off since then is on again.
