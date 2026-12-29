// The whole path over HTTP: the real web server, settings file, database, disk search and model code. Synthetic models in a temporary
// folder, no network, no model is loaded.
const fs = require('fs');
const path = require('path');
const { gguf, put, tmp } = require('./gguf-fixture');
const DATA = tmp('onb-flow-');
process.env.BOT_DATA_DIR = DATA;
process.env.WEB_PORT = String(37500 + Math.floor(Math.random() * 400));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.P2P_ENABLED; delete process.env.LOCAL_ENGINE;
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const db = require('../db');
const ai = require('../localai');
const { findLocalModels } = require('../localmodels');
const { startWebServer } = require('../web');

const HW = { ram_gb: 32, vram_gb: 12, cpu_cores: 8, cpu: 'Fictional', gpus: [{ name: 'Fictional GPU', vram_gb: 12 }], suggested_gpu: 'vulkan', platform: 'win32' };
const diskC = tmp(); const diskF = tmp(); const home = tmp();
const AI_DIR = path.join(DATA, 'ai');
const asked = []; let server; let localai; let linkCalls = 0;
const waLink = { status: () => ({ engine: 'baileys', linked: true, needsLink: false }), qr: () => { linkCalls += 1; return {}; }, showQr: async () => { linkCalls += 1; }, pair: async () => { linkCalls += 1; } };
const call = (method, p, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: process.env.WEB_PORT, method, path: p, agent: false, headers: { 'Content-Type': 'application/json' } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) })); });
  req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
});
const until = async (fn) => { for (let i = 0; i < 300; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } assert.fail('took too long'); };

test.before(async () => {
  put(path.join(diskC, 'dl', 'Qwen3.5-9B-Q4_K_M.gguf'), gguf({ name: 'Qwen', params: 9e9 }));
  put(path.join(diskF, 'AI', 'DictaLM-3.0-Nemotron-12B-Instruct-Q4_K_M.gguf'), gguf({ arch: 'nemotron_h', name: 'Dicta', params: 12.3e9 }));
  put(path.join(AI_DIR, 'llama', 'vulkan', 'llama-server.exe'), ''); // "installed": nothing to download
  localai = ai.createLocalAI({ dir: AI_DIR, hardwareInfo: HW, drives: async () => [diskC, diskF], scan: (o) => findLocalModels({ home, env: {}, ...o }), fetchImpl: async (u) => { asked.push(String(u)); throw new TypeError('no network'); } });
  server = startWebServer({ db, log() {}, logError() {}, localai, router: { configure() {} }, applyEngine: async () => true, waLink: () => waLink });
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
});
test.after(() => { server.closeAllConnections(); server.close(); });

test('fresh install: search two disks, Dicta from the second one is the choice, used in place, then never asked again', async () => {
  assert.strictEqual((await call('GET', '/api/ai/onboarding')).body.needed, true);
  assert.strictEqual((await call('POST', '/api/ai/scan', { all: true })).status, 200);
  const s = await until(async () => { const r = (await call('POST', '/api/ai/scan-status', {})).body; return r.state === 'done' && r; });
  assert.deepStrictEqual([s.found, s.stopped], [2, null]);
  const { models } = (await call('POST', '/api/ai/local-models', {})).body;
  assert.deepStrictEqual(models.map((m) => [m.dicta, m.suggested, m.folder]), [[true, true, path.join(diskF, 'AI')], [false, false, path.join(diskC, 'dl')]]);
  const rec = (await call('GET', '/api/ai/recommend')).body;
  assert.ok(rec.main.slice(0, 3).every((m) => m.dicta));
  const pick = { main: { reuse: models[0].id }, agent: null };
  assert.strictEqual((await call('POST', '/api/ai/quote', pick)).body.total, 0);
  assert.strictEqual((await call('POST', '/api/ai/setup', pick)).status, 400, 'not without consent');
  assert.strictEqual((await call('GET', '/api/ai/status')).body.current, null);
  await call('POST', '/api/ai/setup', { ...pick, consent: true });
  const st = await until(async () => { const r = (await call('GET', '/api/ai/status')).body; assert.notStrictEqual(r.setup?.state, 'error', r.setup?.error); return r.setup?.state === 'done' && r; });
  assert.deepStrictEqual(st.current, { engine: 'builtin', label: 'DictaLM-3.0-Nemotron-12B-Instruct-Q4_K_M', agent: null });
  assert.strictEqual(st.installed[0].external, true);
  assert.ok(!JSON.stringify(st).includes(path.basename(diskF)), 'phones can read this answer: no paths in it');
  assert.strictEqual((await call('GET', '/api/ai/onboarding')).body.needed, false);
  assert.ok(!fs.readdirSync(path.join(AI_DIR, 'models')).some((f) => f.endsWith('.gguf')), 'not copied');
  assert.ok(asked.every((u) => u.startsWith('https://huggingface.co/api/models?')), 'only the list of models was asked for');
});

test('upgrade: reviewing and keeping leaves the model, the settings file and the pairing exactly as they were', async () => {
  await db.setSetting('onboarding', ''); // as after an upgrade from a version without this screen
  put(path.join(DATA, 'wa-auth', 'creds.json'), '{"synthetic":true}');
  const files = [path.join(DATA, '.env'), path.join(AI_DIR, 'state.json'), path.join(DATA, 'wa-auth', 'creds.json')];
  const before = files.map((f) => fs.readFileSync(f, 'utf8'));
  assert.strictEqual((await call('GET', '/api/ai/onboarding')).body.needed, true);
  assert.match((await call('GET', '/api/ai/status')).body.current.label, /DictaLM/);
  await call('POST', '/api/ai/local-models', {});
  await call('POST', '/api/ai/onboarding', { action: 'accept', choice: 'keep' });
  assert.strictEqual((await call('GET', '/api/ai/onboarding')).body.needed, false);
  assert.deepStrictEqual(files.map((f) => fs.readFileSync(f, 'utf8')), before);
  assert.strictEqual(linkCalls, 0, 'no QR code or pairing code was asked for');
});

test('the model file disappeared: it is not called the current model, and the list goes on without it', async () => {
  fs.rmSync(path.join(diskF, 'AI', 'DictaLM-3.0-Nemotron-12B-Instruct-Q4_K_M.gguf'));
  assert.strictEqual((await call('GET', '/api/ai/status')).body.current, null);
  const { models } = (await call('POST', '/api/ai/local-models', {})).body;
  assert.deepStrictEqual(models.map((m) => [m.dicta, m.suggested]), [[false, true]]);
});
