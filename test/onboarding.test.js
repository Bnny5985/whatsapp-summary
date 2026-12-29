// First-run / after-upgrade review through the real web server: when it is needed, what each answer changes, and what it never touches.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'onb-test-'));
process.env.WEB_PORT = String(38500 + Math.floor(Math.random() * 400));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.P2P_ENABLED; delete process.env.LOCAL_ENGINE;
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startWebServer } = require('../web');
const onboarding = require('../onboarding');
const appSettings = require('../appsettings');

const store = {}; const calls = []; let installed = []; let onReady = null; let server;
const db = { getSetting: async (k) => store[k] ?? null, setSetting: async (k, v) => { store[k] = v; } };
const localai = { status: () => ({ servers: {}, jobs: [], state: {} }), hardware: async () => ({}), installed: () => installed, setup: null,
  startScan: async (o) => { calls.push(['scan', o]); return { state: 'running' }; }, scanStatus: () => ({ state: 'idle', folders: ['F:\\models'] }), cancelScan: () => calls.push(['cancel']),
  autoSetup: (o) => { calls.push(['setup']); onReady = o.onReady; return { state: 'running' }; } };
test.before(async () => {
  server = startWebServer({ db, log() {}, logError() {}, localai, router: { configure() {} }, applyEngine: async () => { calls.push(['apply']); return true; }, waLink: () => ({ status: () => ({ engine: 'baileys', linked: true }) }) });
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
});
test.after(() => { server.closeAllConnections(); server.close(); });
const call = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: process.env.WEB_PORT, method, path: p, agent: false, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) })); });
  req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
});
const state = async () => (await call('GET', '/api/ai/onboarding')).body;
const reset = (env = '') => { for (const k of Object.keys(store)) delete store[k]; calls.length = 0; installed = []; fs.writeFileSync(appSettings.ENV_FILE, env); };
const env = () => fs.readFileSync(appSettings.ENV_FILE, 'utf8');

test('fresh install: needed, nothing in use; "later" ends it for this version and changes nothing else', async () => {
  reset();
  assert.deepStrictEqual(await state(), { needed: true, action: null, local: true });
  assert.strictEqual((await call('GET', '/api/ai/status')).body.current, null);
  assert.strictEqual((await call('POST', '/api/ai/onboarding', { action: 'defer' })).status, 200);
  assert.deepStrictEqual(await state(), { needed: false, action: 'defer', local: true });
  assert.deepStrictEqual([env(), calls], ['', []]);
});

test('upgrade with a model in use: one review, the model is named, "keep" writes only the answer', async () => {
  const before = 'LOCAL_ENGINE=builtin\nPRIVACY_MODE=local\n';
  reset(before);
  installed = [{ file: 'q.gguf', name: 'Qwen3.6-35B', repo: 'o/q', active_main: true }, { file: 'a.gguf', repo: 'o/Small-GGUF', active_agent: true }];
  assert.strictEqual((await state()).needed, true);
  assert.deepStrictEqual((await call('GET', '/api/ai/status')).body.current, { engine: 'builtin', label: 'Qwen3.6-35B', agent: 'Small' });
  await call('POST', '/api/ai/onboarding', { action: 'accept', choice: 'keep' });
  assert.strictEqual((await state()).needed, false);
  assert.deepStrictEqual([env(), calls, Object.keys(store)], [before, [], ['onboarding']]);
  store.onboarding = JSON.stringify({ version: onboarding.VERSION - 1, action: 'accept' });
  assert.strictEqual((await state()).needed, true, 'an answer to an older review does not count');
});

test('"configured" with the model file gone is not a model in use; an external engine is', async () => {
  reset('LOCAL_ENGINE=builtin\n');
  const s = (await call('GET', '/api/ai/status')).body;
  assert.deepStrictEqual([s.configured, s.current], [true, null]);
  reset("LLM_BASE_URL='http://127.0.0.1:1234/v1'\nLLM_MODEL='fiction-4b'\n");
  assert.deepStrictEqual((await call('GET', '/api/ai/status')).body.current, { engine: 'lmstudio', label: 'fiction-4b', agent: null });
});

test('an explicit choice counts: a finished setup (also after a restart) or an engine saved in the settings', async () => {
  reset();
  await call('POST', '/api/ai/setup', { main: { repo: 'o/m' }, agent: null, consent: true });
  assert.strictEqual((await state()).needed, true, 'still downloading');
  await onReady();
  assert.deepStrictEqual([(await state()).action, JSON.parse(store.onboarding).choice], ['accept', 'builtin']);
  reset();
  await call('POST', '/api/settings/local', { engine: 'custom', url: 'http://127.0.0.1:9', model: 'm' });
  assert.strictEqual((await state()).needed, false);
});

test('bad answers are refused; an unreadable store never turns into an endless popup', async () => {
  reset();
  assert.strictEqual((await call('POST', '/api/ai/onboarding', { action: 'x' })).status, 400);
  const get = db.getSetting; db.getSetting = async () => { throw new Error('locked'); };
  assert.strictEqual((await state()).needed, false);
  db.getSetting = get;
  store.onboarding = '{broken';
  assert.strictEqual((await state()).needed, true);
});

test('scanning and answering are for this computer only; phones are not told about folders', async () => {
  reset();
  const phone = { 'X-Forwarded-For': '192.0.2.1' };
  for (const p of ['scan', 'scan-status', 'scan-cancel', 'onboarding', 'local-models']) assert.strictEqual((await call('POST', `/api/ai/${p}`, { all: true, action: 'defer' }, phone)).status, 403, p);
  assert.deepStrictEqual(calls, []);
  await call('POST', '/api/ai/scan', { all: true });
  await call('POST', '/api/ai/scan', { folder: 'F:\\models' });
  await call('POST', '/api/ai/scan-cancel', {});
  assert.deepStrictEqual(calls, [['scan', { all: true, folder: undefined }], ['scan', { all: false, folder: 'F:\\models' }], ['cancel']]);
  assert.deepStrictEqual((await call('POST', '/api/ai/scan-status', {})).body.folders, ['F:\\models']);
});

test('external engine list: Dicta first, the rest in the order the server gave', async () => {
  const lm = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(req.url === '/v1/models' ? '{"data":[{"id":"qwen"},{"id":"gemma"},{"id":"my/DictaLM-3.0"}]}' : '{}'); });
  await new Promise((r) => lm.listen(0, '127.0.0.1', r));
  const r = await call('POST', '/api/ai/external', { url: `http://127.0.0.1:${lm.address().port}` });
  assert.deepStrictEqual(r.body.models.map((m) => m.id), ['my/DictaLM-3.0', 'qwen', 'gemma']);
  lm.closeAllConnections(); lm.close();
});

test('every engine file the new code needs is in the installer list', () => {
  const list = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-engine.js'), 'utf8');
  for (const f of ['modelscan.js', 'onboarding.js']) assert.ok(list.includes(`'${f}'`), f);
});
