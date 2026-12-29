// What may stand under "דורש פעולה": invented messages, plain rules, no model.
const test = require('node:test');
const assert = require('node:assert');
const { gateActions, messageKind, ground, NOT_CHECKED } = require('../textfacts');

const at = (iso) => Math.floor(Date.parse(iso) / 1000);
const NOW = at('2031-03-12T10:00:00Z'); // a Wednesday
const row = (sender_name, content, when = '2031-03-11T09:00:00Z') => ({ sender_name, content, timestamp: at(when), from_me: sender_name === 'אני' ? 1 : 0 });
const ROWS = [
  row('אלמוג', 'ברקת, תוכלי להזמין את האולם עד 20.3?'),
  row('ברקת', 'כן, אני אזמין את האולם'),
  row('גפן', 'לדעתי כולם צריכים לנסוע באופניים ולא ברכב'),
  row('דקל', 'מי שרוצה מוזמן להצטרף להליכה בפארק ביום שישי'),
  row('אלמוג', 'ב-9.3 הייתה ישיבת ועד בספרייה', '2031-03-08T09:00:00Z'),
  row('גפן', 'צריך להעביר 180 שקל לקופה עד 9.3', '2031-03-07T09:00:00Z'),
  row('דקל', 'עדיין לא העבירו את התשלום לקופה'),
  row('ברקת', 'מישהו צריך להביא רמקול, עוד לא ברור מי'),
];
const gate = (lines) => gateActions(`### נושאים\n• האולם נבדק\n\nדורש פעולה:\n${lines.map((l) => `• ${l}`).join('\n')}`, ROWS, NOW);
const section = (out) => out.split('לידיעה (לא משימות):');

test('kept: a request to a named person, a task somebody took on, and one whose owner is unclear', () => {
  const out = gate(['ברקת: להזמין את האולם עד 20.3', 'להביא רמקול (לא ברור מי)']);
  assert.match(section(out)[0], /ברקת: להזמין את האולם עד 20\.3$/m);
  assert.match(section(out)[0], /להביא רמקול \(לא ברור מי\)$/m);
  assert.ok(!out.includes('לידיעה'));
});

test('an opinion and an optional invitation are told, but not as tasks', () => {
  const [todo, info] = section(gate(['ברקת: להזמין את האולם', 'לנסוע באופניים ולא ברכב', 'להצטרף להליכה בפארק ביום שישי']));
  assert.ok(!/אופניים|הליכה/.test(todo));
  assert.match(info, /אופניים.*\(דעה כללית\)/);
  assert.match(info, /הליכה.*\(הזמנה, לא חובה\)/);
});

test('an event whose date has passed is not an upcoming action; a debt that is explicitly still open is', () => {
  const [todo, info] = section(gate(['ישיבת ועד בספרייה ב-9.3', 'להעביר 180 שקל לקופה']));
  assert.match(info, /ישיבת ועד.*\(המועד עבר\)/);
  assert.match(todo, /להעביר 180 שקל לקופה/);
});

test('rejected: a task that no message mentions', () => {
  const out = gate(['לקנות מתנת פרידה לשכן מהקומה החמישית', 'ברקת: להזמין את האולם']);
  assert.ok(!out.includes('מתנת פרידה'));
  assert.ok(out.includes('להזמין את האולם'));
  assert.match(gate(['לקנות מתנת פרידה לשכן מהקומה החמישית']), /דורש פעולה: אין/);
});

test('a date or a person nobody wrote is marked, not trusted', () => {
  const out = gate(['ברקת: להזמין את האולם עד 25.3', 'נחשון: להזמין את האולם']);
  for (const l of out.split('\n').filter((x) => x.includes('להזמין'))) assert.ok(l.endsWith(NOT_CHECKED), l);
});

test('the rest of the summary is not touched, and a summary without a task list stays as it is', () => {
  const plain = '### נושאים\n• לדעת גפן כולם צריכים לנסוע באופניים\n• ישיבה ב-9.3';
  assert.strictEqual(gateActions(plain, ROWS, NOW), plain);
  assert.match(gate(['ברקת: להזמין את האולם']), /^### נושאים\n• האולם נבדק\n/);
});

test('kinds of messages', () => {
  assert.strictEqual(messageKind('לדעתי כולם צריכים למחזר יותר'), 'opinion');
  assert.strictEqual(messageKind('אתם מוזמנים לבוא לראות את התערוכה'), 'optional');
  assert.strictEqual(messageKind('כולם צריכים להביא 20 שקל עד 14.3'), 'plain'); // an amount and a date: a real demand
  assert.strictEqual(messageKind('אתם מוזמנים למסיבה, בבקשה תאשרו הגעה'), 'direct');
});

test('extraction from one message: no task out of an opinion or an invitation, a direct request stays', () => {
  const task = (text, t) => ground({ tasks: [{ text: t }] }, { text, sent: '2031-03-11' }).tasks.length;
  assert.strictEqual(task('לדעתי כולם צריכים למחזר יותר בקבוקים', 'למחזר בקבוקים'), 0);
  assert.strictEqual(task('מי שרוצה מוזמן להצטרף להליכה', 'להצטרף להליכה'), 0);
  assert.strictEqual(task('תביאי בבקשה את הרמקול', 'להביא את הרמקול'), 1);
});
