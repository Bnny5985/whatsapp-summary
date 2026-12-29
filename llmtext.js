// Talking to a local OpenAI-compatible server (LM Studio, Ollama, llama.cpp) without being fooled by it:
//  - the base address is brought to the form the client needs (http://127.0.0.1:1234 -> .../v1);
//  - an HTTP 200 that carries no answer (LM Studio answers "Unexpected endpoint" with 200) is an error, not an empty text;
//  - hidden "thinking" is never shown and never counted as an answer;
//  - a "summary" that is only an introduction or headings is recognized, so it is retried instead of saved.
// Nothing here writes message text or answers to the log.

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isLoopbackUrl(url) {
  try { return LOOPBACK_HOSTS.has(new URL(url).hostname); } catch { return false; }
}

/** The address the OpenAI client needs. People paste the address LM Studio shows (no path) or a full endpoint. */
function normalizeBaseUrl(input) {
  let text = String(input || '').trim();
  if (/^[\w.-]+:\d+(\/|$)/.test(text)) text = `http://${text}`; // "127.0.0.1:1234"
  let u;
  try { u = new URL(text); } catch { throw new Error('כתובת השירות לא תקינה'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('כתובת השירות לא תקינה');
  let p = u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  p = p.replace(/\/(chat\/completions|completions|models|embeddings|responses)$/, '');
  if (p === '' || p === '/api/v0') p = '/v1';
  return `${u.protocol}//${u.host}${p}`;
}
/** Same, for a value that was saved earlier: only this computer's servers are touched, and nothing ever throws. */
function repairSavedUrl(url) {
  if (!isLoopbackUrl(url)) return url;
  try { return normalizeBaseUrl(url); } catch { return url; }
}

// ---------- requests ----------

// Shortening text can cut an emoji in half (a "lone surrogate"), and LM Studio then rejects the whole request as invalid JSON.
const wellFormed = (t) => (typeof t === 'string' ? (t.toWellFormed ? t.toWellFormed() : t.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')) : t);

// Models that may "think" before answering. The thinking is paid for from max_tokens.
const THINKING_RE = /qwen-?3|qwq|deepseek-?r1|gpt-oss|magistral|think|reason/i;
const mayThink = (model) => THINKING_RE.test(String(model || ''));

function cleanRequest(req) {
  if (!req || !Array.isArray(req.messages)) return req;
  // LM Studio turns Qwen3's thinking off with reasoning_effort "none". Not every model/version obeys it, so
  // providers.js also leaves room for thinking.
  const noThink = /qwen-?3/i.test(req.model || '') && req.reasoning_effort === undefined ? { reasoning_effort: 'none' } : {};
  return {
    ...req,
    ...noThink,
    messages: req.messages.map((m) => ({
      ...m,
      content: Array.isArray(m.content) ? m.content.map((c) => (c.type === 'text' ? { ...c, text: wellFormed(c.text) } : c)) : wellFormed(m.content),
    })),
  };
}

// Some local models don't stop after answering and drift into a made-up "next turn". These cut it off.
// Never add a bare "\n###" or "\nAI:" here: "###" is how models write headings, and it used to end every summary
// right after its introduction. Only the full markers of the Alpaca-style templates are safe.
const STOP_SEQUENCES = [
  '\nInstruct:', '\nInstruction:', '\nHuman:', '\nUser:', '\n### Instruction', '\n### Human', '\n### User', '\n### Response',
  '\n[Instruct]', '\n[Instruction]', '\n[Human]', '\n[User]',
];
// The same markers in the spellings that slip past `stop`.
const DRIFT_MARKER_RE = /\n\s*(?:#{1,4}\s*)?\[?(?:Human|User|Instruct(?:ion)?|Assistant)\]?\s*:/i;

/** Removes hidden thinking, including a block that was never closed or whose opening tag was swallowed by the template. */
function stripThinking(text) {
  let t = String(text || '');
  t = t.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  const close = t.search(/<\/think(?:ing)?>/i);
  if (close >= 0) t = t.slice(close).replace(/^<\/think(?:ing)?>/i, '');
  return t.replace(/<think(?:ing)?>[\s\S]*$/i, '').trim();
}

function sanitizeModelOutput(text) {
  if (!text) return text;
  const t = stripThinking(text);
  const match = t.match(DRIFT_MARKER_RE);
  return (match ? t.slice(0, match.index) : t).trim();
}

// ---------- answers ----------

const MESSAGES = {
  bad_endpoint: 'הכתובת של המודל המקומי לא נכונה: השרת לא מכיר אותה. ב-LM Studio הכתובת היא http://127.0.0.1:1234/v1 (הגדרות › מודלים מקומיים).',
  bad_response: 'המודל המקומי החזיר תשובה לא תקינה. כדאי לבדוק את הכתובת ואת המודל בהגדרות › מודלים מקומיים.',
  empty: 'המודל החזיר תשובה ריקה. כדאי לנסות שוב או לבחור מודל אחר.',
  only_thinking: 'המודל ניצל את כל האורך המותר על "חשיבה" ולא כתב תשובה, גם בניסיון נוסף עם יותר מקום. כדאי לבחור מודל בלי חשיבה (instruct).',
  heading_only: 'המודל כתב רק כותרת או משפט פתיחה, בלי הסיכום עצמו. כדאי לנסות שוב או לבחור מודל אחר.',
  cut: 'הסיכום נקטע באמצע גם אחרי שהשיחה חולקה לחלקים קטנים, ולכן לא נשמר. הסיכום הקודם נשאר כמו שהיה. כדאי לנסות שוב או לבחור מודל אחר.',
  bad_json: 'המודל החזיר תשובה במבנה לא תקין, גם בניסיון נוסף, ולכן היא לא נשמרה. כדאי לנסות שוב או לבחור מודל אחר.',
  echo: 'המודל חזר על ההוראות במקום לענות, גם בניסיון נוסף, ולכן התשובה לא נשמרה. כדאי לנסות שוב או לבחור מודל אחר.',
  repeat: 'המודל נתקע וחזר שוב ושוב על אותו דבר, גם בניסיון נוסף, ולכן התשובה לא נשמרה. כדאי לנסות שוב או לבחור מודל אחר.',
  transcript: 'המודל העתיק את ההודעות במקום לסכם אותן, גם בניסיון נוסף, ולכן התשובה לא נשמרה. כדאי לנסות שוב או לבחור מודל אחר.',
  too_long: 'השיחה חולקה לחלקים קטנים ועדיין לא נכנסת לזיכרון של המודל. כדאי להגדיל את גודל ההקשר (Context Length) או לבחור מודל אחר.',
  cancelled: 'הסיכום בוטל. הסיכום הקודם נשאר כמו שהיה.',
  offline: 'המודל המקומי לא עונה. ודא שהתוכנה שלו (למשל LM Studio) פתוחה ושהשרת המקומי בה פועל.',
  timeout: 'המודל המקומי לא סיים לענות בזמן. אפשר לנסות שוב או לבחור מודל קטן יותר.',
  no_model: 'המודל שנבחר לא נמצא או לא נטען בשרת המקומי. כדאי לבחור מודל מהרשימה בהגדרות › מודלים מקומיים.',
};
class LlmError extends Error {
  constructor(code, cause) {
    super(MESSAGES[code] || MESSAGES.bad_response);
    this.name = 'LlmError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

const errorText = (e) => String((e && typeof e === 'object' ? e.message || e.error : e) || '');

/** Throws unless the server really sent a completion. */
function assertCompletion(res) {
  if (Array.isArray(res?.choices) && res.choices.length && res.choices[0]?.message) return res;
  const said = typeof res === 'string' ? res : errorText(res?.error) || errorText(res?.message);
  if (/unexpected endpoint|not found|unknown (route|endpoint)|<!doctype|<html/i.test(said)) throw new LlmError('bad_endpoint');
  // A context error sent with status 200 keeps its own text: the callers retry with less history.
  if (/context (size|length)|n_ctx|exceed_context/i.test(said)) throw new Error(said.slice(0, 300));
  if (/model/i.test(said) && /load|exist|found/i.test(said)) throw new LlmError('no_model');
  throw new LlmError('bad_response');
}

/** { text, finish, thought }: the visible answer, why it ended, and whether the model spent tokens on thinking. */
function readAnswer(res) {
  assertCompletion(res);
  const { message, finish_reason } = res.choices[0];
  const raw = Array.isArray(message.content) ? message.content.map((c) => c?.text || '').join('') : String(message.content || '');
  const thought = Boolean(message.reasoning_content || message.reasoning || res.usage?.completion_tokens_details?.reasoning_tokens) || /<\/?think/i.test(raw);
  return { text: sanitizeModelOutput(raw) || '', finish: finish_reason || null, thought };
}

/**
 * What is wrong with an answer (a code of MESSAGES), or null. `check` (text) => code | null judges the text itself; with it,
 * an answer the server cut off counts as a problem too. No finish reason at all = nobody says that it is whole: also cut off.
 */
function answerProblem({ text, finish, thought }, check) {
  if (!text) return thought || finish === 'length' ? 'only_thinking' : 'empty';
  if (isRunaway(text)) return 'repeat';
  if (!check) return null;
  const problem = check(text);
  if ((finish === 'length' || !finish) && (!problem || problem === 'bad_json')) return 'cut'; // half a JSON needs more room, not other words
  return problem;
}

/** The answer did not fit: the same work in smaller pieces can still succeed. */
const NEEDS_SPLIT = new Set(['cut', 'only_thinking', 'too_long']);
const needsSplit = (err) => err instanceof LlmError && NEEDS_SPLIT.has(err.code);

/** A network/server error in words the user can act on. Errors that already say something useful are kept. */
function friendlyError(err) {
  if (err instanceof LlmError) return err;
  const msg = String(err?.message || err);
  const code = err?.cause?.code || err?.code || '';
  if (/timed? ?out/i.test(msg) || err?.name === 'APIConnectionTimeoutError') return new LlmError('timeout', err);
  if (err?.name === 'APIConnectionError' || /ECONNREFUSED|ECONNRESET|fetch failed|connection error/i.test(`${code} ${msg}`)) return new LlmError('offline', err);
  if (/model/i.test(msg) && /not found|does not exist|failed to load|not loaded|no models? loaded|invalid model/i.test(msg)) return new LlmError('no_model', err);
  if (err?.status === 404) return new LlmError('bad_endpoint', err);
  return err;
}

// ---------- loops ----------
const EMOJI = '(?:\\p{Regional_Indicator}{2}|\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier}|\\u200D\\p{Extended_Pictographic})*)';
const EMOJI_RE = new RegExp(EMOJI, 'gu');
const EMOJI_ROW_RE = new RegExp(`(?:${EMOJI}[ \\t]*){4,}`, 'gu');
const EMOJI_LOOP_RE = new RegExp(`(?:${EMOJI}\\s*){12,}`, 'u');
/** A long row of emoji becomes three. Used on what a model reads (a long row starts loops) and on what it wrote. */
const collapseEmoji = (text) => String(text ?? '').replace(EMOJI_ROW_RE, (row) => row.match(EMOJI_RE).slice(0, 3).join('') + (/[ \t]$/.test(row) ? ' ' : ''));
/** True when a model got stuck: a long row of emoji, the same words eight times in a row, or the same line four times in a row. */
function isRunaway(text) {
  const t = String(text || '');
  if (EMOJI_LOOP_RE.test(t) || /(?<!\S)(\S[^\n]{0,60}?\s)\1{7,}/u.test(t)) return true;
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => /\p{L}{2}/u.test(l));
  return lines.some((l, i) => i >= 3 && l === lines[i - 1] && l === lines[i - 2] && l === lines[i - 3]);
}

// ---------- is it really a summary? ----------

const INTRO_RE = /^(?:הנה|להלן|בטח|כמובן|בשמחה|אשמח|ריכזתי|סיכמתי|here(?:'s| is| are)|sure|of course|certainly|below)(?=$|[\s,!:.])/i;
const ABOUT_SUMMARY_RE = /סיכו|לסכם|תקציר|עיקרי|הנקודות|summar|key points|overview/i;
const TITLE_RE = /^ה?(?:סיכום|תקציר)(?:\s+(?:ה?(?:מסודר|מאורגן|קצר|מורחב|מלא|יומי|שיחה|שיחת|שיחות|הודעות|קבוצה|קבוצת|וואטסאפ|נושאים)|של|לפי))*$/;
const TITLE_EN_RE = /^(?:an?\s+|the\s+)?(?:(?:organized|short|brief|full|detailed|whatsapp|chat|conversation|group)\s+)*summary(?:\s+(?:of|by)\s+.{0,60})?$/i;
const NOTHING_TO_DO_RE = /^(?:דורש פעולה|נדרשת פעולה|action items?)\s*:\s*(?:אין|none|לא|-)?\s*\.?$/i;

// Pieces of our own instructions that small models copy into the answer instead of filling them in. Current wording, the wording
// of earlier versions, and the English translations some models make of them.
const ECHO_RES = [
  /(?:^|[\s,"'(])(?:או|or)\s+["']?null["']?\s*[)"'.]*$/i,                         // "..., או null" / "..., or null"
  /^(?:null|string|text|boolean|true\s*\/\s*false|\.{3}|…|<[^>]*>|\[[^\]]*\]|\{[^}]*\})$/i,
  /YYYY-MM-DD|HH:MM/,
  /^(?:מה|what)\s+(?:(?:הוא|היא|he|she|they)\s+)?(?:מבקשת?|wants?|asks?)\s+(?:או\s+רוצה\s+|or\s+wants?\s+)?(?:ממני|from me|of me)\s*(?:[-–,]\s*(?:משפט|short|one)\b.*)?$/i,
  /^(?:על מה|מה) אני צריך (?:לענות(?: ל[והך])?|לעשות)$/,
  /^what (?:should|do) i (?:need to )?(?:answer|reply|do)(?: (?:him|her|them))?\??$/i,
  /^(?:הצעה )?קצרה וחמה(?: לתשובה)?$|^הצעה קצרה(?: וחמה)? לתשובה$|^(?:a )?short,? warm (?:reply|answer|response)$/i,
  /^(?:משימה שאני צריך לבצע|מתי במילים|שם הרשימה|פריט(?: \d+)?|במה מדובר|מי זה כנראה|a task i (?:should|need to) do|list name|item(?: \d+)?)$/i,
  /^(?:רק )?דבר קבוע וחדש שלמדתי|^משפט קצר$|^(?:one )?short sentence$/i,
  /מתחיל(?:ה|ות) ב-?"•|^סכם (?:אותן|ב-)|^כתוב (?:סיכום מאורגן|2 עד 3 נקודות)|מתחת לכל כותרת כתוב|בלי כותרות ובלי הקדמה|מה שמישהו התבקש לעשות(?: \(אם יש\))?\.?$|דברים שמישהו התבקש לעשות/,
  /רק משימה ממשית:|לא נכנסים לשם\.?$|^לא ברור מי או מתי: כתוב/,
  /סיכום מעובד, לא תמלול|^כל עובדה מופיעה פעם אחת|^מקורות סותרים: כתוב את שניהם|^נושאים שאינם קשורים: כותרת נפרדת|^אל תסיק מין, קרבה/,
  /^מה נכנס לכל רשימה|אל תוסיף דבר שאין לו הודעה|source הוא מספר ההודעה/,
];
/** True when a text is a piece of the instructions and not something a person wrote or a model found. */
function isPromptEcho(value) {
  const t = String(value ?? '').replace(/[\u200e\u200f\u2066-\u2069]/g, '').replace(/^(?:[•\-*·–]|\d+[.)])\s*/, '').replace(/\*\*|__/g, '').trim().replace(/^["'״]+|["'״]+$/g, '').trim();
  return Boolean(t) && ECHO_RES.some((re) => re.test(t));
}

/** True for a line that says something; false for headings, introductions, separators and an empty "to do" line. */
function isContentLine(line) {
  const raw = String(line || '').trim();
  if (!raw || /^#{1,6}(\s|$)/.test(raw) || isPromptEcho(raw)) return false;
  if (/^(\*\*|__).+\1:?$/.test(raw) && !raw.slice(2, -2).includes('**')) return false; // a line that is only bold = a heading
  const t = raw.replace(/\*\*|__/g, '').replace(/^(?:[•\-*·–]|\d+[.)])\s*/, '').trim();
  if ((t.match(/\p{L}/gu) || []).length < 2) return false;
  if (t.endsWith(':') || NOTHING_TO_DO_RE.test(t)) return false;
  if (INTRO_RE.test(t) && ABOUT_SUMMARY_RE.test(t) && t.length < 160 && !/:\s*\S/.test(t)) return false;
  const bare = t.replace(/["'״׳“”][^"'״׳“”]*["'״׳“”]/g, '').replace(/[.!\s]+$/, '').trim();
  return !(TITLE_RE.test(bare) || TITLE_EN_RE.test(bare));
}

/** null = a real summary; otherwise the problem ('empty' | 'heading_only'). */
function summaryProblem(text) {
  const t = stripThinking(text);
  if (!t) return 'empty';
  if (/^(?:```(?:json)?\s*)?[{[]\s*["{\]}]/i.test(t)) return 'bad_json'; // fields instead of a text
  if (/^\s*[{[]\s*"[\w-]+"\s*:/m.test(t)) return 'bad_json'; // also after an introduction
  if (isRunaway(t)) return 'repeat';
  const lines = t.split(/\r?\n/).filter((l) => l.trim());
  if (lines.some(isPromptEcho) && lines.filter(isPromptEcho).length * 2 >= lines.length) return 'echo';
  return t.split(/\r?\n/).some(isContentLine) ? null : 'heading_only';
}

/** A summary saved by an earlier version may be a bare title or "no summary": it is shown as missing, so it can be redone. */
function usableSummary(row) {
  return row && !summaryProblem(row.content) && !/^לא התקבל סיכום מהמודל\.?$/.test(String(row.content).trim()) ? row : null;
}

// ---------- the models a local server offers ----------

async function getJson(url, { fetchImpl, timeoutMs }) {
  const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok || text.length > 2e6) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * Asks a server ON THIS COMPUTER which models it has. Any other address is refused before a request is made.
 * -> { url, models: [{ id, loaded, context, max_context }] }  (LM Studio also tells what is loaded and with which context)
 */
async function listLocalModels(input, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const url = normalizeBaseUrl(input);
  if (!isLoopbackUrl(url)) throw new Error('אפשר לקרוא רשימת מודלים רק משרת שרץ על המחשב הזה (127.0.0.1)');
  let body;
  try { body = await getJson(`${url}/models`, { fetchImpl, timeoutMs }); } catch (err) { throw new LlmError('offline', err); }
  if (!Array.isArray(body?.data)) throw new LlmError('bad_endpoint');
  const okId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 200 && !/[\u0000-\u001f\u007f'"<>]/.test(id);
  const extra = new Map();
  try {
    const more = await getJson(`${new URL(url).origin}/api/v0/models`, { fetchImpl, timeoutMs: Math.min(timeoutMs, 2000) });
    for (const m of Array.isArray(more?.data) ? more.data : []) if (okId(m?.id)) extra.set(m.id, m);
  } catch { /* not LM Studio */ }
  const num = (n) => (Number.isInteger(n) && n > 0 ? n : null);
  const models = [...new Set(body.data.map((m) => m?.id).filter(okId))]
    .filter((id) => !/embed/i.test(id) && !/embed/i.test(String(extra.get(id)?.type || '')))
    .slice(0, 300)
    .map((id) => { const x = extra.get(id); return { id, loaded: x ? x.state === 'loaded' : null, context: num(x?.loaded_context_length), max_context: num(x?.max_context_length) }; });
  return { url, models };
}

/** The listed id for a typed name (Ollama lists "llama3.1:latest" for "llama3.1"), or null. */
function findModel(models, name) {
  const n = String(name || '').trim();
  return (models.find((m) => m.id === n) || models.find((m) => m.id === `${n}:latest`))?.id || null;
}

/** () => tokens the model is loaded with in LM Studio, or null when unknown. Remembered for a minute; never throws. */
function createContextProbe({ url, fetchImpl = fetch, ttlMs = 60 * 1000 }) {
  const cache = new Map();
  return async (model) => {
    if (!isLoopbackUrl(url)) return null;
    const hit = cache.get(model);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    let value = null;
    try {
      const body = await getJson(`${new URL(url).origin}/api/v0/models`, { fetchImpl, timeoutMs: 2000 });
      const n = (Array.isArray(body?.data) ? body.data : []).find((m) => m?.id === model)?.loaded_context_length;
      if (Number.isInteger(n) && n >= 1024) value = n;
    } catch { /* unknown */ }
    cache.set(model, { at: Date.now(), value });
    return value;
  };
}

module.exports = {
  isLoopbackUrl, normalizeBaseUrl, repairSavedUrl, wellFormed, mayThink, cleanRequest, STOP_SEQUENCES, stripThinking, sanitizeModelOutput,
  collapseEmoji, isRunaway, LlmError, needsSplit, assertCompletion, readAnswer, friendlyError, isPromptEcho, isContentLine, summaryProblem, answerProblem, usableSummary, listLocalModels, findModel, createContextProbe,
};
