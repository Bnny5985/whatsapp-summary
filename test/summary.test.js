// Summaries on a stand-in for the local model. Fictional messages only; no server, no model, no network.
const test = require('node:test');
const assert = require('node:assert');
delete process.env.LLM_CONTEXT_TOKENS;
process.env.PRIVACY_MODE = 'local';
const budget = require('../budget');
const { createLLM } = require('../providers');
const { createSummarizer } = require('../summarize');
const { createBlocks } = require('../blocks');
const text = require('../llmtext');

const NOW = Math.floor(Date.now() / 1000);
const CHAT = { chat_id: 'fiction@g.us', name: 'ועד הבניין הבדיוני', is_group: 1 };
const ROWS = ['ישיבת ועד ביום ראשון בשמונה', 'נועה תביא את החשבוניות', 'המעלית תתוקן ביום שלישי', 'צריך לשלם 250 שקל עד סוף החודש', 'אני אזמין את הטכנאי', 'תודה לכולם']
  .map((content, i) => ({ sender_name: i === 4 ? 'אני' : 'דמות בדיונית', content, timestamp: NOW - 600 + i }));
const GOOD = '## סיכום\n### ועד הבית\n• ישיבה ביום ראשון ב-20:00\n• המעלית תתוקן ביום שלישי\n\nדורש פעולה: לשלם 250 ש"ח';
const reply = (content, finish_reason = 'stop', extra = {}) => ({ choices: [{ message: { content, ...extra }, finish_reason }] });

function setup(answers, { model = 'dicta-instruct', rows = ROWS, context = null, db: dbExtra = {} } = {}) {
  budget.reload();
  const sent = []; const saved = []; const logs = [];
  const openai = { chat: { completions: { create: async (req) => { sent.push(req); const a = answers[Math.min(sent.length, answers.length) - 1]; if (a instanceof Error) throw a; return a; } } } };
  const log = (...a) => logs.push(a.join(' '));
  const llm = createLLM({ openai, localModel: () => model, contextOf: async () => context, log, logError: log });
  const llmText = (job) => llm.run({ stop: text.STOP_SEQUENCES, ...job });
  const blocksDb = { blockStats: async () => [], getMessagesBetween: async () => [], getBlock: async () => null, saveBlock: async () => {}, listBlocks: async () => [], ...dbExtra };
  const events = { TZ: 'Asia/Jerusalem' };
  const blocks = createBlocks({ db: blocksDb, budget, llmText, events, isPrivateChat: () => false, log, logError: log });
  const s = createSummarizer({ db: { getMessagesSince: async () => rows, getRecentMessages: async () => rows, saveSummary: async (x) => { saved.push(x); } }, budget, llmText, blocks,
    router: { filterRows: async (r) => r }, memory: { contextFor: async () => '' }, format: (r) => r.map((x) => `${x.sender_name}: ${x.content}`).join('\n'), isPrivateChat: () => false, logError: log, modelName: () => model,
    prepare: async () => budget.setLocalContext(context) });
  return { ...s, sent, saved, logs };
}
const promptOf = (req) => req.messages.map((m) => m.content).join('\n');

test('the prompt carries the messages themselves, and a full summary with headings is kept whole', async () => {
  const s = setup([reply(GOOD)]);
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  assert.strictEqual(r.content, GOOD);
  for (const row of ROWS) assert.ok(promptOf(s.sent[0]).includes(row.content), row.content);
  assert.deepStrictEqual(s.saved.map((x) => x.content), [GOOD]);
});

test('regression: no stop sequence ends a summary at its first Markdown heading', async () => {
  const s = setup([reply(GOOD)]);
  await s.summarizeChat(CHAT, { detail: 'full' });
  for (const stop of s.sent[0].stop) assert.ok(!GOOD.includes(stop), JSON.stringify(stop));
  assert.ok(!s.sent[0].stop.includes('\n###') && !s.sent[0].stop.includes('\nAI:'));
});

test('regression: a thinking model gets room for its thinking on top of the answer, within the context', async () => {
  const s = setup([reply(GOOD)], { model: 'qwen3.5-4b' });
  await s.summarizeChat(CHAT, { detail: 'full' });
  assert.ok(s.sent[0].max_tokens >= 1957 + 900, `max_tokens ${s.sent[0].max_tokens}`); // ~1957 tokens were needed in the field
  assert.ok(budget.estTokens(promptOf(s.sent[0])) + s.sent[0].max_tokens <= budget.CONTEXT_TOKENS);
  const plain = setup([reply(GOOD)]);
  await plain.summarizeChat(CHAT, { detail: 'full' });
  assert.ok(plain.sent[0].max_tokens < s.sent[0].max_tokens, 'a model that does not think is not given more');
});

test('only thinking, no answer: one retry with more room; the thinking itself is never shown', async () => {
  const s = setup([reply('', 'length', { reasoning_content: 'סוד' }), reply(`<think>סוד</think>${GOOD}`)], { model: 'renamed-model' });
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  assert.strictEqual(r.content, GOOD);
  assert.strictEqual(s.sent.length, 2);
  assert.ok(s.sent[1].max_tokens >= s.sent[0].max_tokens + 2000);
  await s.summarizeChat(CHAT, { detail: 'full' });
  assert.ok(s.sent[2].max_tokens > s.sent[0].max_tokens, 'remembered: the next request has the room at once');
});

for (const [name, bad, code] of [
  ['a bare title', reply('## סיכום השיחה'), 'heading_only'], ['a title and an introduction', reply('**סיכום**\nהנה סיכום השיחה:'), 'heading_only'],
  ['an empty answer', reply(''), 'empty'], ['an answer that was cut off', reply('• ישיבה ביום ראשון\n• המעלית תת', 'length'), 'cut'],
]) {
  test(`${name}: a limited number of tries, then a clear error; nothing is saved and nothing of the chat is logged`, async () => {
    const s = setup([bad]);
    await assert.rejects(s.summarizeChat(CHAT, { detail: 'full' }), (e) => e instanceof text.LlmError && e.code === code && /[א-ת]/.test(e.message));
    if (code === 'cut') assert.ok(s.sent.length > 2 && s.sent.length <= 16, `${s.sent.length}`); // divided into smaller parts first
    else assert.strictEqual(s.sent.length, 2);
    assert.deepStrictEqual(s.saved, []);
    for (const row of ROWS) assert.ok(!s.logs.join('\n').includes(row.content));
    assert.ok(!s.logs.join('\n').includes('ישיבה'));
  });
  test(`${name}, then a good answer: the good one is saved`, async () => {
    const s = setup([bad, reply(GOOD)]);
    await s.summarizeChat(CHAT, { detail: 'full' });
    assert.deepStrictEqual(s.saved.map((x) => x.content), [GOOD]);
  });
}

test('a model that is not there: a clear error at once, without a second long wait', async () => {
  const s = setup([Object.assign(new Error('Connection error.'), { cause: { code: 'ECONNREFUSED' } })]);
  await assert.rejects(s.summarizeChat(CHAT), (e) => e.code === 'offline');
  assert.strictEqual(s.sent.length, 1);
  assert.deepStrictEqual(s.saved, []);
});

test('LM Studio loaded the model with a small context: prompt and answer fit in what is really there', async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ sender_name: 'דמות', content: `הודעה בדיונית מספר ${i} על סידורים`, timestamp: NOW - 100 + i }));
  const s = setup([reply(GOOD)], { rows: many, context: 4096, model: 'qwen3.5-4b' });
  await s.summarizeChat(CHAT, { detail: 'short' });
  const req = s.sent[s.sent.length - 1];
  assert.ok(budget.estTokens(promptOf(req)) + req.max_tokens <= 4096 + 100, `${budget.estTokens(promptOf(req))} + ${req.max_tokens}`);
  assert.ok(promptOf(req).includes('מספר 59'), 'the newest message is there');
});

test('one message longer than the whole context is shortened, never dropped', async () => {
  const s = setup([reply(GOOD)], { rows: [{ sender_name: 'דמות', content: `פתיחה בדיונית ${'מילה '.repeat(20000)}`, timestamp: NOW - 5 * 86400 }] });
  await s.summarizeChat(CHAT);
  assert.ok(promptOf(s.sent[0]).includes('פתיחה בדיונית'));
});

test('time blocks: a bare title is never kept, an old bad one is redone, and a missing block is said out loud', async () => {
  const start = NOW - (NOW % 21600) - 3 * 21600;
  const kept = [];
  const long = ROWS.map((r) => ({ ...r, content: `${r.content} ${'פירוט '.repeat(900)}` }));
  const s = setup([reply('## כותרת'), reply('## כותרת'), reply('• ישיבה ביום ראשון'), reply(GOOD)], { rows: long, db: {
    blockStats: async () => [{ idx: 1 }, { idx: 2 }], getMessagesBetween: async () => ROWS.map((r) => ({ ...r, timestamp: start })),
    getBlock: async () => ({ message_count: ROWS.length, last_ts: start, content: '## סיכום' }), saveBlock: async (b) => { kept.push(b.content); },
  } });
  const r = await s.summarizeChat(CHAT, { detail: 'full' });
  assert.deepStrictEqual(kept, ['• ישיבה ביום ראשון']);
  assert.match(r.content, /פרק זמן אחד לא סוכם/);
});

test('summaries saved by an older version: a bare title counts as missing', () => {
  assert.strictEqual(text.usableSummary({ content: '## סיכום השיחה' }), null);
  assert.strictEqual(text.usableSummary({ content: 'לא התקבל סיכום מהמודל.' }), null);
  assert.ok(text.usableSummary({ content: GOOD }));
  assert.ok(text.usableSummary({ content: '• הישיבה נדחתה' }));
  assert.ok(!text.usableSummary(undefined));
});

test('addresses: every common way to write a local server ends in /v1; model list only from this computer', async () => {
  for (const u of ['http://127.0.0.1:1234', '127.0.0.1:1234', 'http://127.0.0.1:1234/', 'http://127.0.0.1:1234/v1/', 'http://127.0.0.1:1234/v1/chat/completions']) assert.strictEqual(text.normalizeBaseUrl(u), 'http://127.0.0.1:1234/v1');
  const asked = [];
  const fetchImpl = async (u) => { asked.push(u); return new Response(JSON.stringify(u.endsWith('/api/v0/models') ? { data: [{ id: 'a', state: 'loaded', loaded_context_length: 4096 }] } : { data: [{ id: 'a' }, { id: 'text-embed-x' }] })); };
  const r = await text.listLocalModels('http://localhost:1234', { fetchImpl });
  assert.deepStrictEqual(r.models, [{ id: 'a', loaded: true, context: 4096, max_context: null }]);
  await assert.rejects(text.listLocalModels('http://192.0.2.1:1234', { fetchImpl }));
  assert.strictEqual(asked.length, 2);
  await assert.rejects(text.listLocalModels('http://localhost:1234', { fetchImpl: async () => new Response('{"error":"Unexpected endpoint"}') }), (e) => e.code === 'bad_endpoint');
});
