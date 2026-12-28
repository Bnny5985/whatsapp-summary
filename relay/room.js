// One relay room = one PC and up to MAX_PHONES phones. The room reads only the envelope (kind + connId)
// and forwards the encrypted payload untouched; it never has keys and never sees plaintext.
// No I/O here: the Node test relay (dev-server.js) and the Cloudflare Durable Object (worker.mjs) wrap it.
const { envelope, openEnvelope, CONN_ID_LEN } = require('../mobile/frames');

const MAX_FRAME = 1048576;
const MAX_PHONES = 5;
const ZERO = Buffer.alloc(CONN_ID_LEN);

function randomConnId() {
  const b = new Uint8Array(CONN_ID_LEN);
  globalThis.crypto.getRandomValues(b);
  return Buffer.from(b);
}

// A peer is { send(buf), close() }. attach* return { onFrame(buf), onClose() } for the transport to call.
// restore: rebuild state after the Durable Object woke from hibernation, without announcing anything again.
function createRoom({ now = Date.now } = {}) {
  let pc = null;
  const phones = new Map(); // connId hex -> { connId, peer }
  let lastActive = now();
  const touch = () => { lastActive = now(); };
  const tooBig = (buf) => !buf || buf.length > MAX_FRAME;

  function attachPc(peer, { restore = false } = {}) {
    if (pc && pc !== peer) { const old = pc; pc = null; try { old.close(); } catch { /* already gone */ } }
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
        const target = phones.get(env.connId.toString('hex'));
        if (!target) return;
        if (env.kind === 'data') target.peer.send(envelope('data', target.connId, env.payload));
        else if (env.kind === 'bye') { phones.delete(env.connId.toString('hex')); target.peer.close(); }
      },
      onClose() {
        if (pc !== peer) return;
        pc = null;
        for (const p of phones.values()) p.peer.send(envelope('bye', ZERO));
      },
    };
  }

  function attachPhone(peer, { connId = null, restore = false } = {}) {
    if (phones.size >= MAX_PHONES) return null;
    const id = connId ? Buffer.from(connId) : randomConnId();
    const key = id.toString('hex');
    phones.set(key, { connId: id, peer });
    touch();
    if (!restore && pc) {
      pc.send(envelope('hello', id));
      peer.send(envelope('hello', ZERO));
    }
    return {
      connId: id,
      onFrame(buf) {
        if (phones.get(key)?.peer !== peer) return;
        if (tooBig(buf)) { phones.delete(key); if (pc) pc.send(envelope('bye', id)); return peer.close(); }
        let env;
        try { env = openEnvelope(buf); } catch { phones.delete(key); if (pc) pc.send(envelope('bye', id)); return peer.close(); }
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
    get idleSince() { return lastActive; },
    get empty() { return !pc && phones.size === 0; },
  };
}

const ROOM_ID_RE = /^[0-9a-f]{32}$/;

module.exports = { createRoom, MAX_FRAME, MAX_PHONES, ROOM_ID_RE };
