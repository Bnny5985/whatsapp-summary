// End to end: test relay + the real web server + the engine link + a Node "phone".
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-link-'));
process.env.BOT_DATA_DIR = DATA;
process.env.WEB_PORT = String(40000 + Math.floor(Math.random() * 2000));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.WEB_ALLOWED_TS_USER;

const { startWebServer } = require('../web');
const { startDevRelay } = require('../relay/dev-server');
const { createDevices } = require('../mobile/devices');
const { createLink, checkRelayUrl } = require('../mobile/link');
const { createPhoneClient, parseQr } = require('../mobile/phone-client');
const { generateKeyPair } = require('../mobile/noise');

const PORT = Number(process.env.WEB_PORT);
const quiet = () => {};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(20); }
  throw new Error('timed out waiting');
}

let relay; let relayPort; let devices; let link; let server;

// Plain HTTP from "this computer" (the settings page).
function local(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { Host: `127.0.0.1:${PORT}`, 'Content-Type': 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function pairPhone(name) {
  const { json } = await local('POST', '/api/mobile/pair', {});
  const q = parseQr(json.qr);
  const phone = createPhoneClient({ ...q, name, keyPair: generateKeyPair(), requestTimeoutMs: 3000 });
  assert.strictEqual(await phone.connect({ pairCode: q.code }), 'pending');
  const paired = new Promise((r) => phone.onPaired(r));
  assert.strictEqual((await local('POST', '/api/mobile/approve', {})).status, 200);
  await paired;
  return { phone, q };
}

test.before(async () => {
  relay = await startDevRelay({ port: 0 });
  relayPort = Number(new URL(relay.url).port);
  devices = createDevices({ file: path.join(DATA, 'mobile.json') });
  link = createLink({ devices, relayUrl: relay.url, port: PORT, log: quiet, logError: quiet, backoffMs: 100, maxBackoffMs: 400, upstreamTimeoutMs: 1000, noticesFile: path.join(DATA, 'mobile-notices.json') });
  server = startWebServer({ db: { getSetting: async () => null }, log: quiet, logError: quiet, mobile: { link, devices } });
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  link.start();
  await until(() => link.status().state === 'online');
});
test.after(async () => { link.stop(); server.close(); await relay.close(); });

test('pairing: phone with the QR code waits, PC approves, phone gets paired and then GET /api/version -> 200', async () => {
  const { phone } = await pairPhone('Pixel 8');
  const r = await phone.request('GET', '/api/version');
  assert.strictEqual(r.status, 200);
  assert.ok(JSON.parse(r.body.toString()).version);
  assert.deepStrictEqual(devices.list().map((d) => d.name).includes('Pixel 8'), true);
  phone.close();
});

test('the settings page sees the link online and the paired phones', async () => {
  const { json } = await local('GET', '/api/mobile');
  assert.strictEqual(json.state, 'online');
  assert.strictEqual(json.local, true);
  assert.ok(Array.isArray(json.devices));
  assert.ok(!JSON.stringify(json).includes('private'));
});

test('unknown phone without a code is refused', async () => {
  const { json } = await local('POST', '/api/mobile/pair', {});
  const q = parseQr(json.qr);
  const stranger = createPhoneClient({ ...q, name: 'x', keyPair: generateKeyPair(), requestTimeoutMs: 2000 });
  await assert.rejects(() => stranger.connect({}), /refused|closed/);
  await local('POST', '/api/mobile/reject', {});
});

test('a wrong pairing code is refused', async () => {
  const { json } = await local('POST', '/api/mobile/pair', {});
  const q = parseQr(json.qr);
  const p = createPhoneClient({ ...q, name: 'x', keyPair: generateKeyPair(), requestTimeoutMs: 2000 });
  await assert.rejects(() => p.connect({ pairCode: 'A'.repeat(22) }), /refused|closed/);
});

test('a pending phone cannot use the dashboard before approval', async () => {
  const { json } = await local('POST', '/api/mobile/pair', {});
  const q = parseQr(json.qr);
  const p = createPhoneClient({ ...q, name: 'waiting', keyPair: generateKeyPair(), requestTimeoutMs: 2000 });
  assert.strictEqual(await p.connect({ pairCode: q.code }), 'pending');
  const r = await p.request('GET', '/api/version');
  assert.strictEqual(r.status, 403);
  await local('POST', '/api/mobile/reject', {});
  await until(() => p.state === 'closed');
});

test('paired phone cannot use a this-computer-only endpoint: POST /api/mobile/pair -> 403', async () => {
  const { phone } = await pairPhone('limited');
  for (const p of ['/api/mobile/pair', '/api/mobile/approve', '/api/mobile/revoke', '/api/mobile/relay', '/api/remote/disable', '/api/system/open-folder', '/api/p2p/enable', '/api/settings/ai']) {
    const r = await phone.request('POST', p, { headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{}') });
    assert.strictEqual(r.status, 403, p);
  }
  const s = JSON.parse((await phone.request('GET', '/api/mobile')).body.toString());
  assert.strictEqual(s.local, false);
  phone.close();
});

test('revoked phone is refused on its next connect', async () => {
  const { phone, q } = await pairPhone('to revoke');
  const id = devices.list().find((d) => d.name === 'to revoke').id;
  assert.strictEqual((await local('POST', '/api/mobile/revoke', { id })).status, 200);
  await until(() => phone.state === 'closed');
  const again = createPhoneClient({ ...q, name: 'to revoke', keyPair: phone.keyPair, requestTimeoutMs: 2000 });
  await assert.rejects(() => again.connect({}), /refused|closed/);
});

test('two phones: concurrent requests each get their own response', async () => {
  const a = (await pairPhone('A')).phone;
  const b = (await pairPhone('B')).phone;
  const [ra, rb] = await Promise.all([
    a.request('GET', '/api/mobile'),
    b.request('GET', '/public/manifest.webmanifest'),
  ]);
  assert.ok(JSON.parse(ra.body.toString()).devices);
  assert.match(String(rb.headers['content-type']), /manifest/);
  a.close(); b.close();
});

test('3 MB media file arrives byte-identical', async () => {
  const dir = path.join(DATA, 'media', 'chat1');
  fs.mkdirSync(dir, { recursive: true });
  const data = crypto.randomBytes(3 * 1024 * 1024);
  fs.writeFileSync(path.join(dir, 'big.jpg'), data);
  const { phone } = await pairPhone('media');
  const r = await phone.request('GET', '/media/chat1/big.jpg');
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.equals(data));
  phone.close();
});

test('tampered frame closes only that phone session', async () => {
  const a = (await pairPhone('tamper')).phone;
  const b = (await pairPhone('bystander')).phone;
  a.sendRawData(crypto.randomBytes(64));
  await until(() => a.state === 'closed');
  assert.strictEqual((await b.request('GET', '/api/version')).status, 200);
  b.close();
});

test('notice reaches a connected phone, and a phone that connects later gets the queued one', async () => {
  const on = (await pairPhone('online')).phone;
  const { phone: off, q } = await pairPhone('offline');
  off.close();
  await wait(100);
  const got = new Promise((r) => on.onNotice(r));
  link.notify('💊 הגיע הזמן לתת תרופה');
  assert.strictEqual((await got).text, '💊 הגיע הזמן לתת תרופה');
  const back = createPhoneClient({ ...q, name: 'offline', keyPair: off.keyPair, requestTimeoutMs: 2000 });
  const late = new Promise((r) => back.onNotice(r));
  assert.strictEqual(await back.connect({}), 'online');
  assert.strictEqual((await late).text, '💊 הגיע הזמן לתת תרופה');
  on.close(); back.close();
});

test('forged X-Mobile-Token from a Tailscale-relayed request -> 403', async () => {
  process.env.WEB_ALLOWED_TS_USER = 'you@example.com';
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path: '/api/version', headers: { Host: 'my-pc.tail1234.ts.net', 'Tailscale-User-Login': 'you@example.com', 'X-Mobile-Token': 'f'.repeat(64), 'X-Mobile-Device': 'x' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  delete process.env.WEB_ALLOWED_TS_USER;
  assert.strictEqual(status, 403);
});

test('PC goes away mid-request: phone request rejects instead of hanging', async () => {
  const { phone } = await pairPhone('pc leaves');
  link.stop();
  await assert.rejects(() => phone.request('GET', '/api/version'), /PC|closed|timeout/);
  link.start();
  await until(() => link.status().state === 'online');
  phone.close();
});

test('relay restart: link goes connecting -> online again', async () => {
  await relay.close();
  await until(() => link.status().state !== 'online');
  relay = await startDevRelay({ port: relayPort });
  await until(() => link.status().state === 'online', 5000);
});

test('relay address: wss:// anywhere, ws:// only on this computer', async () => {
  assert.strictEqual(checkRelayUrl('wss://wasum-relay.example.workers.dev'), 'wss://wasum-relay.example.workers.dev');
  assert.strictEqual(checkRelayUrl('wss://relay.example.com/'), 'wss://relay.example.com');
  assert.strictEqual(checkRelayUrl('ws://127.0.0.1:8787'), 'ws://127.0.0.1:8787');
  assert.strictEqual(checkRelayUrl('ws://localhost:8787'), 'ws://localhost:8787');
  assert.strictEqual(checkRelayUrl(''), '');
  for (const bad of ['ws://relay.example.com', 'https://relay.example.com', 'wss://a b', 'wss://x.com?secret=1', 'javascript:alert(1)']) assert.throws(() => checkRelayUrl(bad), /relay/, bad);
  const r = await local('POST', '/api/mobile/relay', { url: 'ws://relay.example.com' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(link.status().relay, relay.url);
});

test('a link created with an unencrypted remote relay address stays off', () => {
  const l = createLink({ devices, relayUrl: 'ws://relay.example.com', port: PORT, log: quiet, logError: quiet });
  l.start();
  assert.strictEqual(l.status().state, 'off');
  assert.strictEqual(l.status().relay, '');
  l.stop();
});

test('a request node:http cannot send (bad path or header) gets 400 and the link stays up', async () => {
  const { phone } = await pairPhone('Bad input');
  const crashes = [];
  const onCrash = (e) => crashes.push(e);
  process.on('uncaughtException', onCrash);
  try {
    assert.strictEqual((await phone.request('GET', '/api/x y')).status, 400);
    assert.strictEqual((await phone.request('GET', '/api/mobile', { headers: { 'x-a': 'a\r\nb' } })).status, 400);
    assert.strictEqual((await phone.request('GET', '/api/mobile')).status, 200);
  } finally {
    process.off('uncaughtException', onCrash);
    phone.close();
  }
  assert.deepStrictEqual(crashes, []);
});

test('a doubled slash does not get past the this-computer-only lock', async () => {
  const { phone } = await pairPhone('Slashes');
  for (const p of ['/api//ai/remove', '/api//mobile/pair', '//api/remote/disable', '/api/settings//ai', '/api/system//open-folder']) {
    const r = await phone.request('POST', p, { headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') });
    assert.ok([400, 403].includes(r.status), `${p} -> ${r.status}`);
  }
  phone.close();
});
