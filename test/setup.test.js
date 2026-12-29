// First-run / after-upgrade wizard: the real public/setup.js on a minimal stand-in for the page. Synthetic answers only, no browser, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'setup.js'), 'utf8');
const HW = { cpu: 'Fictional CPU', cpu_cores: 8, ram_gb: 32, gpus: [{ name: '<b>Fictional GPU</b>', vram_gb: 12 }], disk_free: 200e9 };
const cat = (repo, name, extra = {}) => ({ repo, name, fit: 'gpu', selectable: true, params_b: 8, est_gb: 5, ...extra });
const D12 = cat('dicta-il/d12', 'DictaLM 12B', { dicta: true, recommended: true, inference_verified: false, license: 'L' });
const D24 = cat('dicta-il/d24', 'DictaLM 24B', { dicta: true, fit: 'no', selectable: false, inference_verified: false });
const D17 = cat('EMD123/d17', 'DictaLM 1.7B', { dicta: true, params_b: 1.7, est_gb: 1.3, inference_verified: false, tested: 'synthetic' });
const REC = { source: 'live', error: null, fetched_at: '2026-12-28', hardware: HW, agent_useful: true, main: [D12, D24, D17, cat('o/qwen', 'Qwen 8B')], agent: [D17, cat('o/small', 'Small 3B', { params_b: 3, est_gb: 2.5 })] };
const mine = (id, label, extra = {}) => ({ id, label, source: 'LM Studio', size: 3e9, params_b: 8, fit: 'gpu', selectable: true, problem: null, copies: 0, ...extra });
const SCANNED = { state: 'idle', at: '2026-12-28T10:00:00Z', folders: [], dirs: 5, found: 0, stopped: null };
const tick = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };

async function wizard({ status = {}, needed = true, isLocal = true, rec = REC, local = [], linked = true, scan = SCANNED, quote = { total: 5e9, disk_free: 200e9, enough_disk: true } } = {}) {
  const st = { configured: false, local: isLocal, current: null, engine: '', jobs: [], servers: { main: { state: 'stopped' }, agent: { state: 'stopped' } }, setup: null, ...status };
  const now = { local, scan, quote, linked };
  const posts = []; const timers = []; let els = {}; const gets = [];
  const cls = (first) => { const s = new Set(first); return { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c) }; };
  const body = { get innerHTML() { return this.html; }, set innerHTML(v) { this.html = v; const old = els; els = {}; for (const [tag, id] of v.matchAll(/<[a-z0-9]+[^>]*?\bid="([^"]+)"[^>]*>/g)) els[id] = { id, value: /\bvalue="([^"]*)"/.exec(tag)?.[1] ?? (/^<select/.test(tag) ? old[id]?.value ?? '' : ''), disabled: / disabled/.test(tag), textContent: '', dataset: { job: /data-job="([^"]*)"/.exec(tag)?.[1] } }; } };
  const ov = { on: {}, classList: cls([]), setAttribute() {}, addEventListener(k, f) { this.on[k] = f; }, set className(v) { this.classList = cls(v.split(' ')); } };
  const title = { textContent: '' };
  const window = { opened: null, openSettings: (p) => { window.opened = p; }, pollLink: () => { window.polled = (window.polled || 0) + 1; } };
  const answers = { '/api/ai/onboarding': (o) => (o ? { ok: true } : { needed, action: null, local: isLocal }), '/api/ai/status': () => st, '/api/ai/recommend': () => rec, '/api/ai/local-models': () => ({ models: now.local }), '/api/ai/quote': () => now.quote,
    '/api/ai/setup': () => { st.setup = { state: 'running', step: 'x' }; return { ok: true }; }, '/api/ai/cancel': () => ({ ok: true }), '/api/ai/scan': () => { now.scan = { ...now.scan, state: 'running', root: 'F:\\' }; return now.scan; }, '/api/ai/scan-status': () => now.scan, '/api/ai/scan-cancel': () => ({ ok: true }),
    '/api/settings': () => ({ presets: [{ id: 'lmstudio', url: 'http://localhost:1234/v1' }], local: {} }), '/api/ai/external': (o) => ({ url: o.url, models: [{ id: 'dicta-x' }, { id: 'qwen-x' }] }), '/api/settings/local': () => ({ ok: true, applied: true, restarting: false }) };
  const ctx = vm.createContext({ window, document: { createElement: () => ov, body: { appendChild() {} } }, location: { reload() { window.reloaded = true; } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    $: (s) => (s === '#setupBody' ? body : s === '#setupTitle' ? title : els[s.slice(1)]),
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    setTimeout: (f) => timers.push(f), clearTimeout() {}, fetch: async (u) => { gets.push(u); return { json: async () => ({ linked: now.linked, needsLink: !now.linked }) }; },
    api: async (url, o) => { const sent = o ? JSON.parse(o.body) : null; if (o) posts.push([url, sent]); const a = answers[url](sent); if (a instanceof Error) throw a; return JSON.parse(JSON.stringify(a)); } });
  vm.runInContext(code, ctx);
  await tick();
  return { st, now, posts, gets, window, body, el: (id) => els[id], open: () => !ov.classList.contains('hidden'), holding: () => window.wbOnboarding.holding(), of: (url) => posts.filter((p) => p[0] === url).map((p) => p[1]),
    // What would change something on the computer. Reading and searching are not in this list.
    changes: () => posts.map((p) => p[0]).filter((u) => ['/api/ai/setup', '/api/settings/local', '/api/ai/active', '/api/ai/download', '/api/wa/qr', '/api/wa/pair', '/api/settings/privacy'].includes(u)),
    values: () => [...body.html.matchAll(/name="setupMain" value="([^"]+)"/g)].map((m) => m[1]),
    click: async (id) => { const b = els[id]; assert.ok(b, id); await ov.on.click({ target: { closest: () => b } }); await tick(); },
    change: async (t) => { ov.on.change({ target: t }); await tick(); }, next: async () => { timers.splice(0).forEach((f) => f()); await tick(); } };
}

test('fresh install: opens at once, before WhatsApp is linked, and the pairing screen waits its turn', async () => {
  const w = await wizard({ linked: false });
  assert.deepStrictEqual([w.open(), w.holding()], [true, true]);
  assert.match(w.body.html, /שלב 1 מתוך 2/);
  await w.click('setupLater');
  assert.deepStrictEqual([w.open(), w.holding(), w.window.polled], [false, false, 1]);
  assert.deepStrictEqual(w.of('/api/ai/onboarding'), [{ action: 'defer' }]);
  assert.deepStrictEqual(w.changes(), []);
});

test('does not open when it was answered before, or on a phone; pairing is then not held back', async () => {
  for (const o of [{ needed: false }, { isLocal: false }, { needed: false, status: { configured: true } }]) {
    const w = await wizard(o);
    assert.deepStrictEqual([w.open(), w.holding()], [false, false]);
  }
});

const CURRENT = { configured: true, engine: 'builtin', current: { engine: 'builtin', label: 'Qwen3.6-35B', agent: 'Tiny' } };
test('upgrade with a model and a paired phone: one review; "keep" changes nothing and asks for no QR', async () => {
  const w = await wizard({ status: CURRENT });
  assert.ok(w.open() && w.body.html.includes('Qwen3.6-35B') && w.el('setupKeep'));
  assert.match(w.body.html, /וואטסאפ[^<]*מחובר/);
  assert.ok(!/שלב 1 מתוך/.test(w.body.html));
  assert.ok(!/name="setupMain"[^>]* checked/.test(w.body.html), 'nothing is chosen for the user');
  assert.strictEqual(w.el('setupGo').disabled, true);
  await w.click('setupKeep');
  assert.deepStrictEqual(w.of('/api/ai/onboarding'), [{ action: 'accept', choice: 'keep' }]);
  assert.deepStrictEqual([w.changes(), w.open()], [[], false]);
  assert.ok(!w.gets.includes('/api/wa/qr'));
});

test('upgrade: another main model leaves the present agent alone unless it is changed too', async () => {
  const w = await wizard({ status: CURRENT });
  await w.change({ name: 'setupMain', value: 'repo:dicta-il/d12' });
  await w.click('setupGo');
  assert.deepStrictEqual(w.of('/api/ai/setup'), [{ main: { repo: 'dicta-il/d12' }, consent: true }]);
});

test('Dicta first: found files, then downloads, then the others; too large is shown but cannot be chosen', async () => {
  const w = await wizard({ local: [mine('q', 'Qwen local', { suggested: false }), mine('d', 'Dicta local', { dicta: true, pin: D12.repo, suggested: true, folder: 'F:\\models' })], quote: { total: 0, disk_free: 1e9, enough_disk: true } });
  assert.deepStrictEqual(w.values(), ['local:d', 'repo:dicta-il/d24', 'repo:EMD123/d17', 'local:q', 'repo:o/qwen'], 'the 12B is here already: not offered as a download');
  assert.match(w.body.html, /value="local:d" checked/);
  assert.match(w.body.html, /value="repo:dicta-il\/d24"[^>]* disabled/);
  assert.ok(w.body.html.includes('F:\\models'));
  assert.match(w.body.html, /טרם נבדק בפועל/); assert.match(w.body.html, /סינתטי בלבד/);
  assert.strictEqual(w.el('setupGo').textContent, 'התחל להשתמש');
  await w.click('setupGo');
  assert.deepStrictEqual(w.of('/api/ai/setup')[0].main, { reuse: 'd' });
});

test('a damaged Dicta file is shown with its reason, and the download of that model is still offered', async () => {
  const w = await wizard({ local: [mine('d', 'Dicta local', { dicta: true, pin: D12.repo, selectable: false, problem: 'הקובץ לא שלם' })] });
  assert.match(w.body.html, /value="local:d"[^>]* disabled/);
  assert.ok(w.body.html.includes('הקובץ לא שלם'));
  assert.match(w.body.html, /value="repo:dicta-il\/d12" checked/);
});

test('shows hardware and the exact size; installs only after the button; an agent model can be chosen', async () => {
  const w = await wizard();
  assert.ok(w.body.html.includes('Fictional CPU') && w.body.html.includes('32GB') && !w.body.html.includes('<b>Fictional GPU'));
  assert.match(w.el('setupGo').textContent, /5\.0GB/);
  assert.deepStrictEqual(w.changes(), []);
  await w.change({ name: 'setupMain', value: 'repo:o/qwen' });
  await w.change({ id: 'setupAgent', value: 'repo:EMD123/d17' });
  assert.deepStrictEqual(w.of('/api/ai/quote').at(-1), { main: { repo: 'o/qwen' }, agent: { repo: 'EMD123/d17' } });
  await w.click('setupGo');
  assert.deepStrictEqual(w.of('/api/ai/setup'), [{ main: { repo: 'o/qwen' }, agent: { repo: 'EMD123/d17' }, consent: true }]);
});

test('searches the computer once by itself; new finds appear without losing the choice; can be stopped; a folder can be added', async () => {
  const w = await wizard({ scan: { ...SCANNED, at: null } });
  assert.deepStrictEqual(w.of('/api/ai/scan'), [{ all: true }]);
  await w.change({ name: 'setupMain', value: 'repo:o/qwen' });
  const quotes = w.of('/api/ai/quote').length; const drawn = w.body.html;
  w.now.scan = { ...w.now.scan, dirs: 1234, found: 2 };
  await w.next();
  assert.match(w.el('setupScanMsg').textContent, /1,234/);
  assert.deepStrictEqual([w.of('/api/ai/quote').length, w.body.html === drawn], [quotes, true], 'progress does not redraw the screen under the user');
  await w.click('setupScanStop');
  assert.strictEqual(w.of('/api/ai/scan-cancel').length, 1);
  w.now.scan = { ...SCANNED, state: 'done', found: 1, stopped: 'cancelled' }; w.now.local = [mine('n', 'Dicta new', { dicta: true, suggested: true, folder: 'F:\\x' })];
  await w.next();
  assert.ok(w.values().includes('local:n'));
  assert.match(w.body.html, /value="repo:o\/qwen" checked/);
  assert.match(w.body.html, /נעצר/);
  w.el('setupFolder').value = 'F:\\models';
  await w.click('setupFolderGo');
  assert.deepStrictEqual(w.of('/api/ai/scan').at(-1), { folder: 'F:\\models' });
  assert.deepStrictEqual((await wizard()).of('/api/ai/scan'), [], 'already searched before');
});

test('other engines: LM Studio list, no model at all, and the cloud only as an explicit step in the settings', async () => {
  const w = await wizard();
  for (const v of ['builtin', 'lmstudio', 'ollama', 'custom', 'cloud', 'none']) assert.ok(w.body.html.includes(`name="setupEngine" value="${v}"`), v);
  await w.change({ name: 'setupEngine', value: 'lmstudio' });
  assert.deepStrictEqual(w.of('/api/ai/external'), [{ url: 'http://localhost:1234/v1' }]);
  assert.ok(w.body.html.indexOf('dicta-x') < w.body.html.indexOf('qwen-x'));
  w.el('setupExtModel').value = 'dicta-x';
  await w.click('setupExtSave');
  assert.deepStrictEqual(w.of('/api/settings/local'), [{ engine: 'lmstudio', url: 'http://localhost:1234/v1', model: 'dicta-x', fast_model: '' }]);
  const c = await wizard();
  await c.change({ name: 'setupEngine', value: 'cloud' });
  assert.deepStrictEqual(c.changes(), []);
  await c.click('setupCloud');
  assert.deepStrictEqual([c.window.opened, c.changes(), c.of('/api/ai/onboarding')], ['cloud', [], [{ action: 'accept', choice: 'cloud' }]]);
  const n = await wizard({ linked: false });
  await n.change({ name: 'setupEngine', value: 'none' });
  await n.click('setupNone');
  assert.deepStrictEqual([n.open(), n.changes(), n.of('/api/ai/onboarding')], [false, [], [{ action: 'accept', choice: 'none' }]]);
});

test('says so when the list is the built-in one; no room on the disk or no size means no button', async () => {
  assert.ok((await wizard({ rec: { ...REC, source: 'curated', error: 'DNS' } })).body.html.includes('(DNS)'));
  assert.strictEqual((await wizard({ quote: { total: 5e9, disk_free: 1e9, enough_disk: false } })).el('setupGo').disabled, true);
  const w = await wizard({ quote: new Error('אין חיבור.') });
  assert.strictEqual(w.el('setupGo').disabled, true);
  assert.match(w.el('setupSize').textContent, /אין חיבור/);
});

test('progress, loading, done; pairing may start during the download; an error can be tried again', async () => {
  const w = await wizard({ linked: false });
  await w.click('setupGo');
  w.st.jobs = [{ id: 'j1', label: 'Normal', state: 'downloading', done: 1e9, total: 4e9 }];
  await w.next();
  assert.match(w.body.html, /aria-valuenow="25"/);
  assert.match(w.body.html, /id="setupHide">[^<]*וואטסאפ/);
  await w.click('setupCancel');
  assert.deepStrictEqual(w.of('/api/ai/cancel'), [{ id: 'j1' }]);
  Object.assign(w.st, { jobs: [], setup: { state: 'done' }, engine: 'builtin' });
  await w.next();
  assert.ok(!w.el('setupFinish'), 'installed, but not loaded yet');
  w.st.servers.main.state = 'ready';
  await w.next();
  assert.ok(w.el('setupFinish'));
  const h = await wizard({ linked: false, status: { setup: { state: 'running' } } });
  await h.click('setupHide');
  assert.deepStrictEqual([h.open(), h.holding()], [false, false]);
  const e = await wizard({ status: { setup: { state: 'running' } } });
  e.st.setup = { state: 'error', step: 's', error: '<x>' };
  await e.next();
  assert.ok(e.body.html.includes('&lt;x>') && e.el('setupRetry'));
});

test('opened again from the settings: "later" does not overwrite the earlier answer', async () => {
  const w = await wizard({ needed: false, status: CURRENT });
  await w.window.openModelSetup(); await tick();
  assert.strictEqual(w.open(), true);
  await w.click('setupLater');
  assert.deepStrictEqual(w.of('/api/ai/onboarding'), []);
});
