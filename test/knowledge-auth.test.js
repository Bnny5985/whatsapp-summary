// Who may read and change the memory of groups and contacts, and what a request cannot do. Invented data; no bridge is started.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-auth-'));
process.env.WEB_PORT = String(38000 + Math.floor(Math.random() * 400));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.P2P_ENABLED; delete process.env.WEB_ALLOWED_TS_USER;
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const db = require('../db');
const p2p = require('../p2p');
const { createKnowledge } = require('../knowledge');
const { createMemory } = require('../memory');

const FAIR = '100@g.us'; const CLUB = '200@g.us'; const CARE = '300@g.us';
const DANA = '972500000001@s.whatsapp.net'; const STRANGER = '972599999999@s.whatsapp.net';
const NOW = Math.floor(Date.now() / 1000);
const k = createKnowledge({ file: path.join(process.env.BOT_DATA_DIR, 'knowledge.db'), db, skipChat: (c) => c.chat_id === CARE });
const events = { TZ: 'Asia/Jerusalem', israelParts: () => ({ date: '2026-12-28', hour: 1 }), parseJsonLoose: JSON.parse };
const memory = createMemory({ db, events, sanitize: (x) => x, stop: [], log() {}, logError() {}, knowledge: k, llmRun: async () => { throw new Error('no model may be asked'); } });
const ids = {}; let server; let n = 0;
const say = (chat_id, content) => db.saveMessage({ id: `m${++n}`, chat_id, sender_id: DANA, sender_name: 'דנה', content, type: 'text', timestamp: NOW - 90 + n, from_me: false });

test.before(async () => {
  for (const [chat_id, name] of [[FAIR, 'יריד בדיוני'], [CLUB, 'מועדון בדיוני'], [CARE, 'מעקב בדיוני'], [DANA, 'דנה']]) {
    await db.upsertChat({ chat_id, name, is_group: chat_id.endsWith('@g.us') });
    ids[chat_id] = (await db.getChat(chat_id)).rowid;
    await db.setChatListenMode(ids[chat_id], 'text');
  }
  await say(FAIR, 'הוחלט שהיריד יתקיים בגן הצפוני');
  await say(CLUB, 'החלטנו שהמועדון נסגר בחורף');
  await say(DANA, 'אני מעדיפה פגישות בבוקר');
  server = require('../web').startWebServer({ db, memory, events, router: { configure() {} }, log() {}, logError() {} });
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
});
test.after(() => server.close());

const send = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: process.env.WEB_PORT, method, path: p, headers: { 'Content-Type': 'application/json', Host: `127.0.0.1:${process.env.WEB_PORT}`, ...headers } }, (res) => {
    let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: json, text: s, headers: res.headers }); });
  });
  req.on('error', reject); req.end(method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body ?? {}));
});
const post = (action, body, headers) => send('POST', `/api/knowledge/${action}`, body, headers);
const phone = (extra = {}) => ({ 'X-P2P-Proxy-Secret': p2p.sessionSecret(), 'X-Remote-Peer-Id': 'ab'.repeat(32), ...extra });
const enabled = async (kind, id) => (await k.scope(kind, id)).enabled;
const EVERY = [['scope', { kind: 'group', id: FAIR, enabled: true }], ['collect', { kind: 'group', id: FAIR }], ['facts', { kind: 'group', id: FAIR, text: 'פריצה' }], ['facts/1', { kind: 'group', id: FAIR, text: 'פריצה' }], ['forget', { kind: 'group', id: FAIR }]];

test('no way in: every memory request without a valid phone or owner is refused, and nothing changes', async () => {
  const intruders = {
    'phone access is off': [() => { process.env.P2P_ENABLED = '0'; }, phone()],
    'a wrong secret': [() => { process.env.P2P_ENABLED = '1'; }, phone({ 'X-P2P-Proxy-Secret': 'x'.repeat(p2p.sessionSecret().length) })],
    'no secret': [() => {}, { 'X-Remote-Peer-Id': 'ab'.repeat(32) }],
    'no phone id': [() => {}, { 'X-P2P-Proxy-Secret': p2p.sessionSecret() }],
    'a malformed phone id': [() => {}, phone({ 'X-Remote-Peer-Id': '../admin' })],
    'a bad secret together with the owner login': [() => { process.env.WEB_ALLOWED_TS_USER = 'you@example.com'; }, phone({ 'X-P2P-Proxy-Secret': 'bad', 'Tailscale-User-Login': 'you@example.com' })],
    'another Tailscale user': [() => {}, { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'other@example.com' }],
    'a relay that claims to be this computer': [() => {}, { Host: 'localhost', 'X-Forwarded-For': '100.64.0.9' }],
    'a foreign host name': [() => {}, { Host: 'evil.example' }],
  };
  for (const [who, [prepare, headers]] of Object.entries(intruders)) {
    prepare();
    const seen = await send('GET', '/api/memory', null, headers);
    assert.strictEqual(seen.status, 403, who); assert.ok(!seen.text.includes('בדיוני'), who);
    for (const [action, body] of EVERY) assert.strictEqual((await post(action, body, headers)).status, 403, `${who}: ${action}`);
  }
  assert.strictEqual(await enabled('group', FAIR), false);
});

test('another web site cannot change the memory, nor read it (CSRF)', async () => {
  process.env.P2P_ENABLED = '1';
  for (const base of [{}, phone()]) {
    for (const [action, body] of EVERY) {
      for (const Origin of ['https://evil.example', 'null', 'https://localhost.evil.example']) assert.strictEqual((await post(action, body, { ...base, Origin })).status, 403, `${Origin} ${action}`);
      for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) assert.strictEqual((await post(action, body, { ...base, 'Content-Type': type })).status, 415, `${type} ${action}`);
    }
    assert.strictEqual((await send('GET', '/api/memory', null, { ...base, Origin: 'https://evil.example' })).headers['access-control-allow-origin'], undefined);
  }
  assert.strictEqual(await enabled('group', FAIR), false);
});

test('a GET changes nothing', async () => {
  for (const [action] of EVERY) assert.strictEqual((await send('GET', `/api/knowledge/${action}?kind=group&id=${FAIR}&enabled=true`)).status, 404, action);
  assert.strictEqual(await enabled('group', FAIR), false);
});

test('a paired phone and the owner over Tailscale may turn on, read, add, correct, confirm, remove and forget', async () => {
  process.env.P2P_ENABLED = '1'; process.env.WEB_ALLOWED_TS_USER = 'you@example.com';
  for (const headers of [phone(), { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'you@example.com' }]) {
    const ok = async (action, body) => { const r = await post(action, { kind: 'group', id: CLUB, ...body }, headers); assert.strictEqual(r.status, 200, `${action}: ${r.text}`); return r.body; };
    assert.strictEqual((await ok('scope', { enabled: true })).enabled, true);
    await ok('collect');
    const f = await ok('facts', { text: 'עובדה מהטלפון' });
    assert.strictEqual((await ok(`facts/${f.id}`, { text: 'תוקן מהטלפון', confirm: true })).text, 'תוקן מהטלפון');
    assert.strictEqual((await ok(`facts/${f.id}`, { confirm: true })).status, 'confirmed');
    assert.strictEqual((await ok(`facts/${f.id}`, { remove: true })).status, 'removed');
    assert.strictEqual((await send('GET', '/api/memory', null, headers)).status, 200);
    await ok('forget');
    assert.strictEqual(await enabled('group', CLUB), false);
  }
});

test('a fact is changed only through the group or contact it belongs to, and nothing about it leaks', async () => {
  await k.setScope('group', FAIR, true); await k.setScope('group', CLUB, true); await k.setScope('contact', DANA, true);
  const f = await k.addFact('group', FAIR, 'סוד של היריד');
  for (const from of [{ kind: 'group', id: CLUB }, { kind: 'contact', id: DANA }, { kind: 'contact', id: FAIR }, { kind: 'group', rowid: ids[CLUB] }, {}]) {
    for (const change of [{ text: 'שונה' }, { confirm: true }, { remove: true }]) {
      const r = await post(`facts/${f.id}`, { ...from, ...change });
      assert.strictEqual(r.status, 400, JSON.stringify(from)); assert.ok(!r.text.includes('סוד'));
    }
  }
  assert.strictEqual((await k.list('group', FAIR)).find((x) => x.id === f.id).text, 'סוד של היריד');
  assert.strictEqual((await post(`facts/${f.id}`, { kind: 'group', rowid: ids[FAIR], confirm: true })).status, 200);
});

test('answers carry no ids of people, chats or messages', async () => {
  await k.collect('group', FAIR);
  const f = (await k.list('group', FAIR)).find((x) => x.provenance === 'message');
  const r = await post(`facts/${f.id}`, { kind: 'group', id: FAIR, confirm: true });
  for (const key of ['by_id', 'chat_id', 'message_id', 'fingerprint', 'scope_id']) assert.ok(!(key in r.body), key);
});

test('bad kinds, ids and values are refused without storing anything', async () => {
  const bad = [
    ['scope', { kind: 'person', id: DANA, enabled: true }], ['scope', { kind: '__proto__', id: DANA, enabled: true }], ['scope', { kind: ['group'], id: FAIR, enabled: true }],
    ['scope', { kind: 'group', id: DANA, enabled: true }], ['scope', { kind: 'contact', id: FAIR, enabled: true }], ['scope', { kind: 'contact', rowid: ids[FAIR], enabled: true }],
    ['scope', { kind: 'group', id: '999@g.us', enabled: true }], ['scope', { kind: 'group', rowid: 99999, enabled: true }], ['scope', { kind: 'group', enabled: true }],
    ['scope', { kind: 'contact', id: STRANGER, enabled: true }], ['scope', { kind: 'contact', id: "1' OR '1'='1", enabled: true }], ['scope', { kind: 'contact', id: { a: 1 }, enabled: true }],
    ['scope', { kind: 'group', id: CARE, enabled: true }], ['scope', { kind: 'group', rowid: ids[FAIR], id: CLUB, enabled: true }], ['scope', { kind: 'group', rowid: '1 OR 1', enabled: true }],
    ['scope', { kind: 'group', id: FAIR, enabled: 'true' }], ['scope', { kind: 'group', id: FAIR }],
    ['facts', { kind: 'group', id: FAIR, text: '  ' }], ['facts', { kind: 'group', id: FAIR, text: { a: 1 } }], ['facts', { kind: 'group', id: FAIR }],
    ['scope', 'null'], ['scope', '[]'], ['scope', '{broken'],
  ];
  const before = JSON.stringify(await k.overview());
  for (const [action, body] of bad) assert.strictEqual((await post(action, body)).status, 400, `${action} ${JSON.stringify(body)}`);
  assert.strictEqual(JSON.stringify(await k.overview()), before);
});

test('only exact paths and one clear change at a time', async () => {
  const f = await k.addFact('group', FAIR, 'עובדה יציבה'); const at = { kind: 'group', id: FAIR };
  for (const p of [`facts/0x${f.id.toString(16)}`, `facts/${f.id}.0`, `facts/${f.id}/remove`, 'facts/-1', 'facts/abc', 'scope/extra', 'unknown']) assert.strictEqual((await post(p, { ...at, enabled: false, remove: true })).status, 404, p);
  for (const change of [{ text: 'א', remove: true }, { confirm: true, remove: true }, { remove: 'true' }, { text: 5 }, {}]) assert.strictEqual((await post(`facts/${f.id}`, { ...at, ...change })).status, 400, JSON.stringify(change));
  assert.ok((await k.list('group', FAIR)).some((x) => x.text === 'עובדה יציבה'));
  assert.strictEqual(await enabled('group', FAIR), true);
});

test('a corrected sentence from another chat stays in that chat', async () => {
  await k.collect('contact', DANA);
  const f = (await k.list('contact', DANA)).find((x) => /בבוקר/.test(x.text));
  await k.updateFact(f.id, { text: 'מעדיפה פגישות מוקדם בבוקר' });
  const rows = [{ sender_id: DANA, sender_name: 'דנה', content: 'מתי הפגישות בבוקר?', timestamp: NOW }];
  assert.match(await k.contextFor(await db.getChat(DANA), rows), /מוקדם בבוקר/);
  assert.ok(!(await k.contextFor(await db.getChat(FAIR), rows)).includes('מוקדם'), 'she wrote it in private');
  await k.addFact('contact', DANA, 'מגיעה לפגישות באופניים');
  assert.match(await k.contextFor(await db.getChat(FAIR), rows), /באופניים/, 'what the owner typed is about the person everywhere');
});

test('turning off wins over requests that were still waiting behind it', async () => {
  let release; const gate = new Promise((r) => { release = r; }); const pause = () => new Promise((r) => setTimeout(r, 60));
  const slow = createKnowledge({ file: path.join(process.env.BOT_DATA_DIR, 'slow.db'), db: { ...db, messagesAfterRow: async (q) => { if (q.chat_id === CLUB) await gate; return db.messagesAfterRow(q); } } });
  await slow.setScope('group', FAIR, true); await slow.setScope('group', CLUB, true);
  const busy = slow.collect('group', CLUB); await pause(); // holds the queue
  const off = slow.setScope('group', FAIR, false); await pause();
  const late = Promise.allSettled([slow.addFact('group', FAIR, 'מאוחר מדי'), slow.collect('group', FAIR)]); await pause();
  release(); await busy; await off;
  assert.deepStrictEqual((await late).map((x) => x.status), ['rejected', 'rejected']);
  assert.deepStrictEqual(await slow.list('group', FAIR), []);
});
