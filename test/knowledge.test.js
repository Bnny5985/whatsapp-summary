// The separate memory of groups and contacts: opt-in, sourced, bounded. Invented people and messages in a temporary folder; no model.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-test-'));
process.env.WEB_PORT = String(38500 + Math.floor(Math.random() * 400));
process.env.WEB_HOST = '127.0.0.1';
delete process.env.P2P_ENABLED;
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const db = require('../db');
const { createKnowledge, extract } = require('../knowledge');
const { createMemory } = require('../memory');

const FILE = path.join(process.env.BOT_DATA_DIR, 'knowledge.db');
const FAIR = '100@g.us'; const CLUB = '200@g.us';
const DANA = '972500000001@s.whatsapp.net'; const DANA2 = '972500000002@s.whatsapp.net'; const DANA_LID = '77700011122233@lid';
const NOW = Math.floor(Date.now() / 1000);
let n = 0; const ids = {};
const say = async (chat_id, sender_id, sender_name, content, more = {}) => { const id = `m${++n}`; await db.saveMessage({ id, chat_id, sender_id, sender_name, content, type: 'text', timestamp: NOW - 9000 + n, ...more }); return id; };
const k = createKnowledge({ file: FILE, db });
const events = { TZ: 'Asia/Jerusalem', israelParts: () => ({ date: '2026-12-28', hour: 1 }), parseJsonLoose: JSON.parse };
const make = (more = {}) => createMemory({ db, events, sanitize: (x) => x, stop: [], log() {}, logError() {}, knowledge: k, llmRun: async () => { throw new Error('no model may be asked'); }, ...more });
const facts = async (kind, id) => (await k.list(kind, id)).map((f) => f.text);

test.before(async () => {
  for (const [chat_id, name] of [[FAIR, 'יריד בדיוני'], [CLUB, 'מועדון בדיוני'], [DANA, 'דנה'], [DANA2, 'דנה']]) {
    await db.upsertChat({ chat_id, name, is_group: chat_id.endsWith('@g.us') });
    ids[chat_id] = (await db.getChat(chat_id)).rowid;
    await db.setChatListenMode(ids[chat_id], 'text');
  }
  ids.decision = await say(FAIR, DANA, 'דנה', 'הוחלט שהיריד יתקיים בגן הצפוני עם 40 דוכנים');
  await say(FAIR, DANA2, 'דנה', 'קוראים לי דנה לוי. אני עובדת כגננת');
  await say(FAIR, DANA, 'דנה', 'מטרת הקבוצה: תיאום היריד השנתי');
  await say(FAIR, DANA2, 'דנה', 'עוד לא הוחלט מי מביא כיסאות');
  await say(FAIR, DANA, 'דנה', 'הוחלט על שולחנות?');
  await say(CLUB, DANA, 'דנה', 'החלטנו שהמועדון נסגר בחורף ונפתח באביב');
  await say(DANA, DANA, 'דנה', 'אני מעדיפה פגישות בבוקר, זה בינינו');
});

test('extraction: only what is written in so many words; no guesses, questions, sensitive details or text a model wrote', () => {
  const types = (content, kind, more = {}) => extract({ content, type: 'text', ...more }, kind).map((f) => f.type);
  assert.deepStrictEqual(types('הוחלט להיפגש ביום ראשון', 'group'), ['decision']);
  assert.deepStrictEqual(types('נושא: תקציב היריד', 'group'), ['topic']);
  assert.deepStrictEqual(types('קוראים לי דנה', 'contact'), ['name']);
  for (const t of ['לא החלטנו כלום', 'אם יוחלט אחרת נעדכן', 'דנה אמרה "הוחלט לסגור"', 'מישהו חייב להחליט', 'הוחלט שהסיסמה היא תפוז', 'הוחלט להתקשר ל-0500000001']) assert.deepStrictEqual(types(t, 'group'), [], t);
  for (const t of ['אני עובד בערב', 'היא אחותי', 'אוהבת אותך', 'אני מעדיפה את התרופה השנייה', 'לא קוראים לי דנה']) assert.deepStrictEqual(types(t, 'contact'), [], t);
  assert.deepStrictEqual(types('[תיאור התמונה: הוחלט לסגור]', 'group', { type: 'image' }), []);
});

test('opt-in: nothing is stored, and there is not even a file, before the user turns a chat on', async () => {
  assert.deepStrictEqual(await k.collectAll(), { scopes: 0, added: 0 });
  assert.strictEqual(await k.contextFor(await db.getChat(FAIR), await db.getRecentMessages(FAIR)), '');
  assert.ok(!fs.existsSync(FILE));
  await assert.rejects(k.addFact('group', FAIR, 'עובדה'), /כבוי/);
});

test('scopes are typed: a group is not a contact, an unclear chat is neither', async () => {
  await assert.rejects(k.setScope('contact', FAIR, true)); await assert.rejects(k.setScope('group', DANA, true));
  await assert.rejects(k.setScope('contact', '12345', true)); await assert.rejects(k.setScope('person', DANA, true));
  await db.upsertChat({ chat_id: '300@g.us', name: 'סותר', is_group: false });
  await assert.rejects(k.setScope('group', '300@g.us', true), 'WhatsApp contradicts itself about this one');
});

test('a group learns purpose and decisions with their source; reading again adds nothing', async () => {
  await k.setScope('group', FAIR, true);
  assert.strictEqual((await k.collect('group', FAIR)).added, 2);
  assert.deepStrictEqual(await k.collect('group', FAIR), { added: 0, read: 0 });
  const f = (await k.list('group', FAIR)).find((x) => x.type === 'decision');
  assert.deepStrictEqual([f.message_id, f.chat_id, f.provenance, f.status, f.by, f.said_at > 0], [ids.decision, FAIR, 'message', 'stated', 'דנה', true]);
  await say(FAIR, DANA, 'דנה', 'הוחלט שהיריד יתקיים בגן הצפוני עם 40 דוכנים'); // said again
  await say(FAIR, DANA2, 'דנה', 'הוחלט שהיריד יתקיים בגן הצפוני עם 60 דוכנים');
  assert.deepStrictEqual(await k.collect('group', FAIR), { added: 1, read: 2 }, 'only what is new is read');
  const both = (await k.list('group', FAIR)).filter((x) => x.type === 'decision');
  assert.deepStrictEqual(both.map((x) => x.conflict), [true, true], 'both sides are kept');
});

test('two people with one name stay two; a phone and an anonymous id are joined only after WhatsApp says so', async () => {
  await k.setScope('contact', DANA2, true); await k.collect('contact', DANA2);
  await k.setScope('contact', DANA, true); await k.collect('contact', DANA);
  assert.deepStrictEqual((await facts('contact', DANA2)).sort(), ['אני עובדת כגננת', 'קוראים לי דנה לוי']);
  assert.deepStrictEqual(await facts('contact', DANA), ['אני מעדיפה פגישות בבוקר, זה בינינו']);
  await say(FAIR, DANA_LID, 'דנה', 'אני אחראית על השילוט');
  await k.collect('contact', DANA);
  assert.strictEqual((await facts('contact', DANA)).length, 1, 'the same name is no proof');
  await db.linkIdentity(DANA_LID, DANA);
  await say(FAIR, DANA_LID, 'דנה', 'אני אחראית על הכרטיסים');
  await k.collect('contact', DANA);
  assert.ok((await facts('contact', DANA)).includes('אני אחראית על הכרטיסים'));
  assert.strictEqual((await k.scope('contact', DANA_LID)).id, DANA);
});

test('retrieval: this chat, the people in it, what is relevant - nothing from other chats, and bounded', async () => {
  await k.setScope('group', CLUB, true); await k.collect('group', CLUB);
  const rows = await db.getRecentMessages(FAIR);
  const ctx = await k.contextFor(await db.getChat(FAIR), rows);
  assert.match(ctx, /40 דוכנים/); assert.match(ctx, /60 דוכנים/); assert.match(ctx, /סותר/); assert.match(ctx, /דנה/);
  assert.ok(!ctx.includes('המועדון') && !ctx.includes('בינינו') && !/@|97250/.test(ctx), ctx);
  const other = [{ sender_name: 'רון', sender_id: '972500000009@s.whatsapp.net', content: 'מישהו ראה את המטרייה שלי', timestamp: NOW }];
  const small = await k.contextFor(await db.getChat(FAIR), other);
  assert.ok(!small.includes('דוכנים') && !small.includes('גננת'), 'not the subject now, and that person is not here');
  for (let i = 0; i < 60; i++) await say(FAIR, DANA, 'דנה', `הוחלט שדוכן ${i} יוצב ליד השער ${'המזרחי '.repeat(15)}`);
  await k.collect('group', FAIR);
  assert.ok((await k.contextFor(await db.getChat(FAIR), rows)).length <= 1500);
  assert.strictEqual(await k.contextFor(await db.getChat('300@g.us'), rows), '', 'an unclear chat gets nothing');
});

test('corrections and removal: the original stays visible, a removed fact does not come back, a changed source is not used', async () => {
  const [first, second] = (await k.list('group', FAIR)).filter((x) => /40 דוכנים|60 דוכנים/.test(x.text)).sort((a, b) => a.id - b.id);
  await k.updateFact(first.id, { text: 'היריד בגן הצפוני, 45 דוכנים' });
  const after = await k.list('group', FAIR);
  const mine = after.find((x) => x.id === first.id);
  assert.deepStrictEqual([mine.provenance, mine.status, mine.original, mine.message_id], ['user', 'confirmed', first.text, ids.decision]);
  await k.updateFact(second.id, { remove: true });
  await db.getDb().then((raw) => raw.run('UPDATE messages SET content = ? WHERE content LIKE ?', ['נמחק', '%מטרת הקבוצה%']));
  await k.setScope('group', FAIR, false); await k.setScope('group', FAIR, true);
  await say(FAIR, DANA2, 'דנה', second.text);
  await k.collect('group', FAIR);
  assert.ok(!(await facts('group', FAIR)).includes(second.text));
  const ctx = await k.contextFor(await db.getChat(FAIR), await db.getRecentMessages(FAIR, 200));
  assert.match(ctx, /45 דוכנים/); assert.ok(!ctx.includes('תיאום היריד השנתי'));
  const raw = await require('sqlite').open({ filename: FILE, driver: require('sqlite3').Database });
  assert.ok(!JSON.stringify(await raw.all('SELECT * FROM facts')).includes('60 דוכנים'), 'removed means the text is gone');
  await raw.close();
});

test('opt-out: off means not read and not used; forgetting removes the facts', async () => {
  const chat = await db.getChat(CLUB); const rows = await db.getRecentMessages(CLUB);
  assert.match(await k.contextFor(chat, rows), /נסגר בחורף/);
  await k.setScope('group', CLUB, false);
  assert.strictEqual(await k.contextFor(chat, rows), '');
  await assert.rejects(k.collect('group', CLUB), /כבוי/);
  await k.forget('group', CLUB);
  await k.setScope('group', CLUB, true); await k.collect('group', CLUB);
  assert.deepStrictEqual(await facts('group', CLUB), []);
});

test('memory: profiles written by a model never reach a prompt, and no model is asked to describe people', async () => {
  await db.setGroupProfile(FAIR, 'קבוצה של אמא אוהבת'); await db.upsertPerson({ id: DANA, name: 'דנה', ids: [DANA] }); await db.setPersonProfile(DANA, 'אחות של המשתמש');
  await db.upsertPersonProfile({ chat_id: FAIR, sender_id: DANA, sender_name: 'דנה', profile_text: 'מנהלת שתלטנית', message_count: 9, first_seen: 1, last_seen: 2 });
  const m = make();
  await m.rememberAboutPerson(DANA, ['אוהבת פרחים סגולים'], { names: ['דנה'] });
  const rows = await db.getRecentMessages(FAIR);
  const all = [await m.contextFor(await db.getChat(FAIR), { rows }), await m.contextFor(await db.getChat(FAIR), { explicitOnly: true, rows }), await m.generalContext({ question: 'מה עם דנה?' })].join('\n');
  for (const bad of ['אמא', 'אחות', 'שתלטנית', 'סגולים']) assert.ok(!all.includes(bad), bad);
  assert.strictEqual((await db.getChat(FAIR)).group_profile, 'קבוצה של אמא אוהבת', 'nothing was deleted');
  const old = await m.legacyProfiles();
  assert.ok(old.length >= 2 && old.every((x) => x.status === 'unverified'));
  assert.strictEqual(m.learnPerson, undefined); assert.strictEqual(m.learnPeople, undefined);
});

test('memory: facts stay on this computer - left out when a cloud model could read the request', async () => {
  const chat = await db.getChat(FAIR); const rows = await db.getRecentMessages(FAIR, 200);
  const get = (cloudPossible, o) => make({ cloudPossible: () => cloudPossible }).contextFor(chat, { explicitOnly: true, rows, ...o });
  assert.match(await get(false), /45 דוכנים/);
  assert.ok(!(await get(true)).includes('45 דוכנים'));
});

test('a name two people have does not pick one of them', async () => {
  await db.upsertPerson({ id: DANA2, name: 'דנה', ids: [DANA2] });
  const m = make();
  await m.addFact({ text: 'גרה ליד הים', person_id: '972500000001' });
  assert.ok(!(await m.generalContext({ question: 'איפה דנה גרה?' })).includes('ליד הים'));
});

// ---------- API ----------
let server;
test('API: separate groups and contacts, typed switches, old profiles only as unverified, no ids as names', async (t) => {
  const m = make();
  server = require('../web').startWebServer({ db, memory: m, events, router: { configure() {} }, log() {}, logError() {} });
  t.after(() => server.close());
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: process.env.WEB_PORT, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  await db.upsertPerson({ id: '100', name: '100@g.us', ids: ['100@g.us'], message_count: 50 }); // a group an older version registered as a person
  const { body } = await call('GET', '/api/memory');
  assert.ok(body.knowledge.groups.some((g) => g.rowid === ids[FAIR] && g.enabled && g.facts.length));
  assert.ok(body.knowledge.groups.every((g) => g.kind === 'group') && body.knowledge.contacts.every((c) => c.kind === 'contact'));
  assert.ok(!body.knowledge.contacts.some((c) => c.id.endsWith('@g.us')));
  assert.ok(!('people' in body) && !('groups' in body) && body.legacy.every((x) => x.status === 'unverified' && !/@/.test(x.name)));
  assert.strictEqual((await call('POST', '/api/knowledge/scope', { kind: 'contact', rowid: ids[FAIR], enabled: true })).status, 400);
  assert.strictEqual((await call('POST', '/api/knowledge/scope', { kind: 'contact', rowid: ids[DANA], enabled: false })).body.enabled, false);
  assert.strictEqual((await call('POST', `/api/chats/${ids[DANA]}/learn`, {})).status, 400, 'off: nothing is learned');
  assert.strictEqual((await call('POST', `/api/chats/${ids[FAIR]}/learn`, {})).body.kind, 'group');
  const added = (await call('POST', '/api/knowledge/facts', { kind: 'group', id: FAIR, text: 'הקבוצה נפתחת כל שנה מחדש' })).body;
  assert.strictEqual((await call('POST', `/api/knowledge/facts/${added.id}`, { kind: 'group', id: FAIR, text: 'נפתחת כל אביב' })).body.text, 'נפתחת כל אביב');
  await call('POST', `/api/knowledge/facts/${added.id}`, { kind: 'group', id: FAIR, remove: true });
  assert.ok(!(await facts('group', FAIR)).includes('נפתחת כל אביב'));
  assert.strictEqual((await call('POST', '/api/knowledge/forget', { kind: 'group', id: FAIR })).status, 200);
  assert.deepStrictEqual(await facts('group', FAIR), []);
});
