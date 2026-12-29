// Cloud + local models working together ("hybrid").
//
// Heavy, occasional jobs (free questions, full summaries, the daily digest, nightly learning,
// the Partner analysis) try the cloud providers in order; everything that touches every single
// message (sorting, event extraction, images) stays on the local model.
// If a provider is down, out of credits or rate-limited, the next one is used, and finally the
// local LM Studio model - nothing ever fails just because a cloud API did.
//
// Configure in .env (keys are pasted there by you, never in chat):
//   CLOUD_1_NAME=NVIDIA
//   CLOUD_1_URL=https://integrate.api.nvidia.com/v1
//   CLOUD_1_KEY=nvapi-...
//   CLOUD_1_MODEL=meta/llama-3.3-70b-instruct
//   CLOUD_1_CONTEXT=32000          (tokens the model accepts)
//   CLOUD_1_RPM=30                 (requests per minute we allow ourselves)
//   CLOUD_1_PRIVATE=1              (1 = may receive PRIVATE chats; 0 = groups only)
//   CLOUD_2_... the same for a second provider (e.g. Gemini, PRIVATE=0 on the free tier).
// Per chat, "local only" in the dashboard keeps that chat away from every cloud provider.

const OpenAI = require('openai');
const budget = require('./budget');
const { readAnswer, answerProblem, friendlyError, LlmError, sanitizeModelOutput } = require('./llmtext');

function readProviders(env = process.env) {
  const list = [];
  for (let i = 1; i <= 5; i++) {
    const url = (env[`CLOUD_${i}_URL`] || '').trim();
    const key = (env[`CLOUD_${i}_KEY`] || '').trim();
    const model = (env[`CLOUD_${i}_MODEL`] || '').trim();
    if (!url || !key || !model) continue;
    list.push({
      n: i,
      name: (env[`CLOUD_${i}_NAME`] || `cloud${i}`).trim(),
      url, model,
      context: Number(env[`CLOUD_${i}_CONTEXT`] || 32000),
      rpm: Number(env[`CLOUD_${i}_RPM`] || 30),
      private: String(env[`CLOUD_${i}_PRIVATE`] ?? '0') === '1',
      client: new OpenAI({ baseURL: url, apiKey: key, timeout: 60 * 1000, maxRetries: 0 }),
      calls: [],            // timestamps of recent calls (rate limit)
      downUntil: 0,         // cooling down after errors / no credits
      stats: { ok: 0, failed: 0, last_error: null, last_used: null },
    });
  }
  return list;
}

// Models to try (in this order) when the configured one was retired by the provider.
const FALLBACK_MODELS = {
  nvidia: ['google/gemma-4-31b-it', 'deepseek-ai/deepseek-v4.1-flash', 'z-ai/glm-5.3-flash', 'moonshotai/kimi-k2.6', 'mistralai/mistral-large-2-instruct', 'nvidia/llama-3.1-nemotron-70b-instruct'],
  googleapis: ['gemini-3.8-flash', 'gemini-3-flash', 'gemini-2.5-flash'],
};
const fallbackListFor = (p) => (process.env[`CLOUD_${p.n}_FALLBACK_MODELS`] || '').split(',').map((x) => x.trim()).filter(Boolean)
  .concat(Object.entries(FALLBACK_MODELS).find(([k]) => p.url.includes(k))?.[1] || []);

// Gemini 3 always "thinks" and the thinking uses the output budget -> keep it low and give it room.
const wellFormed = (t) => (typeof t === 'string' ? (t.toWellFormed ? t.toWellFormed() : t.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')) : t);
function requestFor(p, { maxTokens, temperature, messages }) {
  messages = messages.map((m) => ({ ...m, content: wellFormed(m.content) }));
  const req = { model: p.model, temperature, max_tokens: maxTokens, messages };
  if (p.url.includes('googleapis')) { req.reasoning_effort = 'low'; req.max_tokens = maxTokens + 2048; }
  return req;
}

// Added to the request when the first answer was only a title: small models sometimes stop right after it.
const WRITE_IT_ALL = '\n\nכתוב עכשיו את התוכן המלא עצמו, בנקודות עם הפרטים מההודעות. לא רק כותרת או משפט פתיחה.';

// ... or when it sent something else than the JSON that was asked for, or copied the instructions.
const WRITE_JSON = '\n\nהתשובה הקודמת לא הייתה תקינה. החזר עכשיו אובייקט JSON אחד בלבד, במבנה שהוצג, בלי שום טקסט לפניו או אחריו. רשימה שאין לה תוכן נשארת ריקה.';
const NO_ECHO = '\n\nבתשובה הקודמת הועתקו ההוראות במקום תוכן. כתוב רק מה שנאמר בהודעות עצמן, ואל תעתיק שום משפט מההוראות.';
const NO_LOOP = '\n\nבתשובה הקודמת אותו דבר נכתב שוב ושוב. כתוב כל דבר פעם אחת, בלי רצף של אימוג׳ים, וסיים.';
const NO_COPY = '\n\nבתשובה הקודמת הועתקו ההודעות אחת אחרי השנייה. כתוב עכשיו סיכום לפי נושאים, במילים שלך, בלי להעתיק הודעות.';
const RETRY_NOTE = { heading_only: WRITE_IT_ALL, bad_json: WRITE_JSON, echo: NO_ECHO, repeat: NO_LOOP, transcript: NO_COPY };

// localModel: the name, or () => name (it can change without a restart). contextOf: async () => tokens the local model is
// really loaded with, or null when unknown.
function createLLM({ openai, localModel, contextOf = async () => null, log, logError, localIsLocal = true, localAllowsPrivate = true }) {
  const modelName = () => (typeof localModel === 'function' ? localModel() : localModel);
  const thinkers = new Set(); // local models that turned out to "think" although their name does not say so
  const providers = readProviders();
  if (providers.length) log(`Cloud models: ${providers.map((p) => `${p.name} (${p.model}${p.private ? '' : ', groups only'})`).join(' -> ')} -> local ${modelName()}`);

  const available = (p) => {
    const now = Date.now();
    p.calls = p.calls.filter((t) => now - t < 60000);
    return now > p.downUntil && p.calls.length < p.rpm;
  };

  function coolDown(p, err) {
    const status = err?.status || err?.response?.status;
    const msg = String(err?.message || err);
    // 402 / quota = credits are finished -> don't try again for 6 hours. 429 = slow down for a minute.
    const ms = status === 402 || /quota|credit|billing/i.test(msg) ? 6 * 3600e3
      : status === 429 ? 60e3
      : status === 401 || status === 403 || status === 404 || status === 410 ? 12 * 3600e3
      // timeouts / server errors: 5 min, and doubling while it keeps failing (up to 2 hours)
      : Math.min(5 * 60e3 * 2 ** Math.min(p.streak || 0, 5), 2 * 3600e3);
    p.streak = (p.streak || 0) + 1;
    p.downUntil = Date.now() + ms;
    p.stats.failed += 1;
    p.stats.last_error = `${status || ''} ${msg}`.trim().slice(0, 200);
    logError(`Cloud model ${p.name} failed (${p.stats.last_error}) - using the next one for ${Math.round(ms / 60000)} min.`);
  }

  // job: { task, sensitive: bool (private chat), localOnly: bool, maxTokens, temperature,
  //        build: (contextTokens) => messages, check: (text) => problem code | null }   -> { text, provider }
  // With `check`, an answer that is not good enough is tried once more and then becomes an LlmError; it is never returned.
  // Without it an empty answer comes back as ''.
  // job.whole: the prompt must not lose history. When it does not fit, the context error is thrown and the caller splits it.
  //            The answer may use the room that the prompt leaves free. No more room to give = 'cut' at once: the caller divides.
  // job.grow: a longer prompt gets a longer answer from the first try on (a full summary; not one of 2-3 points).
  // job.signal: an AbortSignal; job.json: the answer is JSON.
  const stopIfCancelled = (job) => { if (job.signal?.aborted) throw new LlmError('cancelled'); };
  const withSignal = (job) => (job.signal ? [{ signal: job.signal }] : []);
  async function run(job) {
    const { sensitive = false, maxTokens = 800, temperature = 0.2, build } = job;
    // Privacy mode (settings): local = never use the cloud; manual = only for things the user asked for right now.
    const mode = process.env.PRIVACY_MODE || 'hybrid';
    const localOnly = Boolean(job.localOnly) || mode === 'local' || (mode === 'manual' && !job.interactive);
    if (!localOnly) {
      for (const p of providers) {
        if (sensitive && !p.private) continue;
        if (!available(p)) continue;
        stopIfCancelled(job);
        let messages;
        try { messages = build(p.context); } catch (err) { if (budget.isContextError(err)) continue; throw err; } // too long for this provider: not its fault
        p.calls.push(Date.now());
        try {
          const res = await p.client.chat.completions.create(requestFor(p, { maxTokens, temperature, messages }), ...withSignal(job));
          const answer = readAnswer(res);
          if (!answer.text) throw new Error('empty answer');
          const problem = answerProblem(answer, job.check);
          if (problem) { // the provider works, only this answer is no good: the next one tries, without a cool-down
            p.stats.failed += 1;
            log(`${p.name}: answer not usable (${job.task || 'job'}: ${problem}) - trying the next model.`);
            continue;
          }
          p.stats.ok += 1;
          p.streak = 0;
          p.stats.last_used = Math.floor(Date.now() / 1000);
          return { text: answer.text, provider: p.name };
        } catch (err) {
          stopIfCancelled(job);
          coolDown(p, err);
        }
      }
    }
    // The "local" model may really be a cloud service (engine set to "cloud only"). Text that must stay on this
    // computer (a chat marked local-only, the privacy mode) or a private chat that provider may not see never goes there.
    if (!localIsLocal) {
      const mustStay = Boolean(job.privateLocal) || mode === 'local' || (mode === 'manual' && !job.interactive);
      if (mustStay) throw new Error('לפי הגדרות הפרטיות הטקסט הזה נשאר במחשב, ואין מודל מקומי');
      if (sensitive && !localAllowsPrivate) throw new Error('שיחה פרטית: ספק הענן הראשי לא מורשה לקבל שיחות פרטיות');
    }
    return runLocal(job, { maxTokens, temperature, build });
  }

  /**
   * The local model, at most two answers. The context is shared by the prompt, the hidden thinking and the answer, so the room
   * for the last two is taken off before the prompt is built. A second try (empty, only thinking, cut off, only a title) gets
   * more room and less history. Hebrew sometimes needs more tokens than we estimate: a full context halves the history once.
   */
  async function runLocal(job, { maxTokens, temperature, build }) {
    const model = modelName();
    const total = budget.setLocalContext(await contextOf(model).catch(() => null));
    let thinking = Math.max(budget.reasoningTokens(model, total), thinkers.has(model) ? Math.min(2048, Math.floor(total / 3)) : 0);
    let answer = Math.min(maxTokens, Math.floor(total / 2));
    let history = 1;      // part of the prompt room that is used
    let shrunk = false;
    let extra = '';
    let problem = null;
    let given = 0;        // whole jobs: output room of the previous try
    let measured = 0;     // whole jobs: tokens of the prompt as the server counted them
    for (let attempt = 1; attempt <= 2;) {
      stopIfCancelled(job);
      // build() keeps `maxTokens` free for the answer by itself: only what we add on top of it is taken off here.
      const messages = [...build(job.whole ? total - thinking - budget.SAFETY_TOKENS
        : Math.max(1500, Math.floor((total - thinking - Math.max(0, answer - maxTokens)) * history)))];
      if (extra) { const last = messages[messages.length - 1]; messages[messages.length - 1] = { ...last, content: last.content + extra }; }
      if (job.whole) { // input + thinking + answer + safety margin stay inside the context
        const prompt = Math.max(measured, budget.estMessages(messages));
        if (attempt === 1 && job.grow) answer = Math.max(answer, Math.min(Math.ceil(prompt * 0.6), Math.floor(total / 3)));
        answer = Math.max(1, Math.min(answer, budget.outputRoom({ context: total, prompt, thinking })));
        if (problem === 'cut' && answer < given * 1.15) throw new LlmError('cut'); // the same request would be cut again
        given = answer;
      }
      let result;
      try {
        const res = await openai.chat.completions.create({
          model, temperature, max_tokens: answer + thinking, messages, ...(job.stop ? { stop: job.stop } : {}), _interactive: Boolean(job.interactive), _budgeted: true,
        }, ...withSignal(job));
        result = readAnswer(res);
        measured = Number(res.usage?.prompt_tokens) || 0;
      } catch (err) {
        stopIfCancelled(job);
        if (!budget.isContextError(err)) throw friendlyError(err);
        if (shrunk || job.whole) throw err;
        shrunk = true;
        history = 0.5;
        log(`Local model context was full (${job.task || 'job'}) - retrying with less history.`);
        continue;
      }
      problem = answerProblem(result, job.check);
      if (!problem) return { text: result.text, provider: 'מקומי' };
      if (problem === 'only_thinking') thinkers.add(model);
      log(`Local answer not usable (${job.task || 'job'}: ${problem}, attempt ${attempt} of 2).`); // the reason only, never the text
      attempt += 1;
      if (problem === 'only_thinking') thinking = Math.min(Math.max(thinking * 2, 2048), Math.floor(total / 2));
      if (problem === 'cut') { answer = job.whole ? Math.max(answer * 2, job.grow ? Math.floor(total / 3) : 0) : Math.min(Math.round(answer * 1.6), Math.floor(total / 2)); if (thinking) thinking = Math.min(Math.round(thinking * 1.5), Math.floor(total / 3)); }
      // A summary that came back as JSON must not be asked for "JSON only": that note is for jobs that want JSON.
      extra = problem === 'bad_json' && !job.json ? WRITE_IT_ALL : RETRY_NOTE[problem] || extra;
    }
    if (job.check) throw new LlmError(problem);
    return { text: '', provider: 'מקומי' };
  }

  const status = () => providers.map((p) => ({
    name: p.name, model: p.model, private: p.private, context: p.context,
    ready: Date.now() > p.downUntil, cooling_until: p.downUntil > Date.now() ? Math.floor(p.downUntil / 1000) : null, ...p.stats,
  }));

  // On start: one tiny request per provider, result written to logs/cloud-status.json (and the log).
  async function selfTest(file) {
    const out = [];
    for (const p of providers) {
      const t0 = Date.now();
      try {
        const ask = async () => {
          const res = await p.client.chat.completions.create(requestFor(p, { maxTokens: 300, temperature: 0, messages: [{ role: 'user', content: 'ענה במילה אחת בלבד: מה בירת צרפת?' }] }));
          const t = String(sanitizeModelOutput(res.choices?.[0]?.message?.content) || '').slice(0, 60);
          if (!t) throw Object.assign(new Error('empty answer'), { status: 'empty' });
          return t;
        };
        let text;
        try {
          text = await ask();
        } catch (err) {
          const st = err?.status || err?.response?.status;
          if (![404, 410].includes(st) && !/not found|end of life|no longer available|does not exist|timed out|timeout/i.test(String(err?.message))) throw err;
          // The configured model was retired -> pick the first available model from the fallback list.
          const was = p.model;
          let ids = [];
          try { ids = (await p.client.models.list()).data.map((m) => m.id); } catch { /* some providers don't list */ }
          p.availableModels = ids;
          const candidates = fallbackListFor(p).filter((m) => m !== was && (!ids.length || ids.includes(m) || ids.includes(`models/${m}`)));
          p.tried = [];
          for (const m of candidates) {
            p.model = m;
            try { text = await ask(); break; } catch (e2) { text = null; p.tried.push({ model: m, error: `${e2?.status || ''} ${String(e2?.message || e2)}`.slice(0, 200) }); }
          }
          if (!text) { p.model = was; throw err; }
          log(`Cloud ${p.name}: model "${was}" did not work (${String(err?.message).slice(0, 60)}) - using "${p.model}" instead. (Update CLOUD_${p.n}_MODEL in .env to keep it.)`);
        }
        out.push({ name: p.name, model: p.model, configured_model: (process.env[`CLOUD_${p.n}_MODEL`] || '').trim(), ok: true, ms: Date.now() - t0, answer: text });
        log(`Cloud check ${p.name}: OK (${Date.now() - t0} ms) "${text}"`);
      } catch (err) {
        const status = err?.status || err?.response?.status || null;
        out.push({ name: p.name, model: p.model, ok: false, status, error: String(err?.message || err).slice(0, 300), available_models: (p.availableModels || []).slice(0, 400), tried: p.tried || [] });
        logError(`Cloud check ${p.name} FAILED: ${status || ''} ${String(err?.message || err).slice(0, 200)}`);
        if (status === 401 || status === 403 || status === 404) coolDown(p, err);
      }
    }
    try { require('fs').mkdirSync(require('path').dirname(file), { recursive: true }); require('fs').writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), results: out }, null, 2)); } catch { /* ignore */ }
    return out;
  }

  return { run, status, selfTest, hasCloud: providers.length > 0 };
}

module.exports = { createLLM, readProviders };
