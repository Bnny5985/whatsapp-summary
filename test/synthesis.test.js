// The full summary is a synthesis: no transcript, every fact once, contradictions said out loud, no loops. Invented messages, no model.
const test = require('node:test');
const assert = require('node:assert');
delete process.env.LLM_CONTEXT_TOKENS;
process.env.PRIVACY_MODE = 'local';
const text = require('../llmtext');
const syn = require('../synthesis');
const { gateActions } = require('../textfacts');
const budget = require('../budget');
const { createLLM } = require('../providers');
const { createSummarizer } = require('../summarize');
const { createBlocks } = require('../blocks');

const NOW = Math.floor(Date.now() / 1000);
const CHAT = { chat_id: 'market@g.us', name: 'יריד בדיוני', is_group: 1 };
const say = (list) => list.map(([sender_name, content], i) => ({ sender_name, sender_id: `${sender_name}@lid`, content, from_me: 0, timestamp: NOW - 3600 + i * 60 }));
const ROWS = say([
  ['דנה', 'ספרתי 120 יחידות במחסן הצפוני'], ['רון', 'לפי הרשימה שלי יש 95 יחידות במחסן'], ['גפן', 'ההובלה תגיע ביום שלישי בבוקר'], ['דנה', 'אני אזמין שולחנות מתקפלים'],
  ['רון', 'אולי כדאי להוסיף שלט בכניסה'], ['גפן', 'מחיר הדוכן נקבע על 340 שקל'], ['דנה', 'המטבח נסגר מוקדם היום'], ['רון', 'החניה פתוחה לכל המשתתפים'],
  ['גפן', 'קיבלנו אישור מהעירייה'], ['דנה', 'הכרזות כבר הודפסו'], ['רון', 'המוזיקה תתחיל אחרי הפתיחה'], ['גפן', 'הגנרטור נבדק ועובד'],
]);
const LOG = ROWS.map((r) => `[10:00] ${r.sender_name}: ${r.content}`).join('\n');
const GOOD = '### מלאי\n• דנה ספרה 120 יחידות, ואצל רון רשומות 95 יחידות - סותר, לא הוכרע\n### לוגיסטיקה\n• ההובלה תגיע ביום שלישי בבוקר\n• מחיר הדוכן הוא 340 שקל\n\nדורש פעולה:\n• דנה: להזמין שולחנות מתקפלים';
const reply = (content, finish_reason = 'stop') => ({ choices: [{ message: { content }, finish_reason }] });

function setup(answers, rows = ROWS) {
  budget.reload();
  const sent = []; const saved = []; const quiet = () => {};
  const openai = { chat: { completions: { create: async (req) => { sent.push(req); return answers[Math.min(sent.length, answers.length) - 1]; } } } };
  const llm = createLLM({ openai, localModel: () => 'dicta-instruct', contextOf: async () => 16384, log: quiet, logError: quiet });
  const llmText = (job) => llm.run({ stop: text.STOP_SEQUENCES, ...job });
  const blocks = createBlocks({ db: { blockStats: async () => [], getMessagesBetween: async () => [], getBlock: async () => null, saveBlock: async () => {} }, budget, llmText, events: { TZ: 'Asia/Jerusalem' }, isPrivateChat: () => false, log: quiet, logError: quiet });
  const s = createSummarizer({ db: { getMessagesSince: async () => rows, getRecentMessages: async () => rows, saveSummary: async (x) => { saved.push(x); } }, budget, llmText, blocks,
    router: { filterRows: async (r) => r }, memory: { contextFor: async () => '' }, format: (r) => r.map((x) => `${x.sender_name}: ${x.content}`).join('\n'), isPrivateChat: () => false, logError: quiet, prepare: async () => budget.setLocalContext(16384) });
  return { ...s, sent, saved };
}

test('emoji loops: recognized in an answer, shortened in what a model reads; a normal row of emoji is fine', () => {
  assert.strictEqual(text.summaryProblem(`• ישיבה ביום ראשון ${'🎉'.repeat(40)}`), 'repeat');
  assert.strictEqual(text.summaryProblem(`• ישיבה ביום ראשון ${'👩‍👧 '.repeat(20)}`), 'repeat');
  assert.strictEqual(text.summaryProblem(`• ישיבה ${'ביום ראשון '.repeat(12)}`), 'repeat');
  assert.strictEqual(text.summaryProblem(`• ישיבה ביום ראשון\n${'• תודה לכולם על העזרה\n'.repeat(6)}`), 'repeat');
  assert.strictEqual(text.summaryProblem('• ישיבה ביום ראשון 🎉🎉🎉\n----------------------'), null);
  assert.strictEqual(text.collapseEmoji(`מזל טוב ${'🎉'.repeat(50)} לדנה`), 'מזל טוב 🎉🎉🎉 לדנה');
  assert.strictEqual(text.collapseEmoji('שלום 🙂🙂 לכם'), 'שלום 🙂🙂 לכם');
  assert.strictEqual(text.answerProblem({ text: '🔥'.repeat(300), finish: 'length' }), 'repeat', 'also for jobs without a check of their own');
});

test('an answer with fields or copied instructions inside it is refused', () => {
  assert.strictEqual(text.summaryProblem('הנה התוצאה:\n{"questions":[{"chat":"א"}]}'), 'bad_json');
  assert.strictEqual(text.summaryProblem('• כל עובדה מופיעה פעם אחת בלבד\n• מקורות סותרים: כתוב את שניהם'), 'echo');
});

test('a transcript before the summary is taken out, and a figure that only it had is kept with its speaker', () => {
  const r = syn.dropTranscript(`${LOG}\n\n${GOOD.replace('\n• מחיר הדוכן הוא 340 שקל', '')}`, ROWS);
  assert.strictEqual(r.transcript, false);
  assert.ok(!r.text.includes('[10:00]') && !r.text.includes('המטבח נסגר'));
  assert.match(r.text, /גפן: מחיר הדוכן נקבע על 340 שקל/);
  assert.ok(r.text.includes('### לוגיסטיקה'));
  assert.strictEqual(syn.dropTranscript(LOG, ROWS).transcript, true);
  assert.deepStrictEqual(syn.dropTranscript(GOOD, ROWS), { text: GOOD, transcript: false });
});

test('repeated points are written once; other people, other numbers and a "not" are other facts', () => {
  const s = '### מלאי\n• דנה ספרה 120 יחידות במחסן\n• רון ספר 120 יחידות במחסן\n• דנה ספרה 95 יחידות במחסן\n• הישיבה לא תתקיים ביום ראשון\n• הישיבה תתקיים ביום ראשון\n### סיכום\n• דנה ספרה 120 יחידות במחסן.\n\nדורש פעולה:\n• דנה: לספור 120 יחידות במחסן';
  assert.strictEqual(syn.dropRepeats(s), s.replace('\n### סיכום\n• דנה ספרה 120 יחידות במחסן.', ''));
});

test('different numbers of two people for the same thing: found, unless somebody settled it', () => {
  const found = syn.numberConflicts(ROWS);
  assert.strictEqual(found.length, 1);
  assert.deepStrictEqual(found[0].sides.map((s) => [s.name, s.value]), [['דנה', '120'], ['רון', '95']]);
  assert.deepStrictEqual(syn.numberConflicts([...ROWS, ...say([['דנה', 'טעות שלי, 95']]).map((r) => ({ ...r, timestamp: NOW }))]), []);
  assert.deepStrictEqual(syn.numberConflicts(say([['דנה', 'יש 5 ילדים בגן'], ['רון', 'קניתי 3 ילדים מפלסטיק']])), [], 'nothing in common');
  assert.deepStrictEqual(syn.numberConflicts(say([['דנה', 'אני אביא 3 עוגות למסיבה'], ['רון', 'אני אביא 2 עוגות למסיבה']])), [], 'two contributions');
  assert.deepStrictEqual(syn.numberConflicts(say([['דנה', 'נפגשים ב-10 בבוקר בגן'], ['רון', 'נגיע ב-11 בבוקר לגן']])), [], 'hours are not amounts');
});

test('full summary: asked for as a synthesis; a transcript alone is tried again; one-sided numbers are flagged', async () => {
  const s = setup([reply(LOG), reply(GOOD.replace('• דנה ספרה 120 יחידות, ואצל רון רשומות 95 יחידות - סותר, לא הוכרע', '• יש 120 יחידות'))]);
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  assert.strictEqual(s.sent.length, 2);
  const prompt = s.sent[0].messages.map((m) => m.content).join('\n');
  assert.match(prompt, /לא תמלול/); assert.match(prompt, /דנה – 120/);
  assert.match(r.content, /דנה – 120.*רון – 95.*לא הוכרע/);
  assert.strictEqual((await setup([reply(GOOD)]).summarizeChat(CHAT, { detail: 'full' })).content, GOOD, 'a good summary is not touched');
});

test('a loop in every answer: a clear error, nothing is saved', async () => {
  const s = setup([reply(`• ישיבה ${'🎉'.repeat(200)}`, 'length')]);
  await assert.rejects(s.summarizeChat(CHAT, { detail: 'full' }), (e) => e.code === 'repeat');
  assert.deepStrictEqual(s.saved, []);
});

test('tasks: a suggestion is not a commitment, and a task put on somebody who did not take it is marked', () => {
  const out = gateActions('דורש פעולה:\n• להוסיף שלט בכניסה\n• דנה: להזמין שולחנות מתקפלים\n• גפן: להזמין שולחנות מתקפלים', ROWS, NOW);
  const [todo, info] = out.split('לידיעה');
  assert.ok(!todo.includes('שלט') && info.includes('שלט'));
  const lines = todo.split('\n');
  assert.ok(!lines.find((l) => l.includes('דנה:')).includes('לא אומת'));
  assert.ok(lines.find((l) => l.includes('גפן:')).includes('לא אומת'));
});
