// Ordinary and long conversations on a stand-in model that really stops at max_tokens, like llama.cpp does.
// Every message here is invented. No server, no model, no network, no user data.
const test = require('node:test');
const assert = require('node:assert');
delete process.env.LLM_CONTEXT_TOKENS;
delete process.env.LLM_ANSWER_TOKENS;
process.env.PRIVACY_MODE = 'local';
const budget = require('../budget');
const { createLLM } = require('../providers');
const { createSummarizer } = require('../summarize');
const { createBlocks } = require('../blocks');
const text = require('../llmtext');

const NOW = Math.floor(Date.now() / 1000);
const CHAT = { chat_id: 'invented@g.us', name: 'טיול כיתה בדיוני', is_group: 1 };
const PEOPLE = ['אלמוג', 'ברקת', 'גפן', 'דקל', 'אני'];
const TOPICS = ['האוטובוס יוצא מהחניון הצפוני', 'רשימת הציוד עוד לא סגורה', 'הכריכים יגיעו מהמאפייה', 'המדריכה אישרה את המסלול', 'יש שני ילדים עם אלרגיה', 'המפתח של המחסן אצל השומר'];
const LONG = ' ופירטתי כאן את כל מה שסיכמנו עם ההורים, כולל מי מגיע, מה מביאים, איפה נפגשים ומה עושים אם יורד גשם'.repeat(3);
/** 55 messages; `#n#` marks each one so that the test can see which of them a request carried. */
const conversation = (n, long) => Array.from({ length: n }, (_, i) => ({
  sender_name: PEOPLE[i % PEOPLE.length], from_me: i % PEOPLE.length === 4 ? 1 : 0, timestamp: NOW - 3600 + i * 60,
  content: `#${i}# ${TOPICS[i % TOPICS.length]}${long || (long === null && i % 4 === 0) ? LONG : ''}`,
}));
const marks = (s) => [...new Set((s.match(/#\d+#/g) || []))];
const promptOf = (req) => req.messages.map((m) => m.content).join('\n');
const sizeOf = (req) => budget.estTokens(promptOf(req));

/**
 * perMessage: tokens the model wants to write for every message (or note line) it reads. More than max_tokens = it is cut off there.
 * Whatever it writes repeats the marks it read, so nothing can get lost unseen.
 */
function model({ perFinal = 100, perNote = 30, finish = null, cutIf = () => false } = {}) {
  return (req) => {
    const p = promptOf(req); const seen = marks(p);
    if (/החזר רק את המספרים/.test(p)) return { text: '0', finish: 'stop' };
    const note = req.messages[0].content.includes('קטעים');
    const need = Math.max(20, seen.length * (note ? perNote : perFinal));
    if (cutIf(req, note) || need > req.max_tokens) return { text: `• ${seen.slice(0, 2).join(' ')} המשפט הזה נקט`, finish: finish === undefined ? undefined : 'length' };
    return { text: `${note ? '' : '### נושאים\n'}${seen.map((m) => `• עניין ${m}`).join('\n')}`, finish: 'stop' };
  };
}

function setup(answer, { rows, context = 16384, name = 'dicta-instruct', memory = '' } = {}) {
  budget.reload();
  const sent = []; const saved = []; const logs = []; const asked = [];
  const openai = { chat: { completions: { create: async (req) => {
    sent.push(req);
    const a = answer(req, sent.length);
    if (a instanceof Error) throw a;
    return { choices: [{ message: { content: a.text }, ...(a.finish === undefined ? {} : { finish_reason: a.finish }) }] };
  } } } };
  const log = (...a) => logs.push(a.join(' '));
  const llm = createLLM({ openai, localModel: () => name, contextOf: async () => context, log, logError: log });
  const llmText = (job) => llm.run({ stop: text.STOP_SEQUENCES, ...job });
  const blocks = createBlocks({ db: { blockStats: async () => [], getMessagesBetween: async () => [], getBlock: async () => null, saveBlock: async () => {} }, budget, llmText, events: { TZ: 'Asia/Jerusalem' }, isPrivateChat: () => false, log, logError: log, modelName: () => name });
  const s = createSummarizer({ db: { getMessagesSince: async () => rows, getRecentMessages: async () => rows, saveSummary: async (x) => { saved.push(x); } }, budget, llmText, blocks,
    router: { filterRows: async (r) => r }, memory: { contextFor: async (c, o) => { asked.push(o); return memory; } }, format: (r) => r.map((x) => `${x.sender_name}: ${x.content}`).join('\n'),
    isPrivateChat: () => false, logError: log, modelName: () => name, prepare: async () => budget.setLocalContext(context) });
  return { ...s, sent, saved, logs, asked };
}
const complete = (s, rows, content) => {
  for (const r of rows) assert.ok(content.includes(marks(r.content)[0]), `message ${marks(r.content)[0]} is in the result`);
  assert.ok(!content.includes('נקט'), 'no half answer in the result');
  assert.strictEqual(s.saved.length, 1);
};
const fits = (s, context) => { for (const r of s.sent) assert.ok(sizeOf(r) + r.max_tokens <= context, `${sizeOf(r)} + ${r.max_tokens} > ${context}`); };

for (const [kind, long] of [['short', false], ['long', true], ['short and long', null]]) {
  for (const context of [16384, 8192]) {
    test(`55 ${kind} messages, context ${context}: a whole summary, every request inside the context`, async () => {
      const rows = conversation(55, long);
      const s = setup(model(), { rows, context });
      const r = await s.summarizeChat(CHAT, { detail: 'full' });
      complete(s, rows, r.content);
      fits(s, context);
      assert.ok(s.sent.length <= 30, `${s.sent.length} requests`);
    });
  }
}

test('regression, beta 6: an answer cut at 1500 and again at 2400 tokens is no longer the end', async () => {
  const rows = conversation(55, false);
  const s = setup(model({ perFinal: 60 }), { rows }); // about 3300 tokens are needed; the context has room for them
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  complete(s, rows, r.content);
  assert.ok(s.sent.length <= 3, 'more room was enough: nothing had to be divided');
  assert.ok(s.sent.at(-1).max_tokens > 2400);
});

test('the model never finishes a request with more than 14 messages: divided by itself, only the failing part is asked again', async () => {
  const rows = conversation(55, false);
  const s = setup(model({ cutIf: (req) => marks(promptOf(req)).length > 14 }), { rows });
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  complete(s, rows, r.content);
  const good = s.sent.filter((q) => { const n = marks(promptOf(q)).length; return n > 0 && n <= 14; }).map(promptOf);
  assert.strictEqual(new Set(good).size, good.length, 'a part that is done is not asked for a second time');
  assert.ok(s.sent.length <= 40, `${s.sent.length} requests`);
});

test('the last request is always cut: the finished parts themselves are the summary, never half an answer', async () => {
  const rows = conversation(55, false);
  const s = setup(model({ cutIf: (req, note) => !note }), { rows });
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  complete(s, rows, r.content);
  assert.match(r.content, /^### /m, 'the parts keep their time range as a heading');
});

test('joining notes is cut: the notes stay as they are', async () => {
  const rows = conversation(400, false);
  const s = setup(model({ cutIf: (req) => /אחד אותם לסיכום אחד/.test(promptOf(req)) }), { rows, context: 8192 });
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  complete(s, rows, r.content);
});

test('one part cannot be summarized: the others are kept, and the gap is said out loud', async () => {
  const rows = conversation(55, false);
  const own = (req) => promptOf(req).replace(/הקשר קצר[^\n]*\n[\s\S]*?\n\n/, ''); // without the few lines of the part before it
  const s = setup(model({ cutIf: (req, note) => !note || own(req).includes('#30#') }), { rows });
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  assert.match(r.content, /פרק זמן אחד לא סוכם/);
  for (const m of ['#0#', '#29#', '#31#', '#54#']) assert.ok(r.content.includes(m), m);
});

test('no finish reason at all counts as cut off, never as a whole answer', async () => {
  const rows = conversation(20, false);
  const s = setup(() => ({ text: '• חצי תשו', finish: undefined }), { rows });
  await assert.rejects(s.summarizeChat(CHAT, { detail: 'full' }), (e) => e.code === 'cut');
  assert.deepStrictEqual(s.saved, []);
});

test('a model that is always cut off: a limited number of requests, nothing saved, and no advice to choose a shorter range', async () => {
  const s = setup(() => ({ text: '• חצי', finish: 'length' }), { rows: conversation(55, true) });
  await assert.rejects(s.summarizeChat(CHAT, { detail: 'full' }), (e) => e.code === 'cut' && !/טווח/.test(e.message));
  assert.ok(s.sent.length <= 24, `${s.sent.length} requests`);
  assert.deepStrictEqual(s.saved, []);
});

test('every summary stands alone: nothing of an earlier one is sent, and memory is the explicit one of this chat, and short', async () => {
  const rows = conversation(55, false);
  const s = setup(model({ perFinal: 20 }), { rows, memory: `זיכרון ${'מילה '.repeat(9000)}` });
  await s.summarizeChat(CHAT, { detail: 'full' });
  const first = s.sent.length;
  await s.summarizeChat(CHAT, { detail: 'full' });
  assert.deepStrictEqual(s.sent.slice(first).map(promptOf), s.sent.slice(0, first).map(promptOf));
  for (const q of s.sent) assert.deepStrictEqual(q.messages.map((m) => m.role), ['system', 'user']);
  assert.ok(sizeOf(s.sent[0]) < 5000, `${sizeOf(s.sent[0])}`);
  assert.ok(s.asked.every((o) => o?.explicitOnly === true));
});

test('cancel between parts stops at once', async () => {
  const stop = new AbortController();
  const s = setup((req, n) => { if (n === 3) stop.abort(); return { text: '• חצי', finish: 'length' }; }, { rows: conversation(55, false) });
  await assert.rejects(s.summarizeChat(CHAT, { detail: 'full', signal: stop.signal }), (e) => e.code === 'cancelled');
  assert.strictEqual(s.sent.length, 3);
});
