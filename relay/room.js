// One relay room = one PC and up to MAX_PHONES phones. The room reads only the envelope (kind + connId)
// and forwards the encrypted payload untouched; it never has keys and never sees plaintext.
// No I/O here: the Node test relay (dev-server.js) and the Cloudflare Durable Object (worker.mjs) wrap it.
//
// Availability rules (the encryption already protects content):
// - The PC slot needs the room's PC secret (registered by the first PC connection, checked by the transport
//   with checkPcSecret), so someone who only knows the room id cannot kick the PC out.
// - A phone counts towards MAX_PHONES only after the PC confirms it (PC sends 'hello' with its connId after a
//   good handshake). Unconfirmed phones wait at most PENDING_MS, and when MAX_PENDING are waiting the oldest
//   is pushed out, so idle connections cannot fill the room.
const crypto = require('crypto');
const { envelope, openEnvelope, CONN_ID_LEN } = require('../mobile/frames');

const MAX_FRAME = 1048576;
const MAX_PHONES = 5;
const MAX_PENDING = 20;
const PENDING_MS = 20 * 1000;
const ZERO = Buffer.alloc(CONN_ID_LEN);
const ROOM_ID_RE = /^[0-9a-f]{32}$/;
const PC_SECRET_RE = /^[0-9a-f]{64}$/;

function randomConnId() {
  const b = new Uint8Array(CONN_ID_LEN);
  globalThis.crypto.getRandomValues(b);
  return Buffer.from(b);
}

// storedHash: hex SHA-256 of the registered PC secret, or null for a room no PC has used yet.
function checkPcSecret(storedHash, secret) {
  if (!PC_SECRET_RE.test(String(secret || ''))) return { ok: false };
  const hash = crypto.createHash('sha256').update(String(secret)).digest('hex');
  if (!storedHash) return { ok: true, hash, registered: true };
  const ok = crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(storedHash, 'hex'));
  return { ok, hash };
}

// A peer is { send(buf), close(), mark?(state) }. mark('confirmed' | 'evicted') lets the Durable Object
// remember a socket's state across hibernation. attach* return { onFrame(buf), onClose() }.
function createRoom({ now = Date.now } = {}) {
  let pc = null;
  const phones = new Map(); // connId hex -> { connId, peer, confirmed, at }
  let lastActive = now();
  const touch = () => { lastActive = now(); };
  const tooBig = (buf) => !buf || buf.length > MAX_FRAME;
  const confirmedCount = () => [...phones.values()].filter((p) => p.confirmed).length;

  function dropPhone(key, { tellPc = true } = {}) {
    const p = phones.get(key);
    if (!p) return;
    phones.delete(key);
    try { p.peer.mark?.('evicted'); } catch { /* ignore */ }
    try { p.peer.close(); } catch { /* already gone */ }
    if (tellPc && pc) pc.send(envelope('bye', p.connId));
  }

  function sweep() {
    const t = now();
    for (const [key, p] of phones) if (!p.confirmed && t - p.at > PENDING_MS) dropPhone(key);
  }

  function attachPc(peer, { restore = false } = {}) {
    if (pc && pc !== peer) {
      const old = pc;
      pc = null;
      try { old.mark?.('evicted'); } catch { /* ignore */ }
      try { old.close(); } catch { /* already gone */ }
    }
    pc = peer;
    touch();
    if (!restore) {
      for (const p of phones.values()) {
        peer.send(envelope('hello', p.connId));
        p.peer.send(envelope('hello', ZERO));
      }
    }
    return {
      onFrame(buf) {
        if (pc !== peer) return;
        if (tooBig(buf)) return peer.close();
        let env;
        try { env = openEnvelope(buf); } catch { return peer.close(); }
        touch();
        const key = env.connId.toString('hex');
        const target = phones.get(key);
        if (!target) return;
        if (env.kind === 'data') target.peer.send(envelope('data', target.connId, env.payload));
        else if (env.kind === 'bye') dropPhone(key, { tellPc: false });
        else if (env.kind === 'hello' && !target.confirmed) {
          if (confirmedCount() >= MAX_PHONES) return dropPhone(key);
          target.confirmed = true;
          try { target.peer.mark?.('confirmed'); } catch { /* ignore */ }
        }
      },
      onClose() {
        if (pc !== peer) return;
        pc = null;
        for (const p of phones.values()) p.peer.send(envelope('bye', ZERO));
      },
    };
  }

  function attachPhone(peer, { connId = null, restore = false, confirmed = false } = {}) {
    sweep();
    const waiting = [...phones.entries()].filter(([, p]) => !p.confirmed).sort((a, b) => a[1].at - b[1].at);
    if (!confirmed && waiting.length >= MAX_PENDING) dropPhone(waiting[0][0]);
    const id = connId ? Buffer.from(connId) : randomConnId();
    const key = id.toString('hex');
    phones.set(key, { connId: id, peer, confirmed, at: now() });
    touch();
    if (!restore && pc) {
      pc.send(envelope('hello', id));
      peer.send(envelope('hello', ZERO));
    }
    return {
      connId: id,
      onFrame(buf) {
        if (phones.get(key)?.peer !== peer) return;
        if (tooBig(buf)) return dropPhone(key);
        let env;
        try { env = openEnvelope(buf); } catch { return dropPhone(key); }
        touch();
        if (env.kind === 'data' && pc) pc.send(envelope('data', id, env.payload));
      },
      onClose() {
        if (phones.get(key)?.peer !== peer) return;
        phones.delete(key);
        if (pc) pc.send(envelope('bye', id));
      },
    };
  }

  return {
    attachPc,
    attachPhone,
    sweep,
    get idleSince() { return lastActive; },
    get empty() { return !pc && phones.size === 0; },
  };
}

module.exports = { createRoom, checkPcSecret, MAX_FRAME, MAX_PHONES, MAX_PENDING, PENDING_MS, ROOM_ID_RE };
