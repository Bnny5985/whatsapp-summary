// Wiring of the phone link into the app: plain-text notices and packaging.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { stripHtml } = require('../mobile/link');

test('notifyOwner text reaches phones with HTML tags removed', () => {
  assert.strictEqual(stripHtml('<b>a</b> &amp; b'), 'a & b');
  assert.strictEqual(stripHtml('📅 <b>אסיפה</b><br>🗓 מחר'), '📅 אסיפה\n🗓 מחר');
  assert.strictEqual(stripHtml('&lt;tag&gt;'), '<tag>');
});

// The installer only ships the files listed in scripts/build-engine.js.
function engineFiles() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-engine.js'), 'utf8');
  const m = src.match(/const ENGINE_FILES = (\[[\s\S]*?\]);/);
  return Function(`return ${m[1]}`)();
}

test('build-engine ships the phone link files and the relay room helper they need', () => {
  const files = engineFiles();
  for (const f of ['mobile/noise.js', 'mobile/frames.js', 'mobile/devices.js', 'mobile/link.js', 'relay/room.js']) assert.ok(files.includes(f), f);
  assert.ok(!files.includes('relay/worker.mjs'));
});

test('every relative require of a shipped file is shipped too', () => {
  const root = path.join(__dirname, '..');
  const files = new Set(engineFiles());
  for (const f of files) {
    if (!f.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of src.matchAll(/require\('(\.\.?\/[\w./-]+)'\)/g)) {
      const dep = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1].endsWith('.js') ? m[1] : `${m[1]}.js`));
      if (dep.startsWith('wa/')) continue; // the wa/ package is copied as a whole
      assert.ok(files.has(dep), `${f} needs ${dep}`);
    }
  }
});
