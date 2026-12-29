// Optional role models: the queue, falling back, never the cloud, pictures only when confirmed, and what is in memory at one time.
// Stand-ins only: no process, no model, no network.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { gguf, put, tmp } = require('./gguf-fixture');
process.env.BOT_DATA_DIR = tmp('roles-');
process.env.WEB_PORT = String(38000 + Math.floor(Math.random() * 400));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.LOCAL_ENGINE; delete process.env.P2P_ENABLED;
const ai = require('../localai');
const { createJobQueue } = require('../jobqueue');
const { createRoles, mediaSettings } = require('../roles');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { for (let i = 0; i < 300 && !fn(); i++) await wait(20); assert.ok(fn(), 'took too long'); };
const reply = (content) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });

// ---------- queue ----------
test('queue: one job at a time, jobs for the loaded model first, but nobody waits for ever', async () => {
  const q = createJobQueue({ inARow: 2 }); const order = []; let now = 0; let most = 0;
  const job = (key, name) => q.run({ key }, async () => { now += 1; most = Math.max(most, now); await wait(2); now -= 1; order.push(name); });
  await Promise.all([job('a', 'a1'), job('b', 'b1'), job('a', 'a2'), job('a', 'a3')]);
  assert.deepStrictEqual([most, order], [1, ['a1', 'a2', 'b1', 'a3']]);
});

test('queue: a time limit and a cancel answer at once, and the next job waits until the model was let go', async () => {
  const q = createJobQueue(); let released = false;
  const slow = q.run({ key: 'a', timeoutMs: 20 }, async () => { await wait(80); released = true; });
  const next = q.run({ key: 'b' }, async () => released);
  await assert.rejects(slow, (e) => e.code === 'timeout');
  assert.strictEqual(released, false);
  assert.strictEqual(await next, true);
  const stop = new AbortController(); let ran = false;
  const held = q.run({ key: 'a' }, () => wait(30));
  const cancelled = q.run({ key: 'b', signal: stop.signal }, async () => { ran = true; });
  stop.abort();
  await assert.rejects(cancelled, (e) => e.code === 'cancelled');
  await held; assert.strictEqual(ran, false);
  const all = [q.run({ key: 'a' }, () => wait(10)), q.run({ key: 'b' }, () => wait(10))].map((p) => p.catch((e) => e.code));
  assert.strictEqual(q.cancelAll(), 2);
  assert.deepStrictEqual(await Promise.all(all), ['cancelled', 'cancelled']);
});

// ---------- roles ----------
function setup({ env = {}, isLocal = true, answer = () => 'ok', sees = true, acquire } = {}) {
  const calls = []; let held = 0;
  const client = (where) => ({ chat: { completions: { create: async (req) => { calls.push([where, req.model]); return reply(answer(where)); } } } });
  const localai = { installed: () => [{ file: 'main.gguf', active_main: true, repo: 'o/main' }, { file: 'small.gguf', repo: 'o/small' }],
    acquireModel: acquire || (async (file) => { held += 1; return { url: 'http://127.0.0.1:1/v1', slot: file === 'main.gguf' ? 'main' : 'helper', sees: async () => sees, release: () => { held -= 1; } }; }) };
  const roles = createRoles({ ai: { openai: client('main'), isLocal, url: 'http://127.0.0.1:1/v1', extract: 'main', vision: 'main', main: 'main' }, localai, makeClient: () => client('role'), env: { LOCAL_ENGINE: 'builtin', ...env }, fetchImpl: async () => { throw new Error('no network'); } });
  return { roles, calls, held: () => held };
}
const ASK = { messages: [{ role: 'user', content: 'שאלה בדיונית' }] };

test('no model chosen: everything stays exactly as it was', async () => {
  const s = setup(); const usual = { client: {}, model: 'x' };
  assert.strictEqual(s.roles.via('tasks', usual), usual);
  assert.strictEqual(await s.roles.text('questions', ASK), null);
  assert.strictEqual(await s.roles.confirmsDate({ text: 'אחרי החג', date: '2026-04-10', sent: '2026-03-10' }), null);
  assert.deepStrictEqual(s.calls, []);
});

test('a chosen model does the job and is let go; when it fails the local main model takes over and the failure is shown', async () => {
  const s = setup({ env: { ROLE_QUESTIONS: 'small.gguf' } });
  assert.strictEqual(await s.roles.text('questions', ASK), 'ok');
  assert.deepStrictEqual([s.calls, s.held()], [[['role', 'helper']], 0]);
  const bad = setup({ env: { ROLE_QUESTIONS: 'small.gguf' }, acquire: async () => { throw new Error('לא נטען'); } });
  assert.strictEqual(await bad.roles.text('questions', ASK), 'ok');
  assert.deepStrictEqual(bad.calls, [['main', 'main']]);
  assert.match(bad.roles.status().roles.find((r) => r.id === 'questions').last.error, /לא נטען/);
});

test('a failed role never moves to a cloud service', async () => {
  const s = setup({ env: { ROLE_QUESTIONS: 'small.gguf' }, isLocal: false, acquire: async () => { throw new Error('לא נטען'); } });
  await assert.rejects(s.roles.text('questions', ASK), /לענן/);
  assert.deepStrictEqual(s.calls, []);
});

test('pictures: off by default; on, they go only to a model that the engine confirmed, and to no other', async () => {
  await assert.rejects(setup().roles.vision(ASK), /כבוי/);
  const no = setup({ env: { MEDIA_IMAGES: '1', ROLE_VISION: 'small.gguf' }, sees: false });
  await assert.rejects(no.roles.vision(ASK), /לא מאשר/);
  assert.deepStrictEqual([no.calls, no.held()], [[], 0]);
  await assert.rejects(setup({ env: { MEDIA_IMAGES: '1' }, sees: false }).roles.vision(ASK), /הראשי/);
  assert.strictEqual(await setup({ env: { MEDIA_IMAGES: '1', ROLE_VISION: 'small.gguf' } }).roles.vision(ASK), 'ok');
});

test('media: off unless chosen; something set by hand before counts as chosen; transcription is a candidate only', () => {
  assert.deepStrictEqual(mediaSettings({}), { images: false, voice: false });
  assert.deepStrictEqual(mediaSettings({ LOCAL_ENGINE: 'builtin', VISION_MODEL: 'x' }), { images: false, voice: false });
  assert.deepStrictEqual(mediaSettings({ VISION_MODEL: 'x', TRANSCRIBE_URL: 'http://127.0.0.1:9' }), { images: true, voice: true });
  assert.deepStrictEqual(mediaSettings({ VISION_MODEL: 'x', MEDIA_IMAGES: '0', TRANSCRIBE_URL: 'u', MEDIA_VOICE: '0' }), { images: false, voice: false });
  const { speech } = setup().roles.status();
  assert.deepStrictEqual([speech.configured, speech.enabled, speech.candidate.verified], [false, false, false]);
});

// ---------- memory ----------
const HW = { ram_gb: 32, vram_gb: 12, cpu_cores: 8, gpus: [{ name: 'Fictional GPU', vram_gb: 12 }], suggested_gpu: 'vulkan', platform: 'win32' };
function engine({ main, agent, role, eyes = false, loads = true, vision = false }) {
  const dir = tmp(); const live = new Set(); const heavy = []; const size = { main, agent, helper: role };
  for (const [name, gb] of [['main', main], ['agent', agent], ['role', role]]) {
    put(path.join(dir, 'models', `${name}.gguf`), 'x');
    put(path.join(dir, 'models', `${name}.gguf.json`), JSON.stringify({ repo: `o/${name}`, file: `${name}.gguf`, size: gb * 1e9, ...(eyes && name === 'role' ? { mmproj: 'eyes.gguf' } : {}) }));
  }
  if (eyes) put(path.join(dir, 'models', 'eyes.gguf'), gguf({ arch: 'clip', chat: false, vision: true }));
  ai.writeState(dir, { main: 'main.gguf', agent: 'agent.gguf' });
  put(path.join(dir, 'llama', 'cpu', 'llama-server'), '');
  const spawnImpl = (exe, args) => {
    const p = new EventEmitter(); const slot = args[args.indexOf('--alias') + 1];
    Object.assign(p, { pid: 0, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { p.exitCode = 0; live.delete(slot); setImmediate(() => p.emit('exit', 0)); } });
    live.add(slot); heavy.push([...live].filter((s) => size[s] >= 3).length);
    return p;
  };
  const fetchImpl = async (u) => {
    if (u.includes(`:${ai.PORTS.helper}/`) && !loads) throw new Error('still loading');
    return u.endsWith('/props') ? new Response(JSON.stringify({ modalities: { vision } })) : new Response('ok');
  };
  const inst = ai.createLocalAI({ dir, hardwareInfo: HW, platform: 'linux', scan: () => [], idleMs: 60, settleMs: 20, spawnImpl, fetchImpl });
  return { inst, live, mostHeavy: () => Math.max(...heavy) };
}
const started = async (e) => { await e.inst.startConfigured({ LOCAL_ENGINE: 'builtin' }); await until(() => e.inst.isReady('main') && e.inst.isReady('agent')); };

test('memory: two heavy models are never loaded together, and the usual ones come back afterwards', async () => {
  const e = engine({ main: 5, agent: 2, role: 4 });
  await started(e);
  const busy = await e.inst.acquire('main');
  const p = e.inst.acquireModel('role.gguf');
  await wait(100);
  assert.ok(e.live.has('main') && !e.live.has('helper'), 'the main model finishes its work first');
  busy();
  const held = await p;
  assert.strictEqual(held.slot, 'helper');
  assert.ok(!e.live.has('main'));
  held.release();
  await until(() => e.inst.isReady('main') && e.inst.isReady('agent') && !e.live.has('helper'));
  assert.strictEqual(e.mostHeavy(), 1);
  await e.inst.stopServers();
  assert.strictEqual(e.live.size, 0);
});

test('memory: a small role model stays next to the others; the main model is used where it is', async () => {
  const e = engine({ main: 3.5, agent: 1.5, role: 1 });
  await started(e);
  const main = await e.inst.acquireModel('main.gguf'); assert.strictEqual(main.slot, 'main'); main.release();
  const held = await e.inst.acquireModel('role.gguf');
  assert.deepStrictEqual([...e.live].sort(), ['agent', 'helper', 'main']);
  held.release();
  await until(() => !e.live.has('helper'));
  assert.ok(e.live.has('main'));
  await e.inst.stopServers();
});

test('memory: cancelled while loading, the model goes and the usual ones come back', async () => {
  const e = engine({ main: 5, agent: 2, role: 4, loads: false });
  await started(e);
  const stop = new AbortController();
  const p = e.inst.acquireModel('role.gguf', { signal: stop.signal });
  await until(() => e.live.has('helper'));
  stop.abort();
  await assert.rejects(p, /בוטלה/);
  await until(() => e.inst.isReady('main') && e.inst.isReady('agent') && !e.live.has('helper'));
  await e.inst.stopServers();
});

test('pictures: a model without a vision file is refused, and with one only the answer of the engine counts', async () => {
  const blind = engine({ main: 5, agent: 2, role: 1 });
  await started(blind);
  await assert.rejects(blind.inst.acquireModel('role.gguf', { vision: true }), /mmproj/);
  await blind.inst.stopServers();
  for (const vision of [false, true]) {
    const e = engine({ main: 5, agent: 2, role: 1, eyes: true, vision });
    await started(e);
    const held = await e.inst.acquireModel('role.gguf', { vision: true });
    assert.strictEqual(await held.sees(), vision);
    held.release();
    await e.inst.stopServers();
  }
});

// ---------- the settings tab, on a stand-in for the page ----------
test('settings tab: only suitable models are offered, names are escaped, a failure is shown, and a phone cannot change anything', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'settings.js'), 'utf8');
  const code = src.slice(src.indexOf('async function rolesBox(box)'), src.indexOf('/* ---------- cloud providers'));
  const { roles } = setup({ env: { ROLE_TASKS: 'gone.gguf' } });
  const render = async (here) => {
    const box = { innerHTML: '', querySelectorAll: () => [] };
    const ctx = require('vm').createContext({ settings: { local: { engine: 'builtin' } }, $: () => ({}), msg() {}, gb: (n) => `${n / 1e9}GB`, when: String, api: async () => roles.status(),
      esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
      post: async () => { if (!here) throw new Error('forbidden'); return { models: [{ id: 't1', label: '<b>טקסט', quant: 'Q4', size: 2e9 }, { id: 'v1', label: 'רואה', quant: 'Q4', size: 3e9, vision: true }, { id: 'x1', label: 'גדול', quant: 'Q4', size: 9e10, selectable: false }] }; } });
    await require('vm').runInContext(`${code}\nrolesBox`, ctx)(box);
    return box.innerHTML;
  };
  const html = await render(true);
  const part = (id) => html.split(`data-role-id="${id}"`)[1].split('</label>')[0];
  assert.ok(part('questions').includes('&lt;b>טקסט') && !html.includes('<b>'));
  assert.ok(part('vision').includes('value="v1"') && !part('vision').includes('value="t1"'));
  assert.ok(!html.includes('x1'));
  assert.match(part('tasks'), /לא נמצא במחשב/);
  assert.match(html, /לא אומתו/);
  assert.strictEqual((await render(false)).match(/ disabled/g).length, 6, 'four roles and two buttons');
});

// ---------- over HTTP ----------
test('settings: saved and applied from this computer; a phone may look but not change', async (t) => {
  const { startWebServer } = require('../web');
  const { roles } = setup();
  const quiet = () => {};
  const server = startWebServer({ db: { getSetting: async () => null }, log: quiet, logError: quiet, localai: { status: () => ({}) }, roles });
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  t.after(() => { server.closeAllConnections(); server.close(); delete process.env.WEB_ALLOWED_TS_USER; });
  const call = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: process.env.WEB_PORT, method, path: p, agent: false, headers: { Host: 'localhost', 'Content-Type': 'application/json', ...headers } }, (res) => { let x = ''; res.on('data', (d) => { x += d; }); res.on('end', () => resolve({ status: res.statusCode, text: x })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const envFile = path.join(process.env.BOT_DATA_DIR, '.env');
  assert.strictEqual((await call('POST', '/api/settings/media', { images: true })).status, 200);
  assert.strictEqual(process.env.MEDIA_IMAGES, '1');
  assert.match(fs.readFileSync(envFile, 'utf8'), /MEDIA_IMAGES=.?1/);
  assert.strictEqual((await call('POST', '/api/ai/roles', { roles: { nobody: 'x' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/ai/roles', { roles: { tasks: '' } })).status, 200);
  process.env.WEB_ALLOWED_TS_USER = 'you@example.com';
  const phone = { Host: 'my-pc.tail1234.ts.net', 'Tailscale-User-Login': 'you@example.com' };
  assert.strictEqual((await call('GET', '/api/ai/roles', null, phone)).status, 200);
  for (const p of ['/api/settings/media', '/api/ai/roles', '/api/ai/roles-cancel']) assert.strictEqual((await call('POST', p, {}, phone)).status, 403, p);
});
