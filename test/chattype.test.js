// Group, person or unknown: decided by the id and what WhatsApp says about it, never by a name. Invented data in a temporary folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chattype-test-'));
const test = require('node:test');
const assert = require('node:assert');
const { chatType, isPersonJid, looksLikeId, displayName, chatTitle, UNKNOWN_SENDER } = require('../chattype');

const GROUP = '120363000000000001@g.us'; const DANA = '972500000001@s.whatsapp.net'; const LID = '99900011122233@lid';
const NOW = Math.floor(Date.now() / 1000);

test('type: the id decides, a contradiction or an unknown form is "unknown"', () => {
  for (const [id, meta, want] of [
    [GROUP, undefined, 'group'], [GROUP, true, 'group'], [GROUP, false, 'unknown'], [DANA, false, 'direct'], [DANA, null, 'direct'], [DANA, true, 'unknown'],
    [LID, undefined, 'direct'], ['972500000001:7@s.whatsapp.net', undefined, 'direct'], ['12345', true, 'unknown'], ['', undefined, 'unknown'], [null, undefined, 'unknown'],
    ['status@broadcast', undefined, 'unknown'], ['1@newsletter', false, 'unknown'],
  ]) assert.strictEqual(chatType(id, meta), want, `${id} / ${meta}`);
  assert.ok(!isPersonJid(GROUP) && isPersonJid(LID));
});

test('names: an id is never shown as a name', () => {
  for (const id of [GROUP, DANA, LID, '99900011122233', '972500000001:7@s.whatsapp.net']) assert.ok(looksLikeId(id), id);
  for (const name of ['דנה', 'Dana 2', '+972 50-000-0001', 'כיתה 2026']) assert.ok(!looksLikeId(name), name);
  assert.strictEqual(displayName(LID), UNKNOWN_SENDER);
  assert.strictEqual(displayName(null), UNKNOWN_SENDER);
  assert.strictEqual(chatTitle({ chat_id: GROUP, name: null }), 'קבוצה ללא שם');
  assert.ok(!chatTitle({ chat_id: LID, name: LID }).includes('999'));
});

test('a group message without a participant has no sender: the group itself never becomes a person', async () => {
  const { normalizeMessage } = await import('../wa/normalize.js');
  const raw = (key, more = {}) => ({ key: { id: 'X1', fromMe: false, ...key }, message: { conversation: 'שלום' }, messageTimestamp: NOW, pushName: 'דנה', ...more });
  assert.strictEqual(normalizeMessage(raw({ remoteJid: GROUP })).sender_id, null);
  assert.strictEqual(normalizeMessage(raw({ remoteJid: GROUP }, { participant: DANA })).sender_id, DANA, 'history keeps the participant outside the key');
  assert.strictEqual(normalizeMessage(raw({ remoteJid: DANA })).sender_id, DANA);
  const { toEngineMessage } = await import('../wa/compat.js');
  const m = toEngineMessage(normalizeMessage(raw({ remoteJid: GROUP })), { names: new Map([[GROUP, { name: 'דנה', saved: false }]]) });
  assert.strictEqual(m.chat.name, null, 'a name remembered under a group id by an older version is a person\'s name');
});

test('database: the stored type follows the id, conflicts fail closed, and old wrong rows are repaired', async () => {
  const sqlite = await require('sqlite').open({ filename: path.join(process.env.BOT_DATA_DIR, 'whatsapp_history.db'), driver: require('sqlite3').Database });
  // As an older version left it: a group known only from its messages was marked as a private chat with an unsaved number.
  await sqlite.exec(`CREATE TABLE chats (rowid INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT UNIQUE NOT NULL, name TEXT, is_group INTEGER DEFAULT 0, muted INTEGER DEFAULT 0, last_message_at INTEGER, is_unknown INTEGER DEFAULT 0);
    INSERT INTO chats (chat_id, is_group, is_unknown, name) VALUES ('old@g.us', 0, 1, 'גינה בדיונית');`);
  await sqlite.close();
  const db = require('../db');
  const old = await db.getChat('old@g.us');
  assert.deepStrictEqual([old.is_group, old.is_unknown, old.chat_type, old.name], [1, 0, 'group', 'גינה בדיונית']);

  await db.upsertChat({ chat_id: GROUP, name: 'ועד בדיוני', is_group: null });
  assert.strictEqual((await db.getChat(GROUP)).chat_type, 'group');
  await db.upsertChat({ chat_id: GROUP, name: null, is_group: false });
  const bad = await db.getChat(GROUP);
  assert.deepStrictEqual([bad.chat_type, bad.is_group], ['unknown', 0], 'treated like a private chat until WhatsApp agrees');
  await db.upsertChat({ chat_id: GROUP, name: null, is_group: null });
  assert.strictEqual((await db.getChat(GROUP)).chat_type, 'unknown', 'no information does not settle it');
  await db.upsertChat({ chat_id: GROUP, name: null, is_group: true });
  assert.strictEqual((await db.getChat(GROUP)).chat_type, 'group');
});

test('database: a group is never a sender, a contact or a person; missing names are resolved or neutral', async () => {
  const db = require('../db');
  const save = (id, sender_id, sender_name) => db.saveMessage({ id, chat_id: GROUP, sender_id, sender_name, content: 'טקסט', type: 'text', timestamp: NOW });
  await save('a', GROUP, 'דנה'); await save('b', LID, null); await save('c', DANA, DANA); await save('d', '888000111222333@lid', '888000111222333@lid');
  await db.upsertContacts([{ id: GROUP, name: 'דנה', saved: false }, { id: LID, name: 'רון', saved: false }, { id: DANA, name: 'דנה כהן-בדיונית', saved: true }]);
  assert.ok(!(await db.listContacts()).some((c) => c.id === GROUP));
  const rows = await db.getRecentMessages(GROUP);
  assert.deepStrictEqual(rows.map((r) => r.sender_name).sort(), ['דנה', 'דנה כהן-בדיונית', 'רון', UNKNOWN_SENDER].sort());
  assert.ok(!(await db.topSenders([GROUP], 0)).some((s) => !isPersonJid(s.sender_id)));
  assert.ok(!(await db.getSenderStats(GROUP)).some((s) => s.sender_id === GROUP));
  assert.strictEqual(await db.upsertPerson({ id: GROUP, name: 'קבוצה' }), null);
  assert.strictEqual(await db.getPerson(GROUP), undefined);
});
