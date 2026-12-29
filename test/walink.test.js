// Linking this computer to a WhatsApp account: life of the QR code, and who may see it. Synthetic codes only - the
// Baileys package is replaced by a stub, so nothing here can reach WhatsApp.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { registerHooks } = require('node:module');

process.env.WEB_PORT = String(38500 + Math.floor(Math.random() * 400));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.P2P_ENABLED; // so startWebServer does not launch a real bridge
const { startWebServer } = require('../web');
const p2p = require('../p2p');
const { createWaLink, QR_TTL_MS } = require('../walink');

const RAW = '2@SYNTHETIC-NOT-A-REAL-CODE,bm9pc2U=,aWRlbnRpdHk=,YWR2,1';
const quiet = () => {};

// ---------- the code in memory ----------
function fixture(over = {}) {
  const calls = [];
  const link = { needed: true, needsRestart: false, pair: async (n) => { calls.push(['pair', n]); return 'ABCD1234'; }, restart: async () => { calls.push(['restart']); }, ...over };
  let t = 1000;
  const wa = createWaLink({ link: () => link, now: () => t });
  return { wa, link, calls, tick: (ms) => { t += ms; } };
}

test('a code becomes an SVG; the raw text is not handed out', () => {
  const { wa } = fixture();
  assert.deepStrictEqual(wa.qr(), { svg: null, expiresIn: 0, needsStart: false });
  wa.onQr(RAW);
  const r = wa.qr();
  assert.match(r.svg, /^<svg[\s\S]*<\/svg>$/);
  assert.strictEqual(r.expiresIn, 60);
  assert.ok(!JSON.stringify(r).includes('SYNTHETIC'));
});

test('a new code replaces the old one, and a code expires', () => {
  const { wa, tick } = fixture();
  wa.onQr(RAW);
  const first = wa.qr().svg;
  tick(QR_TTL_MS - 1);
  wa.onQr(`${RAW}2`);
  assert.notStrictEqual(wa.qr().svg, first);
  tick(QR_TTL_MS - 1);
  assert.ok(wa.qr().svg);
  tick(1);
  assert.strictEqual(wa.qr().svg, null);
});

test('an expired code is dropped even when nobody asks for it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wa = createWaLink({ link: () => ({ needed: true }), now: () => 0 }); // a clock that never moves: only the timer can clear
  wa.onQr(RAW);
  t.mock.timers.tick(QR_TTL_MS);
  assert.strictEqual(wa.qr().svg, null);
});

test('linking, or any other connection change, clears the code', () => {
  for (const s of ['linked', 'open', 'reconnecting', 'logged_out', 'connecting']) {
    const { wa } = fixture();
    wa.onQr(RAW);
    wa.onState(s);
    assert.strictEqual(wa.qr().svg, null, s);
  }
  const { wa, link } = fixture();
  wa.onQr(RAW);
  link.needed = false;
  assert.deepStrictEqual(wa.qr(), { svg: null, expiresIn: 0, needsStart: false });
});

test('asking for an 8-character code clears the QR code until the user goes back', async () => {
  const { wa, calls } = fixture();
  wa.onQr(RAW);
  assert.strictEqual(await wa.pair('972501234567'), 'ABCD1234');
  wa.onQr(RAW);
  assert.deepStrictEqual(wa.qr(), { svg: null, expiresIn: 0, needsStart: true });
  await wa.showQr();
  wa.onQr(RAW);
  assert.ok(wa.qr().svg);
  assert.deepStrictEqual(calls, [['pair', '972501234567'], ['restart']]);
});

test('going back to the QR code: a failure can be retried', async () => {
  const { wa } = fixture({ restart: async () => { throw new Error('busy'); } });
  await wa.pair('972501234567');
  await assert.rejects(wa.showQr(), /busy/);
  assert.strictEqual(wa.qr().needsStart, true);
});

// ---------- the web route ----------
const web = fixture();
const waLink = { status: () => ({}), qr: () => web.wa.qr(), showQr: () => web.wa.showQr(), pair: (n) => web.wa.pair(n) };
const logged = [];
let server;
test.before(async () => {
  const keep = (...a) => logged.push(a.join(' '));
  server = startWebServer({ waLink: () => waLink, db: { getSetting: async () => null }, log: keep, logError: keep });
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
});
test.after(() => server.close());

function call(method, url, headers = {}, body = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: process.env.WEB_PORT, method, path: url, headers: { 'Content-Type': 'application/json', Host: 'localhost', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify(body));
  });
}

test('GET /api/wa/qr on this computer gives the SVG, never cached or logged', async () => {
  web.wa.onQr(RAW);
  const r = await call('GET', '/api/wa/qr');
  assert.strictEqual(r.status, 200);
  assert.match(r.json().svg, /^<svg[\s\S]*<\/svg>$/);
  assert.strictEqual(r.headers['cache-control'], 'no-store');
  assert.ok(!r.text.includes('SYNTHETIC'));
  assert.ok(!logged.join('\n').match(/SYNTHETIC|<svg/));
});

test('a phone or relay never gets the QR code, even when it is signed in', async () => {
  process.env.P2P_ENABLED = '1';
  process.env.WEB_ALLOWED_TS_USER = 'you@example.com';
  const phone = { 'X-P2P-Proxy-Secret': p2p.sessionSecret(), 'X-Remote-Peer-Id': 'ab'.repeat(32) };
  const tailscale = { 'Tailscale-User-Login': 'you@example.com' };
  try {
    // Both are really let in elsewhere, so the 403 below is about this route.
    assert.strictEqual((await call('GET', '/', phone)).status, 200);
    assert.strictEqual((await call('GET', '/', tailscale)).status, 200);
    web.wa.onQr(RAW);
    for (const h of [phone, tailscale, { ...tailscale, Host: 'my-pc.tail1234.ts.net' }, { ...tailscale, 'X-Forwarded-For': '100.64.0.9' }, { 'X-Forwarded-For': '100.64.0.9' }, { Forwarded: 'for=1.2.3.4' }, { Host: 'evil.example' }]) {
      for (const method of ['GET', 'POST']) {
        const r = await call(method, '/api/wa/qr', h);
        assert.strictEqual(r.status, 403, `${method} ${JSON.stringify(h)}`);
        assert.ok(!r.text.includes('<svg'));
      }
    }
    assert.ok(web.wa.qr().svg, 'the refused requests changed nothing');
  } finally {
    process.env.P2P_ENABLED = '0';
    delete process.env.WEB_ALLOWED_TS_USER;
  }
});

test('the route follows expiry and linking', async () => {
  const svg = async () => (await call('GET', '/api/wa/qr')).json().svg;
  web.wa.onQr(RAW);
  assert.ok(await svg());
  web.tick(QR_TTL_MS);
  assert.strictEqual(await svg(), null);
  web.wa.onQr(RAW);
  web.wa.onState('open');
  assert.strictEqual(await svg(), null);
});

test('POST /api/wa/pair uses the chosen country and refuses bad input', async () => {
  web.calls.length = 0;
  const pair = async (body) => (await call('POST', '/api/wa/pair', {}, body));
  assert.strictEqual((await pair({ phone: '050-123-4567' })).json().code, 'ABCD-1234');
  await pair({ phone: '07700 900123', country: 'GB' });
  await pair({ phone: '+1 212 555 0123', country: 'IL' });
  for (const bad of [{ phone: '123' }, { phone: '0501234567', country: 'XX' }, { phone: '0501234567', country: { a: 1 } }, {}]) assert.strictEqual((await pair(bad)).status, 400);
  assert.deepStrictEqual(web.calls.map((c) => c[1]), ['972501234567', '447700900123', '12125550123']);
  assert.strictEqual((await call('POST', '/api/wa/qr')).status, 200);
  assert.deepStrictEqual(web.calls.at(-1), ['restart']);
});

// ---------- the real wa/ layer on a stub of Baileys ----------
const sockets = [];
globalThis.__fakeBaileys = () => {
  const s = { ev: new EventEmitter(), ended: 0, asked: [], end() { s.ended += 1; }, requestPairingCode: async (n) => { s.asked.push(n); return 'ABCD1234'; } };
  sockets.push(s);
  return s;
};
const STUB = `
export default () => globalThis.__fakeBaileys();
export const useMultiFileAuthState = async (dir) => ({ state: { creds: globalThis.__creds(dir) }, saveCreds: () => globalThis.__saved.push(dir) });
export const DisconnectReason = { loggedOut: 401, restartRequired: 515 };
export const Browsers = { ubuntu: () => [] };
export const fetchLatestBaileysVersion = async () => { globalThis.__lookups += 1; return {}; };
export const downloadMediaMessage = async () => null;
export const normalizeMessageContent = (m) => m;
export const BufferJSON = {};`;
globalThis.__saved = [];
globalThis.__creds = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8')); } catch { return { registered: false }; } };
const update = (s, u) => s.ev.emit('connection.update', u);
const closed = (code) => ({ connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } });

async function engine(t, stored) {
  const hooks = registerHooks({
    resolve: (spec, ctx, next) => (spec === '@whiskeysockets/baileys' ? { url: 'stub:baileys', shortCircuit: true } : next(spec, ctx)),
    load: (url, ctx, next) => (url === 'stub:baileys' ? { format: 'module', source: STUB, shortCircuit: true } : next(url, ctx)),
  });
  const { createCompat } = await import('../wa/compat.js');
  hooks.deregister();
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'walink-test-'));
  t.after(() => fs.rmSync(authDir, { recursive: true, force: true }));
  if (stored) fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify(stored));
  sockets.length = 0;
  let wa;
  const compat = createCompat({ authDir, log: quiet, onQr: (q) => wa.onQr(q), onLinkState: (s) => wa.onState(s) });
  wa = createWaLink({ link: () => compat.link });
  await compat.start();
  return { compat, wa, authDir };
}

test('engine: scanning the QR code clears it at once, before the connection is open', async (t) => {
  const { compat, wa, authDir } = await engine(t);
  update(sockets[0], { qr: RAW });
  assert.ok(wa.qr().svg);
  update(sockets[0], { isNewLogin: true, qr: undefined });
  assert.deepStrictEqual(wa.qr(), { svg: null, expiresIn: 0, needsStart: false });
  // From here on nothing may throw the new login away.
  await assert.rejects(compat.link.restart(), /already linked/);
  assert.ok(fs.existsSync(authDir));
  update(sockets[0], { connection: 'open' });
  assert.strictEqual(compat.state, 'CONNECTED');
  await assert.rejects(compat.link.restart(), /already linked/);
  assert.strictEqual(sockets.length, 1);
});

test('engine: back from a code to the QR code starts a fresh login, and the old socket is ignored', async (t) => {
  const { compat, wa } = await engine(t);
  const [old] = sockets;
  update(old, { qr: RAW });
  await wa.pair('972501234567');
  assert.deepStrictEqual(old.asked, ['972501234567']);
  await Promise.all([wa.showQr(), compat.link.restart()]); // two clicks: one restart
  assert.strictEqual(sockets.length, 2);
  assert.strictEqual(old.ended, 1);
  update(sockets[1], { qr: RAW });
  globalThis.__saved.length = 0;
  update(old, { qr: `${RAW}-old` });
  update(old, closed(401));
  old.ev.emit('creds.update', {});
  assert.ok(wa.qr().svg, 'a late event of the old socket must not clear the new code');
  assert.strictEqual(compat.state, 'UNPAIRED');
  assert.strictEqual(compat.link.needsRestart, false);
  assert.deepStrictEqual(globalThis.__saved, []);
});

test('engine: after the phone removed this computer, a QR code comes only when asked for', async (t) => {
  const { wa } = await engine(t);
  update(sockets[0], { connection: 'open' });
  update(sockets[0], closed(401));
  assert.strictEqual(sockets.length, 1);
  assert.strictEqual(wa.qr().needsStart, true);
  await wa.showQr();
  update(sockets[1], { qr: RAW });
  assert.ok(wa.qr().svg);
  assert.strictEqual(wa.qr().needsStart, false);
});

// Synthetic logins, shaped like Baileys' creds.json.
const CODE_ONLY = { registered: false, pairingCode: 'ABCD1234', me: { id: '972500000000@s.whatsapp.net', name: '~' } };
const ACCEPTED = {
  'code typed on the phone': { ...CODE_ONLY, registered: true },
  'linked by code': { ...CODE_ONLY, account: { details: 'synthetic' } },
  'linked by QR': { registered: false, me: { id: '972500000000:7@s.whatsapp.net' }, account: { details: 'synthetic' } },
  'unclear: an account id without a code': { registered: false, me: { id: '972500000000:7@s.whatsapp.net' } },
};

test('source: a login a phone accepted is never deleted without a logout from WhatsApp', async (t) => {
  for (const [name, creds] of Object.entries(ACCEPTED)) {
    const { compat, wa, authDir } = await engine(t, creds);
    const file = path.join(authDir, 'creds.json');
    assert.strictEqual(wa.qr().needsStart, false, name);
    await assert.rejects(compat.source.relink(), /already linked/, name);
    update(sockets[0], closed(500)); // an ordinary disconnect is not a logout
    await assert.rejects(compat.source.relink(), /already linked/, name);
    assert.strictEqual(sockets[0].ended, 0, `${name}: a refusal leaves the connection alone`);
    compat.source.stop(); // no reconnect during the test
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), creds, name);
    update(sockets[0], closed(401));
    await compat.source.relink();
    assert.ok(!fs.existsSync(file), name);
    assert.strictEqual(sockets.length, 2, name);
  }
});

test('source: memory and disk must both say the login is unused, and an unreadable file is kept', async (t) => {
  const { compat, authDir } = await engine(t, CODE_ONLY);
  const file = path.join(authDir, 'creds.json');
  for (const [text, why] of [[JSON.stringify(ACCEPTED['linked by QR']), /already linked/], ['{"registered":', /cannot verify/], ['null', /cannot verify/]]) {
    fs.writeFileSync(file, text);
    await assert.rejects(compat.source.relink(), why);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
  }
  // Accepted in memory, not saved yet.
  const other = await engine(t, ACCEPTED['linked by code']);
  fs.writeFileSync(path.join(other.authDir, 'creds.json'), JSON.stringify(CODE_ONLY));
  await assert.rejects(other.compat.source.relink(), /already linked/);
  assert.strictEqual(sockets.length, 1);
});

test('engine: the phone accepts the code just before the user goes back to the QR code', async (t) => {
  const creds = { ...CODE_ONLY };
  const before = globalThis.__creds;
  globalThis.__creds = () => creds;
  t.after(() => { globalThis.__creds = before; });
  const { wa } = await engine(t, CODE_ONLY);
  creds.registered = true; // Baileys changes the login in memory first
  await assert.rejects(wa.showQr(), /already linked/);
  assert.deepStrictEqual([sockets.length, sockets[0].ended], [1, 0]);
});

test('engine: an unused code from before a restart offers a new QR code, only when asked', async (t) => {
  const { compat, wa, authDir } = await engine(t, CODE_ONLY);
  const file = path.join(authDir, 'creds.json');
  assert.strictEqual(compat.link.needed, true);
  assert.strictEqual(wa.qr().needsStart, true);
  assert.ok(fs.existsSync(file), 'nothing is deleted by itself');
  assert.strictEqual(sockets.length, 1);
  await wa.showQr();
  assert.ok(!fs.existsSync(file));
  update(sockets[1], { qr: RAW });
  assert.ok(wa.qr().svg);
  assert.strictEqual(wa.qr().needsStart, false);
});

// ---------- WhatsApp closes the connection before a QR code arrives (beta.2: "preparing" forever) ----------
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
const last = () => sockets[sockets.length - 1];
async function drop(code) { update(last(), closed(code)); await settle(); }

test('regression: a new QR code was asked for, then every connection is refused - the reason and a retry are offered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { compat, wa } = await engine(t, CODE_ONLY); // left over from a failed 8-character code
  assert.strictEqual(wa.qr().needsStart, true);
  await wa.showQr();
  await drop(428);
  assert.deepStrictEqual([compat.state, compat.link.needed, compat.link.needsRestart], ['TIMEOUT', true, false]); // as seen live
  t.mock.timers.tick(3000); await settle();
  assert.strictEqual(compat.state, 'OPENING');
  await drop(428);
  const { problem, svg, needsStart } = wa.qr();
  assert.deepStrictEqual([svg, needsStart, problem?.code, problem?.attempts], [null, false, 428, 2]);
  assert.ok(problem.retryInSec > 3 && problem.retryInSec <= 6);
  const n = sockets.length;
  await wa.showQr(); await settle(); // "try again now"
  assert.strictEqual(sockets.length, n + 1, 'does not wait for the timer');
  await wa.showQr(); await settle();
  assert.strictEqual(sockets.length, n + 1, 'a second click does not open a second connection');
  update(last(), { qr: RAW });
  assert.ok(wa.qr().svg);
  assert.strictEqual(wa.qr().problem, undefined);
  t.mock.timers.tick(30000); await settle();
  assert.strictEqual(sockets.length, n + 1, 'the skipped timer does not fire later');
});

test('regression: a fresh computer that never got a QR code still sees the linking screen, and tries slow down', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { compat } = await engine(t);
  assert.strictEqual(compat.link.needed, false);
  for (const wait of [3000, 6000, 12000, 24000, 30000, 30000]) {
    await drop(428);
    assert.strictEqual(compat.link.needed, true);
    const n = sockets.length;
    t.mock.timers.tick(wait - 1); await settle();
    assert.strictEqual(sockets.length, n);
    t.mock.timers.tick(1); await settle();
    assert.strictEqual(sockets.length, n + 1);
  }
});

test('regression: a connection that stays open without a QR code is ended; one with a QR code is not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { compat } = await engine(t);
  last().end = function end(error) { this.ended += 1; update(this, { connection: 'close', lastDisconnect: { error } }); };
  t.mock.timers.tick(45000); await settle();
  assert.deepStrictEqual([sockets[0].ended, compat.state], [1, 'TIMEOUT']);
  t.mock.timers.tick(3000); await settle();
  assert.strictEqual(sockets.length, 2);
  update(last(), { qr: RAW });
  t.mock.timers.tick(45000); await settle();
  assert.strictEqual(last().ended, 0);
});

test('regression: a reconnect that throws is tried again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await engine(t);
  const before = globalThis.__creds;
  t.after(() => { globalThis.__creds = before; });
  await drop(428);
  globalThis.__creds = () => { throw new Error('file is locked'); };
  t.mock.timers.tick(3000); await settle();
  assert.strictEqual(sockets.length, 1);
  globalThis.__creds = before;
  t.mock.timers.tick(3000); await settle();
  assert.strictEqual(sockets.length, 2);
});

test('the WhatsApp Web version is looked up only after WhatsApp refused ours (405)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.__lookups = 0;
  await engine(t);
  await drop(428);
  t.mock.timers.tick(3000); await settle();
  assert.strictEqual(globalThis.__lookups, 0);
  await drop(405);
  t.mock.timers.tick(6000); await settle();
  assert.deepStrictEqual([globalThis.__lookups, sockets.length], [1, 3]);
});

test('a linked computer keeps its login and its 3-second reconnect, and shows no linking problem', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { compat, wa } = await engine(t, ACCEPTED['linked by QR']);
  update(last(), { connection: 'open' });
  for (let i = 1; i <= 5; i += 1) {
    await drop(428);
    t.mock.timers.tick(3000); await settle();
    assert.strictEqual(sockets.length, i + 1);
  }
  assert.strictEqual(compat.link.needed, false);
  assert.strictEqual(wa.qr().problem, undefined);
  await assert.rejects(compat.link.restart(), /already linked/);
});

test('every file the engine needs is packaged', () => {
  const list = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-engine.js'), 'utf8');
  assert.match(list, /'walink\.js'/);
});
