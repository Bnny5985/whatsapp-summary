// The linking screen: the real script and markup of ui.html, on a minimal stand-in for the page. Synthetic answers only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'ui.html'), 'utf8').replace(/\r\n/g, '\n');
const between = (a, b) => { const i = html.indexOf(a); const j = html.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return html.slice(i, j); };
const markup = between('<div id="linkOverlay"', '<dialog');
const script = between("const LINK_STEPS = ['Qr'", 'pollLink(); setInterval(pollLink');

function screen() {
  const els = new Map();
  const make = (cls = '') => {
    const set = new Set(cls.split(/\s+/).filter(Boolean));
    const el = { textContent: '', innerHTML: '', value: '', disabled: false, on: {}, focus() {}, addEventListener: (k, fn) => { el.on[k] = fn; },
      classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c), toggle: (c, f = !set.has(c)) => { if (f) set.add(c); else set.delete(c); } } };
    return el;
  };
  for (const [tag, id] of markup.matchAll(/<[a-z0-9]+[^>]*?\bid="([^"]+)"[^>]*>/g)) els.set(`#${id}`, make(/class="([^"]*)"/.exec(tag)?.[1]));
  const back = [...markup.matchAll(/data-link-qr/g)].map(() => make());
  const state = { status: { engine: 'baileys', needsLink: true, linked: false }, qr: { svg: null, needsStart: false }, code: 200, posts: [], setupOpen: false };
  const answer = (url) => (url === '/api/wa/status' ? [200, state.status] : [state.code, state.code === 200 ? state.qr : { error: 'only here' }]);
  const ctx = vm.createContext({
    window: { wbOnboarding: { holding: () => state.setupOpen } }, performance,
    Phone: require('../public/phone'), Intl, location: { reload() {} }, esc: (s) => String(s),
    $: (s) => { assert.ok(els.has(s), `${s} is missing in ui.html`); return els.get(s); },
    document: { querySelectorAll: (s) => { assert.strictEqual(s, '[data-link-qr]'); return back; } },
    fetch: async (url) => { const [status, body] = answer(url); return { status, json: async () => body }; },
    api: async (url, o) => { state.posts.push([url, JSON.parse(o.body)]); if (url === '/api/wa/qr') state.qr = { svg: '<svg>new</svg>', needsStart: false }; return { code: 'ABCD-1234' }; },
  });
  vm.runInContext(`${script}\nthis.poll = pollLink;`, ctx);
  const $ = (id) => els.get(`#${id}`);
  const shown = () => ['Qr', 'Phone', 'Code', 'Done'].filter((s) => !$(`linkStep${s}`).classList.contains('hidden')).join();
  return { $, state, shown, back, poll: () => ctx.poll(), click: (id) => $(id).on.click(), submit: () => $('linkForm').on.submit({ preventDefault() {} }) };
}

test('the page and the engine scripts parse', () => {
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
  new vm.Script(`(function () {${fs.readFileSync(path.join(root, 'index.js'), 'utf8')}\n})`);
  assert.ok(html.indexOf('/public/phone.js') < html.indexOf('const LINK_STEPS'));
});

test('first run: pairing waits for the model step, then opens; a pairing screen that is already open is not taken away', async () => {
  const s = screen();
  s.state.setupOpen = true;
  await s.poll();
  assert.ok(s.$('linkOverlay').classList.contains('hidden'));
  s.state.setupOpen = false;
  await s.poll();
  assert.ok(!s.$('linkOverlay').classList.contains('hidden'));
  s.state.setupOpen = true; s.state.qr = { svg: '<svg>1</svg>', needsStart: false };
  await s.poll();
  assert.strictEqual(s.$('linkQr').innerHTML, '<svg>1</svg>');
});

test('the QR code comes first and follows the server', async () => {
  const s = screen();
  await s.poll();
  assert.ok(!s.$('linkOverlay').classList.contains('hidden'));
  assert.strictEqual(s.shown(), 'Qr');
  s.state.qr = { svg: '<svg>1</svg>', needsStart: false };
  await s.poll();
  assert.strictEqual(s.$('linkQr').innerHTML, '<svg>1</svg>');
  s.state.status = { engine: 'baileys', needsLink: false, linked: false }; // just scanned
  await s.poll();
  assert.strictEqual(s.$('linkQr').innerHTML, '');
  s.state.status.linked = true;
  await s.poll();
  assert.strictEqual(s.shown(), 'Done');
});

test('fallback: Israel is preselected, a bad number is not sent, and going back asks for a new QR code', async () => {
  const s = screen();
  s.state.qr = { svg: '<svg>1</svg>', needsStart: false };
  await s.poll();
  s.click('linkUseCode');
  assert.strictEqual(s.shown(), 'Phone');
  assert.strictEqual(s.$('linkQr').innerHTML, '');
  assert.strictEqual(s.$('linkCountry').value, 'IL');
  assert.match(s.$('linkCountry').innerHTML, /^<option value="IL">ישראל/);
  s.$('linkPhone').value = '123';
  await s.submit();
  assert.deepStrictEqual(s.state.posts, []);
  s.$('linkPhone').value = '050-123-4567';
  await s.submit();
  assert.deepStrictEqual(s.state.posts, [['/api/wa/pair', { phone: '050-123-4567', country: 'IL' }]]);
  assert.strictEqual(s.shown(), 'Code');
  assert.strictEqual(s.$('linkCode').textContent, 'ABCD-1234');
  assert.strictEqual(s.$('linkFor').textContent, '+972501234567');
  await s.poll();
  assert.strictEqual(s.shown(), 'Code'); // polling does not take the code away while it is being typed
  await s.back[1].on.click();
  assert.strictEqual(s.shown(), 'Qr');
  assert.strictEqual(s.$('linkQr').innerHTML, '<svg>new</svg>');
});

test('a button appears when a new QR code has to be asked for; a phone gets only an explanation', async () => {
  const s = screen();
  s.state.qr = { svg: null, needsStart: true };
  await s.poll();
  assert.ok(!s.$('linkQrStart').classList.contains('hidden'));
  s.state.code = 403;
  await s.poll();
  assert.ok(s.$('linkQrStart').classList.contains('hidden'));
  assert.ok(s.$('linkUseCode').classList.contains('hidden'));
  assert.strictEqual(s.$('linkQrMsg').textContent, 'only here');
});

test('regression: when no QR code can arrive the screen says why and offers to try again', async () => {
  const s = screen();
  s.state.qr = { svg: null, needsStart: false, problem: { code: 428, attempts: 3, retryInSec: 9 } };
  await s.poll();
  assert.match(s.$('linkQrMsg').textContent, /428.*3.*9/);
  assert.ok(!s.$('linkQrStart').classList.contains('hidden'));
  assert.strictEqual(s.$('linkQrStart').textContent, 'נסה שוב עכשיו');
  await s.click('linkQrStart');
  assert.deepStrictEqual(s.state.posts, [['/api/wa/qr', {}]]);
  assert.strictEqual(s.$('linkQr').innerHTML, '<svg>new</svg>');
  assert.ok(s.$('linkQrStart').classList.contains('hidden'));
});
