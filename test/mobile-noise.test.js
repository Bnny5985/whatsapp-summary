// Noise_IK_25519_ChaChaPoly_SHA256: the handshake that protects every phone <-> PC connection.
const test = require('node:test');
const assert = require('node:assert');
const { vectors } = require('./fixtures/noise-ik-vectors.json');
const noise = require('../mobile/noise');

const hex = (s) => Buffer.from(s || '', 'hex');

function pair(prologue = Buffer.alloc(0)) {
  const pc = noise.generateKeyPair();
  const phone = noise.generateKeyPair();
  const i = noise.createInitiator({ s: phone, rs: pc.publicKey, prologue });
  const r = noise.createResponder({ s: pc, prologue });
  r.readMessage(i.writeMessage(Buffer.from('hello')));
  i.readMessage(r.writeMessage(Buffer.from('welcome')));
  return { pc, phone, i, r, a: i.split(), b: r.split() };
}

test('vectors: every IK vector reproduces its messages and handshake hash', () => {
  assert.ok(vectors.length > 0);
  for (const v of vectors) {
    const kp = (priv) => noise.keyPairFromPrivate(hex(priv));
    const i = noise.createInitiator({ s: kp(v.init_static), rs: hex(v.init_remote_static), prologue: hex(v.init_prologue), e: kp(v.init_ephemeral) });
    const r = noise.createResponder({ s: kp(v.resp_static), prologue: hex(v.resp_prologue), e: kp(v.resp_ephemeral) });
    let send = null; let recv = null;
    v.messages.forEach((m, n) => {
      const payload = hex(m.payload);
      let out; let got;
      if (n < 2) {
        const [w, rd] = n === 0 ? [i, r] : [r, i];
        out = w.writeMessage(payload);
        got = rd.readMessage(out);
        if (n === 1) {
          assert.ok(i.complete && r.complete);
          assert.strictEqual(i.handshakeHash.toString('hex'), v.handshake_hash);
          assert.strictEqual(r.handshakeHash.toString('hex'), v.handshake_hash);
          send = { i: i.split(), r: r.split() };
          recv = true;
        }
      } else {
        // After the handshake the initiator sends on even messages, the responder on odd ones.
        const [w, rd] = n % 2 === 0 ? [send.i, send.r] : [send.r, send.i];
        out = w.send.encrypt(payload);
        got = rd.recv.decrypt(out);
      }
      assert.strictEqual(out.toString('hex'), m.ciphertext, `message ${n}`);
      assert.strictEqual(got.toString('hex'), m.payload, `payload ${n}`);
    });
    assert.ok(recv);
  }
});

test('round trip: initiator and responder exchange transport messages both ways', () => {
  const { a, b } = pair();
  assert.strictEqual(b.recv.decrypt(a.send.encrypt(Buffer.from('ping'))).toString(), 'ping');
  assert.strictEqual(a.recv.decrypt(b.send.encrypt(Buffer.from('pong'))).toString(), 'pong');
});

test('wrong responder key: readMessage on the responder throws', () => {
  const real = noise.generateKeyPair();
  const other = noise.generateKeyPair();
  const i = noise.createInitiator({ s: noise.generateKeyPair(), rs: other.publicKey });
  const r = noise.createResponder({ s: real });
  assert.throws(() => r.readMessage(i.writeMessage(Buffer.from('x'))), /noise: decrypt failed/);
});

test('tamper: flipping one byte of a transport frame makes decrypt throw', () => {
  const { a, b } = pair();
  const frame = a.send.encrypt(Buffer.from('secret'));
  frame[3] ^= 1;
  assert.throws(() => b.recv.decrypt(frame), /noise: decrypt failed/);
});

test('replay: decrypting the same frame twice throws the second time', () => {
  const { a, b } = pair();
  const frame = a.send.encrypt(Buffer.from('once'));
  b.recv.decrypt(frame);
  assert.throws(() => b.recv.decrypt(frame), /noise: decrypt failed/);
});

test('responder learns remoteStatic equal to the initiator public key', () => {
  const { phone, r } = pair();
  assert.ok(r.remoteStatic.equals(phone.publicKey));
});

test('prologue mismatch fails the handshake', () => {
  const pc = noise.generateKeyPair();
  const i = noise.createInitiator({ s: noise.generateKeyPair(), rs: pc.publicKey, prologue: Buffer.from('a') });
  const r = noise.createResponder({ s: pc, prologue: Buffer.from('b') });
  assert.throws(() => r.readMessage(i.writeMessage(Buffer.alloc(0))), /noise: decrypt failed/);
});
