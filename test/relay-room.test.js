// One relay room: forwards opaque frames between a PC and up to 5 phones, reading only the envelope.
const test = require('node:test');
const assert = require('node:assert');
const { createRoom, MAX_FRAME, MAX_PHONES, MAX_PENDING, PENDING_MS, checkPcSecret, roomIdFor, PC_PROTOCOL, pcSecretFromProtocols } = require('../relay/room');
const { startDevRelay } = require('../relay/dev-server');
const { envelope, openEnvelope } = require('../mobile/frames');

const ZERO = Buffer.alloc(16);
function peer() {
  const p = { got: [], closed: false };
  p.send = (buf) => p.got.push(openEnvelope(buf));
  p.close = () => { p.closed = true; };
  return p;
}

test('phone frame reaches the PC with its connId', () => {
  const room = createRoom();
  const pc = peer(); const ph = peer();
  room.attachPc(pc);
  const h = room.attachPhone(ph);
  h.onFrame(envelope('data', ZERO, Buffer.from('hi')));
  const data = pc.got.filter((g) => g.kind === 'data');
  assert.strictEqual(data.length, 1);
  assert.ok(data[0].connId.equals(h.connId));
  assert.strictEqual(data[0].payload.toString(), 'hi');
});

test('PC frame reaches only the addressed phone', () => {
  const room = createRoom();
  const pc = peer(); const a = peer(); const b = peer();
  const hp = room.attachPc(pc);
  const ha = room.attachPhone(a);
  room.attachPhone(b);
  hp.onFrame(envelope('data', ha.connId, Buffer.from('for a')));
  assert.deepStrictEqual(a.got.filter((g) => g.kind === 'data').map((g) => g.payload.toString()), ['for a']);
  assert.strictEqual(b.got.filter((g) => g.kind === 'data').length, 0);
});

test('the PC confirms at most 5 phones; a sixth confirmation closes that phone', () => {
  const room = createRoom();
  const hp = room.attachPc(peer());
  assert.strictEqual(MAX_PHONES, 5);
  const ok = [];
  for (let i = 0; i < MAX_PHONES; i++) { const p = peer(); const h = room.attachPhone(p); hp.onFrame(envelope('hello', h.connId)); ok.push(p); }
  const sixth = peer();
  const h6 = room.attachPhone(sixth);
  hp.onFrame(envelope('hello', h6.connId));
  assert.ok(sixth.closed);
  assert.ok(ok.every((p) => !p.closed));
});

test('unconfirmed phones never fill the room: the oldest waiting one is pushed out', () => {
  const room = createRoom();
  room.attachPc(peer());
  const waiting = [];
  for (let i = 0; i < MAX_PENDING; i++) { const p = peer(); room.attachPhone(p); waiting.push(p); }
  const fresh = peer();
  assert.ok(room.attachPhone(fresh));
  assert.ok(waiting[0].closed);
  assert.ok(!fresh.closed);
});

test('a phone restored with its old connect time is swept on time', () => {
  let t = 10 * PENDING_MS;
  const room = createRoom({ now: () => t });
  const p = peer();
  room.attachPhone(p, { restore: true, at: t - PENDING_MS - 1 });
  room.sweep();
  assert.ok(p.closed);
});

test('a phone the PC never confirms is closed after the waiting time', () => {
  let t = 0;
  const room = createRoom({ now: () => t });
  room.attachPc(peer());
  const p = peer();
  room.attachPhone(p);
  t += PENDING_MS + 1;
  room.sweep();
  assert.ok(p.closed);
});

test('PC secret: only the secret the room id was made from opens the PC slot', () => {
  const A = 'a'.repeat(64); const B = 'b'.repeat(64);
  const room = roomIdFor(A);
  assert.match(room, /^[0-9a-f]{32}$/);
  assert.ok(checkPcSecret(room, A));
  assert.ok(!checkPcSecret(room, B));
  assert.ok(!checkPcSecret(room, ''));
  assert.ok(!checkPcSecret(room, 'short'));
});

test('dev relay: a PC with the wrong secret is refused and the real PC stays', async () => {
  const relay = await startDevRelay({ port: 0 });
  const room = roomIdFor('a'.repeat(64));
  const open = (q, secret) => new Promise((resolve) => {
    const ws = new WebSocket(`${relay.url}/room/${room}?${q}`, secret ? [PC_PROTOCOL, secret] : undefined);
    ws.onopen = () => resolve({ ws, open: true });
    ws.onerror = () => resolve({ ws, open: false });
  });
  try {
    // The secret in the address is ignored: it must come in the handshake header, so it never lands in URL logs.
    const inUrl = await open('role=pc&secret=' + 'a'.repeat(64));
    assert.strictEqual(inUrl.open, false);
    const real = await open('role=pc', 'a'.repeat(64));
    assert.strictEqual(real.ws.protocol, PC_PROTOCOL); // the relay answers only the protocol name, never the secret
    assert.ok(real.open);
    const fake = await open('role=pc', 'b'.repeat(64));
    assert.ok(!fake.open);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(real.ws.readyState, 1);
    real.ws.close();
  } finally {
    await relay.close();
  }
});

test('oversized frame is dropped and the sender closed', () => {
  const room = createRoom();
  const pc = peer(); const ph = peer();
  room.attachPc(pc);
  const h = room.attachPhone(ph);
  assert.strictEqual(MAX_FRAME, 1048576);
  h.onFrame(envelope('data', ZERO, Buffer.alloc(MAX_FRAME)));
  assert.strictEqual(pc.got.filter((g) => g.kind === 'data').length, 0);
  assert.ok(ph.closed);
});

test('PC sees hello and bye for phones, phones see hello and bye for the PC', () => {
  const room = createRoom();
  const pc = peer(); const ph = peer();
  const hp = room.attachPc(pc);
  const h = room.attachPhone(ph);
  assert.deepStrictEqual(ph.got.map((g) => g.kind), ['hello']); // PC is online
  h.onClose();
  assert.deepStrictEqual(pc.got.map((g) => g.kind), ['hello', 'bye']);
  const ph2 = peer();
  room.attachPhone(ph2);
  hp.onClose();
  assert.deepStrictEqual(ph2.got.map((g) => g.kind), ['hello', 'bye']); // PC went away
});

test('a new PC connection replaces the old one and hears about connected phones', () => {
  const room = createRoom();
  const old = peer();
  room.attachPc(old);
  const ph = peer();
  const h = room.attachPhone(ph);
  const pc2 = peer();
  room.attachPc(pc2);
  assert.ok(old.closed);
  assert.deepStrictEqual(pc2.got.map((g) => g.kind), ['hello']);
  assert.ok(pc2.got[0].connId.equals(h.connId));
});

test('frame for unknown connId is dropped', () => {
  const room = createRoom();
  const pc = peer(); const ph = peer();
  const hp = room.attachPc(pc);
  room.attachPhone(ph);
  hp.onFrame(envelope('data', Buffer.alloc(16, 1), Buffer.from('x')));
  assert.strictEqual(ph.got.filter((g) => g.kind === 'data').length, 0);
  assert.ok(!pc.closed);
});

test('garbage frame closes its sender', () => {
  const room = createRoom();
  const ph = peer();
  room.attachPhone(ph).onFrame(Buffer.from([1, 2, 3]));
  assert.ok(ph.closed);
});

test('PC bye for a phone disconnects that phone', () => {
  const room = createRoom();
  const pc = peer(); const ph = peer();
  const hp = room.attachPc(pc);
  const h = room.attachPhone(ph);
  hp.onFrame(envelope('bye', h.connId));
  assert.ok(ph.closed);
});

test('dev relay: two real WebSocket clients exchange a frame', async () => {
  const relay = await startDevRelay({ port: 0 });
  const room = roomIdFor('a'.repeat(64));
  const open = (role) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`${relay.url}/room/${room}?role=${role}`, role === 'pc' ? [PC_PROTOCOL, 'a'.repeat(64)] : undefined);
    ws.binaryType = 'arraybuffer';
    ws.got = [];
    ws.onmessage = (e) => ws.got.push(openEnvelope(Buffer.from(e.data)));
    ws.onopen = () => resolve(ws);
    ws.onerror = reject;
  });
  try {
    const pc = await open('pc');
    const ph = await open('phone');
    const wait = (fn) => new Promise((r) => { const t = setInterval(() => { if (fn()) { clearInterval(t); r(); } }, 10); });
    await wait(() => ph.got.length >= 1); // hello: the PC is online
    ph.send(envelope('data', ZERO, Buffer.from('ping')));
    await wait(() => pc.got.some((g) => g.kind === 'data'));
    assert.strictEqual(pc.got.find((g) => g.kind === 'data').payload.toString(), 'ping');
    pc.close(); ph.close();
  } finally {
    await relay.close();
  }
});

test('dev relay refuses a malformed room id', async () => {
  const relay = await startDevRelay({ port: 0 });
  try {
    const res = await fetch(`${relay.url.replace('ws', 'http')}/room/nothex?role=pc`);
    assert.strictEqual(res.status, 400);
  } finally {
    await relay.close();
  }
});

test('PC secret is read from the WebSocket protocol header', () => {
  const s = 'c'.repeat(64);
  assert.strictEqual(pcSecretFromProtocols(`${PC_PROTOCOL}, ${s}`), s);
  assert.strictEqual(pcSecretFromProtocols(PC_PROTOCOL), '');
  assert.strictEqual(pcSecretFromProtocols(`${s}`), ''); // the protocol name must be there too
  assert.strictEqual(pcSecretFromProtocols(null), '');
});
