// The PC's identity for the phone link (room id, relay secret for the PC slot, X25519 key pair), QR pairing, and the paired phones.
// Stored in the data folder (mobile.json, owner-only file mode), never in the repository.
// The one-time pairing code lives only in memory: it is shown in the QR and burned after one use.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { generateKeyPair, keyPairFromPrivate } = require('./noise');
const { roomIdFor } = require('../relay/room');

const PAIRING_MS = 5 * 60 * 1000;
const NAME_MAX = 40;
const TOUCH_EVERY_MS = 60 * 1000;
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function createDevices({ file, now = Date.now }) {
  let state = null;
  let pairing = null; // { code: Buffer, expiresAt }
  let held = null; // { key: Buffer, name, at }

  function load() {
    if (state) return state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { state = null; }
    if (!state || !state.private_key || !/^[0-9a-f]{64}$/.test(state.pc_secret || '')) {
      const kp = generateKeyPair();
      state = { pc_secret: crypto.randomBytes(32).toString('hex'), private_key: b64u(kp.privateKey), devices: [] };
    }
    if (!Array.isArray(state.devices)) state.devices = [];
    // The room id is derived from the PC secret, so the relay can check the PC without storing anything.
    if (state.room_id !== roomIdFor(state.pc_secret)) { state.room_id = roomIdFor(state.pc_secret); save(); }
    return state;
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function identity() {
    const s = load();
    const kp = keyPairFromPrivate(Buffer.from(s.private_key, 'base64url'));
    return { roomId: s.room_id, pcSecret: s.pc_secret, publicKey: kp.publicKey, privateKey: kp.privateKey };
  }

  function startPairing({ relayUrl }) {
    const id = identity();
    pairing = { code: crypto.randomBytes(16), expiresAt: now() + PAIRING_MS };
    held = null;
    const code = b64u(pairing.code);
    const q = new URLSearchParams({ r: relayUrl, room: id.roomId, k: b64u(id.publicKey), c: code });
    return { code, expiresAt: pairing.expiresAt, qr: `wasum://pair?${q}` };
  }

  function checkPairing(code, phoneKey, name) {
    const p = pairing;
    if (!p || now() > p.expiresAt) { pairing = null; return 'bad'; }
    let given;
    try { given = Buffer.from(String(code || ''), 'base64url'); } catch { return 'bad'; }
    if (given.length !== p.code.length || !crypto.timingSafeEqual(given, p.code)) return 'bad';
    pairing = null; // burned: one use only
    held = { key: Buffer.from(phoneKey), name: String(name || 'טלפון').trim().slice(0, NAME_MAX) || 'טלפון', at: now() };
    return 'pending';
  }

  const pending = () => (held ? { key: b64u(held.key), name: held.name, at: held.at } : null);

  function approve() {
    if (!held) throw new Error('devices: nothing to approve');
    const s = load();
    const key = b64u(held.key);
    s.devices = s.devices.filter((d) => d.key !== key);
    const dev = { id: crypto.randomBytes(8).toString('hex'), name: held.name, key, paired_at: now(), last_seen: now() };
    s.devices.push(dev);
    held = null;
    save();
    return { ...dev };
  }

  function reject() { held = null; }

  const list = () => load().devices.map((d) => ({ ...d }));

  function isPaired(key) {
    const k = b64u(key);
    const d = load().devices.find((x) => x.key === k);
    return d ? { ...d } : null;
  }

  function revoke(id) {
    const s = load();
    const before = s.devices.length;
    s.devices = s.devices.filter((d) => d.id !== id);
    if (s.devices.length === before) return false;
    save();
    return true;
  }

  function touch(id) {
    const d = load().devices.find((x) => x.id === id);
    if (!d || now() - (d.last_seen || 0) < TOUCH_EVERY_MS) return;
    d.last_seen = now();
    save();
  }

  return { identity, startPairing, checkPairing, pending, approve, reject, list, isPaired, revoke, touch };
}

module.exports = { createDevices, PAIRING_MS };
