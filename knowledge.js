// What the app remembers about groups and contacts: a file of its own (knowledge.db), only for those the user turned on.
//
//  - Two kinds of scope that never mix: 'group' (purpose, topics, decisions) and 'contact' (what that person wrote about themselves).
//  - A fact is a sentence somebody really wrote, word for word, with the message, the date and the writer - or a text the user typed.
//    Plain rules pick the sentences. No model takes part, so nothing here is a guess.
//  - Reading is incremental: every scope remembers the last database row it has read (high_row).
//  - Contradictions stay side by side and are marked. A correction keeps the original. A removed fact leaves only a fingerprint, so that
//    the same sentence is not collected again.
//  - A summary gets a few facts about its own chat and the people in it. What somebody wrote in another chat is never among them.
const fs = require('fs');
const { createHash } = require('crypto');
const { isPersonJid, isGroupJid, typeOfRow, chatTitle, realName, displayName, UNKNOWN_SENDER } = require('./chattype');
const { plainWords, sameStem, numbersIn } = require('./textfacts');

const MAX_FACTS = 10; const MAX_CHARS = 1300; const BATCH = 500; const MAX_BATCHES = 20;
const TYPES = { purpose: 'מטרה', topic: 'נושא', decision: 'החלטה', name: 'שם', work: 'עבודה', role: 'אחריות', birthday: 'יום הולדת', preference: 'העדפה', note: 'הערה' };
const SINGLE = new Set(['purpose', 'name', 'birthday']); // two different values contradict each other
const END = '(?![\\p{L}])';
const RULES = {
  group: [
    ['purpose', /^(?:מטרת הקבוצה|הקבוצה (?:(?:הזו|הזאת) )?(?:נועדה|מיועדת|נפתחה)|the purpose of (?:this|the) group|this group is for)/iu],
    ['topic', /^(?:ה?נושא|על הפרק|סדר היום|topic|agenda)\s*:\s*\S/iu],
    ['decision', new RegExp(`(?:^|[\\s,])(?:הוחלט|החלטנו|סוכם|סיכמנו|נקבע ש\\p{L}+|(?:we|it was) decided|we agreed)${END}`, 'iu')],
  ],
  contact: [
    ['name', /^(?:(?:היי?|שלום),?\s+)?(?:קוראים לי|השם שלי|שמי|my name is)\s+\p{L}/iu],
    ['birthday', /^(?:יום ההולדת שלי|my birthday is)\s/iu],
    ['work', /^(?:אני עובדת? [בכ]-?(?!(?:זה|זאת|יום|ערב|בוקר|לילה|לילות|שבת|בית|צהריים|משמרת|שעות|חגים|ימי)(?![\p{L}]))\p{L}{2,}|i work (?:at|as|for)\s)/iu],
    ['role', /^(?:אני אחראית? (?:על|ל)|i am responsible for|i'm responsible for)/iu],
    ['preference', /^(?:אני (?:תמיד )?מעדיפה?\s|i prefer\s)/iu],
  ],
};
const DENIED = /(?:^|\s)(?:לא|טרם|אם|האם|אולי|כאילו|נגיד|not|if|maybe)\s+(?:\S+\s+)?(?:הוחלט|החלטנו|סוכם|סיכמנו|נקבע|decided|agreed|קוראים|שמי|אני)/iu;
// Never collected by itself, whoever wrote it: secrets, numbers that identify somebody, health, politics.
const SENSITIVE = /סיסמ|קוד (?:סודי|כניסה)|תעודת זהות|מספר זהות|חשבון בנק|אשראי|דרכון|מחל[הות]|תרופ|אבחנ|אשפוז|ניתוח|היריון|הריון|דיכאון|טיפול|בחירות|הצבע|מפלג|password|passport|credit card|diagnos|medic/iu;
const LONG_NUMBER = /\d(?:[\s-]?\d){6,}/;
const clean = (t) => String(t || '').replace(/[\u200e\u200f\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
const letters = (t) => clean(t).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The sentences of one message that say something lasting: [{ type, text }], word for word. */
function extract(row, kind) {
  const content = String(row?.content || '');
  // Only what a person typed: descriptions of pictures, transcripts and link notes were written by a model.
  if (row?.type !== 'text' || content.length > 1500 || /^\s*[[>]/.test(content)) return [];
  const out = [];
  for (const part of content.split(/\n+|(?<=[.!?])\s+/)) {
    const text = clean(part).replace(/[.!]+$/, '');
    if (text.length < 6 || text.length > 220 || text.endsWith('?') || text.startsWith('🔗')) continue;
    if (/(?:^|\s)["״“]/.test(text) || DENIED.test(text) || SENSITIVE.test(text) || LONG_NUMBER.test(text)) continue; // quoting somebody, not said, or private
    const type = RULES[kind]?.find(([, re]) => re.test(text))?.[0];
    if (type) out.push({ type, text });
  }
  return out;
}

/** The same subject with other numbers, or two values where only one can be true. */
function contradicts(a, b) {
  if (a.type !== b.type || letters(a.text) === letters(b.text)) return false;
  if (SINGLE.has(a.type)) return true;
  const x = numbersIn(a.text); const y = numbersIn(b.text);
  if (a.type !== 'decision' || !x.length || !y.length || x.join() === y.join()) return false;
  const p = new Set(plainWords(a.text)); const q = new Set(plainWords(b.text));
  const common = [...p].filter((w) => q.has(w)).length;
  return common >= 3 && common / Math.min(p.size, q.size) >= 0.7;
}

/** db: the app's database (read only here). file: knowledge.db, created when the first scope is turned on. */
function createKnowledge({ file, db, skipChat = () => false, now = () => Math.floor(Date.now() / 1000) }) {
  let opened = null;
  const OFF = 'הזיכרון כבוי כאן. אפשר להפעיל אותו בכרטיס "מה הבוט כבר יודע"';
  function store() {
    opened ??= require('sqlite').open({ filename: file, driver: require('sqlite3').Database }).then(async (s) => {
      await s.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS scopes (kind TEXT NOT NULL, id TEXT NOT NULL, enabled INTEGER DEFAULT 0, high_row INTEGER DEFAULT 0, updated_at INTEGER, PRIMARY KEY (kind, id));
        CREATE TABLE IF NOT EXISTS facts (
          id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, scope_id TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
          by_id TEXT, by_name TEXT, chat_id TEXT, message_id TEXT, said_at INTEGER,
          provenance TEXT NOT NULL,           -- message (word for word) | user (typed or corrected here)
          status TEXT NOT NULL,               -- stated | confirmed | removed
          original TEXT, fingerprint TEXT NOT NULL, created_at INTEGER, updated_at INTEGER, used_at INTEGER,
          UNIQUE (kind, scope_id, fingerprint));`);
      return s;
    }).catch((err) => { opened = null; throw err; });
    return opened;
  }
  /** For reading: null as long as nothing was ever turned on, so that no file appears by itself. */
  const existing = () => (opened || fs.existsSync(file) ? store() : Promise.resolve(null));
  let queue = Promise.resolve(); // one writer at a time (one connection, and transactions)
  const inTurn = (fn) => { const p = queue.then(fn); queue = p.catch(() => {}); return p; };

  /** The scope an id belongs to, checked: a group id is never a contact and the other way round. */
  async function resolve(kind, id) {
    if (kind === 'group' && isGroupJid(id)) {
      const chat = await db.getChat(id);
      if (chat && typeOfRow(chat) === 'group') return id;
    }
    if (kind === 'contact' && isPersonJid(id)) return db.canonicalId(id);
    throw new Error('סוג השיחה לא ודאי, ולכן אי אפשר לשמור עליה זיכרון');
  }
  /** { kind, id } of a chat row, or null when its type is not certain. */
  async function scopeOf(chat) {
    const type = typeOfRow(chat);
    return type === 'group' ? { kind: 'group', id: chat.chat_id } : type === 'direct' ? { kind: 'contact', id: await db.canonicalId(chat.chat_id) } : null;
  }
  const read = async (kind, id) => (await existing())?.get('SELECT * FROM scopes WHERE kind = ? AND id = ?', [kind, id]);
  async function scope(kind, id) { const key = await resolve(kind, id); return { kind, id: key, enabled: Boolean((await read(kind, key))?.enabled) }; }
  /** A person this app has a chat with, or who wrote in a chat it listens to. An invented number is not. */
  const isKnown = async (key) => Boolean(await db.findPersonChat(key)) || (await db.messagesAfterRow({ limit: 1, sender_ids: await db.idsOf(key) })).length > 0;
  async function setScope(kind, id, enabled) {
    const key = await resolve(kind, id);
    if (enabled && !(await read(kind, key)) && (kind === 'group' ? skipChat({ chat_id: key }) : !(await isKnown(key)))) throw new Error('אי אפשר להפעיל כאן זיכרון');
    if (enabled || await existing()) {
      await inTurn(async () => (await store()).run('INSERT INTO scopes (kind, id, enabled, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at', [kind, key, enabled ? 1 : 0, now()]));
    }
    return { kind, id: key, enabled: Boolean(enabled) };
  }
  /** Asked inside the turn: a request that waited behind "turn off" must not write any more. */
  async function needOn(kind, key) { if (!(await read(kind, key))?.enabled) throw new Error(OFF); }

  const fingerprint = (type, text, by) => createHash('sha256').update(`${type}|${letters(text)}|${by || ''}`).digest('hex');
  const insert = (s, f) => s.run(`INSERT OR IGNORE INTO facts (kind, scope_id, type, text, by_id, by_name, chat_id, message_id, said_at, provenance, status, fingerprint, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [f.kind, f.scope_id, f.type, f.text, f.by_id || null, f.by_name || null, f.chat_id || null, f.message_id || null, f.said_at || null, f.provenance, f.status, fingerprint(f.type, f.text, f.by_id), now(), now()]);

  /** Reads what is new for one scope. The facts and the mark "read up to here" are saved together or not at all. */
  async function collect(kind, id) {
    const key = await resolve(kind, id);
    return inTurn(async () => {
      await needOn(kind, key);
      const s = await store();
      let added = 0; let count = 0;
      let high = (await read(kind, key))?.high_row || 0;
      if (high > await db.lastMessageRow()) high = 0; // the database was replaced by a backup: read again, the fingerprints prevent doubles
      const who = kind === 'contact' ? await db.idsOf(key) : null;
      for (let i = 0; i < MAX_BATCHES; i++) {
        const rows = await db.messagesAfterRow({ after: high, limit: BATCH, ...(who ? { sender_ids: who } : { chat_id: key }) });
        if (!rows.length) break;
        const found = [];
        for (const r of rows) {
          if (typeOfRow(r) === 'unknown' || skipChat(r)) continue;
          for (const f of extract(r, kind)) {
            found.push({ ...f, kind, scope_id: key, by_id: r.from_me ? 'me' : isPersonJid(r.sender_id) ? await db.canonicalId(r.sender_id) : null, by_name: r.from_me ? 'אני' : realName(r.sender_name), chat_id: r.chat_id, message_id: r.id, said_at: r.timestamp, provenance: 'message', status: 'stated' });
          }
        }
        high = rows[rows.length - 1].row;
        await s.exec('BEGIN IMMEDIATE');
        try {
          for (const f of found) added += (await insert(s, f)).changes || 0;
          await s.run('UPDATE scopes SET high_row = ? WHERE kind = ? AND id = ?', [high, kind, key]);
          await s.exec('COMMIT');
        } catch (err) { await s.exec('ROLLBACK').catch(() => {}); throw err; }
        count += rows.length;
        if (rows.length < BATCH) break;
      }
      return { added, read: count };
    });
  }
  /** Nightly: every scope that is on, each by itself. One that fails does not stop the others. */
  async function collectAll({ onError = () => {} } = {}) {
    const s = await existing();
    const list = s ? await s.all('SELECT kind, id FROM scopes WHERE enabled = 1') : [];
    let added = 0;
    for (const { kind, id } of list) await collect(kind, id).then((r) => { added += r.added; }).catch(onError);
    return { scopes: list.length, added };
  }

  async function rowsOf(kind, key) {
    const s = await existing();
    const rows = s ? await s.all("SELECT * FROM facts WHERE kind = ? AND scope_id = ? AND status != 'removed' ORDER BY COALESCE(said_at, created_at) DESC, id DESC", [kind, key]) : [];
    for (const r of rows) r.by = r.by_id === 'me' ? 'אני' : (r.by_id && await db.nameOf(r.by_id)) || displayName(r.by_name);
    return rows.map((r) => ({ ...r, label: TYPES[r.type] || TYPES.note, conflict: rows.some((x) => x.id !== r.id && contradicts(x, r)) }));
  }
  const list = async (kind, id) => rowsOf(kind, await resolve(kind, id));

  async function addFact(kind, id, text) {
    const key = await resolve(kind, id);
    const t = clean(text).slice(0, 300);
    if (!t) throw new Error('אין טקסט');
    return inTurn(async () => {
      await needOn(kind, key);
      const s = await store();
      await insert(s, { kind, scope_id: key, type: 'note', text: t, provenance: 'user', status: 'confirmed' });
      const mark = fingerprint('note', t, null);
      await s.run("UPDATE facts SET text = ?, status = 'confirmed', updated_at = ? WHERE kind = ? AND scope_id = ? AND fingerprint = ? AND status = 'removed'", [t, now(), kind, key, mark]); // the user wants it back
      return s.get('SELECT * FROM facts WHERE kind = ? AND scope_id = ? AND fingerprint = ?', [kind, key, mark]);
    });
  }
  /** { text } = a correction by the user; { confirm: true } = it is right as it is; { remove: true } = the text is erased.
   *  within: { kind, id } = the group or contact it must belong to. A fact of another one is "not found". */
  async function updateFact(id, { text, confirm = false, remove = false, within = null }) {
    const key = within && await resolve(within.kind, within.id);
    return inTurn(async () => {
      const s = await existing();
      const f = s && await s.get("SELECT * FROM facts WHERE id = ? AND status != 'removed'", [Number(id)]);
      if (!f || (within && (f.kind !== within.kind || f.scope_id !== key))) throw new Error('העובדה לא נמצאה');
      const t = clean(text).slice(0, 300);
      if (remove) await s.run("UPDATE facts SET text = '', original = NULL, by_name = NULL, status = 'removed', updated_at = ? WHERE id = ?", [now(), f.id]);
      else if (t && t !== f.text) await s.run("UPDATE facts SET text = ?, original = COALESCE(original, ?), provenance = 'user', status = 'confirmed', updated_at = ? WHERE id = ?", [t, f.provenance === 'message' ? f.text : null, now(), f.id]);
      else if (confirm) await s.run("UPDATE facts SET status = 'confirmed', updated_at = ? WHERE id = ?", [now(), f.id]);
      else throw new Error('אין מה לשנות');
      return s.get('SELECT * FROM facts WHERE id = ?', [f.id]);
    });
  }
  /** Everything about one scope is erased and it is turned off. What was already read is not read again. */
  async function forget(kind, id) {
    const key = await resolve(kind, id);
    if (!(await existing())) return { ok: true };
    await setScope(kind, key, false);
    await inTurn(async () => (await store()).run('DELETE FROM facts WHERE kind = ? AND scope_id = ?', [kind, key]));
    return { ok: true };
  }

  /** The sentence must still be in the message it came from: an edited or missing source is not used. */
  async function sourceHolds(f) {
    if (f.provenance === 'user') return true;
    const m = f.message_id && await db.getMessageById(f.message_id);
    return Boolean(m) && clean(m.content).includes(f.text);
  }
  /** Background for a prompt about `chat`, whose messages are `rows`: a few facts, or ''. */
  async function contextFor(chat, rows = []) {
    const own = await scopeOf(chat);
    if (!own || !(await existing())) return '';
    const scopes = [own];
    const present = new Map(rows.filter((r) => !r.from_me && isPersonJid(r.sender_id)).map((r) => [r.sender_id, r.sender_name])); // id -> the name in this conversation
    const names = new Map();
    for (const [id, name] of [...present].slice(-40)) { const key = await db.canonicalId(id); names.set(key, name); if (!scopes.some((x) => x.id === key)) scopes.push({ kind: 'contact', id: key }); }
    const said = [...new Set(rows.flatMap((r) => plainWords(r.content)))].filter((w) => w.length >= 3);
    const relevant = (f) => ['purpose', 'name'].includes(f.type) || plainWords(f.text).some((w) => w.length >= 3 && said.some((x) => sameStem(w, x)));
    const picked = [];
    for (const { kind, id } of scopes) {
      if (!(await read(kind, id))?.enabled) continue;
      const all = await rowsOf(kind, id);
      for (const f of all) {
        if (kind === 'contact' && f.chat_id && f.chat_id !== chat.chat_id) continue; // written in another chat: stays there, also after a correction
        if (f.status === 'stated' && all.some((x) => x.status === 'confirmed' && contradicts(x, f))) continue; // the user settled it
        if (relevant(f)) picked.push({ ...f, about: kind === 'contact' ? await db.nameOf(id) || displayName(names.get(id)) : null });
      }
    }
    picked.sort((a, b) => (b.type === 'purpose') - (a.type === 'purpose') || (b.status === 'confirmed') - (a.status === 'confirmed') || (b.said_at || b.created_at) - (a.said_at || a.created_at));
    const lines = []; const used = []; let size = 0;
    for (const f of picked) {
      if (lines.length >= MAX_FACTS) break;
      const day = new Date((f.said_at || f.created_at) * 1000).toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
      const line = `- ${f.about ? `${f.about}, ` : ''}${f.label}: ${f.provenance === 'user' ? `${f.text} (לפי המשתמש)` : `"${f.text}" (כתב/ה ${f.by}, ${day})`}${f.conflict && f.status !== 'confirmed' ? ' [סותר פריט אחר, לא הוכרע]' : ''}`;
      if (size + line.length > MAX_CHARS || !(await sourceHolds(f))) continue;
      lines.push(line); used.push(f.id); size += line.length + 1;
    }
    if (!lines.length) return '';
    await inTurn(async () => (await store()).run(`UPDATE facts SET used_at = ? WHERE id IN (${used.map(() => '?').join(',')})`, [now(), ...used]));
    return `רקע מהזיכרון המקומי. לא נאמר עכשיו, ואינו משימה או התחייבות חדשה; אם ההודעות אומרות אחרת, ההודעות קובעות:\n${lines.join('\n')}`;
  }

  /** For the screen: groups and contacts apart. Every chat the app listens to can be turned on; an unclear one is not offered. */
  async function overview() {
    const s = await existing();
    const on = new Set((s ? await s.all('SELECT kind, id FROM scopes WHERE enabled = 1') : []).map((x) => `${x.kind}|${x.id}`));
    const out = { groups: [], contacts: [] }; const seen = new Set();
    const add = async (kind, id, name, rowid = null, chat_id = null) => {
      if (seen.has(`${kind}|${id}`)) return;
      seen.add(`${kind}|${id}`);
      const facts = (await rowsOf(kind, id)).map((f) => ({ id: f.id, type: f.type, label: f.label, text: f.text, original: f.original, by: f.provenance === 'user' ? null : f.by, said_at: f.said_at, status: f.status, provenance: f.provenance, conflict: f.conflict, used_at: f.used_at }));
      const enabled = on.has(`${kind}|${id}`);
      const people = kind === 'group' && enabled ? (await db.getSenderStats(chat_id, 0, 12)).map((p) => p.sender_name).filter((p) => realName(p) && p !== UNKNOWN_SENDER) : [];
      out[kind === 'group' ? 'groups' : 'contacts'].push({ kind, id, rowid, name, enabled, facts, participants: people });
    };
    for (const c of await db.listListeningChats()) {
      const x = skipChat(c) ? null : await scopeOf(c);
      if (x) await add(x.kind, x.id, chatTitle(c), c.rowid, c.chat_id);
    }
    for (const x of on) { const [kind, id] = x.split('|'); if (kind === 'contact') await add(kind, id, await db.nameOf(id) || 'איש קשר ללא שם'); }
    return out;
  }

  /** A consistent copy for the backup (backups.js), between two writes. false = the memory was never turned on: nothing to copy. */
  async function backupTo(target) {
    if (!(await existing())) return false;
    await inTurn(async () => (await store()).run('VACUUM INTO ?', [target]));
    return true;
  }

  return { scope, scopeOf, setScope, collect, collectAll, list, addFact, updateFact, forget, contextFor, overview, backupTo };
}

module.exports = { createKnowledge, extract, contradicts };
