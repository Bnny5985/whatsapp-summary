/* Setup screen: which model writes the summaries, then linking WhatsApp (the pairing screen in ui.html). It opens by itself
   1. on a new install, before the pairing screen and the dashboard;
   2. once after an upgrade: the model in use is named, and keeping it changes nothing.
   An answer (also "later") is remembered by the engine, so it does not come back. Nothing is downloaded, and no engine is changed,
   before the button is pressed. Uses the page's helpers: $, esc, api (ui.html). Opened again from Settings > local models. */
(() => {
  'use strict';
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });
  const gb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}GB` : `${Math.max(1, Math.round((n || 0) / 1e6))}MB`);
  const ENGINES = [['builtin', 'מובנה (מומלץ)', 'פועל בתוך התוכנה, בלי להתקין שום דבר'], ['lmstudio', 'LM Studio', 'אם הוא כבר מותקן אצלך'], ['ollama', 'Ollama', 'אם הוא כבר מותקן אצלך'],
    ['custom', 'כתובת אחרת', 'שרת אחר במחשב הזה, תואם OpenAI'], ['cloud', 'ספק ענן', 'רק אם תבחר בזה: טקסט מהשיחות יישלח לספק'], ['none', 'בלי מודל כרגע', 'השיחות יופיעו, בלי סיכומים']];
  const EXTERNAL = ['lmstudio', 'ollama', 'custom'];

  const ov = document.createElement('div');
  ov.id = 'setupOverlay';
  ov.className = 'hidden';
  ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-labelledby', 'setupTitle');
  ov.innerHTML = '<div class="card card-pad setup-box"><h2 id="setupTitle">המודל שמסכם, אצלך במחשב</h2><div id="setupBody"></div></div>';
  document.body.appendChild(ov);
  const body = $('#setupBody', ov);
  const isOpen = () => !ov.classList.contains('hidden');
  let timer = null;
  let scanTimer = null;
  let state = null;    // what the screen shows, see open()
  let asked = 0;       // only the newest size answer counts
  let auto = false;    // opened by itself: "later" is then an answer to remember
  let deciding = true; // not known yet whether the screen has to open
  window.wbOnboarding = { holding: () => deciding || isOpen() }; // the pairing screen waits for this one (pollLink in ui.html)

  function close() {
    clearTimeout(timer); clearTimeout(scanTimer); timer = scanTimer = null;
    ov.classList.add('hidden'); deciding = false;
    window.pollLink?.(); // step 2, when WhatsApp is not linked yet
  }
  const answer = (action, choice) => post('/api/ai/onboarding', choice ? { action, choice } : { action }).catch(() => {});
  const isLinked = () => fetch('/api/wa/status').then((r) => r.json()).then((s) => !s.needsLink).catch(() => true);

  // ---------- the models to choose from ----------
  const proof = (m) => (m.tested === 'synthetic' ? 'נבדק על טקסט סינתטי בלבד.' : m.inference_verified === false ? 'טרם נבדק בפועל.' : '');
  const speed = (m) => (m.fit === 'no' ? 'גדול מדי למחשב הזה' : m.fit === 'gpu' ? 'רץ על כרטיס המסך' : 'רץ על המעבד, לאט יותר');
  function fromDisk(m) {
    const where = `נמצא ב-${m.source}${m.folder ? ` · ${m.folder}` : ''} (${gb(m.size)})${m.copies ? ` · יש עוד ${m.copies} עותקים` : ''}.`;
    const checked = m.tested ? `בבדיקה בעברית במחשב הזה: ${m.tested.passed} מתוך ${m.tested.of}.` : m.dicta ? 'עוד לא נבדק במחשב הזה.' : '';
    return { id: `local:${m.id}`, pick: { reuse: m.id }, title: m.label, dicta: m.dicta, params: m.params_b, ok: m.selectable !== false, suggested: m.suggested, tag: m.active_main ? 'בשימוש עכשיו' : 'כבר במחשב שלך',
      why: m.selectable === false ? `${where} אי אפשר לבחור: ${m.problem}.` : `${where} ${speed(m)}. ${checked} משתמשים בקובץ הקיים, בלי להעתיק ובלי להוריד.` };
  }
  function fromCatalog(m) {
    const ok = m.selectable !== false;
    return { id: `repo:${m.repo}`, pick: { repo: m.repo }, title: m.name, dicta: m.dicta, params: m.params_b, ok, suggested: m.recommended, tag: !ok ? 'לא מתאים למחשב הזה' : m.recommended ? 'מומלץ' : m.larger ? 'גדול יותר' : '',
      why: `${speed(m)}. ${ok ? 'להורדה' : 'גודל'}: כ-${m.est_gb}GB. ${proof(m)}${m.origin === 'community' ? ' המרת קהילה.' : ''}${m.license ? ` רישיון: ${m.license}.` : ''}` };
  }
  /** DictaLM first: files that are here, then downloads. After them the other families, in the same order. */
  function buildOptions(rec, local) {
    const here = new Set(local.filter((m) => m.selectable !== false).map((m) => m.pin).filter(Boolean));
    const all = [...local.map(fromDisk), ...(rec.main || []).filter((m) => !here.has(m.repo)).map(fromCatalog)];
    return [...all.filter((o) => o.dicta), ...all.filter((o) => !o.dicta)];
  }
  /** Small models for sorting, for the second list. */
  function buildAgents(rec, local) {
    const here = new Set(local.filter((m) => m.selectable !== false).map((m) => m.pin).filter(Boolean));
    const all = [...local.filter((m) => m.selectable !== false && m.params_b >= 1.2 && m.params_b <= 4.6).map(fromDisk), ...(rec.agent || []).filter((m) => m.selectable !== false && !here.has(m.repo)).map(fromCatalog)];
    return [...all.filter((o) => o.dicta), ...all.filter((o) => !o.dicta)];
  }
  const onDisk = (o) => o.id.startsWith('local:');
  function firstChoice(options) {
    const good = options.filter((o) => o.ok && o.suggested);
    return (good.find((o) => o.dicta && onDisk(o)) || good.find((o) => o.dicta) || good.find(onDisk) || good[0] || options.find((o) => o.ok))?.id || null;
  }
  const readLocal = () => post('/api/ai/local-models').then((r) => r.models).catch(() => []);

  async function open(byItself = false, again = false) {
    auto = byItself;
    ov.classList.remove('hidden');
    body.innerHTML = '<p class="meta" role="status">בודק את המחשב: מעבד, כרטיס מסך, זיכרון, מקום בדיסק ומודלים שכבר קיימים…</p><div class="skeleton">רגע…</div>';
    const [st, linked] = await Promise.all([api('/api/ai/status').catch(() => null), isLinked()]);
    state = { linked, current: st?.current || null, engine: 'builtin', main: null, touched: false, agent: st?.current?.agent ? 'keep' : '', scan: null, folder: '', scanError: '', ext: null };
    if (st?.setup?.state === 'running' || (!again && st?.setup?.state === 'error')) return progress();
    const [rec, local, scan] = await Promise.all([api('/api/ai/recommend').catch((err) => ({ failed: err.message, main: [], agent: [] })), readLocal(), post('/api/ai/scan-status').catch(() => null)]);
    if (!isOpen()) return;
    Object.assign(state, { rec, hw: rec.hardware || st?.hardware, scan });
    setLocal(local);
    draw();
    if (scan?.state === 'running') watchScan();
    else if (scan && !scan.at) startScan({ all: true }); // the first time: look for models on all the fixed disks. It can be stopped.
  }
  function setLocal(local) {
    state.options = buildOptions(state.rec, local);
    state.agents = buildAgents(state.rec, local);
    const has = (list, id) => list.some((o) => o.id === id && o.ok);
    if (state.main && !has(state.options, state.main)) state.touched = false;
    // With a model in use nothing is chosen for the user.
    if (!state.touched) state.main = state.current ? null : firstChoice(state.options);
    if (state.agent && state.agent !== 'keep' && !has(state.agents, state.agent)) state.agent = '';
  }

  // ---------- the screen ----------
  function scanText() {
    const s = state.scan;
    return state.scanError ? state.scanError
      : s?.state === 'running' ? `מחפש מודלים במחשב: ${s.root || ''} · ${Number(s.dirs || 0).toLocaleString('he-IL')} תיקיות · ${s.found || 0} קבצים. נקראים רק שמות קבצים וכותרות של קובצי מודל.`
        : s?.stopped === 'cancelled' ? 'החיפוש נעצר לפני הסוף. ייתכן שיש במחשב עוד מודלים.'
          : s?.stopped ? 'החיפוש לא הגיע לסוף. אפשר לחפש בתיקייה מסוימת.'
            : s?.at ? `חיפוש אחרון במחשב: ${new Date(s.at).toLocaleString('he-IL')}, נמצאו ${s.found} קובצי מודל.${scopeText(s.scope)}` : '';
  }
  /** Where the last search looked, and what it left out: it is never "the whole computer". */
  function scopeText(c) {
    if (!c?.roots) return '';
    return ` נבדק: ${c.roots.join(', ')}. לא נבדקו תיקיות מערכת, תיקיות פרטיות של תוכנות, קיצורי דרך, ענן וכוננים ניידים${c.denied ? `, ו-${Number(c.denied).toLocaleString('he-IL')} תיקיות שאין אליהן גישה` : ''}. מודל שנמצא שם אפשר לחפש לפי תיקייה.`;
  }
  function scanHtml() {
    return `<p class="meta" id="setupScanMsg" role="status">${esc(scanText())}</p><div class="st-row">${state.scan?.state === 'running' ? '<button class="btn btn-ghost btn-sm" type="button" id="setupScanStop">עצור את החיפוש</button>'
      : `<button class="btn btn-ghost btn-sm" type="button" id="setupScanAll">חפש בכל הכוננים</button><input class="field" id="setupFolder" dir="ltr" aria-label="תיקיית מודלים" placeholder="F:\\models" value="${esc(state.folder)}"><button class="btn btn-ghost btn-sm" type="button" id="setupFolderGo">חפש בתיקייה</button>`}</div>`;
  }
  function builtinHtml() {
    const { rec, options, agents, hw, current } = state;
    const gpu = (hw?.gpus || []).filter((g) => g.vram_gb).map((g) => `${g.name} (${g.vram_gb}GB)`).join(', ');
    const notice = rec.failed ? `לא הצלחתי להכין המלצה: ${rec.failed}`
      : rec.source === 'curated' ? `רשימת המודלים העדכנית לא זמינה כרגע (${rec.error}). אלה מודלים מרשימה קבועה מ-${new Date(rec.fetched_at).toLocaleDateString('he-IL')}. גם ההורדה עצמה צריכה אינטרנט.`
      : rec.source === 'cache' && rec.error ? `רשימת המודלים לא התעדכנה (${rec.error}). מוצגת הרשימה מ-${new Date(rec.fetched_at).toLocaleDateString('he-IL')}.` : '';
    return `${hw ? `<div class="setup-hw meta"><span>מעבד: ${esc(hw.cpu || '')} (${hw.cpu_cores} ליבות)</span><span>כרטיס מסך: ${esc(gpu || 'אין מתאים')}</span><span>זיכרון: ${hw.ram_gb}GB</span>${hw.disk_free ? `<span>פנוי בדיסק: ${gb(hw.disk_free)}</span>` : ''}</div>` : ''}
      ${notice ? `<p class="setup-note" role="status">${esc(notice)}</p>` : ''}
      ${scanHtml()}
      <div class="st-list" id="setupOptions">${options.map((o) => `<label class="st-opt"><input type="radio" name="setupMain" value="${esc(o.id)}" ${o.id === state.main ? 'checked' : ''}${o.ok ? '' : ' disabled'}><b><bdi>${esc(o.title)}</bdi> ${o.tag ? `<i class="st-badge brand">${esc(o.tag)}</i>` : ''}</b><span>${esc(o.why)}</span></label>`).join('')
        || '<p class="meta">לא נמצא מודל שמתאים למחשב הזה.</p>'}</div>
      ${agents.length || current?.agent ? `<label class="st-field setup-agent">מודל קטן למיון הודעות (לא חובה)<select class="select" id="setupAgent">${current?.agent ? `<option value="keep" ${state.agent === 'keep' ? 'selected' : ''}>להשאיר את הקיים: ${esc(current.agent)}</option>` : ''}<option value="" ${state.agent === '' ? 'selected' : ''}>בלי</option>${agents.map((o) => `<option value="${esc(o.id)}" ${o.id === state.agent ? 'selected' : ''}>${esc(o.title)}${onDisk(o) ? ' (כבר במחשב)' : ''}</option>`).join('')}</select></label>
      <p class="meta">אם שני המודלים לא נכנסים יחד לזיכרון, הם נטענים בתור, אחד בכל פעם.</p>` : ''}
      <p class="meta" id="setupSize" role="status"></p>
      <div class="st-row setup-actions"><button class="btn btn-primary" type="button" id="setupGo" disabled>בחר מודל</button>${laterHtml()}</div>`;
  }
  const laterHtml = () => (state.current ? '' : '<button class="btn btn-ghost" type="button" id="setupLater">אחר כך</button>');
  function externalHtml() {
    const x = state.ext;
    const field = (id, optional) => (x.models?.length
      ? `<select class="select" id="${id}" dir="ltr">${optional ? '<option value="">ללא</option>' : ''}${x.models.map((m) => `<option value="${esc(m.id)}">${esc(m.id)}</option>`).join('')}</select>`
      : `<input class="field" id="${id}" dir="ltr" value="">`);
    return `<div class="st-grid"><label class="st-field">כתובת<input class="field" id="setupExtUrl" dir="ltr" value="${esc(x.url)}"></label><label class="st-field">מודל ראשי${field('setupExtModel')}</label><label class="st-field">מודל קטן למיון (לא חובה)${field('setupExtFast', true)}</label></div>
      <p class="meta" id="setupExtMsg" role="status">${esc(x.text)}</p>
      <div class="st-row setup-actions"><button class="btn btn-primary" type="button" id="setupExtSave">שמור והמשך</button><button class="btn btn-ghost btn-sm" type="button" id="setupExtLoad">רענן את רשימת המודלים</button>${laterHtml()}</div>`;
  }
  function draw() {
    const { current, linked } = state;
    const typed = $('#setupFolder', ov); if (typed) state.folder = typed.value;
    const eng = state.engine;
    body.innerHTML = `
      <p class="meta">${linked ? 'וואטסאפ כבר מחובר, אין צורך לסרוק קוד שוב.' : 'שלב 1 מתוך 2: בחירת מודל. אחר כך מחברים את וואטסאפ.'}</p>
      ${current ? `<div class="setup-hw"><span>המודל שבשימוש עכשיו: <b><bdi>${esc(current.label)}</bdi></b> (${esc(ENGINES.find(([id]) => id === current.engine)?.[1] || current.engine)})</span></div>
      <div class="st-row setup-actions"><button class="btn btn-primary" type="button" id="setupKeep">להמשיך עם המודל הקיים</button><button class="btn btn-ghost" type="button" id="setupLater">אחר כך</button></div>
      <p class="meta">הבדיקה הזו מופיעה פעם אחת. בלי בחירה חדשה כאן, שום דבר לא משתנה. אפשר לחזור אליה בהגדרות › מודלים מקומיים.</p>`
        : '<p class="meta">כדי לסכם צריך מודל שפה. מודל מקומי רץ כאן במחשב, וההודעות לא יוצאות ממנו. אפשר לדחות, ולחזור לכאן בהגדרות › מודלים מקומיים.</p>'}
      <div class="st-opts">${ENGINES.map(([id, title, text]) => `<label class="st-opt"><input type="radio" name="setupEngine" value="${id}" ${id === eng ? 'checked' : ''}><b>${title}</b><span>${text}</span></label>`).join('')}</div>
      ${eng === 'builtin' ? builtinHtml() : EXTERNAL.includes(eng) ? externalHtml()
        : eng === 'cloud' ? `<p class="meta">שום דבר לא נשלח עד שמוסיפים ספק ומפתח בהגדרות ושומרים שם. מצב הפרטיות שלך לא משתנה כאן.</p><div class="st-row setup-actions"><button class="btn btn-primary" type="button" id="setupCloud">להגדרות הענן</button>${laterHtml()}</div>`
          : `<p class="meta">${current ? 'המודל הקיים נשאר כמו שהוא.' : 'אפשר לבחור מודל בכל זמן בהגדרות › מודלים מקומיים.'}</p><div class="st-row setup-actions"><button class="btn btn-primary" type="button" id="setupNone">${linked ? 'לדשבורד' : 'המשך לחיבור וואטסאפ'}</button>${laterHtml()}</div>`}`;
    if (eng === 'builtin') size();
  }

  function picks() {
    const main = state.options.find((o) => o.id === state.main && o.ok)?.pick || null;
    const small = state.agents.find((o) => o.id === state.agent && o.id !== state.main)?.pick || null;
    return { main, ...(state.agent === 'keep' ? {} : { agent: small }) }; // no "agent" at all = the present one stays
  }
  /** The exact download size, from the server. The button stays off until it is known. */
  async function size() {
    const n = ++asked;
    const go = $('#setupGo', ov); const line = $('#setupSize', ov);
    const p = picks();
    // Only a sorting model can be added to a built-in main model that is in use already.
    if (!p.main && !(p.agent && state.current?.engine === 'builtin')) { go.disabled = true; go.textContent = 'בחר מודל'; line.textContent = ''; return; }
    go.disabled = true; go.textContent = 'מחשב גודל…'; line.textContent = '';
    let q;
    try { q = await post('/api/ai/quote', p); } catch (err) { if (n === asked && isOpen()) { go.textContent = 'התקן'; line.textContent = `${err.message} אפשר לבחור מודל אחר או לנסות שוב.`; } return; }
    if (n !== asked || !isOpen()) return;
    line.textContent = q.total ? `סך הכול להורדה: ${gb(q.total)}${q.disk_free ? `, מתוך ${gb(q.disk_free)} פנויים בדיסק` : ''}. כל קובץ נבדק אחרי ההורדה, והורדה שנקטעה ממשיכה מאותו מקום.` : 'אין מה להוריד: הכול כבר נמצא במחשב.';
    if (!q.enough_disk) line.textContent = `אין מספיק מקום בדיסק: צריך ${gb(q.total)} ועוד מעט רזרבה, ופנויים ${gb(q.disk_free)}.`;
    go.disabled = !q.enough_disk;
    go.textContent = q.total ? `הורד והתקן (${gb(q.total)})` : 'התחל להשתמש';
  }

  // ---------- searching the computer ----------
  async function startScan(what) {
    state.scanError = '';
    try { state.scan = await post('/api/ai/scan', what); } catch (err) { state.scanError = err.message; }
    if (!isOpen()) return;
    redraw();
    if (state.scan?.state === 'running') watchScan();
  }
  function watchScan() { clearTimeout(scanTimer); scanTimer = setTimeout(followScan, 1500); }
  async function followScan() {
    const s = await post('/api/ai/scan-status').catch(() => null);
    if (!isOpen() || !state.options) return;
    if (s) state.scan = s;
    // While it runs only its own line changes: a redraw would close an open list and ask for the size again.
    if (!s || s.state === 'running') { const line = $('#setupScanMsg', ov); if (line) line.textContent = scanText(); return watchScan(); }
    const local = await readLocal();
    if (!isOpen()) return;
    setLocal(local);
    redraw();
  }
  /** Not while the user is using another part of the screen, or once the installation started. */
  function redraw() { if (state.engine === 'builtin' && !state.busy) draw(); }

  // ---------- another program on this computer ----------
  async function loadExternal(url) {
    const eng = state.engine;
    state.ext = { url: url || '', models: null, text: 'קורא את רשימת המודלים…' };
    draw();
    if (!url) {
      const s = await api('/api/settings').catch(() => null);
      url = s?.local?.engine === eng && s.local.url ? s.local.url : s?.presets?.find((p) => p.id === eng)?.url || '';
    }
    let ext = { url, models: null, text: 'הקלד כתובת של שרת במחשב הזה, ולחץ על רענון.' };
    if (url) {
      try { const r = await post('/api/ai/external', { url }); ext = { url: r.url, models: r.models, text: r.models.length ? `${r.models.length} מודלים` : 'השרת פועל, אבל אין בו מודלים.' }; } catch (err) { ext.text = err.message; }
    }
    if (!isOpen() || state.engine !== eng) return;
    state.ext = ext;
    draw();
  }
  async function saveExternal(b) {
    b.disabled = true;
    const line = $('#setupExtMsg', ov);
    let r;
    try { r = await post('/api/settings/local', { engine: state.engine, url: $('#setupExtUrl', ov).value, model: $('#setupExtModel', ov).value, fast_model: $('#setupExtFast', ov).value }); } catch (err) { line.textContent = err.message; b.disabled = false; return; }
    finished(r.restarting ? 'ההגדרה נשמרה. התוכנה מפעילה את עצמה מחדש, כמה שניות.' : 'ההגדרה נשמרה.');
  }

  // ---------- installing ----------
  const nextLabel = () => (state?.linked === false ? 'המשך לחיבור וואטסאפ' : 'לדשבורד');
  function finished(text) {
    body.innerHTML = `<div class="setup-done">✓</div><p><b>הכול מוכן.</b> ${esc(text)}</p><p class="meta">${state?.linked === false ? 'נשאר לחבר את וואטסאפ.' : 'ברשימת "כל השיחות" בוחרים אילו שיחות לסכם.'}</p><div class="st-row setup-actions"><button class="btn btn-primary" type="button" id="setupFinish">${nextLabel()}</button></div>`;
  }
  async function start() {
    const go = $('#setupGo', ov); go.disabled = true;
    try { await post('/api/ai/setup', { ...picks(), consent: true }); } catch (err) { $('#setupSize', ov).textContent = err.message; go.disabled = false; return; }
    state.busy = true;
    progress();
  }

  async function progress() {
    clearTimeout(timer);
    state.busy = true;
    const s = await api('/api/ai/status').catch(() => null);
    if (!isOpen()) return;
    if (!s) { timer = setTimeout(progress, 2000); return; }
    const run = s.setup || {};
    const job = s.jobs.filter((j) => ['downloading', 'verifying', 'installing'].includes(j.state)).pop();
    const again = (text) => `<div class="st-row setup-actions"><button class="btn btn-primary" type="button" id="setupRetry">${text}</button><button class="btn btn-ghost" type="button" id="setupLater">אחר כך</button></div>`;
    if (run.state === 'error') {
      body.innerHTML = `<p class="error-text" role="alert">ההתקנה נעצרה בשלב "${esc(run.step)}": ${esc(run.error)}</p><p class="meta">מה שכבר ירד נשמר, וניסיון נוסף ימשיך משם.</p>${again('נסה שוב')}`;
      return;
    }
    const main = s.servers.main; const ready = s.on_demand ? s.servers.agent.state === 'ready' : main.state === 'ready';
    if (run.state === 'done' || (!run.state && s.engine === 'builtin')) {
      if (['crashed', 'no-runtime'].includes(main.state)) {
        body.innerHTML = `<p class="error-text" role="alert">המודל הותקן אבל לא נטען. כנראה אין לו מספיק זיכרון.</p>${again('בחר מודל אחר')}`;
        return;
      }
      if (ready) return finished(`המודל פועל במחשב שלך.${s.on_demand ? ' המודל הגדול נטען רק כשצריך אותו, כדי לחסוך זיכרון.' : ''}`);
    }
    const pct = job?.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
    const what = job ? { downloading: `${pct}% · ${gb(job.done)} מתוך ${gb(job.total)}`, verifying: 'בודק שהקובץ תקין…', installing: 'מתקין…' }[job.state] : run.state === 'done' ? 'טוען את המודל לזיכרון…' : 'רגע…';
    body.innerHTML = `<p><b>${esc(run.step && run.state !== 'done' ? run.step : 'כמעט סיימנו')}</b></p>${job ? `<p class="meta"><bdi>${esc(job.label)}</bdi></p>` : ''}
      <div class="st-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div><p class="meta">${esc(what)}</p>
      <p class="meta">אפשר להמשיך, ההורדה ממשיכה ברקע. אם התוכנה נסגרת, היא תמשיך מאותו מקום בפעם הבאה.</p>
      <div class="st-row setup-actions"><button class="btn btn-ghost" type="button" id="setupHide">${state.linked === false ? 'בינתיים, לחיבור וואטסאפ' : 'המשך ברקע'}</button>${job?.state === 'downloading' ? `<button class="btn btn-ghost btn-sm" type="button" id="setupCancel" data-job="${esc(job.id)}">בטל את ההורדה</button>` : ''}</div>`;
    timer = setTimeout(progress, 1500);
  }

  ov.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'setupMain') { state.main = t.value; state.touched = true; size(); }
    else if (t.id === 'setupAgent') { state.agent = t.value; size(); }
    else if (t.name === 'setupEngine') { state.engine = t.value; if (EXTERNAL.includes(t.value)) loadExternal(); else draw(); }
  });
  ov.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'setupGo') return start();
    if (b.id === 'setupRetry') return open(auto, true); // back to the choice, not to the same error
    if (b.id === 'setupHide') return close();
    if (b.id === 'setupCancel') { b.disabled = true; await post('/api/ai/cancel', { id: b.dataset.job }).catch(() => {}); return progress(); }
    if (b.id === 'setupKeep') { await answer('accept', 'keep'); return close(); }
    if (b.id === 'setupLater') { if (auto) await answer('defer'); return close(); }
    if (b.id === 'setupNone') { await answer('accept', state.current ? 'keep' : 'none'); return close(); }
    if (b.id === 'setupCloud') { await answer('accept', 'cloud'); close(); return window.openSettings?.('cloud'); }
    if (b.id === 'setupExtLoad') return loadExternal($('#setupExtUrl', ov).value.trim());
    if (b.id === 'setupExtSave') return saveExternal(b);
    if (b.id === 'setupScanAll') return startScan({ all: true });
    if (b.id === 'setupFolderGo') return startScan({ folder: $('#setupFolder', ov).value.trim() });
    if (b.id === 'setupScanStop') { b.disabled = true; await post('/api/ai/scan-cancel').catch(() => {}); return; }
    if (b.id === 'setupFinish') { close(); location.reload(); }
  });

  /** Opens by itself only on this computer, and only until the user answered. */
  let tries = 0;
  async function autoOpen() {
    if (isOpen()) return;
    const o = await api('/api/ai/onboarding').catch(() => null);
    if (isOpen()) return;
    if (o?.local && o.needed) return open(true);
    if (!o && ++tries < 5) { setTimeout(autoOpen, 2000); return; }
    deciding = false;
  }
  window.openModelSetup = () => open();
  autoOpen();
})();
