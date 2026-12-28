// Reference "phone" for the phone link: used by the tests, and the protocol the Android app follows (plan 2).
//   const phone = createPhoneClient({ ...parseQr(qrText), name: 'Pixel 8', keyPair });
//   await phone.connect({ pairCode });          // 'online' or 'pending' (waiting for approval on the PC)
//   const r = await phone.request('GET', '/api/version');
const noise = require('./noise');
const { envelope, openEnvelope, encodeMessage, decodeMessage, CONN_ID_LEN } = require('./frames');
const { PROLOGUE } = require('./link');

const ZERO = Buffer.alloc(CONN_ID_LEN);

function parseQr(qr) {
  const u = new URL(qr);
  if (u.protocol !== 'wasum:') throw new Error('not a WhatsApp Summary pairing code');
  return {
    relayUrl: u.searchParams.get('r'),
    roomId: u.searchParams.get('room'),
    pcKey: Buffer.from(u.searchParams.get('k') || '', 'base64url'),
    code: u.searchParams.get('c'),
  };
}

function createPhoneClient({ relayUrl, roomId, pcKey, name = 'טלפון', keyPair = noise.generateKeyPair(), WebSocketImpl = globalThis.WebSocket, requestTimeoutMs = 30000, pcWaitMs = 10000 }) {
  let ws = null;
  let hs = null;
  let tx = null;
  let state = 'idle'; // idle | connecting | pending | online | pc-offline | closed
  let seq = 0;
  let first = null; // { resolve, reject, timer } for connect()
  let pairCode = null;
  const waiting = new Map(); // request id -> { resolve, reject, timer, res, parts }
  const noticeFns = [];
  const pairedFns = [];

  const sendData = (buf) => { if (ws && ws.readyState === 1) ws.send(envelope('data', ZERO, buf)); };
  const sendMsg = (obj, body) => { if (tx) sendData(tx.send.encrypt(encodeMessage(obj, body))); };

  function failAll(err) {
    for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(err); }
    waiting.clear();
  }
  function settleFirst(err, value) {
    if (!first) return;
    clearTimeout(first.timer);
    const f = first;
    first = null;
    if (err) f.reject(err); else f.resolve(value);
  }

  // The PC is (back) online: start a fresh handshake. An older session is gone on the PC side.
  function handshake() {
    tx = null;
    hs = noise.createInitiator({ s: keyPair, rs: pcKey, prologue: PROLOGUE });
    const hello = { name };
    if (pairCode) hello.pair = pairCode;
    sendData(hs.writeMessage(Buffer.from(JSON.stringify(hello))));
  }

  function onTransport(payload) {
    let msg; let body;
    try { ({ msg, body } = decodeMessage(tx.recv.decrypt(payload))); } catch { ws.close(); return; }
    if (msg.t === 'res' || msg.t === 'chunk') {
      const w = waiting.get(msg.id);
      if (!w) return;
      if (msg.t === 'res') w.res = { status: msg.status, headers: msg.headers || {} };
      w.parts.push(body);
      if (!msg.more) {
        waiting.delete(msg.id);
        clearTimeout(w.timer);
        w.resolve({ ...w.res, body: Buffer.concat(w.parts) });
      }
    } else if (msg.t === 'notice') {
      sendMsg({ t: 'ack', id: msg.id });
      for (const fn of noticeFns) fn({ id: msg.id, text: msg.text, at: msg.at });
    } else if (msg.t === 'paired') {
      state = 'online';
      pairCode = null;
      for (const fn of pairedFns) fn();
    }
  }

  function onFrame(buf) {
    let env;
    try { env = openEnvelope(buf); } catch { return; }
    if (env.kind === 'hello') return handshake();
    if (env.kind === 'bye') {
      state = 'pc-offline';
      tx = null;
      failAll(new Error('the PC went away'));
      return;
    }
    if (!tx) {
      let reply;
      try { reply = JSON.parse(hs.readMessage(env.payload).toString() || '{}'); } catch { ws.close(); return; }
      tx = hs.split();
      hs = null;
      state = reply.ok ? 'online' : 'pending';
      if (reply.ok) pairCode = null;
      settleFirst(null, state);
      return;
    }
    onTransport(env.payload);
  }

  function connect({ pairCode: code = null } = {}) {
    pairCode = code;
    state = 'connecting';
    return new Promise((resolve, reject) => {
      first = { resolve, reject, timer: setTimeout(() => { settleFirst(new Error('the PC is offline')); try { ws.close(); } catch { /* closed */ } }, pcWaitMs) };
      ws = new WebSocketImpl(`${relayUrl}/room/${roomId}?role=phone`);
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (e) => onFrame(Buffer.from(e.data));
      ws.onerror = () => {};
      ws.onclose = () => {
        state = 'closed';
        tx = null;
        settleFirst(new Error('refused or closed'));
        failAll(new Error('connection closed'));
      };
    });
  }

  function request(method, path, { headers = {}, body = Buffer.alloc(0) } = {}) {
    if (!tx || state === 'closed' || state === 'pc-offline') return Promise.reject(new Error(state === 'pc-offline' ? 'the PC is offline' : 'not connected (closed)'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error('timeout: no answer from the PC')); }, requestTimeoutMs);
      waiting.set(id, { resolve, reject, timer, res: null, parts: [] });
      sendMsg({ t: 'req', id, method, path, headers }, Buffer.from(body));
    });
  }

  return {
    connect,
    request,
    onNotice: (fn) => noticeFns.push(fn),
    onPaired: (fn) => pairedFns.push(fn),
    // Sends an arbitrary data frame, for protocol tests (e.g. that the PC drops a tampered frame).
    sendRawData: (buf) => sendData(Buffer.from(buf)),
    close: () => { try { ws?.close(); } catch { /* closed */ } },
    get state() { return state; },
    get keyPair() { return keyPair; },
  };
}

module.exports = { createPhoneClient, parseQr };
