// The memory screen and the engine around it: the real source of ui.html, index.js and mcp-server.js on small stand-ins. Invented data only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { chatTitle, displayName } = require('../chattype');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const between = (src, from, to) => {
  const a = src.indexOf(from); const b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `not found: ${from}`);
  return src.slice(a, b);
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const GROUP = '120363000000000001@g.us'; const LID = '900000000000001@lid';
const fact = (o) => ({ id: 1, type: 'decision', label: 'החלטה', text: 'נפגשים ביום שני', original: null, by: 'נועה', said_at: 1767000000, status: 'stated', provenance: 'message', conflict: false, used_at: null, ...o });

function screen(state) {
  const els = {}; const $ = (s) => (els[s] ||= { innerHTML: '', textContent: '' });
  const box = { $, esc, wbIcon: (n) => `<i>${n}</i>`, ago: () => 'אתמול', fmtTime: () => '1.1, 10:00', chats: [], isListening: () => true, chatLabel: (c) => c.name, chatIcon: () => '', api: async () => state, toast() {}, document: { querySelectorAll: () => [] } };
  vm.createContext(box);
  vm.runInContext(`${between(read('ui.html'), '/* ===================== memory:', 'function openDotDialog')}\nthis.go = loadMemory;`, box);
  return box.go().then(() => els['#knowledge'].innerHTML);
}
const base = { questions: [], facts: [], person_facts: [], knowledge: { groups: [], contacts: [] }, legacy: [] };

test('groups and contacts are separate sections, with no technical id in the text', async () => {
  const html = await screen({ ...base, knowledge: {
    groups: [{ kind: 'group', id: GROUP, rowid: 1, name: 'ועד הבית', enabled: true, facts: [fact()], participants: ['נועה'] }],
    contacts: [{ kind: 'contact', id: LID, rowid: 2, name: 'איש קשר ללא שם', enabled: false, facts: [], participants: [] }],
  } });
  const g = html.indexOf('data-k-section="group"'); const c = html.indexOf('data-k-section="contact"');
  assert.ok(g > 0 && c > g);
  assert.ok(html.slice(g, c).includes('ועד הבית') && !html.slice(c).includes('ועד הבית'));
  assert.ok(html.slice(c).includes('איש קשר ללא שם'));
  const visible = html.replace(/<[^>]*>/g, ' ');
  assert.ok(!visible.includes('@') && !visible.includes('900000000000001'));
});

test('a fact card shows its type, words, writer, date, contradiction and what it said before a correction', async () => {
  const html = await screen({ ...base, knowledge: { contacts: [], groups: [{ kind: 'group', id: GROUP, rowid: 1, name: 'ועד', enabled: true, participants: [], facts: [
    fact({ conflict: true }), fact({ id: 2, text: 'נפגשים ביום שלישי', original: 'נפגשים ביום רביעי', status: 'confirmed', provenance: 'user', by: null }),
  ] }] } });
  for (const s of ['החלטה', 'נפגשים ביום שני', 'נועה', 'סותר', 'נפגשים ביום רביעי', 'data-k-confirm="1"', 'data-k-edit="1"', 'data-k-remove="1"', 'data-k-forget']) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('data-k-confirm="2"'), 'a confirmed fact needs no confirmation');
  for (const s of ['data-k-confirm="1"', 'data-k-remove="1"', 'data-k-remove="2"']) assert.ok(html.includes(`${s} data-k-kind="group" data-k-id="${GROUP}"`), `${s} says which group it belongs to (web.js refuses it otherwise)`);
  const sent = [...read('ui.html').matchAll(/knowledgeCall\(`facts\/[^`]+`, \{ ([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(sent.length === 3 && sent.every((s) => /^kind: \w+(?:\.dataset)?\.kKind, id: \w+(?:\.dataset)?\.kId,/.test(s)), sent.join(' | '));
});

test('text written by others is escaped', async () => {
  const html = await screen({ ...base, knowledge: { contacts: [], groups: [{ kind: 'group', id: GROUP, rowid: 1, name: '<img src=x>', enabled: true, participants: ['<b>x'], facts: [fact({ text: '<script>1</script>' })] }] } });
  assert.ok(!html.includes('<script>') && !html.includes('<img src=x>') && !html.includes('<b>x'));
});

test('old generated profiles are closed, marked unverified and never shown as facts', async () => {
  const html = await screen({ ...base, legacy: [{ kind: 'contact', id: LID, name: 'דנה', text: 'טקסט שנוצר בעבר', at: 1, status: 'unverified' }] });
  const at = html.indexOf('data-k-legacy');
  assert.ok(at > 0 && html.indexOf('טקסט שנוצר בעבר') > at);
  assert.match(html.slice(at), /לא אומת/);
  assert.ok(!/<details[^>]*\sopen[^>]*data-k-legacy/.test(html));
});

test('every script of the page parses', () => {
  const scripts = [...read('ui.html').matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length > 0);
  for (const s of scripts) new vm.Script(`(async function () {${s}\n})`);
});

test('the page and the engine no longer use the old profiles', () => {
  const ui = read('ui.html'); const index = read('index.js');
  assert.ok(!/group_profile|personLearn|personFact|memState\.people/.test(ui));
  assert.ok(!/learnGroup|learnPeople|upsertPersonProfile/.test(index));
  assert.match(index, /knowledge\.collectAll\(/);
  assert.ok(!/m\.people|p\.profile/.test(read('mcp-server.js')));
});

test('the participants list has names, counts and facts of this chat only, without a model', async () => {
  const src = between(read('index.js'), 'async function profileChatMembers', '\n}\n') + '\n}';
  const box = {
    chatTitle, displayName, events: { TZ: 'Asia/Jerusalem' },
    db: { getSenderStats: async () => [{ sender_id: LID, sender_name: LID, count: 4, first_seen: 1767000000, last_seen: 1767000000 }] },
    knowledge: { scope: async (kind, id) => ({ kind, id, enabled: true }), list: async () => [fact({ text: 'כאן', chat_id: GROUP }), fact({ text: 'שם', chat_id: 'other@g.us' }), fact({ text: 'תוקן שם', chat_id: 'other@g.us', provenance: 'user' })] },
  };
  vm.createContext(box);
  vm.runInContext(`${src}\nthis.f = profileChatMembers;`, box);
  const r = await box.f({ chat_id: GROUP, name: null, is_group: 1 });
  assert.equal(r.members.length, 1);
  assert.ok(!r.members[0].sender_name.includes('@') && !r.chat_name.includes('@'));
  assert.deepEqual([...r.members[0].facts], ['כאן']);
});
