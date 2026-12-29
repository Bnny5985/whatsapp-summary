// Keeps every prompt inside the model's context window (LM Studio "Context Length").
// Hebrew costs roughly one token per 2 characters, so we count conservatively.
// Set LLM_CONTEXT_TOKENS in .env to the Context Length you set for the model in LM Studio.

const CHARS_PER_TOKEN = 2;
const { mayThink } = require('./llmtext');
const setting = (name, min, max) => { // empty or unusable = null (the default is used)
  const n = Number(String(process.env[name] ?? '').trim() || NaN);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : null;
};

// The context of the main local model. It starts from the settings and is corrected to what the model was really loaded
// with (setLocalContext): LM Studio often loads 4096 whatever we assumed. Always read it as budget.CONTEXT_TOKENS.
let configuredContext = setting('LLM_CONTEXT_TOKENS', 2048, 131072);
const WORKING_CONTEXT = 16384; // a summary gains little from more, and every extra token costs time and memory
let contextTokens = configuredContext ?? 8192;
/** The settings changed while running (another local engine). */
function reload() { configuredContext = setting('LLM_CONTEXT_TOKENS', 2048, 131072); contextTokens = configuredContext ?? 8192; }
/** actual = tokens the model is loaded with, or null when unknown. An explicit setting is a ceiling, never a promise. */
function setLocalContext(actual) {
  if (Number.isInteger(actual) && actual >= 1024) contextTokens = Math.min(actual, configuredContext ?? WORKING_CONTEXT);
  return contextTokens;
}

// Length of an organized summary (LLM_ANSWER_TOKENS), never more than a third of the context.
const ANSWER_SETTING = setting('LLM_ANSWER_TOKENS', 300, 16000);
const answerTokens = (context = contextTokens) => Math.min(ANSWER_SETTING ?? 1500, Math.floor(context / 3));
// Extra output room for models that "think" before they answer (LLM_REASONING_TOKENS; default: only for such models).
// A 4B thinking model was seen to spend ~2000 tokens before its first visible word.
const REASONING_SETTING = setting('LLM_REASONING_TOKENS', 0, 32000);
const reasoningTokens = (model, context = contextTokens) => Math.min(REASONING_SETTING ?? (mayThink(model) ? 2048 : 0), Math.floor(context / 3));

const estTokens = (text) => Math.ceil(String(text || '').length / CHARS_PER_TOKEN);

// Hebrew sometimes needs more tokens than we estimate, and the chat template adds a few: this much is never planned for.
const SAFETY_TOKENS = 256;
const estMessages = (messages) => messages.reduce((n, m) => n + estTokens(typeof m.content === 'string' ? m.content : '') + 8, 0);
/** What the answer may use: prompt + thinking + answer + safety margin = the context. */
const outputRoom = ({ context = contextTokens, prompt = 0, thinking = 0 } = {}) => Math.max(0, context - prompt - thinking - SAFETY_TOKENS);

// How many tokens are left for message history, after the answer, instructions and memory.
function historyBudget({ answerTokens = 600, fixedText = '', context = contextTokens } = {}) {
  return Math.max(800, context - answerTokens - estTokens(fixedText) - 350);
}

// Newest lines first until the budget is full; returned in the original (chronological) order.
function fitNewest(rows, lineOf, maxTokens) {
  const out = [];
  let used = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const t = estTokens(lineOf(rows[i])) + 1;
    if (used + t > maxTokens) break;
    used += t;
    out.push(rows[i]);
  }
  return out.reverse();
}

// For questions: the lines that match the question best, plus the newest ones, within the budget.
const PREFIX = /^[והשבלמכ]{1,2}(?=[֐-׿]{2,})/;
function words(text) {
  return String(text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .map((w) => w.replace(PREFIX, ''))
    .filter((w) => w.length >= 2 && !STOP.has(w));
}
const STOP = new Set(['מה', 'מי', 'מתי', 'איפה', 'איך', 'למה', 'של', 'את', 'על', 'עם', 'זה', 'זו', 'היא', 'הוא', 'אני', 'יש', 'לא', 'כן', 'גם', 'רק', 'או', 'אם', 'כל', 'עוד', 'כבר', 'the', 'a', 'to']);

function fitRelevant(rows, question, lineOf, maxTokens, { boost = () => 0 } = {}) {
  const q = new Set(words(question));
  const scored = rows.map((r, i) => {
    const w = words(lineOf(r));
    let s = 0;
    for (const x of w) if (q.has(x)) s += 2;
    s += boost(r);
    s += (i / rows.length) * 1.5; // a little preference for newer lines
    return { r, i, s };
  });
  scored.sort((a, b) => b.s - a.s);
  const keep = new Set();
  let used = 0;
  for (const x of scored) {
    const t = estTokens(lineOf(x.r)) + 1;
    if (used + t > maxTokens) continue;
    used += t;
    keep.add(x.i);
  }
  return rows.filter((_, i) => keep.has(i));
}

const isContextError = (err) => /context (size|length)|n_ctx|exceed_context/i.test(String(err?.message || err));
const contextErrorHe = () => `הטקסט ארוך מדי לזיכרון של המודל (${contextTokens} טוקנים). אפשר לצמצם את טווח הזמן, או להגדיל את גודל ההקשר (Context Length) של המודל.`;

module.exports = {
  get CONTEXT_TOKENS() { return contextTokens; },
  get ANSWER_TOKENS() { return answerTokens(); },
  get CONTEXT_ERROR_HE() { return contextErrorHe(); },
  SAFETY_TOKENS, estMessages, outputRoom, setLocalContext, reload, answerTokens, reasoningTokens, estTokens, historyBudget, fitNewest, fitRelevant, isContextError,
};
