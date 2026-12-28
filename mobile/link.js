// Engine side of the phone link. Keeps one outbound WebSocket to the relay (the PC slot of this PC's room),
// runs a Noise IK responder per phone connection, and replays each phone request as a loopback HTTP request
// into web.js, marked with a per-process secret (X-Mobile-Token) so web.js treats it as a paired phone:
// never "this computer", so everything limited to the computer itself stays refused.
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const noise = require('./noise');
const { envelope, openEnvelope, encodeMessage, decodeMessage, splitBody } = require('./frames');
const { PC_PROTOCOL } = require('../relay/room');

const PROLOGUE = Buffer.from('wasum-phone-link-v1');
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
// Headers a phone may not set: identity, routing and framing are decided here.
const DROP_HEADERS = /^(host|origin|referer|cookie|forwarded|x-forwarded-.*|tailscale-.*|x-mobile-.*|connection|keep-alive|content-length|transfer-encoding|upgrade|te|trailer)$/i;
const PASS_RESPONSE_HEADERS = ['content-type', 'cache-control', 'content-disposition', 'last-modified', 'etag'];
const MAX_NOTICES = 100;
const NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STABLE_MS = 60 * 1000; // online this long -> back-off starts from the beginning again

// The PC secret goes to the relay in the connection handshake, so the connection must be encrypted (wss://).
// ws:// is allowed only to this computer (local tests). Returns the cleaned address, '' for none, or throws.
function checkRelayUrl(value) {
  const v = String(value || '').trim().replace(/\/+$/, '');
  if (!v) return '';
  let u;
  try { u = new URL(v); } catch { throw new Error('relay: not an address'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'wss:' || (u.protocol === 'ws:' && loopback))) throw new Error('relay: the address must start with wss://');
  if (u.search || u.hash || u.username || u.password || /\s/.test(v)) throw new Error('relay: the address may not carry extra parts');
  return v;
}

// Telegram texts are HTML; phones get plain text.
function stripHtml(s) {
  return String(s ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function createLink({
  devices, relayUrl = '', port, log = () => {}, logError = () => {},
  WebSocketImpl = globalThis.WebSocket, backoffMs = 1000, maxBackoffMs = 60000, upstreamTimeoutMs = 25000,
  noticesFile = null, now = Date.now,
}) {
  const token = crypto.randomBytes(32).toString('hex');
  let url = '';
  try { url = checkRelayUrl(relayUrl); } catch (e) { logError(`phone link: ${e.message} - the phone link stays off`); }
  let ws = null;
  let state = 'off';
  let wanted = false;
  let timer = null;
  let delay = backoffMs;
  let onlineSince = 0;
  const conns = new Map(); // connId hex -> { connId, hs, tx, device, state: 'handshake'|'pending'|'online', key }

  // ---------- notices (persisted so a restart does not lose a reminder for an offline phone) ----------
  let notices = {};
  try { if (noticesFile) notices = JSON.parse(fs.readFileSync(noticesFile, 'utf8')) || {}; } catch { notices = {}; }
  let noticeSeq = Math.max(0, ...Object.values(notices).flat().map((n) => n.id || 0));
  function saveNotices() {
    if (!noticesFile) return;
    try { fs.writeFileSync(noticesFile, JSON.stringify(notices), { mode: 0o600 }); } catch (e) { logError('phone link: saving notices failed:', e.message); }
  }

  // ---------- sending ----------
  function sendEnv(kind, connId, payload) {
    if (ws && ws.readyState === 1) ws.send(envelope(kind, connId, payload));
  }
  function sendMsg(conn, obj, body) {
    if (conns.get(conn.connId.toString('hex')) !== conn || !conn.tx) return;
    sendEnv('data', conn.connId, conn.tx.send.encrypt(encodeMessage(obj, body)));
  }
  function drop(conn) {
    conns.delete(conn.connId.toString('hex'));
    sendEnv('bye', conn.connId);
  }
  function deliverNotices(conn) {
    for (const n of notices[conn.device.id] || []) sendMsg(conn, { t: 'notice', id: n.id, text: n.text, at: n.at });
  }
  function goOnline(conn, device) {
    conn.device = device;
    conn.state = 'online';
    devices.touch(device.id);
    deliverNotices(conn);
  }

  // ---------- frames from the relay ----------
  function newConn(connId) {
    const conn = { connId: Buffer.from(connId), hs: noise.createResponder({ s: devices.identity(), prologue: PROLOGUE }), tx: null, device: null, state: 'handshake', key: null };
    conns.set(conn.connId.toString('hex'), conn);
    return conn;
  }

  function onHandshake(conn, payload) {
    let hello;
    try { hello = JSON.parse(conn.hs.readMessage(payload).toString() || '{}'); } catch { return drop(conn); }
    const rs = conn.hs.remoteStatic;
    conn.key = Buffer.from(rs).toString('base64url');
    const device = devices.isPaired(rs);
    let reply;
    if (device) reply = { ok: true };
    else if (hello && typeof hello.pair === 'string' && devices.checkPairing(hello.pair, rs, hello.name) === 'pending') reply = { pending: true };
    else return drop(conn);
    const msg2 = conn.hs.writeMessage(Buffer.from(JSON.stringify(reply)));
    conn.tx = conn.hs.split();
    conn.hs = null;
    sendEnv('data', conn.connId, msg2);
    sendEnv('hello', conn.connId); // tell the relay this phone is confirmed
    if (device) goOnline(conn, device);
    else { conn.state = 'pending'; log(`phone link: "${devices.pending()?.name}" asks to pair`); }
  }

  function onTransport(conn, payload) {
    let msg; let body;
    try { ({ msg, body } = decodeMessage(conn.tx.recv.decrypt(payload))); } catch { return drop(conn); }
    if (!msg || typeof msg !== 'object') return drop(conn);
    if (msg.t === 'req') {
      if (conn.state !== 'online') return sendMsg(conn, { t: 'res', id: msg.id, status: 403, headers: { 'content-type': 'application/json; charset=utf-8' }, more: false }, Buffer.from('{"error":"not approved yet"}'));
      return bridge(conn, msg, body);
    }
    if (msg.t === 'ack' && conn.device) {
      const q = notices[conn.device.id];
      if (q) { notices[conn.device.id] = q.filter((n) => n.id !== msg.id); saveNotices(); }
    }
  }

  function onFrame(buf) {
    let env;
    try { env = openEnvelope(buf); } catch { return; }
    const key = env.connId.toString('hex');
    if (env.kind === 'hello') { newConn(env.connId); return; }
    if (env.kind === 'bye') { conns.delete(key); return; }
    const conn = conns.get(key) || newConn(env.connId);
    if (conn.state === 'handshake') onHandshake(conn, env.payload);
    else onTransport(conn, env.payload);
  }

  // ---------- requests into web.js ----------
  function bridge(conn, msg, body) {
    const id = msg.id;
    let done = false;
    const reply = (status, headers, data) => {
      if (done) return;
      done = true;
      const parts = splitBody(data);
      parts.forEach((p, i) => sendMsg(conn, i === 0
        ? { t: 'res', id, status, headers, more: parts.length > 1 }
        : { t: 'chunk', id, more: i < parts.length - 1 }, p));
    };
    const fail = (status, error) => reply(status, { 'content-type': 'application/json; charset=utf-8' }, Buffer.from(JSON.stringify({ error })));
    const method = String(msg.method || '').toUpperCase();
    const reqPath = String(msg.path || '');
    if (!METHODS.has(method) || !reqPath.startsWith('/') || reqPath.startsWith('//')) return fail(400, 'bad request');
    const headers = {};
    for (const [k, v] of Object.entries(msg.headers || {})) if (!DROP_HEADERS.test(k) && typeof v === 'string') headers[k.toLowerCase()] = v;
    headers.host = `127.0.0.1:${port}`;
    headers['x-mobile-token'] = token;
    headers['x-mobile-device'] = conn.device.id;
    headers['content-length'] = String(body.length);
    // node:http throws at once on a path or header it cannot send; that must answer 400, not escape.
    let req;
    try {
      req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, onResponse);
    } catch {
      return fail(400, 'bad request');
    }
    function onResponse(res) {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const out = {};
        for (const h of PASS_RESPONSE_HEADERS) if (res.headers[h]) out[h] = String(res.headers[h]);
        reply(res.statusCode, out, Buffer.concat(chunks));
      });
      res.on('error', () => fail(502, 'upstream failed'));
    }
    req.setTimeout(upstreamTimeoutMs, () => { req.destroy(); fail(504, 'the computer took too long'); });
    req.on('error', () => fail(502, 'upstream failed'));
    req.end(body);
  }

  // ---------- relay connection ----------
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; connect(); }, delay);
    delay = Math.min(delay * 2, maxBackoffMs);
  }

  function connect() {
    if (!wanted) return;
    if (!url) { state = 'off'; return; }
    const id = devices.identity();
    state = 'connecting';
    let sock;
    try {
      // The secret goes in the handshake header, not the address (see relay/room.js pcSecretFromProtocols).
      sock = new WebSocketImpl(`${url}/room/${id.roomId}?role=pc`, [PC_PROTOCOL, id.pcSecret]);
    } catch (e) {
      logError('phone link: bad relay address:', e.message);
      return schedule();
    }
    ws = sock;
    sock.binaryType = 'arraybuffer';
    sock.onopen = () => {
      if (ws !== sock) return;
      state = 'online';
      onlineSince = now();
      log('phone link: connected to the relay');
    };
    sock.onmessage = (e) => { if (ws === sock) onFrame(Buffer.from(e.data)); };
    sock.onerror = () => {};
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      conns.clear();
      if (onlineSince && now() - onlineSince >= STABLE_MS) delay = backoffMs;
      onlineSince = 0;
      if (!wanted) { state = 'off'; return; }
      state = 'connecting';
      schedule();
    };
  }

  function start() {
    wanted = true;
    if (!ws && !timer) connect();
  }

  function stop() {
    wanted = false;
    clearTimeout(timer);
    timer = null;
    const sock = ws;
    ws = null;
    conns.clear();
    state = 'off';
    delay = backoffMs;
    if (sock) { try { sock.close(); } catch { /* already closed */ } }
  }

  // ---------- used by the settings endpoints ----------
  function approve() {
    const pend = devices.pending();
    const device = devices.approve();
    const conn = [...conns.values()].find((c) => c.state === 'pending' && c.key === pend?.key);
    if (conn) {
      sendMsg(conn, { t: 'paired' });
      goOnline(conn, device);
    }
    return device;
  }

  function reject() {
    const pend = devices.pending();
    devices.reject();
    for (const c of [...conns.values()]) if (c.state === 'pending' && (!pend || c.key === pend.key)) drop(c);
  }

  function revoke(id) {
    const ok = devices.revoke(id);
    for (const c of [...conns.values()]) if (c.device?.id === id) drop(c);
    if (notices[id]) { delete notices[id]; saveNotices(); }
    return ok;
  }

  function notify(text) {
    const n = { id: ++noticeSeq, text: String(text), at: now() };
    const cutoff = now() - NOTICE_TTL_MS;
    for (const d of devices.list()) {
      notices[d.id] = [...(notices[d.id] || []).filter((x) => x.at > cutoff), n].slice(-MAX_NOTICES);
    }
    saveNotices();
    for (const c of conns.values()) if (c.state === 'online') sendMsg(c, { t: 'notice', ...n });
  }

  function setRelay(newUrl) {
    url = checkRelayUrl(newUrl);
    const was = wanted;
    stop();
    if (was) start();
  }

  const status = () => ({ state, relay: url, phones_online: [...conns.values()].filter((c) => c.state === 'online').length });

  return { start, stop, status, notify, approve, reject, revoke, setRelay, token };
}

module.exports = { createLink, stripHtml, checkRelayUrl, PROLOGUE };
