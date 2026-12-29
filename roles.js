// Optional helpers next to the main model. Each role may get a model of its own; without one everything works as before:
//   tasks      events and tasks in a message        (automatic: the agent model if it was given that job, else the main model)
//   questions  which requests are still open        (automatic: the main model)
//   entities   dates and people                     (automatic: plain rules, textfacts.js; a model is asked only where they cannot tell)
//   vision     what is in a picture                 (automatic: the main model, only when the engine confirms that it takes images)
//   speech     voice messages                       (a transcription server on this computer; nothing built in)
//
// Role models run one at a time (jobqueue.js, localai.acquireModel). When one fails, its job goes to the main model if that one
// runs on this computer, and the failure is shown in the settings. A job of a role never moves to a cloud service by itself.
const { isLoopbackUrl, readAnswer, cleanRequest } = require('./llmtext');
const { createJobQueue } = require('./jobqueue');
const budget = require('./budget');

const ROLES = [
  { id: 'tasks', env: 'ROLE_TASKS', kind: 'text', label: 'חילוץ משימות ואירועים', auto: 'אוטומטי (כמו עד עכשיו)' },
  { id: 'questions', env: 'ROLE_QUESTIONS', kind: 'text', label: 'בקשות ושאלות שנשארו פתוחות', auto: 'אוטומטי (המודל הראשי)' },
  { id: 'entities', env: 'ROLE_ENTITIES', kind: 'text', label: 'תאריכים ואנשים', auto: 'כללים קבועים, בלי מודל' },
  { id: 'vision', env: 'ROLE_VISION', kind: 'vision', label: 'תיאור תמונות', auto: 'המודל הראשי, אם הוא תומך בתמונות' },
];
// No size, checksum or revision is given here: they were not verified with the publisher, and llama.cpp's server does not run Whisper.
const SPEECH_CANDIDATE = { name: 'ivrit.ai Whisper large-v3-turbo', repo: 'ivrit-ai/whisper-large-v3-turbo-ct2', verified: false, engine: 'faster-whisper' };
const byId = (id) => ROLES.find((r) => r.id === id);
const TEXT_MS = 5 * 60e3; const VISION_MS = 8 * 60e3; // waiting for the main model, loading and answering together
const HELPER_CONTEXT = 8192;

/** Media is not processed unless the user turned it on. A transcription server or vision model set by hand counts as turned on. */
function mediaSettings(env) {
  const on = (v, before) => (v === '1' ? true : v === '0' ? false : Boolean(before));
  return {
    images: on(env.MEDIA_IMAGES, env.LOCAL_ENGINE !== 'builtin' && String(env.VISION_MODEL || '').trim()),
    voice: on(env.MEDIA_VOICE, String(env.TRANSCRIBE_URL || '').trim()),
  };
}

/** Does a model of LM Studio / Ollama on this computer take images? null = the server does not say. */
async function externalSees(url, model, fetchImpl) {
  if (!isLoopbackUrl(url)) return null;
  const origin = new URL(url).origin;
  const ask = async (path, init) => { try { const r = await fetchImpl(`${origin}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(4000) }); return r.ok ? await r.json() : null; } catch { return null; } };
  const lm = (await ask('/api/v0/models'))?.data;
  const row = Array.isArray(lm) && lm.find((m) => m?.id === model);
  if (row?.type) return row.type === 'vlm';
  const caps = (await ask('/api/show', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) }))?.capabilities;
  return Array.isArray(caps) ? caps.includes('vision') : null;
}

/** ai: the main client (llmclient.js). makeClient(url): an OpenAI client for a server on this computer. */
function createRoles({ ai, localai, makeClient, env = process.env, fetchImpl = globalThis.fetch, queue = createJobQueue(), log = () => {}, logError = () => {} }) {
  const last = {}; // role -> { ok, at, error }
  const clients = new Map();
  const clientFor = (url) => { if (!clients.has(url)) clients.set(url, makeClient(url)); return clients.get(url); };
  const builtin = () => env.LOCAL_ENGINE === 'builtin';
  const chosen = (id) => String(env[byId(id).env] || '').trim();
  const configured = (id) => Boolean(chosen(id));
  const media = () => mediaSettings(env);
  const note = (id, error = null) => {
    if (error && last[id]?.error !== error) logError(`Role "${id}": ${error}`); // the reason only, never the text
    last[id] = { ok: !error, at: Math.floor(Date.now() / 1000), error };
  };

  /** One request to the model of a role, in its turn. Images only after the engine confirmed that it takes them. */
  function request(id, req, signal) {
    const name = chosen(id); const vision = byId(id).kind === 'vision';
    const size = (req.messages || []).reduce((n, m) => n + budget.estTokens(typeof m.content === 'string' ? m.content : ''), 0) + (req.max_tokens || 0) + 200;
    if (size > HELPER_CONTEXT) return Promise.reject(new Error('הטקסט ארוך מדי למודל של התפקיד'));
    return queue.run({ key: name, signal, timeoutMs: vision ? VISION_MS : TEXT_MS, label: byId(id).label }, async (stop) => {
      if (!builtin()) {
        if (!isLoopbackUrl(ai.url)) throw new Error('לתפקיד הזה אפשר לבחור רק מודל שרץ על המחשב הזה');
        if (vision && (await externalSees(ai.url, name, fetchImpl)) !== true) throw new Error('השרת המקומי לא מאשר שהמודל הזה תומך בתמונות');
        return clientFor(ai.url).chat.completions.create(cleanRequest({ ...req, model: name, max_tokens: (req.max_tokens || 600) + budget.reasoningTokens(name) }), { signal: stop });
      }
      const held = await localai.acquireModel(name, { vision, signal: stop });
      try {
        if (vision && !(await held.sees())) throw new Error('המנוע לא מאשר שהמודל הזה תומך בתמונות');
        return await clientFor(held.url).chat.completions.create(cleanRequest({ ...req, model: held.slot }), { signal: stop });
      } finally { held.release(); }
    });
  }

  /**
   * A client for a job of `id`. No model chosen: `usual`, exactly as before. Otherwise the chosen model, and when it fails the main
   * one - only if that runs on this computer.
   */
  function via(id, usual) {
    if (!configured(id)) return usual;
    const create = async (req, { signal } = {}) => {
      try { const r = await request(id, req, signal); readAnswer(r); note(id); return r; } catch (e) {
        if (signal?.aborted) throw e;
        note(id, String(e.message || e).slice(0, 200));
        if (!ai.isLocal) throw new Error('המודל של התפקיד לא זמין, והעבודה לא עוברת לענן מעצמה');
        return ai.openai.chat.completions.create({ ...req, model: ai.extract }, { signal });
      }
    };
    return { client: { chat: { completions: { create } } }, model: `role:${id}` };
  }
  /** Same for a plain text answer. null: no model is chosen for this role, the caller does what it always did. */
  async function text(id, { messages, maxTokens = 300, temperature = 0, signal }) {
    if (!configured(id)) return null;
    return readAnswer(await via(id).client.chat.completions.create({ messages, max_tokens: maxTokens, temperature }, { signal })).text;
  }

  /** Which date is meant, where the rules cannot tell. -> true (the same one) | false (another one) | null (no model, or no clear answer) */
  async function confirmsDate({ text: said, date, sent, signal }) {
    if (!configured('entities')) return null;
    try {
      const r = readAnswer(await request('entities', { temperature: 0, max_tokens: 20, messages: [
        { role: 'system', content: 'אתה קורא תאריכים בהודעות בעברית. מחזיר רק תאריך בצורה YYYY-MM-DD, או 0 אם אי אפשר לדעת.' },
        { role: 'user', content: `ההודעה נשלחה בתאריך ${sent}:\n"""${String(said).slice(0, 1500)}"""\nלאיזה תאריך מתכוונים?` }] }, signal)).text;
      note('entities');
      const got = /\d{4}-\d{2}-\d{2}/.exec(r)?.[0];
      return got ? got === date : null;
    } catch (e) { note('entities', String(e.message || e).slice(0, 200)); return null; }
  }

  /** Describe a picture -> the raw answer. Throws, in words for the user, when no model on duty is known to take images. */
  async function vision(req, { signal } = {}) {
    if (!media().images) throw new Error('תיאור תמונות כבוי בהגדרות');
    try {
      let r;
      if (configured('vision')) r = await request('vision', req, signal); // no other model takes over: it may not see
      else {
        await queue.run({ key: 'main', signal, timeoutMs: VISION_MS, label: byId('vision').label }, async (stop) => {
          if (builtin()) {
            const file = localai.installed().find((m) => m.active_main)?.file;
            if (!file) throw new Error('לא נבחר מודל ראשי');
            const held = await localai.acquireModel(file, { vision: true, signal: stop });
            try { if (!(await held.sees())) throw new Error('המודל הראשי לא תומך בתמונות. אפשר לבחור מודל לתמונות.'); } finally { held.release(); }
          } else if (ai.isLocal ? (await externalSees(ai.url, ai.vision, fetchImpl)) !== true : !String(env.VISION_MODEL || '').trim()) throw new Error('לא נבחר מודל שתומך בתמונות');
          r = await ai.openai.chat.completions.create({ ...req, model: ai.vision }, { signal: stop });
        });
      }
      const answer = readAnswer(r);
      if (!answer.text) throw new Error('המודל לא החזיר תיאור');
      note('vision');
      return answer.text;
    } catch (e) { note('vision', String(e.message || e).slice(0, 200)); throw e; }
  }

  /** Transcription is the work of a server on this computer; it takes its turn like every other heavy job. */
  const speech = (fn, { signal } = {}) => queue.run({ key: 'speech', signal, timeoutMs: 10 * 60e3, label: 'תמלול' }, fn);

  /** What the settings show. No path is in here: a phone may read it. */
  function status() {
    const files = builtin() ? localai.installed() : [];
    const m = media();
    const list = ROLES.map((r) => {
      const value = chosen(r.id);
      const file = value && builtin() ? files.find((f) => f.file === value) : null;
      const missing = Boolean(value) && builtin() && !file;
      return { id: r.id, label: r.label, kind: r.kind, auto: r.auto, value, model: file ? file.name || String(file.repo).split('/').pop() : value || null, missing, enabled: r.kind !== 'vision' || m.images, last: last[r.id] || null };
    });
    const url = String(env.TRANSCRIBE_URL || '').trim();
    return {
      roles: list, media: m, queue: queue.status(),
      speech: { configured: Boolean(url), enabled: m.voice, local: Boolean(url) && isLoopbackUrl(url), candidate: SPEECH_CANDIDATE },
    };
  }

  /** choice: { role: '' | value }. For the built-in engine a value is the id of a model on this computer, or a file that is chosen already. */
  async function settle(choice) {
    const out = {};
    for (const [id, raw] of Object.entries(choice || {})) {
      const role = byId(id);
      if (!role) throw new Error('תפקיד לא מוכר');
      const value = String(raw || '').trim();
      if (value.length > 200 || /[\u0000-\u001f'"<>]/.test(value)) throw new Error('שם מודל לא תקין');
      if (!value) { out[role.env] = ''; continue; }
      if (!builtin()) {
        if (!isLoopbackUrl(ai.url)) throw new Error('לתפקיד הזה אפשר לבחור רק מודל שרץ על המחשב הזה');
        if (role.kind === 'vision' && (await externalSees(ai.url, value, fetchImpl)) !== true) throw new Error('השרת המקומי לא מאשר שהמודל הזה תומך בתמונות');
        out[role.env] = value; continue;
      }
      const vision = role.kind === 'vision';
      const file = value === chosen(id) ? value : await localai.register(value, { vision });
      const m = localai.installed().find((x) => x.file === file);
      if (vision && !m?.mmproj) throw new Error('למודל הזה אין קובץ ראייה (mmproj) לצדו, ולכן הוא לא יכול לתאר תמונות');
      out[role.env] = file;
    }
    if (Object.keys(out).length) log(`Roles saved: ${Object.entries(out).map(([k, v]) => `${k}=${v ? 'model' : 'automatic'}`).join(', ')}`);
    return out;
  }

  return { via, text, vision, speech, confirmsDate, configured, media, status, settle, queue };
}

module.exports = { createRoles, mediaSettings, externalSees, ROLES, SPEECH_CANDIDATE };
