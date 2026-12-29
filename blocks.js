// Time blocks: long conversations are never sent to a model in one piece.
//
// Every chat is cut into 6-hour blocks (00-06, 06-12, 12-18, 18-24, Israel winter time).
// A block that has ended is summarized ONCE and the summary is kept in the database
// (table chat_blocks). A summary of 3 days / a week is then built from those short block
// summaries + the raw messages of the block that is still open - "a summary of summaries".
// A very busy block that doesn't fit the model is itself split into parts first.
// If new messages land in an old block later (history loaded), only that block is redone.

const SIZE = 6 * 3600;
const ORIGIN = -2 * 3600;                 // blocks aligned to Israel standard time (UTC+2)
const blockStart = (ts) => ts - (((ts - ORIGIN) % SIZE) + SIZE) % SIZE;

const { summaryProblem, needsSplit, LlmError, collapseEmoji } = require('./llmtext');
const { displayName } = require('./chattype');
const chunks = require('./chunks');
// The model itself is out of reach (the other parts would fail the same way), or the user stopped it.
const STOPS = new Set(['offline', 'timeout', 'no_model', 'bad_endpoint', 'bad_response', 'cancelled']);
const isFatal = (err) => err instanceof LlmError && STOPS.has(err.code);
const contextError = () => new Error('context length exceeded (prompt does not fit)');

function createBlocks({ db, budget, llmText, events, isPrivateChat, log, logError, modelName = () => null, roleText = async () => null }) { // roleText: roles.text, null = no model of its own for this job
  const fmtTime = (ts) => new Date(ts * 1000).toLocaleString('he-IL', { timeZone: events.TZ, weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  const lineOf = (r) => `[${new Date((r.timestamp || 0) * 1000).toLocaleTimeString('he-IL', { timeZone: events.TZ, hour: '2-digit', minute: '2-digit' })}] ${displayName(r.sender_name)}: ${collapseEmoji(r.content)}`;
  const label = (b) => `${fmtTime(b.start_ts)} - ${new Date(b.end_ts * 1000).toLocaleTimeString('he-IL', { timeZone: events.TZ, hour: '2-digit', minute: '2-digit' })}`;
  // What one part may hold so that even the local model (smallest window) can read it.
  const partTokens = () => budget.historyBudget({ answerTokens: 500, fixedText: '', context: budget.CONTEXT_TOKENS - budget.reasoningTokens(modelName()) }) - 400;

  // Split rows (in order) into parts that each fit one request. Read now: the model's real context is known only once it runs.
  const split = (rows) => chunks.splitRows(rows, lineOf, partTokens(), budget.estTokens);

  // Too much for one request: a full context, or an answer that was cut off. Smaller pieces can still succeed.
  const divisible = (err) => budget.isContextError(err) || needsSplit(err);

  // `job` = privacy and cancel options of the summary this belongs to ({ localOnly, interactive, signal }).
  // job.done: a Map for one summary; a part that was answered is not asked for again when another part has to be divided.
  async function ask(chat, task, prompt, options = {}) {
    const { done, ...job } = options.job || {};
    if (done?.has(prompt)) return done.get(prompt);
    const answer = await askModel(chat, task, prompt, { ...options, job });
    done?.set(prompt, answer);
    return answer;
  }
  async function askModel(chat, task, prompt, { maxTokens = 450, check = summaryProblem, temperature = 0.2, system, job = {}, role = null } = {}) {
    const messages = [
      { role: 'system', content: system || 'אתה מסכם קטעים משיחות וואטסאפ בעברית. רק עובדות שנכתבו, בלי להמציא. נקודות קצרות.' },
      { role: 'user', content: prompt },
    ];
    const own = role ? await roleText(role, { messages, maxTokens, temperature, signal: job.signal }) : null;
    if (own !== null) return own.trim();
    const size = messages.reduce((n, m) => n + budget.estTokens(m.content), 60);
    const { text } = await llmText({
      ...job,
      task,
      localOnly: Boolean(job.localOnly || chat?.local_only),
      privateLocal: Boolean(chat?.local_only),
      sensitive: isPrivateChat(chat),
      maxTokens,
      temperature,
      whole: true, // too long = an error here, and the text is divided; it is never shortened
      ...(check ? { check } : {}), // a block summary is kept for good: never keep a bare title
      build: (ctx) => { if (size + maxTokens > ctx) throw contextError(); return messages; },
    });
    return String(text || '').trim();
  }

  const OPEN_RULE = 'בקשה או שאלה שלפי ההודעות עוד לא טופלה או לא נענתה: שורה נפרדת שמתחילה במילה "פתוח:" עם מי ביקש, ממי ומה. דעה כללית או הזמנה לא מחייבת אינן בקשה. אין כזאת - בלי שורה כזאת.';
  const FACT_RULES = 'סכם ב-2 עד 6 נקודות קצרות (כל נקודה מתחילה ב-"• "): החלטות, בקשות (מי ביקש ממי), מועדים ושעות, רשימות (העתק את כל הפריטים), מידע חשוב. שמור שמות של אנשים, ומי אמר כל מספר. שני אנשים נתנו מספרים שונים ולא הוכרע - כתוב את שניהם. אל תעתיק הודעות אחת אחרי השנייה. דלג על חולין. "אני" = המשתמש.';
  const BLOCK_RULES = `${FACT_RULES} ${OPEN_RULE}`;

  /**
   * One part -> one or more notes in `out`. Too long for the model (or an answer that was cut off) = only this part is divided, a few
   * times at most; the notes that are done stay. out.tolerant: a piece that failed is counted; three of them without one good note end it.
   */
  async function notePart(chat, rows, head, job, out, depth = 0, prevTail = '') {
    if (job.signal?.aborted) throw new LlmError('cancelled');
    const startTs = rows[0].timestamp;
    const endTs = rows[rows.length - 1].timestamp;
    const range = startTs === endTs ? fmtTime(startTs) : `${fmtTime(startTs)} - ${fmtTime(endTs)}`;
    const ctx = prevTail ? `\nהקשר קצר מסוף החלק הקודם (לא לחזור על זה כעובדה חדשה, רק כדי להבין תשובות שמתחילות כאן):\n${prevTail}\n` : '';
    try {
      const text = await ask(chat, 'block part', `${head} (${range}):${ctx}\n${rows.map(lineOf).join('\n')}\n\n${BLOCK_RULES}`, { job });
      out.notes.push({ start: startTs, end: endTs, text });
    } catch (err) {
      const two = divisible(err) && depth < 4 ? chunks.halve(rows) : null;
      if (two) {
        await notePart(chat, two[0], head, job, out, depth + 1, prevTail);
        await notePart(chat, two[1], head, job, out, depth + 1, two[0].slice(-2).map(lineOf).join('\n').slice(0, 280));
        return;
      }
      const fail = budget.isContextError(err) ? new LlmError('too_long') : err;
      if (!out.tolerant || isFatal(fail)) throw fail;
      out.failed += 1;
      logError('Part of a long summary failed:', fail.message);
      if (!out.notes.length && out.failed >= 3) throw fail;
      out.last = fail;
    }
  }
  /**
   * Rows in order -> notes in order. tolerant: a part that failed is counted instead of ending it all.
   * limit: tokens of one part, when smaller parts than the model can read are wanted.
   */
  async function noteParts(chat, rows, { job = {}, tolerant = false, limit = Infinity, onProgress = () => {} } = {}) {
    const parts = chunks.splitRows(rows, lineOf, Math.min(partTokens(), limit), budget.estTokens);
    const out = { notes: [], failed: 0, last: null, tolerant };
    for (let i = 0; i < parts.length; i++) {
      onProgress({ stage: 'parts', done: i, total: parts.length });
      const prevTail = i > 0 ? parts[i - 1].slice(-2).map(lineOf).join('\n').slice(0, 280) : '';
      await notePart(chat, parts[i], `חלק ${i + 1} מתוך ${parts.length} של הודעות מ"${chat?.name || ''}"`, job, out, 0, prevTail);
    }
    if (out.failed && !out.notes.length) throw out.last;
    return { notes: out.notes, failed: out.failed };
  }
  /** One group of notes -> one note, or the notes as they are when the model cannot finish even a pair of them. Nothing is lost. */
  async function mergeGroup(chat, group, job) {
    if (group.length === 1) return group;
    try {
      return [await ask(chat, 'block merge', `אלה סיכומים של חלקים רצופים מהשיחה "${chat?.name || ''}", לפי הסדר:\n\n${group.join('\n\n')}\n\nאחד אותם לסיכום אחד, בלי חזרות. אם משהו השתנה בהמשך - כתוב את המצב האחרון, וציין מה היה קודם. אם שני אנשים אמרו דברים סותרים ולא הוחלט - כתוב את שניהם, עם השמות. ציין תאריכים. ${FACT_RULES}`, { maxTokens: 600, job })];
    } catch (err) {
      if (!divisible(err)) throw err;
      if (group.length === 2) return group;
      const h = Math.ceil(group.length / 2);
      return [...await mergeGroup(chat, group.slice(0, h), job), ...await mergeGroup(chat, group.slice(h), job)];
    }
  }
  /**
   * Join consecutive notes, round by round, until they fit `limit` tokens (or one is left). What cannot be made shorter is returned as
   * it is. Open requests are not in here: see chunks.withoutOpen.
   */
  async function mergeNotes(chat, notes, limit, { job = {}, onProgress = () => {} } = {}) {
    let list = notes.filter(Boolean);
    const total = () => list.reduce((n, t) => n + budget.estTokens(t) + 2, 0);
    for (let round = 1; round <= 8 && list.length > 1 && total() > limit; round++) {
      const groups = chunks.groupNotes(list, partTokens(), budget.estTokens); const next = [];
      for (let i = 0; i < groups.length; i++) {
        if (job.signal?.aborted) throw new LlmError('cancelled');
        onProgress({ stage: 'merge', done: i, total: groups.length });
        next.push(...await mergeGroup(chat, groups[i], job));
      }
      if (next.length >= list.length) break;
      list = next;
    }
    return list;
  }

  /**
   * Open requests of earlier parts that a later part does not show as handled. items: [{ text, at }], pieces: [{ text, at }] in order.
   * The model only returns numbers. An unclear answer or a failure closes nothing: better one request too many than one lost.
   */
  async function stillOpen(chat, items, pieces, { job = {} } = {}) {
    const words = chunks.dedupe(items.map((i) => i.text));
    let open = words.map((text) => ({ text, at: Math.max(...items.filter((i) => i.text === text).map((i) => i.at)) }));
    // 4800: a model of its own for this job has a context of 8192 (roles.js).
    const room = Math.min(4800, Math.floor(partTokens() * 0.6)); const groups = []; let used = 0;
    for (const p of pieces) {
      const t = budget.estTokens(p.text);
      if (!groups.length || used + t > room) { groups.push([]); used = 0; }
      groups[groups.length - 1].push(p); used += t;
    }
    for (const g of groups) {
      const last = g[g.length - 1].at;
      const asked = open.filter((o) => o.at < last);
      for (let i = 0; i < asked.length; i += 25) {
        const list = asked.slice(i, i + 25);
        const later = g.filter((p) => p.at > Math.min(...list.map((o) => o.at)));
        try {
          const answer = await ask(chat, 'open requests', `בקשות ושאלות שהיו פתוחות:\n${list.map((o, n) => `${n + 1}. ${o.text}`).join('\n')}\n\nמה שקרה אחר כך בשיחה:\n${later.map((p) => p.text).join('\n\n')}\n\nאילו מהבקשות נענו, בוצעו או בוטלו במפורש לפי מה שקרה אחר כך? החזר רק את המספרים שלהן, מופרדים בפסיק. אם אף אחת או שלא ברור - החזר 0.`,
            { role: 'questions', maxTokens: 80, check: null, temperature: 0, system: 'אתה בודק אילו בקשות כבר טופלו. מחזיר רק מספרים מופרדים בפסיקים, בלי טקסט נוסף.', job });
          const closed = new Set((chunks.readNumbers(answer, list.length) || []).map((n) => list[n - 1]));
          open = open.filter((o) => !closed.has(o));
        } catch (err) {
          if (job.signal?.aborted) throw new LlmError('cancelled');
          if (isFatal(err)) throw err;
          logError('Check of open requests failed:', err.message);
        }
      }
    }
    return open;
  }

  // Summary of one block (from the database if nothing changed).
  async function blockSummary(chat, start, { job = {}, onProgress } = {}) {
    const end = start + SIZE;
    const rows = await db.getMessagesBetween(chat.chat_id, start, end, 100000);
    if (!rows.length) return null;
    const lastTs = rows[rows.length - 1].timestamp;
    const cached = await db.getBlock(chat.chat_id, start);
    if (cached && cached.message_count === rows.length && cached.last_ts === lastTs && !summaryProblem(cached.content)) return cached;

    // A very busy block: each part gets a note, then the notes are joined. What is still open is kept word for word.
    const { notes } = await noteParts(chat, rows, { job, onProgress });
    let content = notes[0].text;
    if (notes.length > 1) {
      const open = await stillOpen(chat, notes.flatMap((n, i) => chunks.openItems(n.text).map((text) => ({ text, at: i }))), notes.map((n, i) => ({ at: i, text: n.text })), { job });
      const facts = await mergeNotes(chat, notes.map((n) => chunks.withoutOpen(n.text)), 700, { job, onProgress });
      content = [...facts, ...open.map((o) => `פתוח: ${o.text}`)].join('\n');
    }
    if (!content || summaryProblem(content)) throw new Error('empty block summary');
    const row = { chat_id: chat.chat_id, start_ts: start, end_ts: end, message_count: rows.length, last_ts: lastTs, content };
    await db.saveBlock(row);
    return row;
  }

  // All closed blocks with messages between since and until (summarized if needed, oldest first).
  async function closedBlocks(chat, since, until = Math.floor(Date.now() / 1000), { max = 130, job = {}, onProgress = () => {} } = {}) { // 30 days = 121 blocks
    const openStart = blockStart(until);
    const stats = await db.blockStats(chat.chat_id, blockStart(since), openStart, ORIGIN, SIZE);
    const out = [];
    const list = stats.slice(-max);
    let failed = stats.length - list.length; // older than that is reported as missing, not dropped in silence
    for (let i = 0; i < list.length; i++) {
      const start = ORIGIN + list[i].idx * SIZE;
      onProgress({ stage: 'blocks', done: i, total: list.length });
      if (job.signal?.aborted) throw new LlmError('cancelled'); // also between blocks that are already saved
      try {
        const b = await blockSummary(chat, start, { job });
        if (b) out.push(b);
      } catch (err) {
        if (isFatal(err)) throw err;
        failed += 1;
        logError(`Block summary failed (${fmtTime(start)}):`, err.message);
      }
    }
    return { blocks: out, openStart, failed };
  }

  // Text for a final prompt: "[time range] summary" per block.
  const blocksText = (blocks) => blocks.map((b) => `[${label(b)}]\n${b.content}`).join('\n\n');

  // Only what is already saved (no model calls) - used as extra context for questions.
  async function savedText(chat, since, until, maxTokens) {
    const list = (await db.listBlocks(chat.chat_id, blockStart(since), until)).filter((b) => !summaryProblem(b.content));
    const fit = budget.fitNewest(list, (b) => `[${label(b)}] ${b.content}`, maxTokens);
    return fit.map((b) => `[${chat.name || ''} · ${label(b)}] ${b.content}`).join('\n');
  }

  // Background: summarize ended blocks of the last `days` days ahead of time, a few per run,
  // so asking for a week's summary is instant.
  let prefilling = false;
  async function prefill(chats, { days = 7, maxPerRun = 8 } = {}) {
    if (prefilling) return 0;
    prefilling = true;
    let done = 0;
    try {
      const now = Math.floor(Date.now() / 1000);
      for (const chat of chats) {
        const stats = await db.blockStats(chat.chat_id, blockStart(now - days * 86400), blockStart(now), ORIGIN, SIZE);
        for (const s of stats) {
          if (done >= maxPerRun) return done;
          if (s.n < 3) continue;
          const start = ORIGIN + s.idx * SIZE;
          const cached = await db.getBlock(chat.chat_id, start);
          if (cached && cached.message_count === s.n && cached.last_ts === s.last_ts && !summaryProblem(cached.content)) continue;
          await blockSummary(chat, start).then(() => { done += 1; }).catch((err) => logError('Block prefill failed:', err.message));
        }
      }
      if (done) log(`Summarized ${done} time block(s) ahead of time.`);
      return done;
    } finally { prefilling = false; }
  }

  return { SIZE, blockStart, split, blockSummary, closedBlocks, blocksText, savedText, prefill, lineOf, label, fmtTime, noteParts, mergeNotes, stillOpen };
}

module.exports = { createBlocks, contextError, blockStart, BLOCK_SIZE: SIZE };
