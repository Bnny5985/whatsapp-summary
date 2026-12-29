// Chat summaries: short (2-3 bullets) and full (by topic), over any range.
// A summary is saved only when it really says something: a title, an empty answer or one that was cut off is retried once
// by providers.js and then becomes a clear error (llmtext.js). Nothing here writes message text to the log.
//
// Long conversations: what does not fit one request is divided in order of time (blocks.js), every part becomes a note, the
// notes are joined, and requests that are still open travel in a list of their own up to the end. Nothing is left out in silence.
// The same happens when it is the ANSWER that does not fit (cut off): the text is divided by itself, the user is not asked for a shorter
// range. When even the final request cannot be finished, the finished notes themselves are the summary - never half an answer.
// Every summary stands alone: it gets these messages and the short explicit memory of this chat, nothing of earlier requests.
const { summaryProblem, needsSplit, LlmError, collapseEmoji } = require('./llmtext');
const { contextError } = require('./blocks');
const chunks = require('./chunks');
const { changeRows, markUnsupported, gateActions } = require('./textfacts');
const { asksSomething } = require('./partner');
const { dropTranscript, dropRepeats, numberConflicts, conflictLine, flagConflicts } = require('./synthesis');

const SYSTEM = 'אתה עוזר שמסכם שיחות וואטסאפ בעברית בצורה מאורגנת ומדויקת. כתוב רק מה שנאמר בהודעות, בלי להמציא. אל תסיק מין, קרבה משפחתית, תפקיד או תכונות של אנשים שלא נכתבו במפורש.';
// The full summary. Checked again by rules afterwards (synthesis.js).
const FULL_RULES = 'זה סיכום מעובד, לא תמלול: אל תעתיק הודעות אחת אחרי השנייה. כל עובדה מופיעה פעם אחת בלבד, תחת הנושא שלה, בלי סיכום נוסף בסוף. שמור על כל הפרטים החשובים: סכומים, כמויות, מועדים, ומי אמר כל דבר. נושאים שאינם קשורים: כותרת נפרדת לכל אחד. מקורות סותרים: כתוב את שניהם עם השמות, וציין שזה לא הוכרע. ';
const COPY_CHECK_FROM = 12;  // messages: in a shorter conversation a list of the messages can be the summary
const MAX_TRIES = 3;         // of the final request, each time with less text in it
const SHORT_OPEN_ITEMS = 3;  // a short summary names this many open requests and counts the rest
const PART_TOKENS = 2500;    // of a conversation that is divided because the answer was cut off
const MEMORY_CHARS = 2400;
// Checked again by rules afterwards (textfacts.gateActions).
const ACTION_RULES = 'ב"דורש פעולה" רק משימה ממשית: מישהו מסוים התבקש לעשות אותה, או לקח אותה על עצמו. כתוב מי ומה. דעה או קריאה כללית, הזמנה לא מחייבת ואירוע שכבר עבר לא נכנסים לשם. לא ברור מי או מתי: כתוב שלא ברור, בלי לנחש. שמור על סדר הזמנים.';

function createSummarizer({ db, budget, llmText, router, memory, blocks, format, isPrivateChat, logError, modelName = () => null, prepare = async () => {}, onChat = () => {}, historyLimit = 50, hasRole = () => false }) {
  const knownAbout = async (chat, rows, short) => (chat ? String(await memory.contextFor(chat, { explicitOnly: true, rows, local: short || Boolean(chat.local_only) }).catch(() => '')).slice(0, MEMORY_CHARS) : '');
  const divisible = (err) => budget.isContextError(err) || needsSplit(err);
  const today = () => `היום: ${new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'numeric', year: 'numeric' })}.`;
  const maxTokens = (short) => (short ? Math.min(600, budget.ANSWER_TOKENS) : budget.ANSWER_TOKENS);
  const tokens = (list, textOf) => list.reduce((n, x) => n + budget.estTokens(textOf(x)) + 1, 0);
  const localContext = () => budget.CONTEXT_TOKENS - budget.reasoningTokens(modelName());
  const checkFor = (short, rows) => (short || rows.length < COPY_CHECK_FROM ? summaryProblem : (text) => summaryProblem(text) || (dropTranscript(text, rows).transcript ? 'transcript' : null));
  /** Different numbers from different people, for the prompt. */
  const conflictNote = (rows, short) => {
    const list = short ? [] : numberConflicts(rows);
    return list.length ? `\nמספרים שונים מפי אנשים שונים, שלא הוכרעו (כתוב את כולם עם השמות):\n${list.map((c) => `• ${conflictLine(c)}`).join('\n')}\n` : '';
  };
  const job = (chat, short, task, signal, rows) => ({
    task: `${short ? 'short' : 'full'} summary${task}`,
    interactive: !short,
    // Short summaries run all day for every chat -> local. Full ones may use the cloud.
    localOnly: short || Boolean(chat?.local_only),
    privateLocal: Boolean(chat?.local_only),
    sensitive: isPrivateChat(chat),
    maxTokens: maxTokens(short),
    temperature: 0.3,
    check: checkFor(short, rows),
    whole: true, // never shortened behind our back: too long is an error here, and then the text is divided
    grow: !short,
    ...(signal ? { signal } : {}),
  });
  /** One request with exactly this text, or a context error. */
  async function send(j, content) {
    const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content }];
    const size = tokens(messages, (m) => m.content);
    const { text } = await llmText({ ...j, build: (ctx) => { if (size + j.maxTokens > ctx) throw contextError(); return messages; } });
    return text;
  }

  async function summarizeRows(rows, { chatName, short = false, chat = null, signal, onProgress = () => {} } = {}) {
    rows = await router.filterRows(rows, 'אני מסכם את השיחה: צריך החלטות, בקשות, מועדים, מידע חשוב ודברים שדורשים פעולה.', (r) => `${r.sender_name}: ${r.content}`);
    const known = await knownAbout(chat, rows, short);
    const style = short
      ? 'סכם ב-2 עד 3 נקודות קצרות בלבד (שורה אחת לכל נקודה, מתחילה ב-"• "): רק הדברים החשובים באמת - החלטות, בקשות, מועדים ודברים שדורשים פעולה. בלי כותרות ובלי הקדמה. דלג על שיחות חולין. הודעות של "אני" הן של המשתמש עצמו.'
      : 'סכם אותן בעברית, מאורגן לפי נושאים, בצורה ברורה ותמציתית עם כותרות ונקודות. מתחת לכל כותרת כתוב את הפרטים עצמם. ' + FULL_RULES + 'בסוף הוסף "דורש פעולה:" עם דברים שמישהו התבקש לעשות (אם יש). ' + ACTION_RULES;
    onProgress({ stage: 'final', done: 0, total: 1 });
    let text = null; let divide = false;
    try {
      text = await send(job(chat, short, '', signal, rows), `להלן ${rows.length} הודעות משיחת וואטסאפ${chatName ? ` "${chatName}"` : ''}. ${today()} ${style}${known}${conflictNote(rows, short)}\n\n${format(rows)}`);
    } catch (err) {
      if (!divisible(err)) throw err;
      divide = !budget.isContextError(err); // the messages fit, the answer did not: smaller parts, not only what is too much
    }
    if (text !== null) return short || !hasRole('questions') ? text : withNotices(text, await openQuestions(chat, rows, signal), 0, false);
    return compose({ chat: chat || { name: chatName }, rows, intro: `שיחת וואטסאפ "${chatName || ''}" (${rows.length} הודעות).`, known, short, divide, signal, onProgress });
  }

  /**
   * Questions and requests of others that got no answer later in the conversation, in their own words. Rules find them, the model of
   * the "questions" role only says which ones were handled, so nothing can be made up here.
   */
  async function openQuestions(chat, rows, signal) {
    const asked = rows.map((r, at) => ({ r, at })).filter(({ r }) => !r.from_me && r.sender_name !== 'אני' && asksSomething(r.content)).slice(-10);
    if (!asked.length) return [];
    const items = asked.map(({ r, at }) => ({ text: `${r.sender_name}: ${String(r.content).replace(/\s+/g, ' ').slice(0, 200)}`, at }));
    const open = await blocks.stillOpen(chat, items, rows.slice(asked[0].at).map((r, i) => ({ text: blocks.lineOf(r), at: asked[0].at + i })), { job: noteJob(chat, false, signal) });
    return open.map((o) => o.text);
  }

  // Long range / busy chat: ended 6-hour blocks are summarized once and kept; the final summary reads those short block
  // summaries + the messages of the block that is still open.
  async function summarizeLong(chat, rows, { since, short, hours, signal, onProgress = () => {} }) {
    const known = await knownAbout(chat, rows, short);
    const { blocks: done, openStart, failed = 0 } = await blocks.closedBlocks(chat, since, undefined, { job: noteJob(chat, short, signal), onProgress });
    const openRows = rows.filter((r) => r.timestamp >= openStart);
    if (!done.length && !openRows.length) throw new LlmError('empty'); // nothing to read: never ask a model to summarize nothing
    return compose({
      chat, rows: openRows, all: rows, notes: done.map((b) => ({ label: blocks.label(b), text: b.content })), failed,
      intro: `שיחת וואטסאפ "${chat.name || ''}" - ${hours} השעות האחרונות (${rows.length} הודעות).`, known, short, signal, onProgress,
    });
  }
  const noteJob = (chat, short, signal) => ({ localOnly: short || Boolean(chat?.local_only), interactive: !short, done: new Map(), ...(signal ? { signal } : {}) });

  /** At least two parts of about PART_TOKENS each. */
  const partLimit = (rows) => { const all = tokens(rows, blocks.lineOf); return Math.ceil(all / Math.max(2, Math.ceil(all / PART_TOKENS))) + 1; };
  /** The finished notes as a summary: every range under its own heading. */
  const assemble = (notes) => notes.map((t) => t.replace(/^\[([^\]\n]+)\]\n/, '### $1\n')).join('\n\n');

  /**
   * The final summary of notes (older) + rows (newer). Rows that do not fit become notes, notes that do not fit are joined.
   * divide: all rows become notes at once, because the answer about them was cut off.
   */
  async function compose({ chat, rows, all = rows, notes: given = [], failed = 0, intro, known, short, divide = false, signal, onProgress }) {
    const style = short
      ? 'כתוב 2 עד 3 נקודות קצרות בלבד (מתחילות ב-"• "): רק הדברים החשובים באמת מכל התקופה - החלטות, בקשות, מועדים ודברים שדורשים פעולה. בלי כותרות.'
      : 'כתוב סיכום מאורגן לפי נושאים עם כותרות ונקודות, לכל התקופה. מתחת לכל כותרת כתוב את הפרטים עצמם. ' + FULL_RULES + 'בסוף "דורש פעולה:" עם מה שמישהו התבקש לעשות. ' + ACTION_RULES;
    const j = job(chat, short, ' (parts)', signal, all);
    const differ = conflictNote(all, short);
    const nj = noteJob(chat, short, signal);
    // Messages that say something was moved or cancelled go along word for word, like open requests: a merge cannot lose the last word.
    const changed = changeRows(all).map((r) => `[${blocks.fmtTime(r.timestamp)}] ${r.sender_name}: ${String(r.content).replace(/\s+/g, ' ').slice(0, 160)}`);
    let notes = []; let open = []; let recent = rows; let count = 0; let checked = false;
    const add = (label, text) => {
      const at = count++;
      open.push(...chunks.openItems(text).map((t) => ({ text: t, at })));
      const facts = chunks.withoutOpen(text);
      if (facts) notes.push({ at, text: `[${label}]\n${facts}`, full: text });
    };
    for (const n of given) add(n.label, n.text);
    const finish = (text) => withNotices(text, open.map((o) => o.text), failed, short);
    intro = `${intro} ${today()}`;
    for (let attempt = 0, scale = 1; attempt < MAX_TRIES; attempt++, scale /= 2) {
      if (signal?.aborted) throw new LlmError('cancelled');
      const room = Math.floor(budget.historyBudget({ answerTokens: j.maxTokens, fixedText: known + style + intro + differ, context: localContext() }) * scale) - 100;
      // The newest messages stay as they are; older ones become notes.
      if (recent.length && (divide || tokens(recent, blocks.lineOf) > room * (notes.length ? 0.4 : 0.9))) {
        const keep = divide ? [] : budget.fitNewest(recent, blocks.lineOf, Math.floor(room * 0.4));
        const older = recent.slice(0, recent.length - keep.length);
        const got = await blocks.noteParts(chat, older, { job: nj, tolerant: true, onProgress, ...(divide ? { limit: partLimit(older) } : {}) });
        for (const n of got.notes) {
          const range = n.end && n.end !== n.start ? `${blocks.fmtTime(n.start)} - ${blocks.fmtTime(n.end)}` : blocks.fmtTime(n.start);
          add(range, n.text);
        }
        failed += got.failed;
        recent = keep;
      }
      const recentText = recent.map(blocks.lineOf).join('\n');
      if (!checked) { // once: what a later part shows as handled is no longer open
        checked = true;
        open = await blocks.stillOpen(chat, open, [...notes.map((n) => ({ at: n.at, text: n.text })), ...recent.map((r) => ({ at: Infinity, text: blocks.lineOf(r) }))], { job: nj });
      }
      const openShown = budget.fitNewest(open, (o) => `• ${o.text}`, Math.floor(room * 0.25)); // all of them are checked against the result below
      const changes = budget.fitNewest(changed, (c) => c, Math.floor(room * 0.1));
      const left = room - budget.estTokens(recentText) - tokens(openShown, (o) => `• ${o.text}`) - (changes.length ? tokens(changes, (c) => c) + 40 : 0);
      const joined = await blocks.mergeNotes(chat, notes.map((n) => n.text), Math.max(300, left), { job: nj, onProgress });
      notes = joined.length === notes.length ? notes : joined.map((text) => ({ at: -1, text }));
      try {
        onProgress({ stage: 'final', done: 0, total: 1 });
        const text = await send(j, `${intro}${known}

סיכומים של פרקי הזמן (לפי הסדר):
${joined.join('\n\n') || '(אין)'}
${changes.length ? `\nהודעות על שינוי או ביטול, לפי הסדר (האחרונה באותו עניין קובעת):\n${changes.join('\n')}\n` : ''}${differ}${openShown.length ? `\nבקשות שעדיין פתוחות:\n${openShown.map((o) => `• ${o.text}`).join('\n')}\n` : ''}${recentText ? `\nההודעות האחרונות (עוד לא סוכמו):\n${recentText}` : ''}

${style}`);
        return finish(text);
      } catch (err) {
        if (!divisible(err)) throw err;
        if (!budget.isContextError(err)) { // cut off: first without raw messages in it, then the finished notes are the answer
          if (!recent.length) break;
          divide = true; checked = false;
          attempt -= 1; scale *= 2; // happens once: after it no raw messages are left
        }
      }
    }
    if (recent.length || !notes.length) throw new LlmError('too_long');
    return finish(assemble(notes.map((n) => n.text)));
  }

  /** What the final answer left out is said: open requests it did not mention, and parts that could not be read. */
  function withNotices(text, open, failed, short) {
    if (summaryProblem(text)) return text; // summarizeChat refuses it
    const missing = chunks.missingFrom(open, text);
    const shown = short ? missing.slice(-SHORT_OPEN_ITEMS) : missing;
    const more = missing.length - shown.length;
    let out = text;
    if (shown.length) out += `\n\n${short ? 'עדיין פתוח:' : 'עוד בקשות שנשארו פתוחות:'}\n${shown.map((t) => `• ${t}`).join('\n')}`;
    if (more > 0) out += `\n• ועוד ${more} בקשות פתוחות - בסיכום המלא`;
    if (failed) out += `\n\n⚠ ${failed === 1 ? 'פרק זמן אחד לא סוכם' : `${failed} פרקי זמן לא סוכמו`} ולכן חסרים כאן. אפשר לסכם שוב.`;
    return out;
  }

  // Summarize one chat over the last `hours` hours and store the result (used by Telegram, digest and web UI).
  // detail: 'short' (2-3 bullets, the default everywhere) or 'full' (organized by topic). Throws when there is no good summary.
  // signal: AbortSignal; onProgress({ stage: 'blocks' | 'parts' | 'merge' | 'final', done, total }).
  async function summarizeChat(chat, { hours = 24, detail, short, fallbackToRecent = true, signal, onProgress = () => {} } = {}) {
    if (!detail) detail = short === false ? 'full' : 'short';
    short = detail !== 'full';
    const since = Math.floor(Date.now() / 1000) - hours * 3600;
    let rows = await db.getMessagesSince(chat.chat_id, since, 100000);
    let label = hours === 24 ? '24 השעות האחרונות' : `${hours} השעות האחרונות`;
    if (rows.length < 5 && fallbackToRecent) {
      rows = await db.getRecentMessages(chat.chat_id, historyLimit);
      label = `${rows.length} ההודעות האחרונות`;
    }
    if (!rows.length) return null;
    onChat(chat);
    await prepare(); // the local model's real context decides how much fits in one request
    if (signal?.aborted) throw new LlmError('cancelled');
    // Too much for one request -> summary of the saved time-block summaries + the open block.
    const rawTokens = rows.reduce((n, r) => n + budget.estTokens(`${r.sender_name}: ${r.content}`) + 8, 0);
    const inRange = rows.some((r) => r.timestamp >= since) && !label.endsWith('ההודעות האחרונות'); // blocks cover the range only, not the older "recent messages"
    const written = inRange && rawTokens > budget.historyBudget({ answerTokens: maxTokens(short), fixedText: '', context: localContext() }) - 600
      ? await summarizeLong(chat, rows, { since, short, hours, signal, onProgress })
      : await summarizeRows(rows, { chatName: chat.name, short, chat, signal, onProgress });
    const problem = summaryProblem(written); // the last gate before the database, whatever produced the text
    if (problem) throw new LlmError(problem);
    // Against the messages themselves: a task is listed once and only when a message really asks for it; an hour or a sum that nobody wrote is marked.
    // A full one is also freed of a copied conversation and of points it already made, and open contradictions are said (synthesis.js).
    const once = short ? written : dropRepeats(dropTranscript(written, rows).text);
    const checked = markUnsupported(gateActions(chunks.withoutRepeatedTodos(collapseEmoji(once)), rows), rows);
    const content = short || summaryProblem(checked) ? checked : flagConflicts(checked, numberConflicts(rows));
    if (summaryProblem(content)) throw new LlmError('heading_only'); // nothing in it had a message behind it
    if (signal?.aborted) throw new LlmError('cancelled');
    await db
      .saveSummary({ chat_id: chat.chat_id, hours, message_count: rows.length, content, detail })
      .catch((err) => logError('saveSummary failed:', err.message));
    return { content, label, count: rows.length };
  }

  return { summarizeChat, summarizeRows, summarizeLong };
}

module.exports = { createSummarizer };
