// Read-only WhatsApp message source on top of Baileys (no browser needed).
// It only LISTENS: new messages, history synced from the phone, deletions, edits, calls, connection state.
// The application receives the socket only through readOnly() (see readonly.js).
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  BufferJSON,
} from '@whiskeysockets/baileys';
import fs from 'node:fs';
import path from 'node:path';
import { readOnly } from './readonly.js';
import { normalizeMessage, normalizeChat, normalizeContact, describeProtocol } from './normalize.js';

// The synced collection that holds the phone's saved contacts.
const CONTACTS_COLLECTION = 'critical_unblock_low';

// A "download ticket": just enough of a media message (key + media keys/paths) to fetch the file later, as text.
// Thumbnails are dropped (they are the bulky part and not needed to download).
const HEAVY_FIELDS = new Set(['jpegThumbnail', 'streamingSidecar']);
export function packTicket(rawMessage) {
  if (!rawMessage?.key || !rawMessage.message) return null;
  return JSON.stringify({ key: rawMessage.key, message: rawMessage.message }, (k, v) => (HEAVY_FIELDS.has(k) ? undefined : BufferJSON.replacer(k, v)));
}
export function unpackTicket(text) {
  return text ? JSON.parse(text, BufferJSON.reviver) : null;
}

// Did a phone accept this login (or start to)? `registered` is set once the 8-character code was typed on the phone, `account`
// once linking succeeded (QR or code). Asking for a code only sets `me` and `pairingCode`. Anything unclear counts as accepted.
const loginAccepted = (c) => !!(c.registered || c.account || c.signalIdentities?.length || c.me?.lid || (c.me && !c.pairingCode));
const unusedCode = (c) => !!c?.me && !loginAccepted(c);

const OUTDATED_VERSION = 405;         // how WhatsApp refuses a client version it no longer accepts
const VERSION_LOOKUP_MS = 10 * 1000;
const QR_WAIT_MS = 45 * 1000;         // connected but no QR code after this long: start over
const RETRY_MS = 3000;
const MAX_RETRY_MS = 30 * 1000;

// Baileys wants a pino-like logger; we keep it silent and report through our own callbacks instead.
const silentLogger = {
  level: 'silent',
  child() { return silentLogger; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
};

/**
 * @param {object} o
 * @param {string}   o.authDir  where the login (linked-device keys) is stored - treat like a password
 * @param {function} [o.onQr]       (qrString) show it as a QR code to scan from the phone
 * @param {function} [o.onState]    (state, info) 'connecting' | 'linked' (the phone just accepted us) | 'open' | 'reconnecting' | 'logged_out'
 *                                  'reconnecting' info: { code, reason, unlinked, attempts, retryInMs }; attempts = failures in a row
 * @param {function} [o.onUnusedCode] () the stored login is only an 8-character code nobody typed yet: it may never bring a QR code
 * @param {function} [o.onMessage]  (message, { live }) message shaped for db.saveMessage
 * @param {function} [o.onHistory]  ({ messages, chats, progress, isLatest }) history the phone sent after linking
 * @param {function} [o.onDelete]   ({ id, chat_id })
 * @param {function} [o.onEdit]     ({ id, chat_id, content })
 * @param {function} [o.onCall]     (offer) an incoming call was seen (we never answer or reject it)
 * @param {function} [o.log]
 * @param {boolean}  [o.fetchLatestVersion] ask GitHub for the current WhatsApp Web version (off: use the bundled one, unless WhatsApp refuses it as outdated)
 */
export function createSource(o) {
  const noop = () => {};
  const { onQr = noop, onState = noop, onUnusedCode = noop, onMessage = noop, onHistory = noop, onContacts = noop, onDelete = noop, onEdit = noop, onCall = noop, log = noop } = o;
  let raw = null;
  let stopped = false;
  let guarded = null;
  let auth = null;
  let epoch = 0;            // goes up on relink(): whatever the previous login's socket still reports is ignored
  let reconnectTimer = null;
  let loggedOut = false;    // WhatsApp itself said that the current login is no longer valid
  let failures = 0;         // connections in a row that ended without a QR code or a login
  let lookupVersion = !!o.fetchLatestVersion;

  /** The connection ended (or could not be made): report it and try again, more slowly each time while there is no login to keep. */
  function retryLater({ code, reason, unlinked = false }) {
    const restart = code === DisconnectReason.restartRequired; // 515 is normal right after linking
    if (!restart) failures += 1;
    if (code === OUTDATED_VERSION) lookupVersion = true;
    const wait = restart ? 500 : unlinked ? Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS) : RETRY_MS;
    onState('reconnecting', { code, reason, unlinked: unlinked && !restart, attempts: failures, retryInMs: wait });
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(reconnect, wait);
  }

  function reconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (stopped) return;
    const mine = epoch;
    connect().catch((e) => {
      log(`reconnect failed: ${e.message}`);
      if (!stopped && mine === epoch) retryLater({ reason: e.message }); // one failure must not end the retries
    });
  }

  async function connect() {
    const mine = epoch;
    loggedOut = false; // only the answer to this connection counts
    onState('connecting');
    const { state, saveCreds } = await useMultiFileAuthState(o.authDir);
    if (mine !== epoch) return; // relink() was called meanwhile: this is the old login
    auth = state;
    let version;
    if (lookupVersion) {
      let timer;
      const tooLong = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), VERSION_LOOKUP_MS); });
      try { ({ version } = await Promise.race([fetchLatestBaileysVersion(), tooLong])); } catch (e) { log(`version lookup failed: ${e.message}`); }
      clearTimeout(timer);
    }

    if (mine !== epoch) return; // relink() was called meanwhile and opens its own connection
    if (unusedCode(state.creds)) onUnusedCode();
    raw = makeWASocket({
      ...(version ? { version } : {}), // an explicit `version: undefined` would override the library's default
      auth: state,
      logger: o.logger || silentLogger,
      // WhatsApp's servers currently drop "Desktop" clients that ask for full history (428 before the QR,
      // verified Nov 2026; see Baileys issue #2880). Chrome/Ubuntu is accepted and works with pairing codes.
      browser: o.browser || Browsers.ubuntu('Chrome'),
      syncFullHistory: o.syncFullHistory ?? true,
      markOnlineOnConnect: false,           // do not look "online" - the phone keeps its own notifications
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    });
    guarded = readOnly(raw);
    const sock = raw;
    // An open connection that never brings a QR code would otherwise wait forever.
    let qrTimer = state.creds.me ? null : setTimeout(() => {
      if (mine === epoch && !stopped) sock.end(Object.assign(new Error('no QR code arrived'), { output: { statusCode: 408 } }));
    }, QR_WAIT_MS);
    qrTimer?.unref?.();

    raw.ev.on('creds.update', () => (mine === epoch ? saveCreds() : undefined)); // never write an old login into the new folder

    raw.ev.on('connection.update', ({ connection, lastDisconnect, qr, isNewLogin }) => {
      if (qr || isNewLogin || connection === 'open' || connection === 'close') { clearTimeout(qrTimer); qrTimer = null; }
      if (mine !== epoch) return;
      if (qr || isNewLogin || connection === 'open') failures = 0;
      if (qr) onQr(qr);
      if (isNewLogin) onState('linked');
      if (connection === 'open') onState('open');
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) { loggedOut = true; return onState('logged_out', { code }); }
        if (stopped) return;
        retryLater({ code, reason: lastDisconnect?.error?.message, unlinked: !state.creds.me });
      }
    });

    raw.ev.on('messages.upsert', ({ messages, type }) => {
      for (const m of messages) {
        const proto = describeProtocol(m);
        if (proto) {
          if (proto.kind === 'delete') onDelete(proto);
          else if (proto.kind === 'edit') onEdit(proto);
          continue;
        }
        const msg = normalizeMessage(m);
        if (msg) onMessage(msg, { live: type === 'notify', raw: m });
      }
    });

    raw.ev.on('contacts.upsert', (list) => onContacts(list.map(normalizeContact).filter(Boolean)));
    raw.ev.on('contacts.update', (list) => onContacts(list.map(normalizeContact).filter(Boolean)));

    raw.ev.on('messaging-history.set', ({ messages = [], chats = [], contacts = [], progress, isLatest }) => {
      onHistory({
        messages: messages.map(normalizeMessage).filter(Boolean),
        chats: chats.map(normalizeChat).filter(Boolean),
        contacts: contacts.map(normalizeContact).filter(Boolean),
        progress: progress ?? null,
        isLatest: !!isLatest,
      });
    });

    raw.ev.on('call', (calls) => { for (const c of calls) onCall({ id: c.id, from: c.from, status: c.status, isVideo: !!c.isVideo, isGroup: !!c.isGroup }); });
  }

  /**
   * Ask WhatsApp again for the address book (the names as the user saved them on the phone).
   * WhatsApp normally sends it once, while linking, and afterwards only the changes; this re-reads the whole list.
   * It is a read: we forget our local copy's version, so the server sends the full list, which arrives as onContacts.
   */
  async function refreshContacts() {
    if (!raw || !auth) throw new Error('WhatsApp is not connected');
    await auth.keys.set({ 'app-state-sync-version': { [CONTACTS_COLLECTION]: null } });
    await raw.resyncAppState([CONTACTS_COLLECTION], true);
  }

  /** Throws unless the login may be deleted: WhatsApp ended it, or no phone ever accepted it (in memory and on disk). */
  function assertDisposable() {
    if (loggedOut) return;
    let stored = null;
    try {
      stored = JSON.parse(fs.readFileSync(path.join(o.authDir, 'creds.json'), 'utf8'));
      if (!stored || typeof stored !== 'object') throw new Error('unexpected content');
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('cannot verify the stored WhatsApp login, so it was kept'); // no details: the file is secret
    }
    if ([auth?.creds, stored].some((c) => c && loginAccepted(c))) throw new Error('already linked');
  }

  /**
   * Forget this computer's WhatsApp login and start again unlinked (used after the phone removed the link, or when a
   * login was never used). Only local files are deleted; nothing is sent to WhatsApp.
   * Refuses, before touching anything, when the login may still be valid.
   */
  async function relink() {
    assertDisposable();
    stopped = true;
    epoch += 1;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    failures = 0;
    const old = raw;
    raw = null;
    guarded = null;
    try { old?.end(undefined); } catch { /* already closed */ }
    fs.rmSync(o.authDir, { recursive: true, force: true });
    auth = null;
    stopped = false;
    return connect();
  }

  return {
    relink,
    /** Connect now instead of waiting for the next automatic try. Does nothing while a connection is being made or is open. */
    retry: () => { if (reconnectTimer) reconnect(); },
    start: () => { stopped = false; return connect(); },
    stop: () => { stopped = true; try { raw?.end(undefined); } catch { /* already closed */ } },
    /**
     * Downloads and decrypts the file of a message we received (a read: it only fetches from WhatsApp's CDN).
     * No "ask the phone to re-upload" fallback: an expired file simply fails.
     */
    downloadMedia: (rawMessage) =>
      downloadMediaMessage(rawMessage, 'buffer', {}, { logger: silentLogger, reuploadRequest: async (m) => m }),
    refreshContacts,
    /** The read-only view of the socket (null until start() has run). */
    get socket() { return guarded; },
  };
}
