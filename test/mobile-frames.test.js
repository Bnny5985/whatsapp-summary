// Relay envelope (what the relay reads) and tunnel messages (inside the encryption).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const f = require('../mobile/frames');

test('envelope round trip for each kind', () => {
  const connId = crypto.randomBytes(16);
  for (const kind of ['hello', 'data', 'bye']) {
    const payload = Buffer.from(`p-${kind}`);
    const out = f.openEnvelope(f.envelope(kind, connId, payload));
    assert.strictEqual(out.kind, kind);
    assert.ok(Buffer.from(out.connId).equals(connId));
    assert.ok(Buffer.from(out.payload).equals(payload));
  }
});

test('envelope kind byte and layout are fixed', () => {
  const buf = f.envelope('data', Buffer.alloc(16, 7), Buffer.from([9]));
  assert.strictEqual(buf.length, 18);
  assert.strictEqual(buf[0], 2);
  assert.strictEqual(buf[1], 7);
  assert.strictEqual(buf[17], 9);
});

test('openEnvelope throws on a frame shorter than 17 bytes', () => {
  assert.throws(() => f.openEnvelope(Buffer.alloc(16)), /envelope/);
});

test('openEnvelope throws on an unknown kind', () => {
  const buf = Buffer.alloc(17);
  buf[0] = 9;
  assert.throws(() => f.openEnvelope(buf), /envelope/);
});

test('message round trip with a 3 MB body split into 6 parts and re-joined', () => {
  const body = crypto.randomBytes(3 * 1024 * 1024);
  const parts = f.splitBody(body);
  assert.strictEqual(parts.length, 6);
  const msgs = parts.map((p, i) => f.decodeMessage(f.encodeMessage({ t: i ? 'chunk' : 'res', id: 4, more: i < parts.length - 1 }, p)));
  assert.strictEqual(msgs[0].msg.t, 'res');
  assert.strictEqual(msgs[5].msg.more, false);
  assert.ok(Buffer.concat(msgs.map((m) => m.body)).equals(body));
});

test('an empty body yields one empty part', () => {
  const parts = f.splitBody(Buffer.alloc(0));
  assert.strictEqual(parts.length, 1);
  assert.strictEqual(parts[0].length, 0);
});

test('message without a body decodes to an empty body', () => {
  const { msg, body } = f.decodeMessage(f.encodeMessage({ t: 'notice', id: 1, text: 'שלום', at: 5 }));
  assert.deepStrictEqual(msg, { t: 'notice', id: 1, text: 'שלום', at: 5 });
  assert.strictEqual(body.length, 0);
});

test('decodeMessage throws on a truncated message', () => {
  const buf = f.encodeMessage({ t: 'ack', id: 1 });
  assert.throws(() => f.decodeMessage(buf.subarray(0, 6)), /message/);
});
