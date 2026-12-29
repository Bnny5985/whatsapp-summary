// What a model claims against what the messages say: dates, hours, sums, names, repetitions. Invented messages only, no model.
const test = require('node:test');
const assert = require('node:assert');
process.env.PRIVACY_MODE = 'local';
const f = require('../textfacts');
const chunks = require('../chunks');
const budget = require('../budget');
const { createSummarizer } = require('../summarize');
const { createBlocks } = require('../blocks');

const SENT = '2026-03-10'; // a Tuesday

test('dates: Hebrew words, numbers and weekdays; a wrong one is a conflict, a vague one is left open', () => {
  for (const [text, date, want] of [
    ['נפגש מחר בשמונה', '2026-03-11', 'match'], ['נפגש מחר בשמונה', '2026-03-12', 'conflict'], ['ומחרתיים בגן', '2026-03-12', 'match'],
    ['הפגישה ב-16.3', '2026-03-16', 'match'], ['הפגישה ב-16 למרץ', '2026-03-16', 'match'], ['הטיול 3-5.4', '2026-04-04', 'match'],
    ['ביום חמישי בערב', '2026-03-12', 'match'], ['ביום חמישי בערב', '2026-03-13', 'conflict'], ['31/2/2026', '2026-03-03', 'conflict'],
    ['אחרי החג נדבר', '2026-04-10', 'unknown'], ['תודה רבה', '2026-03-10', 'none'], ['בעוד 3 ימים', '2026-03-13', 'match'],
  ]) assert.strictEqual(f.dateSupport(text, date, SENT), want, `${text} / ${date}`);
});

test('extraction: a date nobody wrote, an invented sum, a repeated task and a task for someone else are dropped', () => {
  const text = 'אפשר להביא מחר 40 שקל לגן?';
  const r = f.ground({
    events: [{ title: 'יום הולדת', date: '2026-05-01' }, { title: 'תשלום לגן', date: '2026-03-11', start_time: '09:00' }],
    tasks: [{ text: 'להביא 40 שקל לגן', due_date: '2026-03-11' }, { text: 'להביא לגן 40 שקל' }, { text: 'להביא 90 שקל לגן' }],
  }, { text, sent: SENT, people: ['נועה בדיונית'] });
  assert.deepStrictEqual(r.events.map((e) => [e.title, e.start_time]), [['תשלום לגן', null]], 'the hour was not written');
  assert.deepStrictEqual(r.tasks.map((t) => [t.text, t.due_date]), [['להביא 40 שקל לגן', '2026-03-11']]);
  assert.strictEqual(r.dropped, 3);
  const forNoa = { sent: SENT, people: ['נועה בדיונית'] };
  assert.strictEqual(f.ground({ tasks: ['להביא עוגה'] }, { text: 'נועה, תביאי עוגה', ...forNoa }).tasks.length, 0);
  assert.strictEqual(f.ground({ tasks: ['להביא עוגה'] }, { text: 'תביא עוגה כמו של נועה', ...forNoa }).tasks.length, 1, 'only a name at the start calls someone');
  assert.strictEqual(f.ground({ tasks: ['להביא עוגה'] }, { text: 'נועהלה, תביא עוגה', ...forNoa }).tasks.length, 1, 'a longer name is another name');
  assert.deepStrictEqual(f.ground(null, { text, sent: SENT }), { events: [], tasks: [], unsure: [], dropped: 0 }, 'a broken answer adds nothing');
});

test('the same request in other words is one; other numbers make another one', () => {
  assert.ok(f.sameRequest('לשלם 250 שקל לוועד', 'לשלם לוועד 250 שקל'));
  assert.ok(!f.sameRequest('לשלם 250 שקל לוועד', 'לשלם 350 שקל לוועד'));
  const s = '## סיכום\n• לשלם לוועד\n\nדורש פעולה:\n• לשלם 250 שקל לוועד\n• לשלם לוועד 250 שקל\n• לשלם 90 שקל לוועד';
  assert.strictEqual(chunks.withoutRepeatedTodos(s), '## סיכום\n• לשלם לוועד\n\nדורש פעולה:\n• לשלם 250 שקל לוועד\n• לשלם 90 שקל לוועד');
});

test('summary lines with an hour or a sum that no message has are marked, never removed; right-to-left marks do not matter', () => {
  const rows = [{ sender_name: 'נועה', content: 'ישיבה בשמונה, לשלם \u200f1,250\u200e שקל' }];
  const out = f.markUnsupported('• ישיבה ב-20:00\n• לשלם 1250 ש"ח\n• לשלם 990 ש"ח\n• ישיבה ב-17:00', rows).split('\n');
  assert.deepStrictEqual(out.map((l) => l.includes(f.NOT_CHECKED.trim())), [false, false, true, true]);
  assert.ok(out[2].startsWith('• לשלם 990'));
});

// ---------- long conversations ----------
const NOW = Math.floor(Date.now() / 1000);
function summarizer(answer, rows, { hasRole = () => false, context = 4096 } = {}) {
  budget.reload(); budget.setLocalContext(context);
  const sent = []; const saved = [];
  const llmText = async (job) => { const messages = job.build(context); const p = messages.map((m) => m.content).join('\n'); sent.push(p); return { text: answer(p, sent.length) }; };
  const db = { blockStats: async () => [], getMessagesBetween: async () => [], getBlock: async () => null, saveBlock: async () => {}, listBlocks: async () => [], getMessagesSince: async () => rows, getRecentMessages: async () => rows, saveSummary: async (x) => { saved.push(x); } };
  const quiet = () => {};
  const blocks = createBlocks({ db, budget, llmText, events: { TZ: 'Asia/Jerusalem' }, isPrivateChat: () => false, log: quiet, logError: quiet });
  const s = createSummarizer({ db, budget, llmText, blocks, router: { filterRows: async (r) => r }, memory: { contextFor: async () => '' }, format: (r) => r.map((x) => `${x.sender_name}: ${x.content}`).join('\n'), isPrivateChat: () => false, logError: quiet, hasRole });
  return { ...s, sent, saved };
}

test('long conversation: a cancellation early on reaches the final request word for word, and the result has no doubles', async () => {
  const rows = Array.from({ length: 400 }, (_, i) => ({ sender_name: i % 2 ? 'נועה' : 'איתי', content: i === 3 ? 'הטיול לחיפה בוטל, במקום זה נפגשים ביום חמישי' : `הודעה בדיונית מספר ${i} על סידורים רגילים בבית`, timestamp: NOW })); // all in the block that is still open
  const s = summarizer(() => '## סיכום\n• הטיול לחיפה בוטל\n\nדורש פעולה:\n• להזמין מקום ליום חמישי\n• להזמין מקום ליום חמישי', rows);
  const r = await s.summarizeChat({ chat_id: 'fiction@g.us', name: 'טיול בדיוני' }, { detail: 'full' });
  assert.ok(s.sent.length > 2, 'the text was divided');
  assert.ok(s.sent.at(-1).includes('הטיול לחיפה בוטל, במקום זה נפגשים ביום חמישי'));
  assert.strictEqual(r.content.split('להזמין מקום ליום חמישי').length - 1, 1);
  assert.strictEqual(s.saved.length, 1);
});
