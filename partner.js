// The partner card: what a model may add to it, and when it may say "waiting for your reply".
//
// The card is a saved STATE. The model never sends the whole state back: it only reports what is NEW in the messages it just
// read and what was closed, and every report names the message it came from ("m12"). So:
//  - a bad answer cannot erase something that is open;
//  - text without a message behind it, and pieces of our own instructions ("or null"), never reach the card;
//  - "waiting" follows from a real message of the other side that asks something and has no answer after it.
// Everything here is pure (no database, no model, no clock) so it can be tested.
const { isPromptEcho, stripThinking } = require('./llmtext');

const VERSION = 5;
const KEYS = ['wants', 'tasks', 'lists', 'learned', 'closed', 'questions'];

const invisible = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const norm = (t) => String(t || '').replace(/[^\p{L}\p{N}]/gu, '');

/** A usable text, or null: null, "null", empty, a piece of the instructions and anything that is not text are all "nothing". */
function cleanField(value, max = 300) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const t = String(value).replace(invisible, '').trim();
  if (!norm(t) || /^(null|none|undefined|nil|n\/a|true|false|אין|ריק)[.!]?$/i.test(t) || isPromptEcho(t)) return null;
  return t.slice(0, max);
}

const STOP = new Set(['את', 'של', 'על', 'עם', 'זה', 'אני', 'לא', 'כן', 'גם', 'רק', 'אם', 'מה', 'יש', 'לי', 'לך', 'היא', 'הוא', 'צריך', 'צריכה', 'מבקשת', 'מבקש', 'רוצה', 'the', 'to', 'and', 'you', 'for']);
const words = (t) => String(t || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !STOP.has(w))
  .map((w) => (w.length > 3 ? w.replace(/^[והשבלמכ](?=[\u0590-\u05ff]{3,})/, '') : w));
/** Part (0-1) of the words of `text` that also appear in `source`. */
function overlap(text, source) {
  const a = [...new Set(words(text))];
  const b = words(source);
  return a.length ? a.filter((w) => b.some((x) => x === w || (w.length >= 4 && x.length >= 4 && (x.includes(w) || w.includes(x))))).length / a.length : 0;
}

// ---------- does a message ask for something? ----------

const QUESTION_START = /^(?:היי?|הי|אהוב(?:י|תי)?|מאמי|בייבי|תגיד(?:י)?|אז|ו)?[\s,]*(?:האם|מתי|איפה|איך|כמה|למה|מי|מה|אפשר|יש לך|אתה יכול|את יכולה|תוכל|תוכלי|when|where|what|who|how|why|can you|could you|will you|are you|do you)(?=$|[\s,?])/i;
const REQUEST = /(?:^|[\s,.!])(?:בבקשה|תביאי?|תקני|תקנה|תקח|תקחי|תזכיר|תזכירי|תתקשר|תתקשרי|תשלחי?|תבדוק|תבדקי|תעשי?|תגידי? לי|תענה|תעני|תחזור אליי?|תחזרי אליי?|אל תשכחי?|צריך ש(?:ת|א)\S*|אני צריכה? ש\S*|please|let me know|call me|send me|remind me|don't forget)(?=$|[\s,.!?])/i;
// "מה נשמע", "איך היה": worth no "waiting" badge by itself. A real question in the same message still counts.
const SMALL_TALK = /^(?:היי?|הי|בוקר טוב|ערב טוב|לילה טוב|מה נשמע|מה קורה|מה שלומך|מה איתך|אוקיי?|סבבה|מעולה|תודה|אוהבת? אותך|חח+|ok|okay|thanks|lol|hi|hey|what'?s up)[\s?!.,]*$/i;
function asksSomething(text) {
  const t = String(text || '').replace(invisible, '').replace(/https?:\/\/\S+/g, ' ').trim();
  if (!t || SMALL_TALK.test(t)) return false;
  return /[?？]/.test(t) || t.split(/\n/).some((l) => QUESTION_START.test(l.trim())) || REQUEST.test(t);
}
/** My message only puts the answer off ("אבדוק ואחזור אליך"): the question stays open. */
const DEFERRAL = /(?:אבדוק|נבדוק|אחזור אלי(?:ך|יך)|אענה (?:לך )?(?:אחר כך|עוד מעט)|עוד לא יודעת?|תני לי (?:רגע|לבדוק)|תן לי (?:רגע|לבדוק)|i'?ll (?:check|get back)|let me check)/i;

// ---------- the prompt ----------

const listOrNone = (rows) => (rows.length ? rows.join('\n') : '(אין)');

/** Short ids for what is open now (w1, t1, l1, q1), so the model can point at an item instead of rewriting it. */
function openItems(st) {
  const out = new Map();
  st.wants.forEach((text, i) => out.set(`w${i + 1}`, { kind: 'wants', text }));
  st.tasks.forEach((t, i) => out.set(`t${i + 1}`, { kind: 'tasks', text: t.text }));
  st.lists.forEach((l, i) => out.set(`l${i + 1}`, { kind: 'lists', text: l.title }));
  st.pending.forEach((p, i) => out.set(`q${i + 1}`, { kind: 'pending', text: p.about || p.quote, id: p.id }));
  return out;
}

/** w: the words for the partner's gender (index.js). fmt: (row) => one line. The example is empty on purpose: small models copy examples. */
function buildPrompt({ st, part, before = [], fmt, w, name, known = '', doneText = '' }) {
  const items = [...openItems(st)].map(([id, x]) => `${id}: ${x.text}`);
  return `אלה הודעות מהשיחה הפרטית ביני לבין ${w.title} "${name}". "אני" = אני, "${w.pron}" = ${w.pron}.${known}

פתוח עד עכשיו:
${listOrNone(items)}
${before.length ? `\nהודעות קודמות, להקשר בלבד:\n${before.map(fmt).join('\n')}\n` : ''}
הודעות חדשות (לכל הודעה יש מספר):
${part.map((r, i) => `m${i + 1} ${fmt(r)}`).join('\n')}${doneText}

דווח רק על מה שחדש בהודעות החדשות. החזר JSON בלבד, במבנה הזה:
{"wants":[],"tasks":[],"lists":[],"learned":[],"closed":[],"questions":[]}

מה נכנס לכל רשימה (רשימה שאין לה מה להכיל נשארת ריקה):
- wants: דברים ש${w.pron} ${w.wants} ממני. לכל פריט השדות text ו-source.
- tasks: משימות שאני צריך לבצע. השדות text ו-source, ואם נאמר מועד גם due במילים, due_date בצורת שנה-חודש-יום ו-due_time.
- lists: רשימות שנשלחו (קניות, ציוד). השדות title, items עם כל הפריטים כפי שנכתבו, ו-source.
- learned: עובדות קבועות שנאמרו ${w.about}. השדות text ו-source.
- closed: פריטים מהרשימה "פתוח עד עכשיו" שבוצעו, בוטלו או קיבלו תשובה. השדות item (למשל w1 או q1) ו-source.
- questions: שאלה או בקשה מפורשת ש${w.pron} ${w.wrote}. השדות source, about (במה מדובר), answered (true אם עניתי בהודעה מאוחרת יותר, אחרת false), ו-suggested רק אם אפשר לנסח תשובה על סמך מה שכתוב כאן.

source הוא מספר ההודעה שממנה זה נלקח. אל תוסיף דבר שאין לו הודעה, ואל תמציא תשובה, מועד או פרט.`;
}

// ---------- reading the answer ----------

function parse(text) {
  const t = stripThinking(text).replace(/```(?:json)?/gi, '');
  const a = t.indexOf('{'); const b = t.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  let v;
  try { v = JSON.parse(t.slice(a, b + 1)); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  // null = nothing to report. Any other value that is not a list is a broken answer, and so is one without any known key.
  if (!KEYS.some((k) => k in v)) return null;
  for (const k of KEYS) { if (v[k] === undefined || v[k] === null) v[k] = []; if (!Array.isArray(v[k])) return null; }
  return v;
}

const textsOf = (v) => [...v.wants, ...v.tasks, ...v.learned, ...v.lists, ...v.questions]
  .flatMap((x) => (typeof x === 'string' ? [x] : x && typeof x === 'object' ? [x.text, x.title, x.about, x.suggested, x.due] : []))
  .filter((x) => typeof x === 'string' && x.trim());

/**
 * check() for one request (providers.js asks at most twice). The first answer is refused for any echo of the instructions; the
 * second only when nothing but echoes is left, because merge() drops the single bad fields anyway.
 */
function answerCheck() {
  let tries = 0;
  return (text) => {
    tries += 1;
    const v = parse(text);
    if (!v) return 'bad_json';
    const all = textsOf(v);
    const echoes = all.filter(isPromptEcho).length;
    return echoes && (tries === 1 || echoes === all.length) ? 'echo' : null;
  };
}

const rowId = (r) => String(r.id ?? `${r.timestamp}`);
const sameText = (a, b) => { const x = norm(a); const y = norm(b); return x === y || (x.length > 8 && y.length > 8 && (x.includes(y) || y.includes(x))); };

/** The numbers and links of a suggested reply must appear in the messages: a model likes to add an hour nobody mentioned. */
function supportedReply(value, { quote, texts }) {
  const t = cleanField(value, 300);
  if (!t || sameText(t, quote)) return null;
  const all = texts.join('\n');
  const facts = t.match(/https?:\/\/\S+|\d+(?:[:.,/]\d+)*/g) || [];
  return facts.every((f) => all.includes(f)) ? t : null;
}

/**
 * Add one answer to the state. part = the messages it was asked about, in order.
 * Returns { state, learned } (learned = the new facts only). Never changes `st`.
 */
function merge(st, parsed, part) {
  const next = { ...st, wants: [...st.wants], tasks: [...st.tasks], lists: [...st.lists], pending: [...st.pending], since: { ...st.since }, sources: { ...st.sources } };
  const bySource = (x) => { const m = /^m?(\d+)$/i.exec(String(x?.source ?? '').trim()); return m ? part[Number(m[1]) - 1] || null : null; };
  /** The message behind an item: the one the model named, otherwise the one that clearly says the same. None = not accepted. */
  const evidence = (x, text) => bySource(x) || part.map((r) => ({ r, n: overlap(text, r.content) })).filter((y) => y.n >= 0.5).sort((a, b) => b.n - a.n)[0]?.r || null;
  const note = (text, row) => { const n = norm(text); next.since[n] = row.timestamp; next.sources[n] = rowId(row); };
  const asObject = (x) => (typeof x === 'string' ? { text: x } : x && typeof x === 'object' ? x : {});

  // 1. closed: the item must exist and the message must exist and come after the question itself.
  const items = openItems(st);
  const gone = { wants: new Set(), tasks: new Set(), lists: new Set(), pending: new Set() };
  for (const c of parsed.closed.map(asObject)) {
    const it = items.get(String(c.item || '').trim().toLowerCase());
    const row = bySource(c);
    if (!it || !row) continue;
    if (it.kind === 'pending') { const p = st.pending.find((q) => q.id === it.id); if (row.from_me && row.timestamp >= p.ts) gone.pending.add(p.id); else if (!row.from_me) gone.pending.add(p.id); } else gone[it.kind].add(it.text);
  }
  next.wants = next.wants.filter((x) => !gone.wants.has(x));
  next.tasks = next.tasks.filter((x) => !gone.tasks.has(x.text));
  next.lists = next.lists.filter((x) => !gone.lists.has(x.title));

  // 2. new items
  for (const x of parsed.wants.map(asObject)) {
    const text = cleanField(x.text); const row = text && evidence(x, text);
    if (!row) continue;
    if (!next.wants.some((y) => sameText(y, text))) next.wants.push(text);
    note(next.wants.find((y) => sameText(y, text)), row);
  }
  for (const x of parsed.tasks.map(asObject)) {
    const text = cleanField(x.text); const row = text && evidence(x, text);
    if (!row) continue;
    const task = { text, due: cleanField(x.due, 60), due_date: /^\d{4}-\d{2}-\d{2}$/.test(String(x.due_date || '')) ? x.due_date : null, due_time: /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(x.due_time || '')) ? x.due_time : null };
    const i = next.tasks.findIndex((y) => sameText(y.text, text));
    if (i < 0) next.tasks.push(task);
    else next.tasks[i] = { ...next.tasks[i], due: task.due || next.tasks[i].due, due_date: task.due_date || next.tasks[i].due_date, due_time: task.due_time || next.tasks[i].due_time };
    note(i < 0 ? text : next.tasks[i].text, row);
  }
  for (const x of parsed.lists.map(asObject)) {
    const list = { title: cleanField(x.title, 80) || 'רשימה', items: (Array.isArray(x.items) ? x.items : []).map((v) => cleanField(v, 120)).filter(Boolean) };
    const row = list.items.length ? evidence(x, list.items.join(' ')) : null;
    if (!row) continue;
    const i = next.lists.findIndex((y) => norm(y.title) === norm(list.title)); // a new list with the same name replaces the old one
    if (i < 0) next.lists.push(list); else next.lists[i] = list;
    note(`רשימה: ${list.title}`, row);
  }
  const learned = parsed.learned.map(asObject).map((x) => ({ x, text: cleanField(x.text) })).filter(({ x, text }) => text && norm(text).length > 4 && evidence(x, text)).map(({ text }) => text).slice(0, 6);

  // 3. questions that wait for me
  const texts = [...st.pending.map((p) => p.quote), ...part.map((r) => String(r.content || ''))];
  const asks = [...st.pending.map((p) => ({ id: p.id, ts: p.ts, text: p.quote })), ...part.filter((r) => !r.from_me && asksSomething(r.content)).map((r) => ({ id: rowId(r), ts: r.timestamp, text: String(r.content) }))];
  const place = new Map(part.map((r, i) => [rowId(r), i]));
  /**
   * Did I answer? Any reply that is not a deferral answers a single question. When several were waiting, one short reply may
   * answer only one of them: the others stay open if the model says so, or if my reply clearly talks about another one.
   */
  const isAnswered = (id, ts, text, modelSaysOpen = false) => {
    const replies = part.filter((r, i) => r.from_me && !DEFERRAL.test(String(r.content || '')) && (place.has(id) ? i > place.get(id) : r.timestamp >= ts));
    if (!replies.length) return false;
    const others = asks.filter((a) => a.id !== id && a.ts <= replies[0].timestamp);
    if (!others.length || replies.length > 1) return !(modelSaysOpen && others.length);
    if (modelSaysOpen) return false;
    const about = (t) => overlap(replies[0].content, t) >= 0.34;
    return about(text) || !others.some((a) => about(a.text));
  };
  next.pending = next.pending.filter((p) => !gone.pending.has(p.id) && !isAnswered(p.id, p.ts, p.quote));
  const add = (row, extra = {}) => {
    const id = rowId(row); const quote = String(row.content || '').replace(invisible, '').trim().slice(0, 300);
    const old = next.pending.find((p) => p.id === id);
    if (old) Object.assign(old, { about: extra.about || old.about, suggested: extra.suggested || old.suggested });
    else next.pending.push({ id, ts: row.timestamp, quote, about: extra.about || null, suggested: extra.suggested || null });
  };
  next.pending = next.pending.map((p) => ({ ...p }));
  const closedNow = new Set();
  for (const q of parsed.questions.map(asObject)) {
    const row = bySource(q);
    if (!row || row.from_me || !asksSomething(row.content)) continue;     // the message itself must ask something
    const answered = q.answered === true || String(q.answered).toLowerCase() === 'true';
    if (answered && part.some((r, i) => r.from_me && i > place.get(rowId(row)))) { closedNow.add(rowId(row)); continue; } // "answered" needs a reply of mine
    if (isAnswered(rowId(row), row.timestamp, row.content, q.answered === false)) { closedNow.add(rowId(row)); continue; }
    const quote = String(row.content || '');
    const about = cleanField(q.about, 160);
    add(row, { about: about && !sameText(about, quote) ? about : null, suggested: supportedReply(q.suggested, { quote, texts }) });
  }
  // A model that overlooked a question must not hide it: an explicit question without an answer counts by itself.
  for (const r of part) if (!r.from_me && asksSomething(r.content) && !closedNow.has(rowId(r)) && !gone.pending.has(rowId(r)) && !isAnswered(rowId(r), r.timestamp, r.content)) add(r);
  next.pending = next.pending.sort((a, b) => a.ts - b.ts);
  return { state: next, learned };
}

// Answers that are no good (after the retry in providers.js). Anything else, e.g. "the model is closed", is not about this part.
const BAD_ANSWER = new Set(['bad_json', 'echo', 'empty', 'only_thinking', 'cut', 'heading_only']);

/** Messages in order -> parts that fit one request. */
function splitParts(rows, fmt, room, estTokens) {
  const parts = []; let cur = []; let used = 0;
  for (const r of rows) {
    const t = estTokens(fmt(r)) + 4;
    if (cur.length && used + t > room) { parts.push(cur); cur = []; used = 0; }
    cur.push(r); used += t;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/**
 * Read the parts one after the other. ask(part, state) => the model's text (already checked with answerCheck()).
 * A part that fails stops the reading: what was read before it is kept, and the next check starts at that part.
 * -> { state, learned, error }   state.newest_ts = the last message that was really read
 */
async function readParts(st, parts, ask, isTooLong = () => false) {
  let state = st; const learned = []; let error = null;
  const queue = [...parts];
  while (queue.length) {
    const part = queue.shift();
    let parsed = null;
    try { parsed = parse(await ask(part, state)); } catch (err) {
      if (isTooLong(err) && part.length > 1) { const half = Math.ceil(part.length / 2); queue.unshift(part.slice(0, half), part.slice(half)); continue; } // Hebrew took more tokens than estimated
      error = err; break;
    }
    if (!parsed) { error = Object.assign(new Error('bad answer'), { code: 'bad_json' }); break; }
    const r = merge(state, parsed, part);
    learned.push(...r.learned);
    state = { ...r.state, newest_ts: Math.max(state.newest_ts || 0, part[part.length - 1].timestamp) };
  }
  return { state, learned, error };
}

// ---------- old states and the screen ----------

const emptyState = () => ({ v: VERSION, wants: [], tasks: [], lists: [], learned: [], pending: [], since: {}, sources: {}, newest_ts: 0 });

/** A saved state of any version, without the fields earlier versions copied from the prompt. */
function sanitizeState(s) {
  const arr = (x) => (Array.isArray(x) ? x : []);
  return {
    ...emptyState(), ...s,
    wants: arr(s?.wants).map((x) => cleanField(x)).filter(Boolean),
    tasks: arr(s?.tasks).map((t) => ({ ...t, text: cleanField(t?.text), due: cleanField(t?.due, 60) })).filter((t) => t.text),
    lists: arr(s?.lists).map((l) => ({ title: cleanField(l?.title, 80) || 'רשימה', items: arr(l?.items).map((x) => cleanField(x, 120)).filter(Boolean) })).filter((l) => l.items.length),
    learned: arr(s?.learned).map((x) => cleanField(x)).filter(Boolean),
    pending: s?.v === VERSION
      ? arr(s.pending)
        .map((p) => {
          const quote = cleanField(p?.quote, 300);
          if (!quote || !p?.ts) return null;
          return { ...p, quote, about: cleanField(p?.about, 160), suggested: cleanField(p?.suggested, 300) };
        })
        .filter(Boolean)
      : [], // "waiting" of older versions had no message behind it
    since: s?.since || {}, sources: s?.sources || {},
  };
}

/** What the screens get. needs_reply comes only from `pending`; the message ids stay inside. */
function view(state, { chat_name, male = false } = {}) {
  if (!state || !state.configured) return state;
  const { pending, sources, since, failed, ...s } = sanitizeState(state); // eslint-disable-line no-unused-vars
  const p = pending[pending.length - 1] || null;
  return {
    ...s, chat_name: chat_name || s.chat_name, male, needs_reply: Boolean(p), waiting_count: pending.length,
    reply_about: p ? cleanField(p.about, 160) : null, reply_quote: p ? cleanField(p.quote, 300) : null, reply_at: p ? p.ts : null, suggested_reply: p ? cleanField(p.suggested) : null,
  };
}

module.exports = { VERSION, cleanField, asksSomething, overlap, buildPrompt, parse, answerCheck, merge, BAD_ANSWER, splitParts, readParts, sanitizeState, emptyState, view, norm };
