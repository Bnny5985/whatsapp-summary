// The client of the MAIN model. Everything that talks to it goes through here, so these rules hold in one place:
//  - "local only" / "manual" privacy modes never send text to a cloud main model;
//  - a model that thinks before it answers gets room for the thinking on top of the asked length;
//  - a built-in model that is not in memory is loaded first (localai.acquire);
//  - one local engine can be replaced by another while the program runs. Anything that involves a cloud address still needs a
//    restart, so what was decided at start about privacy stays true.
const budget = require('./budget');
const { isLoopbackUrl, repairSavedUrl, cleanRequest, createContextProbe } = require('./llmtext');

const DEFAULT_URL = 'http://localhost:1234/v1';

function readTarget(env) {
  const url = repairSavedUrl(env.LLM_BASE_URL || env.LM_STUDIO_URL || DEFAULT_URL);
  const main = env.LLM_MODEL || 'local-model';
  return { url, key: env.LLM_API_KEY || 'lm-studio', main, extract: env.EXTRACT_MODEL || main, vision: env.VISION_MODEL || main, builtin: env.LOCAL_ENGINE === 'builtin', isLocal: isLoopbackUrl(url) };
}

function createClient({ OpenAI, env = process.env, localai = null, fetchImpl } = {}) {
  let target = readTarget(env);
  let probe = createContextProbe({ url: target.url, ...(fetchImpl ? { fetchImpl } : {}) });
  // LM Studio ignores the key but the SDK requires one. A local answer can take minutes: asking twice only doubles the wait.
  const openai = new OpenAI({ baseURL: target.url, apiKey: target.key, ...(target.isLocal ? { maxRetries: 0 } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  const create = openai.chat.completions.create.bind(openai.chat.completions);
  openai.chat.completions.create = async (req, ...rest) => {
    const { _interactive, _budgeted, ...clean } = req || {};
    if (!target.isLocal && env.PRIVACY_MODE === 'local') throw new Error('מצב פרטיות "מקומי בלבד": אין מודל מקומי, אז שום טקסט לא נשלח לענן');
    if (!target.isLocal && env.PRIVACY_MODE === 'manual' && !_interactive) throw new Error('מצב פרטיות "ידני": עבודה ברקע לא נשלחת לענן');
    if (target.isLocal && !_budgeted && clean.max_tokens) clean.max_tokens += budget.reasoningTokens(clean.model);
    const release = target.builtin && localai ? await localai.acquire('main') : () => {};
    try { return await create(cleanRequest(clean), ...rest); } finally { release(); }
  };

  return {
    openai,
    get main() { return target.main; },
    get extract() { return target.extract; },
    get vision() { return target.vision; },
    get url() { return target.url; },
    get isLocal() { return target.isLocal; },
    /** Tokens the main model is loaded with, or null when unknown. */
    contextOf: async (model) => (target.builtin && localai ? localai.contextOf('main') : target.isLocal ? probe(model) : null),
    /** Can the engine in these settings replace the current one without a restart? */
    canSwitch: (next) => target.isLocal && readTarget(next).isLocal,
    switchTo(next) {
      if (!this.canSwitch(next)) return false;
      target = readTarget(next);
      probe = createContextProbe({ url: target.url, ...(fetchImpl ? { fetchImpl } : {}) });
      openai.baseURL = target.url;
      openai.apiKey = target.key;
      return true;
    },
  };
}

const lastPart = (name) => String(name || '').split(/[\\/]/).pop() || null; // a name, never a folder: a phone may read it
/** What works now, in words for the dashboard: { engine, main, agent, context }. Reads only; no path, address or key is in it. */
function describeActive({ env = process.env, localai = null, agent = null } = {}) {
  const target = readTarget(env);
  if (target.builtin && localai) {
    const files = localai.installed();
    const name = (f) => (f ? lastPart(f.name || f.repo || f.file) : null);
    return { engine: 'מובנה בתוכנה', main: name(files.find((f) => f.active_main)), agent: name(files.find((f) => f.active_agent)), context: localai.status().servers.main.context || null };
  }
  const port = target.isLocal ? new URL(target.url).port : '';
  const engine = !target.isLocal ? 'ענן' : port === '1234' ? 'LM Studio' : port === '11434' ? 'Ollama' : 'שרת במחשב הזה';
  return { engine, main: env.LLM_MODEL ? lastPart(target.main) : null, agent: agent ? lastPart(agent) : null, context: null };
}

module.exports = { createClient, readTarget, describeActive };
