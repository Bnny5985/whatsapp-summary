// Changing the local engine without a restart, the settings API behind it, and contact names. Synthetic data in a temporary folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-test-'));
process.env.WEB_PORT = String(39500 + Math.floor(Math.random() * 400));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.P2P_ENABLED;
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const OpenAI = require('openai');
const budget = require('../budget');
const { createClient } = require('../llmclient');
const { createContactSync } = require('../contacts');

const completion = () => new Response(JSON.stringify({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });

test('client: the next request goes to the new engine; a cloud address is never switched to while running', async () => {
  const urls = []; const held = [];
  const env = { LLM_BASE_URL: 'http://127.0.0.1:1234', LLM_MODEL: 'qwen3.5-4b', PRIVACY_MODE: 'local' };
  const localai = { acquire: async () => { held.push('+'); return () => held.push('-'); }, contextOf: async () => 12000 };
  const c = createClient({ OpenAI, env, localai, fetchImpl: async (u, o) => { urls.push([String(u), JSON.parse(o.body)]); return completion(); } });
  const ask = () => c.openai.chat.completions.create({ model: c.main, max_tokens: 3, messages: [{ role: 'user', content: 'x' }] });
  await ask();
  assert.strictEqual(urls[0][0], 'http://127.0.0.1:1234/v1/chat/completions');
  assert.strictEqual(urls[0][1].max_tokens, 3 + budget.reasoningTokens('qwen3.5-4b'), 'small jobs leave room for thinking too');
  assert.deepStrictEqual(held, []);
  assert.strictEqual(c.switchTo({ LOCAL_ENGINE: 'builtin', LLM_BASE_URL: 'http://127.0.0.1:8790/v1', LLM_MODEL: 'main' }), true);
  await ask();
  assert.deepStrictEqual([urls[1][0], urls[1][1].model, held], ['http://127.0.0.1:8790/v1/chat/completions', 'main', ['+', '-']]);
  assert.strictEqual(await c.contextOf('main'), 12000);
  assert.strictEqual(c.switchTo({ LLM_BASE_URL: 'https://cloud.example/v1', LLM_MODEL: 'big' }), false);
  assert.strictEqual(c.isLocal, true);
});

test('client: "local only" still refuses a cloud main model before anything is sent', async () => {
  const c = createClient({ OpenAI, env: { LLM_BASE_URL: 'https://cloud.example/v1', LLM_MODEL: 'big', PRIVACY_MODE: 'local' }, fetchImpl: async () => { throw new Error('sent!'); } });
  await assert.rejects(c.openai.chat.completions.create({ model: 'big', messages: [] }), /מקומי בלבד/);
});

// ---------- dashboard API ----------
const { startWebServer } = require('../web');
const appSettings = require('../appsettings');
let server; const calls = [];
const localai = { status: () => ({ servers: {}, jobs: [], state: {} }), hardware: async () => ({}), installed: () => [], setup: null, localModels: async () => [], quote: async () => ({ total: 1 }),
  autoSetup: (o) => { calls.push(['setup', o.main, o.agent]); return { state: 'running' }; } };
const summaries = { a: { content: '## סיכום' }, b: { content: '• פגישה ביום שני' } };
test.before(async () => {
  server = startWebServer({ db: { getSetting: async () => null, getChatByRowid: async (id) => ({ chat_id: id === 1 ? 'a' : 'b' }), getLatestSummary: async (id) => summaries[id] }, log() {}, logError() {}, localai,
    router: { configure() {} }, applyEngine: async () => { calls.push(['apply']); return true; }, syncAllChats: async (o) => { calls.push(['sync', o]); return { count: 2, contacts: { saved: 3, named: 1, error: null } }; } });
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
});
test.after(() => server.close());
const call = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: process.env.WEB_PORT, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) })); });
  req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
});

test('API: an external engine is checked against its own model list, saved with /v1, and applied without a restart', async () => {
  const lm = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(req.url === '/v1/models' ? '{"data":[{"id":"fiction-4b"}]}' : '{"error":"Unexpected endpoint"}'); });
  await new Promise((r) => lm.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${lm.address().port}`;
  assert.deepStrictEqual((await call('POST', '/api/ai/external', { url })).body.models.map((m) => m.id), ['fiction-4b']);
  const wrong = await call('POST', '/api/settings/local', { engine: 'lmstudio', url, model: 'not-there' });
  assert.strictEqual(wrong.status, 400);
  const ok = await call('POST', '/api/settings/local', { engine: 'lmstudio', url, model: 'fiction-4b' });
  assert.deepStrictEqual(ok.body, { ok: true, applied: true, restarting: false });
  assert.strictEqual(appSettings.readEnv().LLM_BASE_URL, `${url}/v1`);
  assert.deepStrictEqual(calls, [['apply']]);
  lm.close();
});

test('API: nothing is installed without consent, and never by a phone', async () => {
  calls.length = 0;
  const pick = { main: { repo: 'o/m' }, agent: null };
  assert.strictEqual((await call('POST', '/api/ai/setup', pick)).status, 400);
  for (const p of ['setup', 'quote', 'local-models', 'external']) assert.strictEqual((await call('POST', `/api/ai/${p}`, { ...pick, consent: true }, { 'X-Forwarded-For': '192.0.2.1' })).status, 403, p);
  assert.deepStrictEqual(calls, []);
  assert.strictEqual((await call('POST', '/api/ai/setup', { ...pick, consent: true })).status, 200);
  assert.deepStrictEqual(calls, [['setup', { repo: 'o/m' }, null]]);
});

test('API: an old title-only summary is shown as missing; sync reports counts; every start has its own id', async () => {
  assert.strictEqual((await call('GET', '/api/chats/1/summary')).body.summary, null);
  assert.strictEqual((await call('GET', '/api/chats/2/summary')).body.summary.content, summaries.b.content);
  assert.deepStrictEqual((await call('POST', '/api/chats/sync', {})).body, { ok: true, count: 2, contacts: { saved: 3, named: 1, error: null } });
  assert.match((await call('GET', '/api/version')).body.boot, /^[0-9a-f]{12}$/);
});

// ---------- contact names, on a real but temporary database ----------
test('contacts: "sync" asks again, saved names win over chosen ones, and failures are reported', async () => {
  const db = require('../db');
  const A = '972500000001@s.whatsapp.net'; const B = '972500000002@s.whatsapp.net'; const G = '1@g.us';
  await db.upsertChat({ chat_id: A, name: null, is_group: false }); await db.upsertChat({ chat_id: B, name: 'chosen', is_group: false }); await db.upsertChat({ chat_id: G, name: 'קבוצה', is_group: true });
  let asked = 0;
  const sync = createContactSync({ db, stepMs: 5, waitMs: 200, refresh: async () => { asked += 1; setTimeout(() => db.upsertContacts([{ id: A, name: 'דמות א', saved: true }, { id: B, name: 'דמות ב', saved: true }]), 20); } });
  const [r, same] = await Promise.all([sync.run(), sync.run({ force: true })]);
  assert.strictEqual(asked, 1, 'two clicks, one request');
  assert.deepStrictEqual([r.ok, r.saved, r.error, same.saved], [true, 2, null, 2]);
  assert.deepStrictEqual([(await db.getChat(A)).name, (await db.getChat(B)).name, (await db.getChat(G)).name], ['דמות א', 'דמות ב', 'קבוצה']);
  assert.strictEqual(await sync.run(), null, 'names are known: WhatsApp is not asked again by itself');
  assert.strictEqual(asked, 1);
  const bad = await createContactSync({ db, refresh: async () => { throw new Error('WhatsApp is not connected'); } }).run({ force: true });
  assert.deepStrictEqual([bad.ok, bad.saved, bad.error], [false, 2, 'WhatsApp is not connected']);
});
