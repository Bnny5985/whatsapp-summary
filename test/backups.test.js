// The daily local backup: the work database and the memory of groups and contacts, checked, and restorable.
// Invented data in a temporary folder only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'backups-test-'));
process.env.BOT_DATA_DIR = ROOT;
const test = require('node:test');
const assert = require('node:assert');
const db = require('../db');
const { createKnowledge } = require('../knowledge');
const { createBackups, check } = require('../backups');

const GROUP = '100@g.us';
const NOW = Math.floor(Date.now() / 1000);
let clock = Date.UTC(2026, 0, 1);
const now = () => new Date(clock += 1000);
let folders = 0;
const folder = () => path.join(ROOT, `backups-${++folders}`);
const ls = (dir) => fs.readdirSync(dir).sort();
const open = (filename) => require('sqlite').open({ filename, driver: require('sqlite3').Database });
const last = async () => JSON.parse(await db.getSetting('last_backup'));
const k = createKnowledge({ file: path.join(ROOT, 'knowledge.db'), db });
const make = (dir, more = {}) => createBackups({ dir, db, knowledge: k, now, log() {}, ...more });

test.before(async () => {
  await db.upsertChat({ chat_id: GROUP, name: 'יריד בדיוני', is_group: true });
  await db.setChatListenMode((await db.getChat(GROUP)).rowid, 'text');
  await db.saveMessage({ id: 'm1', chat_id: GROUP, sender_id: '972500000001@s.whatsapp.net', sender_name: 'דנה', content: 'הוחלט שהיריד יתקיים בגן הצפוני', type: 'text', timestamp: NOW, from_me: false });
});

test('memory never turned on: only the work database is saved, and no memory file appears', async () => {
  const dir = folder();
  const info = await make(dir).run();
  assert.deepStrictEqual(ls(dir), [info.file]);
  assert.match(info.file, /^work-\d{14}\.db$/);
  assert.strictEqual(info.knowledge, null);
  assert.ok(!fs.existsSync(path.join(ROOT, 'knowledge.db')));
});

test('both files are saved under one stamp, whole, with nothing else left in the folder', async () => {
  await k.setScope('group', GROUP, true); await k.collect('group', GROUP);
  const dir = folder();
  const info = await make(dir).run();
  assert.strictEqual(info.knowledge, info.file.replace('work', 'knowledge'));
  assert.deepStrictEqual(ls(dir), [info.knowledge, info.file]);
  for (const f of ls(dir)) await check(path.join(dir, f));
  assert.deepStrictEqual(ls(dir), [info.knowledge, info.file], 'checking leaves no side files');
  assert.deepStrictEqual(await last(), info);
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    for (const f of ls(dir)) assert.strictEqual(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
  }
});

test('restore: a copy put back has the same facts and switches, and reading again adds nothing', async () => {
  const dir = folder();
  const info = await make(dir).run();
  await k.addFact('group', GROUP, 'נכתב אחרי הגיבוי');
  const file = path.join(ROOT, 'restored.db');
  fs.copyFileSync(path.join(dir, info.knowledge), file);
  const back = createKnowledge({ file, db });
  assert.deepStrictEqual((await back.list('group', GROUP)).map((f) => f.text), ['הוחלט שהיריד יתקיים בגן הצפוני']);
  assert.strictEqual((await back.scope('group', GROUP)).enabled, true);
  assert.deepStrictEqual(await back.collect('group', GROUP), { added: 0, read: 0 });
  const work = await open(path.join(dir, info.file));
  assert.strictEqual((await work.get('SELECT content FROM messages WHERE id = ?', ['m1'])).content, 'הוחלט שהיריד יתקיים בגן הצפוני');
  await work.close();
});

test('a backup in the middle of writing holds whole changes only', async () => {
  const dir = folder();
  const writes = Array.from({ length: 30 }, (_, i) => k.addFact('group', GROUP, `פריט מומצא ${i}`));
  const [info] = await Promise.all([make(dir).run(), ...writes]);
  await check(path.join(dir, info.knowledge));
});

test('the last 7 of each are kept; other files in the folder are not touched', async () => {
  const dir = folder(); const b = make(dir);
  fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'work-mine.db'), 'x'); fs.writeFileSync(path.join(dir, 'knowledge-notes.txt'), 'x');
  const made = [];
  for (let i = 0; i < 9; i++) made.push(await b.run());
  assert.deepStrictEqual(ls(dir), [...made.slice(-7).flatMap((x) => [x.file, x.knowledge]), 'work-mine.db', 'knowledge-notes.txt'].sort());
});

test('memory that cannot be saved: the work backup is still kept, older copies stay, and it is reported as failed', async () => {
  const dir = folder(); const good = await make(dir).run();
  const bad = path.join(ROOT, 'damaged.db'); fs.writeFileSync(bad, 'this is not a database '.repeat(300));
  await assert.rejects(make(dir, { knowledge: createKnowledge({ file: bad, db }) }).run(), /knowledge/);
  const files = ls(dir);
  assert.strictEqual(files.filter((f) => f.startsWith('work-')).length, 2);
  assert.deepStrictEqual(files.filter((f) => f.startsWith('knowledge-')), [good.knowledge]);
  assert.ok(!files.some((f) => f.includes('partial')));
  const info = await last();
  assert.strictEqual(info.ok, false); assert.match(info.error, /knowledge/);
});

test('a damaged copy is never published and pushes no good one out', async () => {
  const dir = folder(); const good = await make(dir).run();
  const broken = { ...db, backupTo: async (f) => fs.writeFileSync(f, 'half a file '.repeat(500)) };
  await assert.rejects(make(dir, { db: broken }).run());
  assert.deepStrictEqual(ls(dir), [good.knowledge, good.file]);
  assert.strictEqual((await last()).ok, false);
});

test('left-overs of a run that was cut off are cleared; two requests at once are one backup', async () => {
  const dir = folder(); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'work-20250101000000.db.partial'), 'cut');
  const b = make(dir);
  const [x, y] = await Promise.all([b.run(), b.run()]);
  assert.deepStrictEqual(x, y);
  assert.deepStrictEqual(ls(dir), [x.knowledge, x.file]);
});

test('the app uses it, and the installer ships it', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(read('index.js'), /require\('\.\/backups'\)\.createBackups\(\{[^}]*\bknowledge\b/);
  assert.ok(read('scripts/build-engine.js').includes("'backups.js'"));
});
