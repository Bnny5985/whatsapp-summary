// A full summary is a synthesis. Small models copy the conversation first and then say the same thing twice; these rules undo that and
// find numbers on which two people disagree. No model, nothing is logged; whatever is taken out is either said elsewhere or kept.
const { plainWords, sameStem, numbersIn, digits, TODO_HEAD, ACCEPTS } = require('./textfacts');
const { summaryProblem } = require('./llmtext');
const { displayName } = require('./chattype');

const BULLET = /^\s*(?:[•\-*·–]|\d+[.)])\s+/;
const bare = (line) => line.trim().replace(/\*\*|__/g, '').replace(BULLET, '').trim();
const isHeading = (line) => { const t = line.trim(); return /^#{1,6}\s/.test(t) || /^(\*\*|__)[^*_]+\1:?$/.test(t) || (/:$/.test(t) && !BULLET.test(t)); };
const words = (t) => String(t).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const key = (t) => words(t).join(' ');

// ---------- transcript ----------
const RUN = 4; // fewer copied lines in a row can be a list of short facts
/**
 * Without the part that only copies messages. A number that was only there is kept, with the name of who wrote it.
 * -> { text, transcript }: transcript = nothing but a copy was found.
 */
function dropTranscript(summary, rows) {
  const lines = String(summary).split('\n');
  const said = new Map(rows.map((r) => [key(r.content), r]));
  const names = new Set([...rows.map((r) => String(r.sender_name || '').trim()), 'אני']);
  /** 2 = "name: message", 1 = a message without its name, 0 = something else */
  const copied = (line) => {
    const t = bare(line).replace(/^\[[^\]]*\]\s*/, '');
    const m = /^([^:]{1,60}):\s*(.+)$/.exec(t);
    if (m && names.has(m[1].trim()) && said.has(key(m[2]))) return 2;
    return words(t).length >= 3 && said.has(key(t)) ? 1 : 0;
  };
  const marks = lines.map((l) => (l.trim() ? copied(l) : null));
  const drop = new Set();
  for (let i = 0; i < lines.length;) {
    if (!marks[i]) { i++; continue; }
    const run = [];
    let j = i;
    for (; j < lines.length && marks[j] !== 0; j++) if (marks[j]) run.push(j);
    if (run.length >= RUN && (run.length >= 8 || run.filter((x) => marks[x] === 2).length * 2 >= run.length)) for (const x of run) drop.add(x);
    i = j;
  }
  if (!drop.size) return { text: summary, transcript: false };
  const kept = lines.filter((_, i) => !drop.has(i)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (summaryProblem(kept)) return { text: summary, transcript: true };
  const have = new Set(numbersIn(kept));
  const extra = [...drop].map((i) => bare(lines[i]).replace(/^\[[^\]]*\]\s*/, '')).filter((t) => numbersIn(t).some((n) => !have.has(n)));
  const add = [...new Set(extra)].map((t) => `• ${t}`).join('\n');
  return { text: add ? `### פרטים נוספים מההודעות\n${add}\n\n${kept}` : kept, transcript: false };
}

// ---------- the same point twice ----------
const NOT = new Set(['לא', 'אין', 'בלי', 'אל', 'not', 'no']);
/** Points whose every word is already in one earlier point. Other names, numbers or a "not" make another point. Task lists are left alone. */
function dropRepeats(summary) {
  const seen = []; let todo = false;
  const out = []; // { line, removed }
  for (const line of String(summary).split('\n')) {
    const t = bare(line.replace(/^\s*#{1,6}\s*/, ''));
    if (TODO_HEAD.test(t)) todo = true; else if (isHeading(line)) todo = false;
    if (!todo && t && !isHeading(line)) {
      const w = words(t); const nots = w.filter((x) => NOT.has(x)).length;
      if (w.length >= 3 && seen.some((s) => s.nots === nots && w.every((x) => s.words.has(x)))) { out.push({ line, removed: true }); continue; }
      seen.push({ words: new Set(w), nots });
    }
    out.push({ line });
  }
  if (!out.some((x) => x.removed)) return summary;
  // A heading whose points are all gone goes too.
  const keep = out.map((x, i) => {
    if (x.removed) return false;
    if (!isHeading(x.line)) return true;
    let gone = false;
    for (let j = i + 1; j < out.length && !(isHeading(out[j].line) && !out[j].removed); j++) { if (out[j].removed) gone = true; else if (out[j].line.trim()) return true; }
    return !gone;
  });
  return out.filter((_, i) => keep[i]).map((x) => x.line).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- numbers that do not agree ----------
const NOT_A_UNIT = /^(?:ב?בוקר|ב?ערב|ב?לילה|ב?צהריים|אחה|דקות|דקה|שעה|שעות|ימים|יום|שבועות|חודשים|שנה|שנים|הודעות|ינואר|פברואר|מרץ|אפריל|מאי|יוני|יולי|אוגוסט|ספטמבר|אוקטובר|נובמבר|דצמבר|am|pm|minutes?|hours?|days?)/iu;
const GIVES = /(?:^|[\s,])(?:אביא|אקח|אקנה|אשלם|אעביר|אכין|אזמין|נביא|הבאתי|קניתי|שילמתי)(?![\p{L}])/u; // each their own part
const SETTLES = /צודק|טעות|טעיתי|התבלבלתי|תיקון|מתקנ|נכון|סופי|my mistake|correct/iu;
/**
 * Amounts of the same thing on which two people differ and nobody settled it: [{ unit, sides: [{ name, value }] }].
 * The two messages must share another word besides the unit. What one person wrote last is what they say.
 */
function numberConflicts(rows, max = 5) {
  const claims = [];
  rows.forEach((r, at) => {
    const text = digits(r.content);
    if (/\?\s*$/.test(text) || ACCEPTS.test(text) || GIVES.test(text)) return;
    for (const m of text.matchAll(/(?<![\d.:/])(\d+(?:\.\d+)?)(?![.:/]?\d)\s*-?\s*(\p{L}[\p{L}"״'׳]*|₪|%)/gu)) {
      const unit = plainWords(m[2])[0] || m[2];
      if (NOT_A_UNIT.test(m[2])) continue;
      const other = plainWords(text).filter((w) => w.length >= 3 && w !== unit);
      claims.push({ at, unit, value: String(Number(m[1])), who: r.sender_id || r.sender_name, name: displayName(r.sender_name), other });
    }
  });
  const related = (a, b) => a.unit === b.unit && a.other.some((w) => b.other.some((x) => sameStem(w, x)));
  const latest = claims.filter((c, i) => !claims.some((d, j) => j > i && d.who === c.who && related(c, d)));
  const out = []; const used = new Set();
  for (const a of latest) {
    if (used.has(a)) continue;
    const sides = [a, ...latest.filter((b) => b.at > a.at && b.who !== a.who && !used.has(b) && related(a, b))];
    const values = new Set(sides.map((s) => s.value));
    if (values.size < 2) continue;
    const end = Math.max(...sides.map((s) => s.at));
    const settled = rows.slice(end + 1).some((r) => SETTLES.test(r.content) && numbersIn(r.content).filter((n) => values.has(String(Number(n)))).length === 1);
    sides.forEach((s) => used.add(s));
    if (!settled) out.push({ unit: a.unit, sides: sides.map(({ name, value }) => ({ name, value })) });
  }
  return out.slice(0, max);
}
const conflictLine = (c) => c.sides.map((s) => `${s.name} – ${s.value}`).join(', ');
const SAYS_SO = /סות|סתיר|לא הוכרע|לא ברור|מחלוקת|לעומת|ואילו|פער|לא תואמ/;
/** The summary, with every open contradiction that it does not already present as one. */
function flagConflicts(summary, conflicts) {
  const lines = String(summary).split('\n');
  const missing = conflicts.filter((c) => !lines.some((l) => SAYS_SO.test(l) && c.sides.every((s) => numbersIn(l).some((n) => String(Number(n)) === s.value))));
  return missing.length ? `${summary.trimEnd()}\n\n### מספרים שלא הוכרעו\n${missing.map((c) => `• ${conflictLine(c)} (מקורות שונים, לא הוכרע)`).join('\n')}` : summary;
}

module.exports = { dropTranscript, dropRepeats, numberConflicts, conflictLine, flagConflicts };
