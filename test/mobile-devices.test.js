// The PC's identity for the phone link, pairing by QR code, and the list of paired phones.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDevices, PAIRING_MS } = require('../mobile/devices');
const { generateKeyPair } = require('../mobile/noise');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'devices-')), 'mobile.json');
const RELAY = 'wss://relay.example.workers.dev';
const codeOf = (qr) => new URL(qr).searchParams.get('c');

test('identity is stable across two createDevices on the same file', () => {
  const file = tmpFile();
  const a = createDevices({ file }).identity();
  const b = createDevices({ file }).identity();
  assert.match(a.roomId, /^[0-9a-f]{32}$/);
  assert.strictEqual(a.roomId, b.roomId);
  assert.ok(a.publicKey.equals(b.publicKey));
  assert.ok(a.privateKey.equals(b.privateKey));
});

test('the QR text carries relay, room, PC key and the one-time code', () => {
  const d = createDevices({ file: tmpFile() });
  const { qr, code, expiresAt } = d.startPairing({ relayUrl: RELAY });
  const u = new URL(qr);
  assert.strictEqual(u.protocol, 'wasum:');
  assert.strictEqual(u.searchParams.get('r'), RELAY);
  assert.strictEqual(u.searchParams.get('room'), d.identity().roomId);
  assert.ok(Buffer.from(u.searchParams.get('k'), 'base64url').equals(d.identity().publicKey));
  assert.strictEqual(u.searchParams.get('c'), code);
  assert.strictEqual(Buffer.from(code, 'base64url').length, 16);
  assert.ok(expiresAt > Date.now());
});

test('right code -> pending, reused code -> bad', () => {
  const d = createDevices({ file: tmpFile() });
  const { qr } = d.startPairing({ relayUrl: RELAY });
  const phone = generateKeyPair();
  assert.strictEqual(d.checkPairing(codeOf(qr), phone.publicKey, 'Pixel 8'), 'pending');
  assert.strictEqual(d.pending().name, 'Pixel 8');
  assert.strictEqual(d.checkPairing(codeOf(qr), generateKeyPair().publicKey, 'other'), 'bad');
});

test('code expires after 5 minutes', () => {
  let t = 1_000_000;
  const d = createDevices({ file: tmpFile(), now: () => t });
  const { qr } = d.startPairing({ relayUrl: RELAY });
  assert.strictEqual(PAIRING_MS, 5 * 60 * 1000);
  t += PAIRING_MS + 1;
  assert.strictEqual(d.checkPairing(codeOf(qr), generateKeyPair().publicKey, 'late'), 'bad');
});

test('wrong code -> bad', () => {
  const d = createDevices({ file: tmpFile() });
  d.startPairing({ relayUrl: RELAY });
  assert.strictEqual(d.checkPairing('AAAAAAAAAAAAAAAAAAAAAA', generateKeyPair().publicKey, 'x'), 'bad');
});

test('a second startPairing invalidates the first code', () => {
  const d = createDevices({ file: tmpFile() });
  const first = d.startPairing({ relayUrl: RELAY });
  d.startPairing({ relayUrl: RELAY });
  assert.strictEqual(d.checkPairing(codeOf(first.qr), generateKeyPair().publicKey, 'x'), 'bad');
});

test('approve makes isPaired return the device; it survives a reload; revoke removes it', () => {
  const file = tmpFile();
  const d = createDevices({ file });
  const { qr } = d.startPairing({ relayUrl: RELAY });
  const phone = generateKeyPair();
  d.checkPairing(codeOf(qr), phone.publicKey, 'Pixel 8');
  const dev = d.approve();
  assert.strictEqual(d.pending(), null);
  assert.strictEqual(d.isPaired(phone.publicKey).id, dev.id);
  assert.strictEqual(createDevices({ file }).isPaired(phone.publicKey).name, 'Pixel 8');
  assert.deepStrictEqual(d.list().map((x) => x.name), ['Pixel 8']);
  assert.strictEqual(d.revoke(dev.id), true);
  assert.strictEqual(d.isPaired(phone.publicKey), null);
  assert.strictEqual(createDevices({ file }).isPaired(phone.publicKey), null);
});

test('reject drops the pending phone without pairing it', () => {
  const d = createDevices({ file: tmpFile() });
  const { qr } = d.startPairing({ relayUrl: RELAY });
  const phone = generateKeyPair();
  d.checkPairing(codeOf(qr), phone.publicKey, 'x');
  d.reject();
  assert.strictEqual(d.pending(), null);
  assert.strictEqual(d.isPaired(phone.publicKey), null);
  assert.throws(() => d.approve(), /nothing to approve/);
});

test('the file never stores the pairing code', () => {
  const file = tmpFile();
  const d = createDevices({ file });
  const { code } = d.startPairing({ relayUrl: RELAY });
  assert.ok(!fs.readFileSync(file, 'utf8').includes(code));
});

test('device names are trimmed and capped at 40 characters', () => {
  const d = createDevices({ file: tmpFile() });
  const { qr } = d.startPairing({ relayUrl: RELAY });
  d.checkPairing(codeOf(qr), generateKeyPair().publicKey, `  ${'א'.repeat(60)}  `);
  assert.strictEqual(d.pending().name.length, 40);
});

test('identity has a stable 64-hex PC secret for the relay, and the QR never contains it', () => {
  const file = tmpFile();
  const d = createDevices({ file });
  const { pcSecret } = d.identity();
  assert.match(pcSecret, /^[0-9a-f]{64}$/);
  assert.strictEqual(createDevices({ file }).identity().pcSecret, pcSecret);
  assert.ok(!d.startPairing({ relayUrl: RELAY }).qr.includes(pcSecret));
  assert.strictEqual(d.identity().roomId, require('../relay/room').roomIdFor(pcSecret));
});
