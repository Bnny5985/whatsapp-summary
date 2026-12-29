// "Memory" - what the bot knows about the people and the groups, and how it keeps learning.
//
//  1. Groups and contacts - sentences they really wrote, with their source, only where the owner turned it on (knowledge.js).
//     Two kinds that never mix. Rules collect them; no model describes a person or a group.
//  2. Daily questions  - every evening the bot asks the owner 3-5 short questions about things it
//     wasn't sure of today (who is X, what does a word mean, is this group work or family...).
//     Answers are stored and become facts.
//  3. Context          - a summary / question / analysis gets the owner's notes and facts, and a few relevant facts of 1.
//
// Earlier versions let a model write profiles. They are kept in the database, shown as unverified (legacyProfiles), and never used.
// Everything stays on this computer. What 1. collected is left out of every request that a cloud model could read.

const MAX_CONTEXT_CHARS = 2400;      // small local models: keep the memory block short
const QUESTIONS_PER_DAY = Number(process.env.DAILY_QUESTIONS || 4);
const QUESTIONS_HOUR = Number(process.env.DAILY_QUESTIONS_HOUR ?? 21);
const { isGroupJid, isPersonJid, realName, displayName, chatTitle, UNKNOWN_SENDER } = require('./chattype');
const { isPromptEcho, isRunaway, collapseEmoji } = require('./llmtext');

// knowledge: knowledge.js, or null. localModel: the main model runs on this computer. cloudPossible: () => a cloud provider may answer.
function createMemory({ db, openai, model, events, sanitize, stop, log, logError, skipChat = () => false, budget = null, ownerId = () => null, knownAliases = () => ({}), llmRun = null, knowledge = null, localModel = true, cloudPossible = () => false }) {
  const clip = (s, n) => (String(s || '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ''));

  // One way to call a model: the hybrid runner (cloud -> local) when available, else the local model.
  async function gen({ task, sensitive = true, localOnly = false, maxTokens, temperature = 0.2, build }) {
    if (llmRun) return (await llmRun({ task, sensitive, localOnly, maxTokens, temperature, build })).text || '';
    const ctx = budget ? budget.CONTEXT_TOKENS : 8192;
    const res = await openai.chat.completions.create({ model, temperature, max_tokens: maxTokens, stop, messages: build(ctx) });
    return sanitize(res.choices?.[0]?.message?.content) || '';
  }

  const parseArr = (j) => { try { return JSON.parse(j || '[]'); } catch { return []; } };
  const digits = (id) => String(id || '').split('@')[0].replace(/\D/g, '');

  // What the owner taught about one person.
  async function personBlock(person, { facts = 6 } = {}) {
    if (!person) return '';
    const lines = (await db.listPersonFacts(person.id, facts)).map((x) => `• ${clip(x.answer, 160)}`);
    return lines.length ? `- ${displayName(person.name)}:\n  ${lines.join('\n  ')}` : '';
  }

  // ---------- context block for prompts ----------
  /**
   * What the owner wrote or taught about THIS chat, and relevant sourced facts about it and the people in `rows` (the messages at hand).
   * explicitOnly (summaries): without the general facts. local: this request is answered on this computer only.
   */
  async function contextFor(chat, { explicitOnly = false, rows = [], local = false } = {}) {
    if (!chat) return '';
    const row = chat.notes === undefined ? await db.getChat(chat.chat_id) : chat;
    const facts = await db.listMemoryFacts({ chat_id: chat.chat_id, limit: explicitOnly ? 12 : 20, noPerson: true });
    const general = explicitOnly ? [] : await db.listMemoryFacts({ chat_id: null, limit: 8, noPerson: true });
    const taught = [...facts, ...general].map((f) => `- ${f.subject ? `${f.subject}: ` : ''}${f.answer}`);
    const stays = localModel && (local || !cloudPossible());
    const remembered = knowledge && stays ? await knowledge.contextFor(chat, rows).catch((err) => { logError('Memory lookup failed:', err.message); return ''; }) : '';
    const text = [
      row?.notes?.trim() ? `הערות שהמשתמש כתב: ${clip(row.notes.trim(), 300)}` : '',
      remembered,
      taught.length ? `דברים שהמשתמש לימד אותי:\n${taught.join('\n')}` : '',
    ].filter(Boolean).join('\n');
    return text ? `\n\n--- רקע בלבד, לא נאמר בהודעות ---\n${clip(text, MAX_CONTEXT_CHARS)}\n` : '';
  }

  // An older version registered groups as people: such a row is not a person.
  const isPerson = (p) => !parseArr(p.ids).some(isGroupJid);

  /** People whose name / nickname / chat name appears in a free-text question. unique: nobody else fits the same words. */
  async function peopleNamedIn(text) {
    const q = String(text || '');
    const out = [];
    for (const p of (await db.listPeople(300)).filter(isPerson)) {
      const names = [p.name, ...parseArr(p.aliases)].map((n) => realName(n)).filter((n) => n && n.length >= 2 && n !== UNKNOWN_SENDER);
      const firsts = names.map((n) => n.split(/\s+/)[0]).filter((n) => n.length >= 3);
      const best = [...names, ...firsts].filter((n) => q.includes(n)).sort((a, b) => b.length - a.length)[0];
      if (best) out.push({ id: p.id, person: p, names, best, ids: [p.id, ...parseArr(p.ids).map(digits)].filter(Boolean) });
    }
    return out.map((p) => ({ ...p, unique: !out.some((o) => o !== p && o.id !== p.id && o.best.includes(p.best)) })).slice(0, 4);
  }

  // For questions across all chats: general facts + the people the question is about.
  async function generalContext({ question = '' } = {}) {
    const parts = [];
    const facts = await db.listMemoryFacts({ limit: 20, noPerson: true });
    if (facts.length) parts.push(facts.map((f) => `- ${f.chat_name ? `[${f.chat_name}] ` : ''}${f.subject ? `${f.subject}: ` : ''}${f.answer}`).join('\n'));
    for (const n of (await peopleNamedIn(question)).filter((x) => x.unique)) { // two people with one name: nobody is picked
      const b2 = await personBlock(n.person, { facts: 12 });
      if (b2) parts.push(b2);
    }
    return parts.length ? `\n\n--- מה שאני כבר יודע ---\n${clip(parts.join('\n'), MAX_CONTEXT_CHARS)}\n` : '';
  }

  // ---------- people: who writes in the chats (names only, to recognize them in a question) ----------
  async function registerPeople({ days = 60 } = {}) {
    const chats = (await db.listListeningChats()).filter((c) => !skipChat(c));
    const top = await db.topSenders(chats.map((c) => c.chat_id), Math.floor(Date.now() / 1000) - days * 86400, 40);
    const me = digits(ownerId());
    const privates = new Map();
    for (const c of chats) if (c.chat_type === 'direct') privates.set(await db.canonicalId(c.chat_id), realName(c.name));
    for (const t of top) {
      if (!isPersonJid(t.sender_id) || (me && digits(t.sender_id) === me)) continue;
      const name = t.sender_name === UNKNOWN_SENDER ? null : realName(t.sender_name);
      await db.upsertPerson({ id: t.sender_id, name, ids: [t.sender_id], aliases: [name, privates.get(await db.canonicalId(t.sender_id))], message_count: t.count });
    }
    for (const [id, names] of Object.entries(knownAliases() || {})) {
      if (id) await db.upsertPerson({ id, aliases: names, ids: [`${id}@c.us`] });
    }
    return top;
  }

  // What a model noticed along the way (the Partner analysis). It is a guess: kept as "unverified", never used until the owner keeps it.
  async function rememberAboutPerson(id, items, { chat = null, names = [] } = {}) {
    if (!id || !items || !items.length) return 0;
    const cur = await db.getPerson(id);
    const key = await db.upsertPerson({ id, name: cur?.name ? null : names.find((x) => x && !/love|אהובתי/i.test(x)) || names[0] || null, aliases: names, ids: [String(id).includes('@') ? id : `${digits(id)}@c.us`] });
    const person = await db.getPerson(key);
    const norm = (t) => String(t || '').replace(/[^\p{L}\p{N}]/gu, '');
    if (!key) return 0;
    const existing = [...await db.listPersonFacts(key, 200), ...(await db.listUnverified()).learned.filter((f) => f.person_id === key)].map((f) => norm(f.answer));
    let added = 0;
    for (const raw of items.slice(0, 6)) {
      const t = String(raw || '').trim();
      const n = norm(t);
      if (n.length < 5 || existing.some((e) => e === n || e.includes(n) || (n.includes(e) && e.length > 12))) continue;
      const qid = await db.addQuestion({ day: events.israelParts().date, chat_id: chat?.chat_id || null, chat_name: chat?.name || null, about: 'learned', subject: person?.name || names[0] || null, question: null, person_id: key });
      await db.updateQuestion(qid, { answer: clip(t, 300), status: 'unverified', answered_at: Math.floor(Date.now() / 1000) });
      existing.push(n);
      added += 1;
    }
    if (added) log(`${added} unverified note(s) about one person were kept for review`);
    return added;
  }

  // ---------- 1. groups and contacts ----------
  /** Reads what is new in one chat, as a group or as a contact by its own type. Refused when that memory is off. */
  async function learnChat(chat) {
    const scope = knowledge && await knowledge.scopeOf(chat);
    if (!scope) throw new Error('סוג השיחה לא ודאי, ולכן לא נשמר עליה זיכרון');
    return { kind: scope.kind, ...await knowledge.collect(scope.kind, scope.id) };
  }

  /**
   * Profiles that a model wrote in earlier versions: [{ kind, id, name, text, at, status: 'unverified' }]. Nothing is deleted and nothing uses
   * them. kind 'unknown': it cannot be said for certain who or what it is about.
   */
  async function legacyProfiles() {
    const out = [];
    const push = (kind, id, name, text, at) => { if (String(text || '').trim()) out.push({ kind, id: kind === 'unknown' ? null : id, name: kind === 'unknown' ? 'רשומה לא מזוהה' : displayName(name), text: collapseEmoji(text), at, status: 'unverified' }); };
    const chats = await db.listChatsWithStats(0);
    const groups = new Set(chats.filter((c) => c.chat_type === 'group').map((c) => digits(c.chat_id)));
    for (const c of chats) if (c.group_profile) push({ group: 'group', direct: 'contact' }[c.chat_type] || 'unknown', c.chat_type === 'direct' ? await db.canonicalId(c.chat_id) : c.chat_id, chatTitle(c), c.group_profile, c.group_profile_at);
    const { members, learned } = await db.listUnverified();
    const contactOf = async (person) => {
      if (!person || !isPerson(person) || groups.has(String(person.id))) return null;
      const known = new Set();
      for (const id of parseArr(person.ids).filter(isPersonJid)) known.add(await db.canonicalId(id));
      return known.size === 1 ? [...known][0] : null; // several ids that WhatsApp did not link: not certain
    };
    for (const p of await db.listPeople(300)) if (p.profile) { const id = await contactOf(p); push(id ? 'contact' : 'unknown', id, p.name, p.profile, p.profile_at); }
    for (const p of members) { const ok = isPersonJid(p.sender_id); push(ok ? 'contact' : 'unknown', ok ? await db.canonicalId(p.sender_id) : null, p.sender_name, p.profile_text, p.updated_at); }
    for (const f of learned) { const person = await db.getPerson(f.person_id); const id = await contactOf(person); push(id ? 'contact' : 'unknown', id, person?.name || f.subject, f.answer, f.answered_at); }
    return out;
  }

  // ---------- 2. daily questions ----------
  async function generateDailyQuestions({ force = false } = {}) {
    const today = events.israelParts().date;
    if (!force && (await db.getSetting('last_questions_date')) === today) return db.listQuestions({ status: 'open' });

    const since = Math.floor(Date.now() / 1000) - 24 * 3600;
    const active = (await db.getActiveChatsSince(since, 3))
      .filter((c) => !c.is_unknown && c.chat_type !== 'unknown' && !skipChat(c))
      .slice(0, 5);
    if (!active.length) { await db.setSetting('last_questions_date', today); return []; }

    const asked = (await db.listQuestions({ status: null, limit: 60 })).filter((q) => q.question).map((q) => `- ${q.question}`).join('\n');
    const perChatRows = [];
    for (const c of active) {
      const rows = (await db.getMessagesSince(c.chat_id, since, 200)).slice(-150);
      if (rows.length) perChatRows.push({ c, rows, ctx: clip(await contextFor(c, { rows, local: active.some((x) => x.local_only) }), 300) });
    }
    if (!perChatRows.length) return [];
    const makeBlocks = (ctxTokens) => {
      const perChat = budget ? Math.floor((budget.historyBudget({ answerTokens: 700, fixedText: asked, context: ctxTokens }) - 600) / perChatRows.length) : 1e9;
      return perChatRows.map(({ c, rows, ctx }) => {
        const fit = budget ? budget.fitNewest(rows, (r) => `${r.sender_name}: ${clip(r.content, 200)}`, perChat - 150) : rows;
        return `=== ${c.chat_type === 'group' ? 'קבוצה' : 'שיחה פרטית'}: "${chatTitle(c)}" ===${ctx}\n${fit.map((r) => `${r.from_me ? 'אני' : displayName(r.sender_name)}: ${clip(collapseEmoji(r.content), 200)}`).join('\n')}`;
      });
    };

    const raw = await gen({
      task: 'daily questions',
      sensitive: active.some((c) => !c.is_group),
      localOnly: active.some((c) => c.local_only),
      maxTokens: 700,
      temperature: 0.3,
      build: (ctxTokens) => [
        { role: 'system', content: 'אתה עוזר אישי שלומד להכיר את האנשים והקבוצות של המשתמש. כותב בעברית, JSON תקין בלבד.' },
        {
          role: 'user',
          content: `אלה ההודעות של היום מהשיחות של המשתמש ("אני" = המשתמש):

${makeBlocks(ctxTokens).join('\n\n')}

נסח עד ${QUESTIONS_PER_DAY} שאלות קצרות למשתמש, שהתשובות עליהן יעזרו לך להבין טוב יותר את הקונטקסט בפעם הבאה:
מי זה אדם מסוים ומה הקשר שלו למשתמש, מה פירוש מילה/קיצור/כינוי, האם משהו שנאמר דורש ממנו פעולה, מה האופי של קבוצה, איך מישהו מתבטא (צוחק? רציני?).
שאלות ספציפיות לדברים שבאמת עלו היום, שאפשר לענות עליהן במשפט אחד. אל תשאל על דברים שכבר ידועים לך. אל תניח בשאלה מין, קרבה או תפקיד שלא נכתבו.
אל תחזור על שאלות שכבר נשאלו:
${asked || '(אין)'}

החזר JSON בלבד:
{"questions":[{"chat":"שם השיחה בדיוק כמו למעלה","about":"person|group|word|action","subject":"על מי / על מה (שם קצר)","question":"השאלה"}]}`,
        },
      ],
    });
    const parsed = events.parseJsonLoose(raw || '');
    const list = Array.isArray(parsed?.questions) ? parsed.questions : [];
    const created = [];
    const norm = (t) => String(t || '').replace(/[^\p{L}\p{N}]/gu, '');
    const seen = new Set((await db.listQuestions({ status: null, limit: 300 })).map((x) => norm(x.question)));
    for (const q of list.slice(0, QUESTIONS_PER_DAY)) {
      const question = String(q?.question || '').trim();
      if (question.length < 6 || seen.has(norm(question)) || isPromptEcho(question) || isRunaway(question)) continue; // never ask the same thing twice
      seen.add(norm(question));
      const chatName = String(q.chat || '').replace(/["״]/g, '').trim();
      // Two chats with one name: the question is kept without a chat, never put on a guess.
      const only = (list) => (list.length === 1 ? list[0] : null);
      const titleOf = (c) => chatTitle(c).replace(/["״]/g, '');
      const chat = chatName ? only(active.filter((c) => titleOf(c) === chatName)) || only(active.filter((c) => titleOf(c).includes(chatName))) : null;
      const about = ['person', 'group', 'word', 'action'].includes(q.about) ? q.about : 'group';
      const who = about === 'person' && q.subject ? only((await peopleNamedIn(String(q.subject))).filter((p) => p.unique)) : null;
      const id = await db.addQuestion({
        day: today,
        chat_id: chat?.chat_id || null,
        chat_name: chat?.name || null,
        about,
        person_id: who?.id || null,
        subject: clip(String(q.subject || '').trim(), 60) || null,
        question: clip(question, 300),
      });
      if (id) created.push(id);
    }
    await db.setSetting('last_questions_date', today);
    log(`Daily questions: ${created.length} new`);
    return db.listQuestions({ status: 'open' });
  }

  async function answerQuestion(id, answer) {
    const text = String(answer || '').trim();
    if (!text) throw new Error('אין תשובה');
    await db.updateQuestion(id, { answer: clip(text, 600), status: 'answered', answered_at: Math.floor(Date.now() / 1000) });
    return db.getQuestion(id);
  }

  // A fact the owner adds by hand ("דני = האח של רותי", "קבוצת X היא העבודה").
  async function addFact({ chat_id = null, chat_name = null, subject = null, text, person_id = null }) {
    const t = String(text || '').trim();
    if (!t) throw new Error('אין טקסט');
    const id = await db.addQuestion({
      day: events.israelParts().date, chat_id, chat_name, about: 'fact', subject: clip(subject || '', 60) || null, question: null, person_id,
    });
    await db.updateQuestion(id, { answer: clip(t, 600), status: 'answered', answered_at: Math.floor(Date.now() / 1000) });
    return db.getQuestion(id);
  }

  // ---------- schedulers ----------
  // Evening: questions (after the digest hour, once a day). Telegram gets them too, when configured.
  function startQuestionScheduler({ notify } = {}) {
    let lastTry = 0;
    setInterval(async () => {
      try {
        const now = events.israelParts();
        if (now.hour < QUESTIONS_HOUR) return;
        if ((await db.getSetting('last_questions_date')) === now.date) return;
        if (Date.now() - lastTry < 30 * 60 * 1000) return; // model was down - try again in 30 min
        lastTry = Date.now();
        const open = await generateDailyQuestions();
        if (open.length && notify) await notify(open);
      } catch (err) {
        logError('Daily questions failed:', err.message);
      }
    }, 60 * 1000);
  }

  return { contextFor, generalContext, peopleNamedIn, registerPeople, rememberAboutPerson, learnChat, legacyProfiles, knowledge, generateDailyQuestions, answerQuestion, addFact, startQuestionScheduler, QUESTIONS_HOUR };
}

module.exports = { createMemory };
