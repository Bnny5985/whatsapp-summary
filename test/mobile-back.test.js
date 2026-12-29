// Back closes what is open instead of leaving the app, and the close button stays on the screen. The real public/back.js and
// public/settings.js on stand-ins for the page and its history: no browser, no phone. The layout rules are checked in the source;
// how they look at 360/390/412 has to be seen in a browser and on a phone.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const tick = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };

/** A page with dialogs, a drawer and a history like a browser's: go() arrives later and fires popstate. */
function page({ state = null } = {}) {
  const observers = []; const listeners = {}; const log = { left: 0 };
  const change = (el) => queueMicrotask(() => observers.filter((o) => o.el === el).forEach((o) => o.fn()));
  const dialog = (id) => ({ id, open: false, closes: 0, showModal() { this.open = true; change(this); }, close() { if (this.open) { this.open = false; this.closes += 1; change(this); } } });
  const settings = dialog('settingsDialog'); const edit = dialog('editDialog');
  const cls = new Set();
  const drawer = { id: 'drawer', classList: { contains: (c) => cls.has(c) }, set(on) { if (on) cls.add('open'); else cls.delete('open'); change(this); } };
  const entries = [{ state: null }]; if (state) entries.push({ state });
  let at = entries.length - 1;
  const history = {
    get state() { return entries[at].state; }, get length() { return entries.length; },
    pushState(s) { entries.splice(at + 1); entries.push({ state: JSON.parse(JSON.stringify(s)) }); at += 1; },
    go(n) { setTimeout(() => { if (at + n < 0) { log.left += 1; return; } at += n; (listeners.popstate || []).forEach((f) => f({ state: entries[at].state })); }, 0); },
  };
  const window = { addEventListener: (k, f) => { (listeners[k] ||= []).push(f); }, closeDrawer: () => drawer.set(false), scrollY: 740 };
  const ctx = vm.createContext({ window, history, setTimeout, document: { querySelectorAll: () => [settings, edit], getElementById: () => drawer },
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe(el) { observers.push({ el, fn: this.fn }); } } });
  vm.runInContext(read('public', 'back.js'), ctx);
  return { settings, edit, drawer, window, log, at: () => at, back: async () => { history.go(-1); await tick(); } };
}

test('Back closes Settings, stays in the app and does not move the page', async () => {
  const p = page();
  p.settings.showModal(); await tick();
  assert.strictEqual(p.at(), 1);
  await p.back();
  assert.deepStrictEqual([p.settings.open, p.at(), p.log.left, p.window.scrollY], [false, 0, 0, 740]);
  await p.back();
  assert.strictEqual(p.log.left, 1, 'with nothing open, Back is the app\'s own again');
});

test('the close button leaves no dead Back step behind, also after many times', async () => {
  const p = page();
  for (let i = 0; i < 5; i++) { p.settings.showModal(); await tick(); p.settings.close(); await tick(); assert.strictEqual(p.at(), 0); }
});

test('one step at a time: the window on top first, then the drawer under it', async () => {
  const p = page();
  p.drawer.set(true); await tick(); p.edit.showModal(); await tick();
  await p.back(); assert.deepStrictEqual([p.edit.open, p.drawer.classList.contains('open')], [false, true]);
  await p.back(); assert.deepStrictEqual([p.drawer.classList.contains('open'), p.at(), p.log.left], [false, 0, 0]);
});

test('one window closes and another opens at once: a single Back closes the new one', async () => {
  const p = page();
  p.edit.showModal(); await tick(); p.edit.close(); p.settings.showModal(); await tick();
  await p.back();
  assert.deepStrictEqual([p.settings.open, p.at(), p.log.left], [false, 0, 0]);
});

test('unsaved changes: Back asks; "stay" keeps the window, and the next Back works again', async () => {
  const p = page(); let answer = false;
  p.settings.wbMayClose = () => answer;
  p.settings.showModal(); await tick();
  await p.back(); assert.deepStrictEqual([p.settings.open, p.at(), p.log.left], [true, 1, 0]);
  answer = true;
  await p.back(); assert.deepStrictEqual([p.settings.open, p.at(), p.log.left], [false, 0, 0]);
});

test('a reload with a window open: its history step is taken back', async () => {
  const p = page({ state: { wbLayer: 1 } }); await tick();
  assert.strictEqual(p.at(), 0);
});

test('the close button: fixed to the screen, below the status bar, 44px, both edges, and no size that grows with the text', () => {
  const css = read('public', 'settings.css'); const js = read('public', 'settings.js'); const ui = read('ui.html');
  assert.match(css, /dialog\.modal:modal \{ position: fixed !important; \}/); // the theme says relative: opened from a scrolled page it was off the screen
  const phone = css.slice(css.indexOf('@media (max-width: 760px)'));
  const bar = /\.st-mobile-bar \{([^}]*)\}/.exec(phone)[1];
  assert.match(bar, /position: sticky; top: 0/);
  assert.match(bar, /padding: calc\(10px \+ env\(safe-area-inset-top, 0px\)\)/);
  assert.match(phone, /\.st-mobile-bar \.btn \{ min-height: 44px; min-width: 44px; \}/);
  assert.ok(!/100vw|100dvh/.test(/dialog\.settings-modal \{([^}]*)\}/.exec(phone)[1]));
  assert.strictEqual((/<div class="st-mobile-bar">(.*?)<\/div>/.exec(js)[1].match(/data-close-dialog/g) || []).length, 2, 'back on the right, close on the left');
  assert.match(ui, /viewport-fit=cover/);
  assert.ok(ui.indexOf('/public/back.js') > 0 && ui.indexOf('/public/back.js') < ui.indexOf('/public/settings.js'));
});

test('Android source: same package, a higher version, Back goes to the page, the pairing data is not touched', () => {
  const conf = JSON.parse(read('mobile', 'src-tauri', 'tauri.conf.json')); const activity = read('mobile', 'android', 'MainActivity.kt'); const flow = read('.github', 'workflows', 'android.yml');
  assert.strictEqual(conf.identifier, 'io.github.bnny5985.wasummary');
  const [a, b, c] = conf.version.split('.').map(Number);
  assert.ok(a * 1e6 + b * 1e3 + c > 3000);
  assert.match(activity, /^package io\.github\.bnny5985\.wasummary$/m);
  assert.match(activity, /canGoBack\(\)\) page\.goBack\(\) else moveTaskToBack\(true\)/);
  assert.match(activity, /systemBars\(\).*displayCutout\(\).*ime\(\)/);
  assert.ok(!/clearCache|deleteDatabase|SharedPreferences|clearHistory/.test(activity));
  assert.match(flow, /cp \.\.\/android\/MainActivity\.kt/);
});

test('what works now: names only, never a folder, an address or a key', () => {
  const { describeActive } = require('../llmclient');
  const localai = { installed: () => [{ file: 'a.gguf', name: 'DictaLM 12B', active_main: true, path: 'D:\\private\\a.gguf' }, { file: 'b.gguf', repo: 'x/DictaLM-1.7B', active_agent: true }], status: () => ({ servers: { main: { context: 16384 } } }) };
  assert.deepStrictEqual(describeActive({ env: { LOCAL_ENGINE: 'builtin' }, localai }), { engine: 'מובנה בתוכנה', main: 'DictaLM 12B', agent: 'DictaLM-1.7B', context: 16384 });
  const out = describeActive({ env: { LLM_BASE_URL: 'http://127.0.0.1:1234/v1', LLM_MODEL: 'C:\\models\\dicta.gguf', LLM_API_KEY: 'SECRET' } });
  assert.deepStrictEqual(out, { engine: 'LM Studio', main: 'dicta.gguf', agent: null, context: null });
  assert.strictEqual(describeActive({ env: {} }).main, null);
});
