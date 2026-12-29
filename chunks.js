// Long texts in pieces that fit a model: splitting without losing anything, joining notes, and keeping open requests.
// Pure helpers (no database, no model). Used by blocks.js (6-hour blocks) and summarize.js (the final summary).
const { overlap, norm } = require('./partner');

/**
 * Rows in order -> parts of at most `limit` tokens. Nothing is dropped: a message longer than a whole part is cut into
 * consecutive pieces (at a space when there is one nearby).
 */
function splitRows(rows, lineOf, limit, estTokens) {
  const max = Math.max(200, limit);
  const parts = []; let cur = []; let used = 0;
  const push = (r) => {
    const t = estTokens(lineOf(r)) + 1;
    if (cur.length && used + t > max) { parts.push(cur); cur = []; used = 0; }
    cur.push(r); used += t;
  };
  for (const r of rows) {
    if (estTokens(lineOf(r)) + 1 <= max) { push(r); continue; }
    const overhead = estTokens(lineOf({ ...r, content: '' })) + 6;
    let size = Math.max(100, (max - overhead) * 2); // estTokens: two characters per token
    const text = String(r.content || '');
    for (let i = 0; i < text.length;) {
      let end = Math.min(text.length, i + size);
      if (end < text.length) { const sp = text.lastIndexOf(' ', end); if (sp > i + size / 2) end = sp + 1; }
      push({ ...r, content: `${i ? '(המשך) ' : ''}${text.slice(i, end)}` });
      i = end;
    }
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/** A part that was still too long -> two smaller ones, or null when it cannot be divided any more. */
function halve(rows) {
  if (rows.length > 1) { const h = Math.ceil(rows.length / 2); return [rows.slice(0, h), rows.slice(h)]; }
  const text = String(rows[0]?.content || '');
  if (text.length < 200) return null;
  const h = Math.ceil(text.length / 2);
  return [[{ ...rows[0], content: text.slice(0, h) }], [{ ...rows[0], content: `(המשך) ${text.slice(h)}` }]];
}

const BULLET = /^\s*(?:[•\-*·–]|\d+[.)])\s*/;
const NOTHING = /^(?:אין|לא|none|אין בקשות פתוחות|לא נמצאו)[\s.!]*$/i;

/** The open requests of a note: lines "פתוח: ..." and what is listed under "דורש פעולה:". */
function openItems(text) {
  const out = []; let inTodo = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const raw = line.trim();
    const t = raw.replace(/\*\*|__/g, '').replace(/^#{1,6}\s*/, '').replace(BULLET, '').trim();
    if (!t) continue;
    const m = /^(?:פתוח|עדיין פתוח)\s*:\s*(.+)$/.exec(t);
    if (m) { out.push(m[1].trim()); continue; }
    const todo = /^(?:דורש פעולה|נדרשת פעולה)\s*:?\s*(.*)$/.exec(t);
    if (todo) { inTodo = true; if (todo[1]) out.push(todo[1].trim()); continue; }
    if (/^#{1,6}\s/.test(raw) || (/:$/.test(t) && !BULLET.test(raw))) { inTodo = false; continue; } // the next heading
    if (inTodo) out.push(t);
  }
  return dedupe(out.filter((x) => !NOTHING.test(x) && norm(x).length > 3));
}

/** A note without its "פתוח: ..." lines (those travel in a list of their own, so that no merge can lose them). */
const withoutOpen = (text) => String(text || '').split(/\r?\n/)
  .filter((l) => !/^(?:פתוח|עדיין פתוח)\s*:/.test(l.replace(/\*\*|__/g, '').replace(BULLET, '').trim())).join('\n').trim();

const same = (a, b) => {
  const x = norm(a); const y = norm(b);
  if (x === y || (x.length > 10 && y.length > 10 && (x.includes(y) || y.includes(x)))) return true;
  // The same request in other words. Different numbers (hours, amounts) mean different requests.
  const nums = (t) => (String(t).match(/\d+/g) || []).join(',');
  return nums(a) === nums(b) && overlap(a, b) >= 0.8 && overlap(b, a) >= 0.8;
};
/** Without repetitions, in order; the longer wording is kept. */
function dedupe(items) {
  const out = [];
  for (const x of items) {
    const i = out.findIndex((y) => same(x, y));
    if (i < 0) out.push(x); else if (x.length > out[i].length) out[i] = x;
  }
  return out;
}
/** A summary whose "דורש פעולה" list does not say the same thing twice. Every other line stays exactly as it is. */
function withoutRepeatedTodos(text) {
  const seen = []; let inTodo = false;
  return String(text).split('\n').filter((line) => {
    const raw = line.trim();
    const t = raw.replace(/\*\*|__/g, '').replace(/^#{1,6}\s*/, '').replace(BULLET, '').trim();
    if (/^(?:דורש פעולה|נדרשת פעולה)\s*:?/.test(t)) { inTodo = true; return true; }
    if (/^#{1,6}\s/.test(raw) || (/:$/.test(t) && !BULLET.test(raw))) inTodo = false;
    if (!inTodo || !BULLET.test(raw) || !t) return true;
    if (seen.some((x) => same(x, t))) return false;
    seen.push(t);
    return true;
  }).join('\n');
}
/** The items a text does not mention. */
const missingFrom = (items, text) => items.filter((x) => !String(text).split(/\r?\n/).some((l) => overlap(x, l) >= 0.6));

/** "2, 5" -> [2, 5]; "0" -> []; anything else than numbers -> null (the answer is not used). */
function readNumbers(text, max) {
  const t = String(text || '').trim();
  if (!/^\d+(?:\s*[,\s]\s*\d+)*\s*\.?$/.test(t)) return null;
  return [...new Set(t.match(/\d+/g).map(Number))].filter((n) => n >= 1 && n <= max);
}

/** Notes in order -> groups that fit one request; at least two in a group, so that every round makes the list shorter. */
function groupNotes(notes, limit, estTokens) {
  const groups = []; let cur = []; let used = 0;
  for (const n of notes) {
    const t = estTokens(n) + 2;
    if (cur.length >= 2 && used + t > limit) { groups.push(cur); cur = []; used = 0; }
    cur.push(n); used += t;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

module.exports = { splitRows, halve, openItems, withoutOpen, withoutRepeatedTodos, dedupe, missingFrom, readNumbers, groupNotes };
