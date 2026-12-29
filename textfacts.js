// Facts that plain rules can check: dates, hours, amounts and who a message is for. No model, no network, nothing is logged.
// A model may find things in a message; what it returns is kept only when the message itself supports it.
const { asksSomething } = require('./partner');

const iso = (d) => d.toISOString().slice(0, 10);
const noon = (date) => new Date(`${date}T12:00:00Z`);
const plus = (date, days) => { const d = noon(date); d.setUTCDate(d.getUTCDate() + days); return iso(d); };
const real = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d, 12)); return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? iso(t) : null; };

// \b does not know Hebrew letters. A word may carry up to three one-letter prefixes ("ובשבת").
const word = (alt) => new RegExp(`(?<![\\u0590-\\u05ff\\w])[ובלמהשכ]{0,3}-?(?:${alt})(?![\\u0590-\\u05ff\\w])`, 'i');
const MONTHS = ['ינואר', 'פברואר', 'מרץ|מרס', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
const WEEKDAYS = ['ראשון|sunday', 'שני|monday', 'שלישי|tuesday', 'רביעי|wednesday', 'חמישי|thursday', 'שישי|friday', 'שבת|מוצ"ש|מוצש|saturday'].map(word);
const RELATIVE = [['היום|הערב|ערב|הלילה|עכשיו|today|tonight', 0], ['מחר|tomorrow', 1], ['מחרתיים|יומיים', 2], ['בעוד שבוע|in a week', 7], ['שבועיים', 14]].map(([w, n]) => [word(w), n]);
// Words that name a time without a date a rule can compute: no verdict then.
const VAGUE = word('שבוע|week|סוף|תחילת|אמצע|חודש|חודשיים|שנה|אחרי|לפני|חג|חגים|חופש|חופשה|פסח|סוכות|פורים|חנוכה|שבועות|קיץ|חורף|תשרי|חשוון|כסלו|טבת|שבט|אדר|ניסן|אייר|סיוון|תמוז|אב|אלול|month|next|after|before');

/** The dates a text can mean, seen from the day it was sent. Where a word is ambiguous ("ביום שלישי") every reading is in. */
function dateMentions(text, sent) {
  const t = String(text || '');
  const dates = new Set();
  const add = (d) => { if (d) dates.add(d); };
  const year = Number(sent.slice(0, 4));
  const dayMonth = (d, m) => { for (const y of [year, year + 1]) add(real(y, m, d)); };
  for (const m of t.matchAll(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g)) add(real(+m[1], +m[2], +m[3]));
  for (const m of t.matchAll(/(?<![\d.:/]|\d-)(\d{1,2})[./-](\d{1,2})(?:[./-](\d{4}|\d{2}))?(?![\d:])/g)) {
    if (+m[2] < 1 || +m[2] > 12) continue;
    if (m[3]) add(real(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1])); else dayMonth(+m[1], +m[2]);
  }
  for (const m of t.matchAll(/(?<!\d)(\d{1,2})\s*[-–]\s*(\d{1,2})[./](\d{1,2})(?!\d)/g)) if (+m[1] < +m[2] && +m[2] <= 31) for (let d = +m[1]; d <= +m[2]; d++) dayMonth(d, +m[3]);
  MONTHS.forEach((name, i) => { for (const m of t.matchAll(new RegExp(`(?<!\\d)(\\d{1,2})\\s*(?:[בל]-?)?(?:${name})(?![\\u0590-\\u05ff])`, 'g'))) dayMonth(+m[1], i + 1); });
  for (const m of t.matchAll(/(?<![\u0590-\u05ff\d])[בהל]-?\s?(\d{1,2})(?![\d:./%]|\s*(?:ש"ח|שח|₪))/g)) { // "ב-16": the 16th of this month or the next (it may also be an hour)
    const [y, mo] = sent.split('-').map(Number);
    add(real(y, mo, +m[1])); add(real(mo === 12 ? y + 1 : y, mo === 12 ? 1 : mo + 1, +m[1]));
  }
  for (const [re, n] of RELATIVE) if (re.test(t)) add(plus(sent, n));
  const inDays = /בעוד\s+(\d{1,2})\s+(ימים|שבועות)/.exec(t);
  if (inDays) add(plus(sent, +inDays[1] * (inDays[2] === 'ימים' ? 1 : 7)));
  const today = noon(sent).getUTCDay();
  WEEKDAYS.forEach((re, i) => { if (re.test(t)) { const next = (i - today + 7) % 7; add(plus(sent, next)); add(plus(sent, next + 7)); } });
  const vague = VAGUE.test(t);
  if (!dates.size && !vague && hours(t).size) add(sent); // only an hour: the same day
  return { dates, vague };
}

const HOUR_WORDS = ['שתים[- ]עשרה|חצות|noon|midnight', 'אחת|אחד', 'שתיים|שניים', 'שלוש', 'ארבע', 'חמש', 'שש', 'שבע', 'שמונה', 'תשע', 'עשר', 'אחת[- ]עשרה'].map(word);
/** Hours (0-11) a text can mean. "רבע ל-8" and "חצי שעה לפני" also allow the hour before. */
function hours(text) {
  const t = String(text || ''); const out = new Set();
  for (const m of t.matchAll(/(?<!\d)(\d{1,2})(?!\d)/g)) if (+m[1] <= 24) out.add(+m[1] % 12);
  HOUR_WORDS.forEach((re, i) => { if (re.test(t)) out.add(i); });
  if (/רבע ל|לפני|פחות|דקות ל/.test(t)) for (const h of [...out]) out.add((h + 11) % 12);
  return out;
}
const supportsTime = (text, time) => hours(text).has(Number(String(time).slice(0, 2)) % 12);

/** 'match' | 'conflict' | 'none' (the text names no date) | 'unknown' (a rule cannot tell). */
function dateSupport(text, date, sent) {
  const { dates, vague } = dateMentions(text, sent);
  return dates.has(date) ? 'match' : vague ? 'unknown' : dates.size ? 'conflict' : 'none';
}

// ---------- numbers and words ----------
const NUMBER_WORDS = word('עשרים|שלושים|ארבעים|חמישים|שישים|שבעים|שמונים|תשעים|מאה|מאתיים|מאות|אלף|אלפיים|אלפים');
const digits = (t) => String(t || '').replace(/(\d)[,\u200f\u200e](?=\d{3}(?!\d))/g, '$1');
const numbersIn = (t) => digits(t).match(/\d+(?:\.\d+)?/g) || [];
/** Numbers of `claim` that `source` does not contain. Amounts written in words cannot be compared, so then none is reported. */
function inventedNumbers(claim, source, { min = 1 } = {}) {
  if (NUMBER_WORDS.test(source)) return [];
  const have = new Set(numbersIn(source).flatMap((n) => [n, String(Number(n))]));
  return numbersIn(claim).filter((n) => String(n).replace('.', '').length >= min && !have.has(n) && !have.has(String(Number(n))));
}
const FINAL = { ם: 'מ', ן: 'נ', ץ: 'צ', ף: 'פ', ך: 'כ' };
const FILLER = new Set(['את', 'של', 'על', 'עם', 'זה', 'אני', 'לא', 'כן', 'גם', 'רק', 'אם', 'מה', 'יש', 'לי', 'לך', 'עד', 'או', 'כל', 'the', 'to', 'and', 'for']);
const plainWords = (t) => String(t || '').toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length >= 2 && !FILLER.has(w)).map((w) => w.replace(/[םןץףך]/g, (c) => FINAL[c]));
/** Do the two texts share a word, or three letters in a row of one ("לשלם" / "תשלמו")? */
function sharesWord(a, b) {
  const source = plainWords(b);
  return plainWords(a).some((w) => source.some((x) => { if (x === w) return true; for (let i = 0; i + 3 <= w.length; i++) if (x.includes(w.slice(i, i + 3))) return true; return false; }));
}

// ---------- who is a message for? ----------
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 'everyone' | 'other' (it opens by calling another known person by name) | 'unknown'. `people`: names of the others in the chat. */
function addressee(text, people = []) {
  const t = String(text || '').trim();
  if (word('כולם|כולן|חברים|הורים|לכולם|everyone|all').test(t)) return 'everyone';
  const names = [...new Set(people.flatMap((p) => { const full = String(p || '').trim(); return [full, full.split(/\s+/)[0]]; }).filter((n) => /\p{L}{2}/u.test(n)))];
  return names.some((n) => new RegExp(`^(?:@${escapeRe(n)}(?![\\p{L}])|(?:היי?\\s+)?${escapeRe(n)}\\s*[,،])`, 'iu').test(t)) ? 'other' : 'unknown';
}

// ---------- is it a task at all? ----------
const DIRECT = /(?:^|[\s,.!:])(?:בבקשה|נא|אנא|תוכלי?|תוכלו|אתה יכול|את יכולה|אתם יכולים|אל תשכחי?|אל תשכחו|(?:אתה|את|אתם) צריכ?(?:ה|ים)?|ת(?:ביא|שלמ|שלם|שלח|קנ|אשר|רשמ|חזיר|זכור|זכר|עדכנ|עדכן|זמינ|זמין|כתב|קח|בדוק|בדק|תקשר|דאג)\p{L}{0,2}|please)(?![\p{L}])|@\p{L}/iu;
const ACCEPTS = /(?:^|[\s,.!])(?:(?:אני|אנחנו) [אנ]\p{L}{2,}|עליי|אני (?:מטפל|מביא|קונה|אחראי)\p{L}{0,2}|i'?ll|i will)(?![\p{L}])/iu;
const OPTIONAL = /מי ש(?:רוצה|מעוניינ\p{L}*|יכול|בא לו|מתאים לו)|(?:^|[\s,.!])(?:אולי כדאי|אפשר אולי|רק הצעה|מוזמנ(?:ים|ות|ת)|מוזמן|לא חובה|אופציונלי|אפשר להצטרף)(?![\p{L}])|\b(?:if you (?:want|like)|maybe we (?:should|could)|optional|welcome to)\b/iu;
const OPINION = /לדעתי|אני חושבת? ש|אני מאמינה? ש|בעיניי|באופן כללי|הגיע הזמן ש|(?:כולם|כולנו|אנשים|המדינה|הממשלה|העירייה|הציבור|העולם|כל אחד) (?:צריכ|צריך|חייב|אמור)|חשוב ש(?:כולם|אנשים)|\b(?:everyone|people) should\b/iu;
/**
 * 'direct' (asks somebody, or somebody takes it on) | 'optional' (an invitation nobody has to accept) | 'opinion' (what people in
 * general should do) | 'plain' (nothing certain: the caller keeps it). An amount or a date makes a general sentence a real demand.
 */
function messageKind(text) {
  const t = String(text || '');
  if (DIRECT.test(t) || ACCEPTS.test(t)) return 'direct';
  if (OPTIONAL.test(t)) return 'optional';
  return OPINION.test(t) && !/\d/.test(t) ? 'opinion' : 'plain';
}

const dayOf = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(ts * 1000));
const daysBetween = (a, b) => Math.round((noon(b) - noon(a)) / 86400e3);
/** Every day a text names is over. A text that names no day, or one that a rule cannot place, is not "over". */
function isOver(text, sent, today) {
  const { dates, vague } = dateMentions(text, sent);
  if (vague) return false;
  let days = [...dates].filter((d) => Math.abs(daysBetween(sent, d)) <= 180); // "9.3" also gave next year's
  if (days.length === 1 && days[0] === sent && !RELATIVE[0][0].test(text)) return false; // only an hour or a number
  if (!/הבאה?(?![\p{L}])/u.test(text)) days = days.filter((d) => !days.includes(plus(d, -7))); // "ביום שלישי": the first one after the message
  return days.length > 0 && days.every((d) => d < today);
}
const UNRESOLVED = /עדיין|עוד לא|טרם|נשאר פתוח|לא (?:שולם|שילמ|נסגר|טופל|נענ|הוחזר|העביר)|\bstill\b|not yet|overdue/i;

const VAGUE_WORDS = new Set(['צריכ', 'צריכה', 'צריכימ', 'המשתמש', 'כולמ', 'לעשות', 'יומ', 'ביומ', 'ברור', 'לבצע']);
/** One word in another form: "להזמין" / "אזמין". A run of letters that covers most of the shorter word. */
function sameStem(a, b) {
  if (a === b) return true;
  const need = Math.max(3, Math.min(a.length, b.length) - 2);
  for (let i = 0; i + need <= a.length; i++) if (b.includes(a.slice(i, i + need))) return true;
  return false;
}
const withoutDates = (t) => String(t).replace(/(?<!\d)\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?(?!\d)/g, ' ');

const ITEM = /^\s*(?:[•\-*·–]|\d+[.)])\s*/;
const TODO_HEAD = /^(דורש פעולה|נדרשת פעולה|עדיין פתוח|עוד בקשות שנשארו פתוחות)\s*:?\s*(.*)$/;
const WHY = { optional: 'הזמנה, לא חובה', opinion: 'דעה כללית', over: 'המועד עבר' };
const INFO_HEAD = 'לידיעה (לא משימות):';

/**
 * The task lists of a summary, checked against the messages. Kept: what somebody asked for or took on, and what is unclear. Told apart
 * under INFO_HEAD: opinions, optional invitations and days that are over (unless a message says it is still open). Dropped: what no message
 * mentions. A date or a person nobody wrote is marked. Every other line stays as it is.
 */
function gateActions(summary, rows, now = Date.now() / 1000) {
  const today = dayOf(now);
  const messages = rows.map((r) => ({ text: String(r.content || ''), sent: dayOf(r.timestamp || now), words: plainWords(`${r.sender_name || ''} ${r.content || ''}`) }));
  const known = [...new Set(messages.flatMap((m) => m.words))];
  const info = [];
  /** -> the line to keep, or null */
  function judge(item) {
    const words = [...new Set(plainWords(item))].filter((w) => !VAGUE_WORDS.has(w));
    if (!words.length) return item;
    const forms = words.map((w) => new Set(known.filter((x) => sameStem(w, x)))); // each word is compared with the vocabulary once, not with every message
    const scored = messages.map((m) => ({ m, score: forms.filter((f) => f.size && m.words.some((x) => f.has(x))).length / words.length }));
    const best = scored.reduce((n, s) => Math.max(n, s.score), 0);
    const anywhere = forms.filter((f) => f.size).length / words.length;
    if (best < 0.34 && anywhere < 0.6) return null; // nobody wrote anything like it
    const about = scored.filter((s) => s.score >= Math.max(0.34, best - 0.35)).map((s) => s.m);
    if (!about.length) return item;
    const kinds = about.map((m) => messageKind(m.text));
    const open = UNRESOLVED.test(item) || about.some((m) => UNRESOLVED.test(m.text));
    const over = !open && (isOver(item, today, today) || about.every((m) => isOver(m.text, m.sent, today)));
    const why = over ? 'over' : kinds.every((k) => k === 'optional') ? 'optional' : kinds.every((k) => k === 'opinion' || k === 'optional') ? 'opinion' : null;
    if (why) { info.push(`${item} (${WHY[why]})`); return null; }
    const named = /^([\p{L}'"׳״]{2,}(?: [\p{L}'"׳״]{2,})?)\s*:/u.exec(item)?.[1];
    const stranger = named && !/^(?:אני|אתה|את|אתם|כולם|המשתמש|פתוח|לא ברור|מישהו)$/.test(named) && !plainWords(named).some((w) => about.some((m) => m.words.includes(w))); // neither wrote it nor is named in it
    const dayless = [...item.matchAll(/(?<!\d)\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?(?!\d)/g)].some(([d]) => {
      const meant = dateMentions(d, today).dates;
      return !about.some((m) => { const said = dateMentions(m.text, m.sent); return said.vague || [...meant].some((x) => said.dates.has(x)); });
    });
    return (stranger || dayless) && !item.includes(NOT_CHECKED.trim()) ? `${item}${NOT_CHECKED}` : item;
  }
  const out = []; let head = -1; let kept = 0; let judged = 0;
  const close = () => { // a list that lost all its items
    if (head >= 0 && judged && !kept) { if (/דרש/.test(out[head]) || /דורש/.test(out[head])) out[head] = `${out[head].trimEnd().replace(/:?((?:\*\*)?)$/, '$1')}: אין`; else out[head] = null; }
    head = -1;
  };
  for (const line of String(summary).split('\n')) {
    const raw = line.trim();
    const bare = raw.replace(/\*\*|__/g, '').replace(/^#{1,6}\s*/, '').replace(ITEM, '').trim();
    const m = TODO_HEAD.exec(bare);
    if (m) {
      close();
      head = out.length; kept = 0; judged = 0;
      if (m[2] && !/^(?:אין|לא|none|-)[\s.]*$/i.test(m[2])) {
        judged = 1;
        const keep = judge(m[2]);
        if (keep) kept = 1;
        out.push(keep === m[2] ? line : keep ? `${m[1]}: ${keep}` : `${m[1]}:`);
      } else out.push(line);
      continue;
    }
    if (/^#{1,6}\s/.test(raw) || (/:$/.test(bare) && !ITEM.test(raw))) close();
    if (head < 0 || !ITEM.test(raw) || !bare || /^ועוד \d+ בקשות/.test(bare)) { out.push(line); continue; }
    judged += 1;
    const keep = judge(bare);
    if (!keep) continue;
    kept += 1;
    out.push(keep === bare ? line : `${line.trimEnd()}${NOT_CHECKED}`);
  }
  close();
  const text = out.filter((l) => l !== null).join('\n');
  return info.length ? `${text.trimEnd()}\n\n${INFO_HEAD}\n${info.map((i) => `• ${i}`).join('\n')}` : text;
}

/**
 * What a model extracted from one message ({ events, tasks }), without what the message does not support:
 * a date or an hour nobody wrote, an amount that is not there, a task meant for somebody else, the same thing twice.
 * -> { events, tasks, unsure: [{ item, field }], dropped }. `unsure`: dates a rule cannot judge (a model may be asked).
 */
function ground(parsed, { text, context = [], sent, people = [] }) {
  const source = `${text}\n${context.join('\n')}`;
  const out = { events: [], tasks: [], unsure: [], dropped: 0 };
  const list = (x) => (Array.isArray(x) ? x : []);
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const verdict = (d) => { const own = dateSupport(text, d, sent); return own === 'match' || own === 'unknown' ? own : dateSupport(source, d, sent) === 'match' ? 'match' : own; };
  for (const raw of list(parsed?.events)) {
    const e = { ...raw };
    if (isDate(e?.date)) {
      const v = verdict(e.date);
      if (v === 'none' || v === 'conflict') { out.dropped += 1; continue; }
      if (v === 'unknown') out.unsure.push({ item: e, field: 'date' });
    }
    if (e.start_time && !supportsTime(source, e.start_time)) { e.start_time = null; e.end_time = null; }
    if (e.end_time && !supportsTime(source, e.end_time)) e.end_time = null;
    if (out.events.some((x) => x.date === e.date && x.start_time === e.start_time && sameRequest(String(x.title), String(e.title)))) { out.dropped += 1; continue; }
    out.events.push(e);
  }
  const forOther = addressee(text, people) === 'other' || ['opinion', 'optional'].includes(messageKind(text)); // nobody was asked to do it
  for (const raw of list(parsed?.tasks)) {
    const t = typeof raw === 'string' ? { text: raw } : { ...raw };
    if (typeof t.text !== 'string') continue;
    if (forOther || inventedNumbers(t.text, source).length || (!sharesWord(t.text, source) && !asksSomething(text))) { out.dropped += 1; continue; }
    if (isDate(t.due_date)) {
      const v = verdict(t.due_date);
      if (v === 'none' || v === 'conflict') { t.due_date = null; t.due_time = null; } else if (v === 'unknown') out.unsure.push({ item: t, field: 'due_date' });
    }
    if (t.due_time && !supportsTime(source, t.due_time)) t.due_time = null;
    if (out.tasks.some((x) => sameRequest(x.text, t.text))) { out.dropped += 1; continue; }
    out.tasks.push(t);
  }
  return out;
}

/** The same request in other words. Different numbers (hours, amounts) are different requests. */
function sameRequest(a, b) {
  const nums = (t) => numbersIn(t).sort().join(',');
  if (nums(a) !== nums(b)) return false;
  const x = new Set(plainWords(a)); const y = new Set(plainWords(b));
  if (!x.size || !y.size) return a.trim() === b.trim();
  const common = [...x].filter((w) => y.has(w)).length;
  return common / Math.max(x.size, y.size) >= 0.8;
}

// ---------- summaries ----------
const NOT_CHECKED = ' (לא אומת מול ההודעות)';
/** Marks the lines of a summary with an hour or a number (3 digits and more) that no message contains. Nothing is removed. */
function markUnsupported(summary, rows) {
  const source = rows.map((r) => `${r.sender_name || ''}: ${r.content}`).join('\n');
  return String(summary).split('\n').map((line) => {
    if (!line.trim() || line.includes(NOT_CHECKED.trim())) return line;
    const times = [...line.matchAll(/(?<!\d)([01]?\d|2[0-3]):[0-5]\d(?!\d)/g)].map((m) => m[0].padStart(5, '0'));
    const rest = line.replace(/(?<!\d)\d{1,2}:\d{2}(?!\d)/g, ' ').replace(/(?<!\d)\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?(?!\d)/g, ' ').replace(/(?<!\d)20\d\d(?!\d)/g, ' ').replace(/[\d,]+\s*הודעות/g, ' ');
    const bad = times.some((t) => !supportsTime(source, t)) || inventedNumbers(rest, source, { min: 3 }).length > 0;
    return bad ? `${line.trimEnd()}${NOT_CHECKED}` : line;
  }).join('\n');
}

const CHANGE = word('נדחה|נדחתה|נדחו|הועבר|הועברה|עבר|עברה|בוטל|בוטלה|בוטלו|מבוטל|מבוטלת|השתנה|השתנתה|שינוי|במקום|הוקדם|הוקדמה|תיקון|cancelled|canceled|postponed|moved');
/** The messages that say something changed or was cancelled, in order: the last word on a subject must survive every merge. */
const changeRows = (rows, max = 12) => rows.filter((r) => CHANGE.test(String(r.content || ''))).slice(-max);

module.exports = { plainWords, sameStem, numbersIn, digits, TODO_HEAD, ACCEPTS, dateMentions, dateSupport, supportsTime, inventedNumbers, sharesWord, addressee, ground, sameRequest, markUnsupported, messageKind, gateActions, changeRows, NOT_CHECKED };
