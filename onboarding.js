// Did the user go through the setup screen of this version? An answer is an explicit choice ("accept") or "not now" ("defer").
// Either one means the screen does not open by itself again. Having a model configured is not an answer: after an upgrade the
// screen is shown once, and keeping what is there changes nothing. Raise VERSION only when there is something new to decide.
const VERSION = 1;
const KEY = 'onboarding';
const CHOICES = ['keep', 'builtin', 'lmstudio', 'ollama', 'custom', 'cloud', 'none'];

async function read(db) {
  let text;
  try { text = await db.getSetting(KEY); } catch { return { needed: false, action: null }; } // cannot be remembered: better silent than endless
  let saved = null;
  try { saved = JSON.parse(text || 'null'); } catch { /* damaged: ask again */ }
  const valid = saved?.version === VERSION && ['accept', 'defer'].includes(saved.action);
  return { needed: !valid, action: valid ? saved.action : null };
}

async function save(db, { action, choice = null } = {}) {
  if (!['accept', 'defer'].includes(action) || (choice !== null && !CHOICES.includes(choice))) throw new Error('בחירה לא מוכרת');
  await db.setSetting(KEY, JSON.stringify({ version: VERSION, action, choice, at: new Date().toISOString() }));
}

/** The model in use now, or null. `local`: publicSettings().local. "configured" alone is not enough: the file may be gone. */
function currentModel(local, installed) {
  if (!local.configured) return null;
  const label = (m) => (m ? m.name || String(m.repo || m.file).split('/').pop().replace(/[-_.]?GGUF$/i, '') : null);
  if (local.engine === 'builtin') {
    const main = installed.find((m) => m.active_main);
    return main ? { engine: 'builtin', label: label(main), agent: label(installed.find((m) => m.active_agent)) } : null;
  }
  return local.model ? { engine: local.engine, label: local.model, agent: local.fast_model || null } : null;
}

module.exports = { VERSION, read, save, currentModel };
