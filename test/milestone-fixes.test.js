// Synthetic tests for Milestone 1-6 fixes. No network, no GPU, no real WhatsApp data.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const partner = require('../partner');
const { createBlocks } = require('../blocks');
const chunks = require('../chunks');
const budget = require('../budget');
const { startWebServer } = require('../web');

const root = path.join(__dirname, '..');

test('partner.sanitizeState and view strip literal null and prompt echoes from pending items', () => {
  const dirty = {
    ...partner.emptyState(),
    configured: true,
    chat_name: 'דמות בדיונית',
    wants: ['null', 'להביא חלב', 'or null'],
    tasks: [{ text: 'undefined', due: 'null' }, { text: 'לקנות לחם', due: 'היום' }],
    lists: [{ title: 'null', items: ['חלב', 'null', 'ביצים'] }],
    learned: ['none', 'אוהבת קפה שחור'],
    pending: [
      { id: '1', ts: 1000, quote: 'null', about: 'or null', suggested: 'null' },
      { id: '2', ts: 2000, quote: 'מתי אתה חוזר היום?', about: 'שעת חזרה', suggested: 'null' },
    ],
  };
  const v = partner.view(dirty, { male: false });
  assert.deepStrictEqual(v.wants, ['להביא חלב']);
  assert.deepStrictEqual(v.tasks.map((t) => t.text), ['לקנות לחם']);
  assert.strictEqual(v.tasks[0].due, 'היום');
  assert.deepStrictEqual(v.lists, [{ title: 'רשימה', items: ['חלב', 'ביצים'] }]);
  assert.deepStrictEqual(v.learned, ['אוהבת קפה שחור']);
  assert.strictEqual(v.needs_reply, true);
  assert.strictEqual(v.waiting_count, 1);
  assert.strictEqual(v.reply_quote, 'מתי אתה חוזר היום?');
  assert.strictEqual(v.reply_about, 'שעת חזרה');
  assert.strictEqual(v.suggested_reply, null);
});

test('partner.merge keeps unanswered incoming question when I only defer, closes it when I answer', () => {
  const base = partner.emptyState();
  const asked = { id: 'm1', from_me: 0, timestamp: 100, content: 'איפה החבילה שהזמנו?' };
  const defer = { id: 'm2', from_me: 1, timestamp: 120, content: 'אבדוק ואחזור אליך' };
  const r1 = partner.merge(base, { wants: [], tasks: [], lists: [], learned: [], closed: [], questions: [{ source: 'm1', about: 'מיקום חבילה', answered: false, suggested: 'אגיע ב-18:00' }] }, [asked, defer]);
  assert.strictEqual(r1.state.pending.length, 1);
  assert.strictEqual(r1.state.pending[0].suggested, null, 'unsupported hour 18:00 must be dropped');

  const answered = { id: 'm3', from_me: 1, timestamp: 200, content: 'החבילה הגיעה לדואר' };
  const r2 = partner.merge(r1.state, { wants: [], tasks: [], lists: [], learned: [], closed: [{ item: 'q1', source: 'm1' }], questions: [] }, [answered]);
  assert.strictEqual(r2.state.pending.length, 0);
});

test('blocks.noteParts adds overlap context from previous part and records start/end timestamps', async () => {
  const prompts = [];
  const blocks = createBlocks({
    db: {},
    budget,
    events: { TZ: 'Asia/Jerusalem' },
    isPrivateChat: () => false,
    log: () => {},
    logError: () => {},
    llmText: async ({ build }) => {
      const msgs = build(4096);
      prompts.push(msgs[1].content);
      return { text: '• נקודה בדיונית' };
    },
  });
  const rows = Array.from({ length: 12 }, (_, i) => ({
    timestamp: 1700000000 + i * 60,
    sender_name: 'דמות',
    content: `הודעה בדיונית ${i} ${'תוכן '.repeat(80)}`,
  }));
  const orig = chunks.splitRows;
  // Force multiple parts by passing a tiny context window through budget
  budget.setLocalContext(2200);
  try {
    const res = await blocks.noteParts({ chat_id: 'f@g.us', name: 'קבוצה' }, rows);
    assert.ok(res.notes.length >= 2, 'expected multiple parts');
    assert.ok(res.notes[0].end >= res.notes[0].start);
    assert.ok(prompts[1].includes('הקשר קצר מסוף החלק הקודם'));
  } finally {
    budget.setLocalContext(null);
    assert.strictEqual(chunks.splitRows, orig);
  }
});

test('ui.html loads wb-glass.css last with no duplicate font-face and maps custom SVGs', () => {
  const html = fs.readFileSync(path.join(root, 'ui.html'), 'utf8');
  assert.ok(!/@font-face\s*\{/.test(html), 'duplicate @font-face must be removed from ui.html');
  assert.ok(html.indexOf('href="/public/settings.css"') < html.indexOf('href="/public/wb-glass.css"'), 'wb-glass.css must load after settings.css');
  assert.match(html, /\/public\/brand-mark\.png/);
  assert.match(html, /\/public\/icons\/nav-settings\.svg/);
  assert.match(html, /\/public\/icons\/nav-partner\.svg/);
  assert.match(html, /id="dotDialog"/);
  assert.match(html, /data-dot-send=/);
  assert.match(html, /class="tabbar"[\s\S]*?data-open-settings="partner"/);
  assert.match(html, /data-sum-cancel=/);
  assert.match(html, /data-sum-retry=/);
  const settingsJs = fs.readFileSync(path.join(root, 'public', 'settings.js'), 'utf8');
  assert.match(settingsJs, /st-mobile-bar/);
  assert.match(settingsJs, /set-models/);
  assert.match(settingsJs, /act-back/);
});

test('web.js safely serves /public/icons/*.svg and blocks traversal or non-svg requests', async () => {
  const srv = startWebServer({
    db: { getSetting: async () => null },
    events: { TZ: 'Asia/Jerusalem' },
    calendar: {},
    log: () => {},
    logError: () => {},
  });
  await new Promise((r) => srv.once('listening', r));
  const port = srv.address().port;
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    }).on('error', reject);
  });
  try {
    const ok = await get('/public/icons/nav-partner.svg');
    assert.strictEqual(ok.status, 200);
    assert.match(ok.headers['content-type'], /^image\/svg\+xml/);
    assert.strictEqual(ok.headers['x-content-type-options'], 'nosniff');
    assert.match(ok.body, /<svg/);
    for (const bad of ['/public/icons/../settings.js', '/public/icons/..%2fsettings.js', '/public/icons/nonexistent.svg', '/public/icons/test.js', '/public/fonts/../settings.js']) {
      const r = await get(bad);
      assert.strictEqual(r.status, 404, `expected 404 for ${bad}, got ${r.status}`);
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

test('web.js exposes alias endpoint (private only) and summary status/cancel endpoints', async () => {
  const aliases = new Map();
  let aborted = false;
  const fakeDb = {
    getChatByRowid: async (id) => {
      if (id === 1) return { rowid: 1, chat_id: '972501234567@s.whatsapp.net', is_group: 0, name: aliases.get(1) || 'שם ישן' };
      if (id === 2) return { rowid: 2, chat_id: '123@g.us', is_group: 1, name: 'קבוצה' };
      return null;
    },
    setAlias: async (_jid, alias) => { aliases.set(1, alias); return alias || null; },
    getLatestSummary: async () => null,
    getSetting: async () => null,
  };
  const srv = startWebServer({
    db: fakeDb,
    events: { TZ: 'Asia/Jerusalem' },
    calendar: {},
    summarizeChat: async (_c, { signal, onProgress }) => {
      onProgress({ stage: 'parts', done: 1, total: 3 });
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 400);
        signal.addEventListener('abort', () => { clearTimeout(t); aborted = true; const e = new Error('cancelled'); e.code = 'cancelled'; reject(e); });
      });
      return null;
    },
    log: () => {},
    logError: () => {},
  });
  await new Promise((r) => srv.once('listening', r));
  const port = srv.address().port;
  const req = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ host: '127.0.0.1', port, path: p, method, agent: false, headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
  try {
    const g = await req('POST', '/api/chats/2/alias', { alias: 'בדיקה' });
    assert.strictEqual(g.status, 400);
    const ok = await req('POST', '/api/chats/1/alias', { alias: 'כינוי ידני' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.name, 'כינוי ידני');

    const sumPromise = req('POST', '/api/chats/1/summarize', { hours: 24, detail: 'full' });
    await new Promise((r) => setTimeout(r, 60));
    const st = await req('GET', '/api/chats/1/summarize/status');
    assert.strictEqual(st.json.state, 'running');
    assert.strictEqual(st.json.stage, 'parts');
    const c = await req('POST', '/api/chats/1/summarize/cancel', {});
    assert.strictEqual(c.status, 200);
    const sumRes = await sumPromise;
    assert.strictEqual(aborted, true);
    assert.strictEqual(sumRes.json.cancelled, true);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});
