// Names of saved contacts: asks WhatsApp for the address book again (a read) and puts the names on the private chats.
// Reports counts only; names and numbers never leave the database.
const WAIT_MS = 6000;

function createContactSync({ db, refresh, waitMs = WAIT_MS, stepMs = 300 }) {
  const savedCount = async () => (await db.listContacts()).filter((c) => c.saved && /@(s\.whatsapp\.net|c\.us)$/.test(c.id)).length;
  let running = null;
  async function once() {
    const result = { at: Math.floor(Date.now() / 1000), ok: false, saved: 0, named: 0, error: null };
    try {
      await refresh();
      // The names arrive as events and are stored a moment later: wait until the number stops changing.
      let last = await savedCount();
      for (let waited = 0, still = 0; waited < waitMs && still < 3; waited += stepMs) {
        await new Promise((r) => setTimeout(r, stepMs));
        const n = await savedCount();
        still = n === last && n > 0 ? still + 1 : 0;
        last = n;
      }
      result.ok = true;
    } catch (e) { result.error = String(e?.message || e).slice(0, 200); }
    try {
      result.named = (await db.nameChatsFromContacts())?.changes || 0;
      result.saved = await savedCount();
    } catch (e) { result.ok = false; result.error ||= String(e?.message || e).slice(0, 200); }
    return result;
  }
  return {
    /** force: the user asked. Otherwise WhatsApp is asked only while no saved name is known. null = nothing had to be done. */
    async run({ force = false } = {}) {
      if (!force && (await savedCount().catch(() => 0)) > 0) { await db.nameChatsFromContacts().catch(() => {}); return null; }
      running ??= once().finally(() => { running = null; }); // a second click shares the same request
      return running;
    },
  };
}

module.exports = { createContactSync };
