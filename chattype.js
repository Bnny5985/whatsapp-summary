// Is this chat a group or a person, and what may be shown as a name. Rules only: the WhatsApp id decides, what WhatsApp says about the
// chat can contradict it, and then the type is "unknown". A name, the messages or a model never decide.
const isGroupJid = (id) => /^[^@\s]+@g\.us$/i.test(String(id || '').trim());
const isPersonJid = (id) => /^\d+(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/i.test(String(id || '').trim());

/** 'group' | 'direct' | 'unknown'. isGroup: what WhatsApp's own metadata says (true / false), anything else = it says nothing. */
function chatType(id, isGroup) {
  const type = isGroupJid(id) ? 'group' : isPersonJid(id) ? 'direct' : 'unknown';
  return typeof isGroup === 'boolean' && type !== 'unknown' && isGroup !== (type === 'group') ? 'unknown' : type;
}
/** The type of a stored chat. type_conflict (db.js): WhatsApp contradicted the id and has not agreed since. */
const typeOfRow = (row) => (row && !row.type_conflict ? chatType(row.chat_id) : 'unknown');

const UNKNOWN_SENDER = 'משתתף לא מזוהה';
/** A technical id in place of a name. A written phone number ("+972 50-...") is not one. */
const looksLikeId = (text) => { const t = String(text || '').trim(); return /^\S+@(?:s\.whatsapp\.net|c\.us|lid|g\.us|newsletter|broadcast)$/i.test(t) || /^\d{10,}(?::\d+)?$/.test(t); };
const realName = (text) => { const t = String(text || '').trim(); return t && !looksLikeId(t) ? t : null; };
const displayName = (name) => realName(name) || UNKNOWN_SENDER;
const chatTitle = (chat) => realName(chat?.name) || { group: 'קבוצה ללא שם', direct: 'איש קשר ללא שם', unknown: 'שיחה לא מזוהה' }[typeOfRow(chat)];

module.exports = { isGroupJid, isPersonJid, chatType, typeOfRow, UNKNOWN_SENDER, looksLikeId, realName, displayName, chatTitle };
