// Built-in local AI ("no LM Studio needed").
//
// - Runtime: llama.cpp's llama-server (open source, ggml-org/llama.cpp). Downloaded once from its official GitHub
//   releases (Windows: Vulkan build for computers with a graphics card, CPU build otherwise; macOS: the one macOS build,
//   which uses Metal on Apple Silicon) and checked against the SHA-256 that GitHub publishes for each file.
// - Models: GGUF files from Hugging Face. The list is fetched live from the publishers below, newest first, so new
//   models show up without updating the app. Each file is checked against the SHA-256 Hugging Face publishes.
// - Two roles: the MAIN model (summaries, answers) and a small AGENT model (sorting: "does this message hold a task?",
//   "which lines matter?"). Each runs in its own llama-server on 127.0.0.1 only.
//
// Everything lives in <data folder>/ai. Nothing here sends chat text anywhere: the only network calls are the catalog
// (Hugging Face / GitHub APIs) and the downloads the user starts.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const curated = require('./models-curated');
const { findLocalModels, verifyLocalModel, describe, dedupe, projectorProblem, saveHeaders, loadHeaders } = require('./localmodels');
const { scanForModels, fixedDrives, programFolders, checkFolder } = require('./modelscan');
const { DATA_DIR } = require('./paths');

const PORTS = { main: 8790, agent: 8791, helper: 8792 }; // helper: one model at a time for the optional roles (roles.js)
const PUBLISHERS = ['unsloth', 'ggml-org', 'lmstudio-community', 'bartowski', 'dicta-il']; // trusted official GGUF publishers, in order of preference
const CATALOG_TTL_MS = 12 * 3600e3;
const AGENT_MAX_B = 4.6;   // up to ~4B parameters = a small "agent" model
const MAIN_MAX_B = 40;     // bigger than this does not run well on a home computer
const DEFAULT_MAX_GB = 6;  // the model suggested by default stays practical: a short download that leaves memory for everything else
const CATALOG_TIMEOUT_MS = 15 * 1000;
const STALL_MS = 60 * 1000;          // a download that brings nothing for this long is stopped with an error (it can be resumed)
const DISK_SPARE = 2e9;              // never fill the disk to the end
const IDLE_MS = 3 * 60 * 1000;       // two models that do not fit together: the main one leaves this long after its last job
const SETTLE_MS = 15 * 1000;         // a role model takes the memory only when the main one has rested this long (a summary is many requests)
const HEAVY_GB = 3;                  // two models of this size are never in memory together, whatever the card holds
const QUANT_ORDER = ['Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_XL', 'Q4_K_S', 'IQ4_XS', 'Q4_0', 'Q5_K_M', 'UD-Q5_K_XL', 'Q5_K_S', 'Q6_K', 'Q8_0'];
const SKIP_NAME = /(^|[-_.])(image|flux|tts|audio|embed|embedding|embeddings|rerank|reranker|ocr|guard|coder|code|diffusion|vae|whisper|speech|asr|base|draft|math|video|sd|edit)([-_.]|$)/i;

// Rough RAM a Q4 model needs, per billion parameters (weights) + working memory for the context.
const GB_PER_B = 0.62;
const OVERHEAD_GB = 1.5;

// Model families known to handle Hebrew reasonably for their size.
const HEBREW_GOOD = /^(gemma|qwen|llama-?[345]|mistral|ministral|aya|command|dicta|gpt-oss)/i;
// Only official models from the labs that make them (not the thousands of community fine-tunes that get re-published):
// for "org_model" names (bartowski) the org must be one of these; otherwise the name must start with a known family.
const LABS = /^(google|qwen|meta-llama|mistralai|microsoft|nvidia|ibm-granite|coherelabs|cohereforai|deepseek-ai|allenai|huggingfacetb|dicta-il|liquidai|zai-org|thudm|moonshotai|openai|baidu|tencent|ai21labs|swiss-ai)$/i;
const FAMILIES = /^(gemma|qwen|llama|mistral|ministral|magistral|phi|granite|nemotron|nvidia-nemotron|deepseek|glm|kimi|olmo|smollm|lfm|aya|command|dicta|gpt-oss|ernie|hunyuan|jamba|apertus)/i;
const JUNK = /abliterat|uncensor|roleplay|(^|[-_])rp([-_]|$)|nsfw|erp|humaniz|novel|(^|[-_])mtp([-_]|$)|swe|merge|distill|heretic|imatrix|(^|[-_])cua([-_]|$)|dflash|draft|eagle/i;

/** "bartowski/google_gemma-4-12b-it-GGUF" -> official? and the plain model name. Narrowly allows the exact pinned community DictaLM 1.7B repo. */
function officialName(id) {
  if (curated.isApprovedCommunity(id)) return 'DictaLM-3.0-1.7B-Instruct';
  const name = String(id).split('/').pop().replace(/[-_.]?GGUF$/i, '');
  const m = /^([A-Za-z0-9-]+)_(.+)$/.exec(name);
  if (m) return LABS.test(m[1]) && !JUNK.test(m[2]) ? m[2] : null;
  return FAMILIES.test(name) && !JUNK.test(name) ? name : null;
}

/** Where the file of an installed model is: its own copy in models/, or another program's file that is used in place. */
function modelPath(dir, m) { return m.external ? m.external : path.join(dir, 'models', m.file); }
function readMeta(dir, file) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'models', `${file}.json`), 'utf8')); } catch { return null; }
}
const hasModel = (dir, file) => Boolean(file) && fs.existsSync(modelPath(dir, readMeta(dir, file) || { file }));

/** What went wrong with a request to Hugging Face / GitHub, in words the user can act on. */
function netReason(e) {
  const code = String(e?.cause?.code || e?.code || '');
  if (e?.status === 429 || (e?.status === 403 && /github/i.test(e.message))) return 'השרת מגביל כרגע את מספר הבקשות (קורה גם עם VPN משותף)';
  if ([401, 403, 451].includes(e?.status)) return `הגישה נחסמה (${e.status})`;
  if (e?.status) return `השרת החזיר שגיאה ${e.status}`;
  if (e?.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/i.test(code)) return 'השרת לא ענה בזמן';
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return 'אין חיבור לאינטרנט, או שה-DNS לא עונה';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|SSL|TLS/i.test(code)) return `אבטחת החיבור נכשלה (${code}): אולי אנטי-וירוס, VPN או רשת ארגונית`;
  if (code) return `החיבור נכשל (${code})`;
  return String(e?.message || e).slice(0, 120);
}

/** Do two models fit in memory together (with their working memory)? */
function fitsTogether(aGb, bGb, hw) {
  if (!hw) return false;
  const need = aGb + bGb + 2 * OVERHEAD_GB;
  return hw.vram_gb >= 2 ? need <= hw.vram_gb : need <= hw.ram_gb * 0.6;
}

/** May a role model of `gb` be loaded next to `others` (sizes in GB)? Never two heavy ones. */
function mayShare(gb, others, hw) {
  if (!others.length) return true;
  if (!hw || (gb >= HEAVY_GB && others.some((x) => x >= HEAVY_GB))) return false;
  const need = [gb, ...others].reduce((n, x) => n + x + OVERHEAD_GB, 0);
  return hw.vram_gb >= 2 ? need <= hw.vram_gb : need <= hw.ram_gb * 0.6;
}

const plainName = (t) => String(t || '').toLowerCase().replace(/\.gguf$/, '').replace(/[\s_.-]+/g, '-');
/**
 * The file on this computer that is exactly the one a download would bring, or null. The size must be the same to the byte, and also:
 * the same SHA-256 where the other program recorded it, else the same pinned model or the same name and quantisation. Nothing is hashed.
 */
function sameFileOnDisk(list, repo, pick) {
  const name = plainName(baseName(repo));
  return list.find((m) => !m.installed && !m.problem && m.size > 0 && m.size === pick.size && (m.sha256 && pick.sha256 ? m.sha256 === pick.sha256.toLowerCase()
    : m.pin === repo || ((m.quant === '?' || m.quant === pick.quant) && [m.label, m.repo, path.basename(m.path || '')].some((n) => plainName(n).includes(name))))) || null;
}

/** Context size (tokens) for a model of `gb` gigabytes on this computer: what the free memory holds, never more than a summary needs. */
function autoContext(gb, hw, { otherGb = 0 } = {}) {
  if (!hw) return 8192;
  const onGpu = hw.vram_gb >= 2 && gb + otherGb + OVERHEAD_GB <= hw.vram_gb;
  const free = (onGpu ? hw.vram_gb - 1 : hw.ram_gb * 0.6) - gb - otherGb;
  const perK = 0.04 + 0.012 * gb; // rough GB per 1024 tokens
  const max = onGpu ? 16384 : 8192;  // reading a long prompt on the processor alone takes minutes
  return [16384, 8192].find((c) => c <= max && (c / 1024) * perK <= free) || 4096;
}

/** Order of models on the disk: DictaLM first (as pinned), one that passed the Hebrew test here before others, then speed and size. */
const dictaRank = (m) => { if (!(m.dicta ?? curated.isDicta(m.label))) return 9; const i = curated.DICTA_PINS.indexOf(m.pin); return i >= 0 ? i : m.params_b >= 3 ? 1.5 : 3; };
const isDictaRow = (m) => dictaRank(m) < 9;
const byDicta = (a, b) => isDictaRow(b) - isDictaRow(a) || (b.selectable !== false) - (a.selectable !== false) || (b.tested?.ok ? 1 : 0) - (a.tested?.ok ? 1 : 0) || dictaRank(a) - dictaRank(b) || (b.fit === 'gpu' ? 1 : 0) - (a.fit === 'gpu' ? 1 : 0) || b.size - a.size;

/** The existing model to offer first: a DictaLM that runs here, else Hebrew-friendly and as practical as a suggested download. Pure. */
function suggestLocal(list) {
  const fits = list.filter((m) => m.hebrew && m.selectable !== false && m.fit !== 'no' && m.params_b >= 3 && !/coder|code|math|embed|guard|ocr/i.test(m.label));
  const dicta = fits.filter(isDictaRow).sort(byDicta)[0];
  if (dicta) return dicta;
  const practical = fits.filter((m) => m.size <= (DEFAULT_MAX_GB + 0.5) * 1e9);
  const rank = (m) => (m.fit === 'gpu' ? 1e12 : 0) + m.size;
  return practical.sort((a, b) => rank(b) - rank(a))[0] || null;
}
/** An existing local small Hebrew agent (e.g. DictaLM 3.0 1.7B Instruct) that can be reused without downloading. Pure. */
function suggestLocalAgent(list) {
  const fits = list.filter((m) => m.hebrew && m.selectable !== false && m.fit !== 'no' && m.params_b >= 1.2 && m.params_b <= AGENT_MAX_B && !/coder|code|math|embed|guard|ocr/i.test(m.label));
  return fits.sort((a, b) => isDictaRow(b) - isDictaRow(a) || (b.fit === 'gpu' ? 1 : 0) - (a.fit === 'gpu' ? 1 : 0) || a.size - b.size)[0] || null;
}

/** Called once at engine start, BEFORE the rest of the engine reads its settings: points the engine at the built-in servers. */
function applyEnv(env, dir) {
  if (String(env.LOCAL_ENGINE || '') !== 'builtin') return { active: false };
  const st = readState(dir);
  const out = { active: true, main: false, agent: false };
  if (hasModel(dir, st.main)) {
    const url = `http://127.0.0.1:${PORTS.main}/v1`;
    Object.assign(env, { LLM_BASE_URL: url, LM_STUDIO_URL: url, LLM_MODEL: 'main', EXTRACT_MODEL: 'main', VISION_MODEL: 'main', LLM_API_KEY: 'local' });
    if (Number(env.LOCAL_CONTEXT)) env.LLM_CONTEXT_TOKENS = String(Number(env.LOCAL_CONTEXT));
    else delete env.LLM_CONTEXT_TOKENS; // automatic: known once the model is planned (contextOf)
    out.main = true;
  }
  if (hasModel(dir, st.agent)) {
    Object.assign(env, { FAST_MODEL: 'agent', FAST_BASE_URL: `http://127.0.0.1:${PORTS.agent}/v1` });
    out.agent = true;
  } else if (out.main) {
    env.FAST_MODEL = ''; // no agent model: everything goes to the main model
  }
  return out;
}

function readState(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) || {}; } catch { return {}; }
}
function writeState(dir, patch) {
  const st = { ...readState(dir), ...patch };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st, null, 2));
  return st;
}

/** "Qwen3.5-4B-Instruct" -> 4 ; uses the GGUF parameter count when Hugging Face gives it. */
function paramsB(m) {
  const x = /(\d+(?:\.\d+)?)\s*[bB](?![a-z])/.exec(String(m.id).split('/')[1] || '');
  const named = x ? Number(x[1]) : null;
  const total = m.gguf?.total ? m.gguf.total / 1e9 : null;
  // Split uploads sometimes report only their first part: trust the size in the name when the two disagree a lot.
  if (total && named && total < named * 0.5) return named;
  return total || named;
}

/** "unsloth/gemma-4-12b-it-GGUF", "bartowski/google_gemma-4-12b-it-GGUF" -> "gemma-4-12b-it" (one entry per model). */
function baseName(id) {
  return String(id).split('/').pop().replace(/[-_.]?GGUF$/i, '').replace(/^[A-Za-z0-9-]+_(?=.)/, '').toLowerCase();
}

/** Turn the raw Hugging Face listings into the catalog the app shows. Pure function (tested). */
function buildCatalog(lists, { now = Date.now(), hw = null } = {}) {
  const seen = new Map();
  const sources = [...PUBLISHERS, ...new Set([...curated.APPROVED_COMMUNITY].map((r) => r.split('/')[0]))];
  const pins = new Map(); // a pinned DictaLM is never replaced by another publisher's upload of the same model
  for (const rows of Object.values(lists || {})) for (const m of rows || []) if (m.pinned && curated.DICTA_PINS.includes(m.id)) pins.set(baseName(m.id), m.id);
  for (const author of sources) {
    for (const m of lists?.[author] || []) {
      if ((pins.get(baseName(m.id)) || m.id) !== m.id) continue;
      const community = curated.isApprovedCommunity(m.id);
      if (!PUBLISHERS.includes(author) && !community) continue; // narrow allowlist: only exact approved community repo outside official publishers
      const name = officialName(m.id);
      if (!name || SKIP_NAME.test(name)) continue;
      if (m.pipeline_tag && !['text-generation', 'image-text-to-text', 'any-to-any'].includes(m.pipeline_tag)) continue;
      const b = paramsB(m);
      if (!b || b < 0.3 || b > MAIN_MAX_B) continue;
      const created = Date.parse(m.createdAt || '') || 0;
      const fresh = now - created < 21 * 86400e3;
      if ((m.downloads || 0) < 1500 && !fresh && !m.pinned) continue; // little-used repos are often broken uploads
      const key = baseName(m.id);
      if (seen.has(key)) continue; // a preferred publisher already has it
      const est = Math.round((b * GB_PER_B + 0.2) * 10) / 10;
      seen.set(key, {
        repo: m.id, name, author, params_b: Math.round(b * 10) / 10,
        arch: m.gguf?.architecture || null, context: m.gguf?.context_length || null,
        created: created ? new Date(created).toISOString() : null, downloads: m.pinned ? null : m.downloads || 0, likes: m.likes || 0,
        role: b <= AGENT_MAX_B ? 'agent' : 'main', vision: m.pipeline_tag === 'image-text-to-text',
        origin: m.origin || (community ? 'community' : 'official'),
        license: m.license || null,
        opt_in_large: Boolean(m.opt_in_large),
        inference_verified: m.inference_verified !== false, tested: m.tested || null, dicta: curated.isDicta(name),
        est_gb: est, hebrew: HEBREW_GOOD.test(name), fit: fitOf(est, hw),
      });
    }
  }
  return [...seen.values()].sort((a, b) => b.dicta - a.dicta || (b.created || '').localeCompare(a.created || ''));
}

/** Will a model of `gb` gigabytes run here?  gpu = fast, ram = works but slower, no = too big. */
function fitOf(gb, hw) {
  if (!hw) return null;
  const need = gb + OVERHEAD_GB;
  if (hw.vram_gb && need <= hw.vram_gb) return 'gpu';
  if (need <= hw.ram_gb * 0.7) return 'ram';
  return 'no';
}

/** From a repo's file list pick the downloadable quantisations (single files only) and the vision add-on. Pure (tested). */
function pickFiles(tree) {
  const files = tree.filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path));
  const quantOf = (p) => QUANT_ORDER.find((q) => new RegExp(`[-_.]${q.replace(/[-]/g, '[-_]')}\\.gguf$`, 'i').test(p)) || null;
  const options = files
    .filter((f) => !/mmproj/i.test(f.path) && !/-\d{5}-of-\d{5}\.gguf$/i.test(f.path))
    .map((f) => ({ path: f.path, size: f.size || f.lfs?.size || 0, sha256: f.lfs?.oid || null, quant: quantOf(f.path) || (/[-_.]([A-Z0-9_]+)\.gguf$/i.exec(f.path)?.[1] || '?').toUpperCase() }))
    .sort((a, b) => a.size - b.size);
  const rank = (o) => { const i = QUANT_ORDER.indexOf(o.quant); return i < 0 ? 99 : i; };
  const recommended = [...options].sort((a, b) => rank(a) - rank(b))[0] || null;
  const mm = files.filter((f) => /mmproj/i.test(f.path));
  const mmRank = (p) => ['F16', 'BF16', 'Q8_0', 'F32'].findIndex((q) => new RegExp(q, 'i').test(p)) + 1 || 9;
  const mmproj = mm.sort((a, b) => mmRank(a.path) - mmRank(b.path))[0];
  return {
    options, recommended: recommended?.path || null,
    mmproj: mmproj ? { path: mmproj.path, size: mmproj.size || mmproj.lfs?.size || 0, sha256: mmproj.lfs?.oid || null } : null,
  };
}

/** Pick the llama.cpp Windows build from a GitHub releases listing. Pure (tested). */
/**
 * The llama.cpp release file for this computer. Windows: "win-<variant>-x64.zip" (variant = vulkan | cpu).
 * macOS: "macos-<arch>.tar.gz" - one build for both variants (Metal on Apple Silicon; "cpu" only turns the GPU off).
 */
function runtimeAssetRe(variant, { platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'darwin') return ['vulkan', 'cpu'].includes(variant) && ['arm64', 'x64'].includes(arch) ? new RegExp(`^llama-(b\\d+)-bin-macos-${arch}\\.tar\\.gz$`, 'i') : null;
  if (platform === 'win32') return new RegExp(`^llama-(b\\d+)-bin-win-${variant}-x64\\.zip$`, 'i');
  return null;
}

function pickRuntime(releases, variant, target = {}) {
  const re = runtimeAssetRe(variant, target);
  if (!re) return null;
  for (const r of releases || []) {
    const a = (r.assets || []).find((x) => re.test(x.name));
    if (a) return { tag: r.tag_name, name: a.name, url: a.browser_download_url, size: a.size, sha256: String(a.digest || '').replace(/^sha256:/, '') || null };
  }
  return null;
}

/** Windows' own bsdtar by full path: a Git/MSYS tar earlier in PATH reads "C:" as a computer name and cannot open zip files. */
function tarExe(platform = process.platform) {
  const own = platform === 'win32' && path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return own && fs.existsSync(own) ? own : 'tar';
}

function createLocalAI({ dir, log = () => {}, logError = () => {}, fetchImpl = globalThis.fetch, platform = process.platform, arch = process.arch, hardwareInfo = null, scan = findLocalModels, drives = fixedDrives, spawnImpl = spawn, idleMs = IDLE_MS, settleMs = SETTLE_MS, stallMs = STALL_MS, freeDisk = null } = {}) {
  const modelsDir = path.join(dir, 'models');
  const runtimeDir = path.join(dir, 'llama');
  const jobs = new Map();      // id -> download job
  const servers = {};          // role -> { proc, port, model, state, error, startedAt }
  let hwCache = null;

  const get = async (url, opts = {}) => {
    const res = await fetchImpl(url, { ...opts, headers: { 'User-Agent': 'whatsapp-summary-desktop', Accept: 'application/json', ...(opts.headers || {}) } });
    if (!res.ok && res.status !== 206) throw Object.assign(new Error(`HTTP ${res.status} (${new URL(url).host})`), { status: res.status });
    return res;
  };

  // ---------- hardware ----------
  /** Free space (bytes) where the models are kept, or null when unknown. */
  function diskFree() {
    if (freeDisk) return freeDisk();
    let d = path.resolve(dir);
    while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
    try { const s = fs.statfsSync(d); return s.bavail * s.bsize; } catch { return null; }
  }
  const withFree = (hw) => ({ ...hw, free_ram_gb: Math.round(os.freemem() / 2 ** 30), disk_free: diskFree() });
  async function hardware() {
    if (hardwareInfo) return withFree(hardwareInfo);
    if (hwCache) return withFree(hwCache);
    const ram_gb = Math.round(os.totalmem() / 2 ** 30);
    let gpus = [];
    if (platform === 'win32') {
      const ps = "$r=@(); Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue; if ($p.DriverDesc) { $r += [pscustomobject]@{name=$p.DriverDesc; vram=[string]$p.'HardwareInformation.qwMemorySize'} } }; $r | ConvertTo-Json -Compress";
      const out = await new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000, windowsHide: true }, (e, so) => resolve(e ? '' : so)));
      try {
        const list = [].concat(JSON.parse(out || '[]'));
        gpus = list.filter((g) => g?.name && !/basic|remote|virtual|parsec|displaylink/i.test(g.name))
          .map((g) => ({ name: g.name, vram_gb: Math.round((Number(g.vram) || 0) / 2 ** 30) }));
      } catch { /* no GPU info */ }
    } else if (platform === 'darwin' && arch === 'arm64') {
      // Apple Silicon: the graphics part shares the computer's memory; Metal lets a program use about 2/3 of it
      // (3/4 on machines with more than 36GB).
      const chip = (os.cpus()[0]?.model || 'Apple Silicon').trim();
      gpus = [{ name: chip, vram_gb: Math.floor(ram_gb * (ram_gb > 36 ? 0.75 : 0.67)), unified: true }];
    }
    const best = gpus.reduce((m, g) => Math.max(m, g.vram_gb || 0), 0);
    hwCache = { ram_gb, cpu_cores: os.cpus().length, cpu: (os.cpus()[0]?.model || '').trim(), gpus, vram_gb: best, suggested_gpu: best >= 2 ? 'vulkan' : 'cpu', platform, accel: platform === 'darwin' ? 'Metal' : 'Vulkan' };
    return withFree(hwCache);
  }

  // ---------- catalog ----------
  const catalogFile = path.join(dir, 'catalog.json');
  let catalogRun = null;
  /**
   * The models to choose from. `source` says where the list came from: 'live', 'cache' (fetched earlier) or 'curated' (the short
   * list inside the app). `error` is set whenever the live list, or a part of it, could not be fetched, and says why.
   */
  async function catalog({ refresh = false } = {}) {
    const hw = await hardware().catch(() => null);
    let cached = null;
    try { cached = JSON.parse(fs.readFileSync(catalogFile, 'utf8')); } catch { /* none yet */ }
    if (!cached?.raw || !buildCatalog(cached.raw, { hw }).length) cached = null; // damaged, or saved empty by an earlier version
    const show = (c, extra) => {
      // Keep reviewed text-only pins visible in live/cache as well as offline. Never allow a live row to override their license or safety metadata.
      const merged = { ...c.raw };
      for (const [author, rows] of Object.entries(curated.asListing())) {
        const pinned = rows.filter(m => m.inference_verified === false);
        if (pinned.length) merged[author] = [...pinned, ...(merged[author] || []).filter(m => !pinned.some(p => p.id === m.id))];
      }
      return { fetched_at: c.fetched_at, models: buildCatalog(merged, { hw }), ...extra };
    };
    const ttl = cached?.partial ? 10 * 60e3 : CATALOG_TTL_MS;
    if (cached && !refresh && Date.now() - Date.parse(cached.fetched_at) < ttl) return show(cached, { source: 'cache', from_cache: true, error: cached.partial || null });

    catalogRun ??= fetchCatalog(cached).finally(() => { catalogRun = null; }); // two screens asking at once share one request
    const { raw, error, live } = await catalogRun;
    if (live) {
      const saved = { fetched_at: new Date().toISOString(), raw, partial: error };
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(catalogFile, JSON.stringify(saved)); } catch (e) { logError(`Local AI: the catalog was not saved: ${e.message}`); }
      return show(saved, { source: 'live', from_cache: false, error });
    }
    logError(`Local AI: the model catalog is not available: ${error}`);
    if (cached) return show(cached, { source: 'cache', from_cache: true, error });
    return show({ fetched_at: curated.VERIFIED_AT, raw: curated.asListing() }, { source: 'curated', from_cache: false, error });
  }
  async function fetchCatalog(cached) {
    const raw = {};
    const errors = new Map(); // reason -> publishers
    let ok = 0;
    await Promise.all(PUBLISHERS.map(async (author) => {
      const q = `author=${author}&filter=gguf&sort=createdAt&direction=-1&limit=80&expand[]=gguf&expand[]=createdAt&expand[]=downloads&expand[]=likes&expand[]=pipeline_tag`;
      try {
        const list = await (await get(`https://huggingface.co/api/models?${q}`, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) })).json();
        if (!Array.isArray(list) || !list.length) throw new Error('התקבלה רשימה ריקה');
        // keep only what the catalog needs (the GGUF chat templates are large)
        raw[author] = list.filter((m) => typeof m?.id === 'string').map((m) => ({ id: m.id, createdAt: m.createdAt, downloads: m.downloads, likes: m.likes, pipeline_tag: m.pipeline_tag, gguf: m.gguf ? { total: m.gguf.total, architecture: m.gguf.architecture, context_length: m.gguf.context_length } : null }));
        ok += 1;
      } catch (e) {
        const why = netReason(e);
        errors.set(why, [...(errors.get(why) || []), author]);
        if (cached?.raw?.[author]) raw[author] = cached.raw[author];
      }
    }));
    const error = [...errors].map(([why, who]) => (who.length === PUBLISHERS.length ? why : `${who.join(', ')}: ${why}`)).join('; ') || null;
    const live = ok > 0 && buildCatalog(raw).length > 0;
    return { raw, live, error: error || (live ? null : 'הרשימה שהתקבלה לא מכילה מודלים מתאימים') };
  }

  async function files(repo) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('bad repo');
    if (curated.MODELS.some(m => m.repo === repo && m.inference_verified === false)) return curated.filesOf(repo);
    try {
      const tree = await (await get(`https://huggingface.co/api/models/${repo}/tree/main?recursive=true`, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) })).json();
      const picked = pickFiles(Array.isArray(tree) ? tree : []);
      if (picked.recommended) return picked;
      throw new Error('אין במודל הזה קובץ מתאים');
    } catch (e) {
      const known = curated.filesOf(repo); // sizes, checksums and the exact revision are known: the download itself may still work
      if (known) return known;
      throw new Error(`לא הצלחתי לקרוא את פרטי המודל: ${netReason(e)}`);
    }
  }

  // ---------- models that are already on this computer ----------
  // The search of the disks is remembered in its own file: state.json is shown to phones too, and paths are not for them.
  const scanFile = path.join(dir, 'model-scan.json');
  const headerFile = path.join(dir, 'model-headers.json'); // what was read from the files, so that only new or changed ones are opened again
  let headersLoaded = false;
  const useHeaders = () => { if (!headersLoaded) { headersLoaded = true; loadHeaders(headerFile); } };
  const readScan = () => { let s = {}; try { s = JSON.parse(fs.readFileSync(scanFile, 'utf8')) || {}; } catch { /* no search yet */ } return { at: s.at || null, folders: [].concat(s.folders || []), files: [].concat(s.files || []), stores: [].concat(s.stores || []), scope: s.scope || null, stopped: s.stopped || null }; };
  let scanRun = null; // { root, dirs, found, abort } while a search runs
  function scanStatus() {
    const s = readScan();
    // scope: { roots, skipped, denied } of the last search. It is shown, because no search covers every folder.
    return { state: scanRun ? 'running' : s.at ? 'done' : 'idle', at: s.at, folders: s.folders, scope: scanRun ? null : s.scope, stopped: scanRun ? null : s.stopped, root: scanRun?.root || null, dirs: scanRun?.dirs || 0, found: scanRun ? scanRun.found : s.files.length };
  }
  /** Search every fixed disk ({ all: true }) or one folder. Returns at once; scanStatus() follows it and cancelScan() ends it. */
  async function startScan({ all = false, folder } = {}) {
    if (scanRun) throw new Error('חיפוש כבר רץ');
    const run = { root: null, dirs: 0, found: 0, abort: new AbortController() };
    scanRun = run;
    let roots; let saved;
    try {
      const disks = await drives({ platform });
      const chosen = all ? null : checkFolder(folder, { drives: disks });
      saved = readScan();
      if (chosen && !saved.folders.includes(chosen)) saved.folders = [...saved.folders, chosen].slice(-20);
      const onDisks = (p) => disks.some((d) => path.resolve(p).toLowerCase().startsWith(path.resolve(d).toLowerCase()));
      roots = all ? [...disks, ...programFolders({ platform }).filter(onDisks), ...saved.folders] : [chosen];
    } catch (e) { scanRun = null; throw e; }
    run.root = roots[0];
    (async () => {
      let r = { files: [], stores: [], dirs: 0, denied: 0, skipped: 0, stopped: 'error' };
      try {
        useHeaders();
        r = await scanForModels({ roots, skip: [dir, DATA_DIR], signal: run.abort.signal, onProgress: (p) => Object.assign(run, p) });
        // Read the headers here, one by one, so that showing the list later is quick and the engine keeps answering meanwhile.
        for (const f of r.files) { if (run.abort.signal.aborted) { r.stopped = 'cancelled'; break; } describe({ path: f, label: path.basename(f), repo: '' }); await new Promise((go) => setImmediate(go)); }
        log(`Local AI: model search finished (${r.dirs} folders, ${r.files.length} files${r.stopped ? `, ${r.stopped}` : ''})`);
      } catch (e) { logError(`Local AI: model search failed: ${e.message}`); }
      try {
        const files = [...new Set([...r.files, ...saved.files.filter((f) => fs.existsSync(f))])].slice(0, 2000);
        const stores = [...new Map([...saved.stores.filter((s) => s?.path && fs.existsSync(s.path)), ...r.stores].map((s) => [s.path, s])).values()].slice(0, 50);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(scanFile, JSON.stringify({ at: new Date().toISOString(), folders: saved.folders, files, stores, scope: { roots, dirs: r.dirs, denied: r.denied, skipped: r.skipped }, stopped: r.stopped }));
        saveHeaders(headerFile);
      } catch (e) { logError(`Local AI: the search result was not saved: ${e.message}`); }
      scanRun = null;
    })();
    return scanStatus();
  }
  function cancelScan() { scanRun?.abort.abort(); return Boolean(scanRun); }

  /** Every model on this computer: the app's own downloads, LM Studio, Ollama, and what a search found. With paths. */
  function candidates() {
    useHeaders();
    const mine = installed(); const found = readScan();
    const own = mine.filter((m) => !m.external).map((m) => describe({ source: 'התוכנה הזו', path: modelPath(dir, m), label: m.name || String(m.repo).split('/').pop().replace(/[-_.]?GGUF$/i, ''), repo: m.repo, mmproj: m.mmproj, installed: m.file })).filter(Boolean);
    return dedupe([...own, ...scan({ extra: [...found.files, ...mine.filter((m) => m.external).map((m) => m.external)], stores: found.stores })]);
  }
  const existing = (repo, pick) => { try { return sameFileOnDisk(candidates(), repo, pick); } catch (e) { logError(`Local AI: could not look for an existing file: ${e.message}`); return null; } };
  const blocked = (m, fit) => m.problem || (fit === 'no' ? 'גדול מדי למחשב הזה' : null);
  function localView(m, hw, st, inUse) {
    const fit = fitOf(m.size / 1e9, hw);
    const active = (role) => Boolean(inUse[role]) && [m.path, ...(m.also || [])].includes(inUse[role]);
    const active_main = active('main'); const active_agent = active('agent');
    const b = st.bench?.[m.installed || `local-${m.id}.gguf`];
    // The model that is in use here now fits, whatever the estimate says.
    const problem = active_main || active_agent ? m.problem || null : blocked(m, fit);
    const { id, source, label, repo, folder, size, arch: a, params_b, context, quant, copies } = m;
    return { id, source, label, repo, folder: folder || null, size, arch: a, params_b, context, quant, copies: copies || 0, vision: Boolean(m.mmproj), dicta: Boolean(m.dicta), pin: m.pin || null, active_main, active_agent,
      hebrew: Boolean(m.dicta) || HEBREW_GOOD.test(label) || HEBREW_GOOD.test(a), fit, problem, selectable: !problem, tested: b ? { passed: b.passed, of: b.of, ok: b.role !== 'agent' && b.passed >= 4 } : null };
  }
  /** Models that can be used in place, DictaLM first. The dashboard picks by id; it is told the folder only of files a search found. */
  async function localModels() {
    const hw = await hardware().catch(() => null);
    const st = readState(dir); const mine = installed();
    const pathOf = (role) => { const m = mine.find((x) => x.file === st[role]); return m ? modelPath(dir, m) : null; };
    const inUse = { main: pathOf('main'), agent: pathOf('agent') };
    const all = candidates().map((m) => localView(m, hw, st, inUse)).filter((m) => m.selectable || m.dicta).sort(byDicta);
    const best = suggestLocal(all);
    const bestAgent = suggestLocalAgent(all);
    return all.map((m) => ({ ...m, suggested: m === best, suggested_agent: m === bestAgent && m !== best }));
  }
  /** Use an existing file where it is: checked, then only a small note is written next to our models. */
  async function adopt(id, role) {
    const file = await register(id, { vision: role === 'main' });
    setActive(role, file);
    return file;
  }
  /** The same without making it the active model. vision: also remember the vision part that lies next to it. -> its file name here */
  async function register(id, { vision = false } = {}) {
    const m = candidates().find((x) => x.id === id);
    if (!m) throw new Error('הקובץ כבר לא נמצא במחשב. כדאי לסרוק שוב.');
    const why = blocked(m, fitOf(m.size / 1e9, await hardware().catch(() => null)));
    const inUse = !m.problem && installed().some((x) => (x.active_main || x.active_agent) && modelPath(dir, x) === m.path);
    if (why && !inUse) throw new Error(`אי אפשר להשתמש ב-${m.label}: ${why}`);
    if (m.installed) return m.installed; // our own download, checked when it arrived
    let verified;
    try { verified = await verifyLocalModel(m); } catch (e) { throw new Error(`אי אפשר להשתמש ב-${m.label}: ${e.message}`); }
    const file = `local-${m.id}.gguf`;
    const before = readMeta(dir, file); // another role may use this file with its vision part
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(path.join(modelsDir, `${file}.json`), JSON.stringify({ repo: m.repo, file, name: m.label, source: m.source, external: m.path, quant: m.quant, size: m.size, mmproj: (vision ? m.mmproj : before?.mmproj) || null, verified, downloaded_at: new Date().toISOString() }, null, 2));
    log(`Local AI: using a model that ${m.source} already has (${m.label})`);
    return file;
  }

  /** Exactly what a setup would download, before the user agrees to it. */
  async function quote({ main, agent } = {}) {
    const items = [];
    const have = new Set(installed().map((m) => m.file));
    for (const [role, pick] of [['main', main], ['agent', agent]]) {
      if (!pick?.repo) continue;
      const info = await files(pick.repo);
      const f = info.options.find((o) => o.path === (pick.file || info.recommended));
      if (!f) throw new Error('לא נמצא קובץ מתאים להורדה במודל הזה');
      const local = localName(pick.repo, f.path);
      const reused = !have.has(local) && !fs.existsSync(path.join(modelsDir, `${local}.part`)) && Boolean(existing(pick.repo, f));
      const done = have.has(local) || reused;
      items.push({ role, repo: pick.repo, file: f.path, quant: f.quant, reused, bytes: done ? 0 : f.size + (role === 'main' ? info.mmproj?.size || 0 : 0), checked: Boolean(f.sha256) });
    }
    const hw = await hardware();
    const rel = runtimeExe(hw.suggested_gpu) ? null : pickRuntime(curated.RELEASES, hw.suggested_gpu, { platform, arch });
    const runtime = rel ? rel.size : 0; // a newer release may differ by a few MB
    const total = items.reduce((n, x) => n + x.bytes, runtime);
    return { items, runtime, total, disk_free: hw.disk_free, enough_disk: hw.disk_free === null || hw.disk_free >= total + DISK_SPARE };
  }

  // ---------- downloads ----------
  /** Download url -> dest with resume (.part), progress, and a SHA-256 check. */
  async function downloadFile(job, url, dest, sha256, size) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const part = `${dest}.part`;
    let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (size && have > size) { fs.rmSync(part); have = 0; }
    job.done = have;
    if (!size || have < size) {
      const stalled = new AbortController();
      let last = Date.now();
      const watch = setInterval(() => { if (Date.now() - last > stallMs) stalled.abort(); }, Math.min(5000, stallMs));
      try {
      const res = await get(url, { headers: have ? { Range: `bytes=${have}-` } : {}, signal: AbortSignal.any([job.abort.signal, stalled.signal]) });
      if (have && res.status !== 206) have = 0; // server ignored the range: start over
      if (!job.total) job.total = size || (have + Number(res.headers.get('content-length') || 0));
      job.done = have;
      const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
      try {
        for await (const chunk of res.body) {
          if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
          job.done += chunk.length;
          last = Date.now();
        }
      } finally { await new Promise((r) => out.end(r)); }
      } catch (e) {
        if (job.abort.signal.aborted) throw e;
        if (stalled.signal.aborted) throw new Error('ההורדה נתקעה (לא הגיע מידע). אפשר להמשיך אותה מאיפה שנעצרה.');
        throw e.code === 'ENOSPC' ? new Error('נגמר המקום בדיסק') : new Error(`ההורדה נעצרה: ${netReason(e)}. אפשר להמשיך אותה מאיפה שנעצרה.`);
      } finally { clearInterval(watch); }
    }
    if (sha256) {
      job.state = 'verifying';
      const hash = crypto.createHash('sha256');
      for await (const c of fs.createReadStream(part)) hash.update(c);
      if (hash.digest('hex') !== sha256.toLowerCase()) { fs.rmSync(part, { force: true }); throw new Error('הקובץ שהתקבל פגום (בדיקת SHA-256 נכשלה). נסה שוב.'); }
    }
    fs.renameSync(part, dest);
  }

  function newJob(kind, label, total) {
    const id = crypto.randomBytes(5).toString('hex');
    const job = { id, kind, label, state: 'downloading', done: 0, total: total || 0, error: null, started: Date.now(), abort: new AbortController() };
    jobs.set(id, job);
    return job;
  }
  const publicJob = (j) => ({ id: j.id, kind: j.kind, label: j.label, state: j.state, done: j.done, total: j.total, error: j.error, role: j.role, file: j.file });

  // Downloads in progress are remembered in state.json, so an engine restart (saving settings, the restart button,
  // a crash) does not lose them: resumePending() continues them from their .part files when the engine starts again.
  const pendingDownloads = () => readState(dir).pending_downloads || {};
  const rememberDownload = (local, entry) => writeState(dir, { pending_downloads: { ...pendingDownloads(), [local]: entry } });
  const forgetDownload = (local) => { const p = { ...pendingDownloads() }; delete p[local]; writeState(dir, { pending_downloads: p }); };

  /** The llama.cpp build this computer uses, downloaded too when it is missing (a model is no use without it). */
  async function ensureRuntime() {
    const v = (await hardware()).suggested_gpu;
    if (runtimeExe(v) || !runtimeAssetRe(v, { platform, arch })) return null;
    return installRuntime(v);
  }

  const localName = (repo, file) => `${repo.replace('/', '__')}__${path.basename(file)}`;

  /** Start downloading a model (and its vision add-on when there is one). Returns the job at once. */
  async function downloadModel({ repo, file, role }) {
    const info = await files(repo);
    const pick = info.options.find((o) => o.path === (file || info.recommended));
    if (!pick) throw new Error('לא נמצא קובץ מתאים להורדה במודל הזה');
    const local = localName(repo, pick.path);
    const from = `https://huggingface.co/${repo}/resolve/${info.rev || 'main'}/`;
    const running = [...jobs.values()].find((j) => j.file === local && ['downloading', 'verifying'].includes(j.state));
    if (running) return publicJob(running); // already on its way (e.g. resumed after a restart): follow that one
    // The very same file is here already (LM Studio, Ollama, Hugging Face, any folder that was searched): it is used in place.
    // A download that already started is left alone and simply continues.
    const here = [local, `${local}.part`].some((f) => fs.existsSync(path.join(modelsDir, f))) ? null : existing(repo, pick);
    if (here) {
      const file = await register(here.id, { vision: role !== 'agent' });
      const job = newJob('model', `${repo.split('/')[1]} (${pick.quant}) - כבר במחשב, לא הורד שוב`, pick.size);
      Object.assign(job, { role: role === 'agent' ? 'agent' : 'main', file, state: 'done', done: pick.size });
      if (!readState(dir)[job.role]) writeState(dir, { [job.role]: file });
      return publicJob(job);
    }
    const space = diskFree();
    const partial = [local, `${local}.part`].reduce((n, f) => { try { return n + fs.statSync(path.join(modelsDir, f)).size; } catch { return n; } }, 0);
    const need = pick.size + (role !== 'agent' ? info.mmproj?.size || 0 : 0) - partial;
    if (space !== null && need > 0 && space < need + DISK_SPARE) throw new Error(`אין מספיק מקום בדיסק: צריך עוד ${(Math.ceil((need + DISK_SPARE - space) / 1e8) / 10).toFixed(1)}GB`);
    const job = newJob('model', `${repo.split('/')[1]} (${pick.quant})`, pick.size + (role !== 'agent' ? info.mmproj?.size || 0 : 0));
    Object.assign(job, { role: role === 'agent' ? 'agent' : 'main', file: local });
    rememberDownload(local, { repo, file: pick.path, role: job.role });
    ensureRuntime().catch((e) => logError(`llama.cpp download did not start: ${e.message}`));
    (async () => {
      try {
        if (!fs.existsSync(path.join(modelsDir, local))) await downloadFile(job, `${from}${pick.path.split('/').map(encodeURIComponent).join('/')}`, path.join(modelsDir, local), pick.sha256, pick.size);
        else job.done = pick.size; // downloaded and checked earlier
        let mmLocal = null;
        if (info.mmproj && job.role === 'main') {
          const base = job.done;
          mmLocal = `${local.replace(/\.gguf$/i, '')}.mmproj.gguf`;
          const sub = { ...job, done: 0, total: 0 };
          const tick = setInterval(() => { job.done = base + sub.done; }, 300);
          try { job.state = 'downloading'; await downloadFile(sub, `${from}${info.mmproj.path.split('/').map(encodeURIComponent).join('/')}`, path.join(modelsDir, mmLocal), info.mmproj.sha256, info.mmproj.size); }
          catch (e) { mmLocal = null; log(`Vision add-on for ${repo} not downloaded: ${e.message}`); }
          finally { clearInterval(tick); }
        }
        const meta = { repo, file: local, source_path: pick.path, quant: pick.quant, size: pick.size, mmproj: mmLocal, downloaded_at: new Date().toISOString() };
        fs.writeFileSync(path.join(modelsDir, `${local}.json`), JSON.stringify(meta, null, 2));
        job.state = 'done';
        job.done = job.total;
        forgetDownload(local);
        log(`Model downloaded: ${repo} ${pick.quant}`);
        // The first model of each role becomes the active one.
        const st = readState(dir);
        if (!st[job.role]) writeState(dir, { [job.role]: local });
      } catch (e) {
        job.state = e.name === 'AbortError' ? 'cancelled' : 'error';
        job.error = e.name === 'AbortError' ? null : e.message;
        // Cancelled by the user: forget it. A failed one (network) is tried again on the next start.
        if (job.state === 'cancelled') forgetDownload(local);
        if (job.state === 'error') logError(`Model download failed (${repo}): ${e.message}`);
      }
    })();
    return publicJob(job);
  }

  // ---------- recommendations + one-click setup ----------
  /**
   * Scan this computer and pick the models that fit it best: newest, good at Hebrew, and as large as the graphics card
   * holds (bigger = better summaries) for the main model; a small one (2-4B) for the agent. Pure ranking over the catalog.
   */
  async function recommend({ refresh = false } = {}) {
    const hw = await hardware();
    const cat = await catalog({ refresh });
    return { hardware: hw, fetched_at: cat.fetched_at, source: cat.source, error: cat.error || null, ...rankModels(cat.models, hw) };
  }

  const waitJob = (job) => new Promise((resolve, reject) => {
    const tick = setInterval(() => {
      const j = jobs.get(job.id);
      if (!j || !['downloading', 'verifying', 'installing'].includes(j.state)) {
        clearInterval(tick);
        if (j?.state === 'done') resolve(j); else reject(new Error(j?.error || 'ההורדה בוטלה'));
      }
    }, 500);
  });

  let setupRun = null;
  /**
   * Download the engine and the chosen models ({ repo, file }) or use ones that are here already ({ reuse: id }), make them active,
   * then call onReady (the app switches to the built-in engine). agent: null = no agent model.
   */
  function autoSetup({ main, agent, variant, onReady }) {
    if (setupRun?.state === 'running') throw new Error('ההתקנה כבר רצה');
    setupRun = { state: 'running', step: 'מתחיל', error: null };
    writeState(dir, { pending_setup: { main: main || null, agent, variant: variant || null } });
    (async () => {
      try {
        const v = variant || (await hardware()).suggested_gpu;
        if (!runtimeExe(v)) { setupRun.step = 'מוריד את מנוע llama.cpp'; await waitJob(await installRuntime(v)); }
        for (const [role, pick] of [['main', main], ['agent', agent]]) {
          if (pick?.reuse) { setupRun.step = 'בודק מודל שכבר נמצא במחשב'; await adopt(pick.reuse, role); continue; }
          if (!pick?.repo) continue;
          setupRun.step = role === 'main' ? 'מוריד את המודל הראשי' : 'מוריד את מודל הסוכן';
          const job = await downloadModel({ repo: pick.repo, file: pick.file, role });
          await waitJob(job);
          setActive(role, job.file);
        }
        if (agent === null) setActive('agent', null);
        setupRun.step = 'מפעיל את המודל';
        writeState(dir, { pending_setup: null });
        if (onReady) await onReady();
        setupRun = { state: 'done', step: 'הסתיים', error: null };
      } catch (e) {
        writeState(dir, { pending_setup: null });
        setupRun = { state: 'error', step: setupRun.step, error: e.message };
        logError(`Local AI setup failed: ${e.message}`);
      }
    })();
    return setupRun;
  }

  // ---------- Hebrew self-test ----------
  /**
   * A short test of a running model on the jobs this app gives it: speed, Hebrew, finding a task, reading a date change,
   * a yes/no sort. Loading on the graphics card says nothing about quality - this does. Results are kept per model file.
   */
  async function benchmark(role) {
    const s = servers[role];
    if (!s || s.state !== 'ready') throw new Error('המודל לא פועל כרגע');
    const ask = async (content, maxTokens = 200) => {
      const t0 = Date.now();
      const r = await fetchImpl(`http://127.0.0.1:${s.port}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: role, temperature: 0, max_tokens: maxTokens, messages: [{ role: 'user', content }] }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      return { text: String(j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim(), ms: Date.now() - t0, tokens: j.usage?.completion_tokens || 0 };
    };
    const results = [];
    const run = async (name, fn) => { try { results.push({ name, ...(await fn()) }); } catch (e) { results.push({ name, ok: false, detail: e.message }); } };
    await run('מהירות', async () => {
      const r = await ask('כתוב שלוש פסקאות קצרות בעברית על חשיבות השינה לילדים.', 220);
      const tps = r.tokens && r.ms ? Math.round((r.tokens / r.ms) * 1000) : 0;
      return { ok: tps >= 8, score: tps, detail: `${tps} מילים-חלקיות בשנייה` };
    });
    await run('עברית', async () => {
      const r = await ask('סכם במשפט אחד בעברית: "שלום לכולם, ביום חמישי אין לימודים בגלל אסיפת מורים. הילדים יוצאים ב-12:00 ביום רביעי."', 120);
      const heb = (r.text.match(/[֐-׿]/g) || []).length / Math.max(1, (r.text.match(/\p{L}/gu) || []).length);
      const ok = heb > 0.8 && /חמישי/.test(r.text);
      return { ok, score: Math.round(heb * 100), detail: r.text.slice(0, 140) };
    });
    await run('זיהוי משימה', async () => {
      const r = await ask('הודעה בקבוצה: "רון, אתה יכול להביא שתייה למסיבה ביום שישי?" ורון ענה "בסדר".\nהחזר JSON בלבד: {"task":"מה צריך לעשות","who":"מי","due":"מתי"}', 120);
      const m = /\{[\s\S]*\}/.exec(r.text);
      let j = null; try { j = m && JSON.parse(m[0]); } catch { /* not JSON */ }
      const ok = Boolean(j && /שתי/.test(String(j.task)) && /רון/.test(String(j.who)) && /שישי/.test(String(j.due)));
      return { ok, score: ok ? 100 : 0, detail: r.text.slice(0, 140) };
    });
    await run('שינוי תאריך', async () => {
      const r = await ask('היום יום שני 23/11/2026. בקבוצה נכתב: "האסיפה שהייתה ביום שלישי הועברה ליום רביעי בשבע בערב".\nמה התאריך והשעה החדשים? ענה רק בצורה YYYY-MM-DD HH:MM', 40);
      const ok = /2026-11-25\s+19:00/.test(r.text);
      return { ok, score: ok ? 100 : 0, detail: r.text.slice(0, 80) };
    });
    await run('מיון כן/לא', async () => {
      const a = await ask('האם בהודעה יש אירוע או משימה? ענה במילה אחת: כן או לא.\nההודעה: "מחר ב-17:00 אסיפת הורים בכיתה"', 5);
      const b = await ask('האם בהודעה יש אירוע או משימה? ענה במילה אחת: כן או לא.\nההודעה: "חחח איזה מצחיק 😂"', 5);
      const ok = /^\W*כן/.test(a.text) && /^\W*לא/.test(b.text);
      return { ok, score: ok ? 100 : 0, detail: `${a.text} / ${b.text}` };
    });
    let memory_mb = null;
    if (platform === 'win32' && s.proc?.pid) {
      const out = await new Promise((resolve) => execFile('tasklist', ['/FI', `PID eq ${s.proc.pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10000 }, (e, so) => resolve(e ? '' : String(so))));
      const m = /"([\d.,\s]+)\s*K"/.exec(out);
      if (m) memory_mb = Math.round(Number(m[1].replace(/[^\d]/g, '')) / 1024);
    } else if (s.proc?.pid) {
      const out = await new Promise((resolve) => execFile('ps', ['-o', 'rss=', '-p', String(s.proc.pid)], { timeout: 10000 }, (e, so) => resolve(e ? '' : String(so))));
      if (Number(out.trim())) memory_mb = Math.round(Number(out.trim()) / 1024);
    }
    const passed = results.filter((r) => r.ok).length;
    const verdict = role === 'agent'
      ? (results.find((r) => r.name === 'מיון כן/לא')?.ok && (results[0].score >= 20) ? 'מתאים לתפקיד סוכן' : 'לא מומלץ כסוכן')
      : (passed >= 4 ? 'מתאים למודל ראשי' : passed >= 3 ? 'סביר, אבל יש טובים ממנו' : 'לא מומלץ לסיכומים בעברית');
    const report = { role, model: s.model, repo: s.repo, at: new Date().toISOString(), passed, of: results.length, verdict, memory_mb, results };
    const st = readState(dir);
    writeState(dir, { bench: { ...(st.bench || {}), [s.model]: report } });
    log(`Local ${role} model test: ${passed}/${results.length} (${verdict})`);
    return report;
  }

  function cancel(id) {
    const j = jobs.get(id);
    if (j && ['downloading', 'verifying'].includes(j.state)) j.abort.abort();
    return Boolean(j);
  }

  function installed() {
    let list = [];
    try { list = fs.readdirSync(modelsDir).filter((f) => f.endsWith('.gguf.json')); } catch { return []; }
    const st = readState(dir);
    return list.map((f) => { try { return JSON.parse(fs.readFileSync(path.join(modelsDir, f), 'utf8')); } catch { return null; } })
      .filter((m) => m && fs.existsSync(modelPath(dir, m)))
      .map((m) => ({ ...m, active_main: st.main === m.file, active_agent: st.agent === m.file }));
  }

  function setActive(role, file) {
    if (!['main', 'agent'].includes(role)) throw new Error('bad role');
    if (file && !installed().some((m) => m.file === file)) throw new Error('המודל לא מותקן');
    return writeState(dir, { [role]: file || null });
  }

  async function removeModel(file) {
    const m = installed().find((x) => x.file === file);
    if (!m) throw new Error('המודל לא מותקן');
    const st = readState(dir);
    for (const role of ['main', 'agent']) if (st[role] === file) { await stopServer(role); writeState(dir, { [role]: null }); }
    if (servers.helper?.model === file) await stopServer('helper');
    // A file that belongs to another program is never deleted: only our note about it is.
    for (const f of m.external ? [`${m.file}.json`] : [m.file, m.mmproj, `${m.file}.json`]) if (f) fs.rmSync(path.join(modelsDir, f), { force: true });
  }

  // ---------- runtime (llama.cpp) ----------
  function runtimeExe(variant) {
    const base = path.join(runtimeDir, variant);
    const find = (d, depth = 0) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return null; }
      for (const e of entries) if (e.isFile() && /^llama-server(\.exe)?$/i.test(e.name)) return path.join(d, e.name);
      if (depth < 2) for (const e of entries) if (e.isDirectory()) { const r = find(path.join(d, e.name), depth + 1); if (r) return r; }
      return null;
    };
    return find(base);
  }

  function runtimeStatus() {
    const st = readState(dir);
    return ['vulkan', 'cpu'].map((v) => ({ variant: v, installed: Boolean(runtimeExe(v)), tag: st[`runtime_${v}`] || null }));
  }

  async function installRuntime(variant) {
    if (!['vulkan', 'cpu'].includes(variant)) throw new Error('bad variant');
    if (!runtimeAssetRe(variant, { platform, arch })) throw new Error('ההורדה האוטומטית של המנוע זמינה ב-Windows וב-macOS בלבד');
    const running = [...jobs.values()].find((j) => j.kind === 'runtime' && j.file === variant && ['downloading', 'verifying', 'installing'].includes(j.state));
    if (running) return publicJob(running);
    let rel = null;
    try {
      const releases = await (await get('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15', { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) })).json();
      rel = pickRuntime(Array.isArray(releases) ? releases : [], variant, { platform, arch });
    } catch (e) { log(`llama.cpp releases are not available (${netReason(e)}) - using the version known to this app`); }
    rel ||= pickRuntime(curated.RELEASES, variant, { platform, arch });
    if (!rel) throw new Error(`לא נמצאה גרסת llama.cpp ל-${platform === 'darwin' ? 'macOS' : 'Windows'}`);
    const job = newJob('runtime', `llama.cpp ${rel.tag} (${variant === 'vulkan' ? 'כרטיס מסך' : 'מעבד'})`, rel.size);
    job.file = variant;
    (async () => {
      try {
        const zip = path.join(runtimeDir, `${variant}${platform === 'darwin' ? '.tar.gz' : '.zip'}`);
        await downloadFile(job, rel.url, zip, rel.sha256, rel.size);
        job.state = 'installing';
        const target = path.join(runtimeDir, variant);
        if (Object.values(servers).some((s) => s.variant === variant)) for (const role of Object.keys(PORTS)) await stopServer(role);
        fs.rmSync(target, { recursive: true, force: true });
        fs.mkdirSync(target, { recursive: true });
        // Windows 10+ and macOS both ship bsdtar, which reads zip and tar.gz files.
        await new Promise((resolve, reject) => execFile(tarExe(), ['-xf', zip, '-C', target], { windowsHide: true, timeout: 5 * 60e3 }, (e) => (e ? reject(e) : resolve())));
        fs.rmSync(zip, { force: true });
        const exe = runtimeExe(variant);
        if (!exe) throw new Error('llama-server לא נמצא בקובץ שהורד');
        if (platform === 'darwin') {
          fs.chmodSync(exe, 0o755);
          // Nothing here marks the files as "downloaded from the internet", but if something did, macOS would refuse
          // to run the unsigned dylibs: clear the mark (the checksum above already proved the files are GitHub's).
          await new Promise((resolve) => execFile('xattr', ['-dr', 'com.apple.quarantine', target], { timeout: 60e3 }, () => resolve()));
        }
        writeState(dir, { [`runtime_${variant}`]: rel.tag });
        job.state = 'done';
        job.done = job.total;
        log(`llama.cpp ${rel.tag} (${variant}) installed`);
      } catch (e) {
        job.state = e.name === 'AbortError' ? 'cancelled' : 'error';
        job.error = e.name === 'AbortError' ? null : e.message;
        if (job.state === 'error') logError(`llama.cpp install failed: ${e.message}`);
      }
    })();
    return publicJob(job);
  }

  /**
   * Engine start: continue what a restart interrupted - the one-click setup (it ends by switching to the built-in engine,
   * onSetupReady) and every model download, each from its .part file.
   */
  async function resumePending({ onSetupReady } = {}) {
    const st = readState(dir);
    if (st.pending_setup) {
      log('Local AI: continuing the setup that a restart interrupted');
      autoSetup({ ...st.pending_setup, onReady: onSetupReady });
    }
    for (const [local, d] of Object.entries(st.pending_downloads || {})) {
      if (fs.existsSync(path.join(modelsDir, local))) { forgetDownload(local); continue; }
      try { await downloadModel(d); log(`Local AI: continuing the download of ${d.repo}`); }
      catch (e) { logError(`Local AI: could not continue the download of ${d.repo}: ${e.message}`); }
    }
  }

  // ---------- servers ----------
  const helpCache = {};
  async function serverHelp(exe) {
    if (helpCache[exe] !== undefined) return helpCache[exe];
    helpCache[exe] = await new Promise((resolve) => execFile(exe, ['--help'], { windowsHide: true, timeout: 20000, maxBuffer: 4 * 2 ** 20 }, (e, so, se) => resolve(`${so || ''}${se || ''}`)));
    return helpCache[exe];
  }

  async function stopServer(role) {
    const s = servers[role];
    if (!s?.proc) return;
    s.stopping = true;
    try { s.proc.kill(); } catch { /* already gone */ }
    await new Promise((r) => { if (s.proc.exitCode !== null) return r(); s.proc.once('exit', r); setTimeout(r, 5000); });
    delete servers[role];
  }

  // A server left over from an engine that crashed would hold the port: stop it - but only if that process id
  // still belongs to llama-server (Windows reuses process ids).
  async function killStale(role) {
    const pid = Number(readState(dir)[`pid_${role}`]);
    if (!pid) return;
    let name = '';
    if (platform === 'win32') {
      name = await new Promise((resolve) => execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10000 }, (e, so) => resolve(e ? '' : String(so))));
    } else {
      name = await new Promise((resolve) => execFile('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 10000 }, (e, so) => resolve(e ? '' : String(so))));
    }
    if (!/llama-server/i.test(name)) return;
    try { process.kill(pid); await new Promise((r) => setTimeout(r, 1000)); } catch { /* not running */ }
  }

  async function startServer(role, { variant, context, file = readState(dir)[role], vision = role === 'main' } = {}) {
    if (!file) return null;
    const model = installed().find((m) => m.file === file);
    if (!model) return null;
    const v = variant || (await hardware()).suggested_gpu;
    const exe = runtimeExe(v) || runtimeExe(v === 'vulkan' ? 'cpu' : 'vulkan');
    if (!exe) { servers[role] = { state: 'no-runtime', model: file }; return servers[role]; }
    if (!context) context = await planContext(role);
    await stopServer(role);
    await killStale(role);
    const help = await serverHelp(exe);
    const ctx = role === 'main' ? context : Math.min(context, 8192);
    const args = ['-m', modelPath(dir, model), '--host', '127.0.0.1', '--port', String(PORTS[role]), '-c', String(ctx), '-np', '1', '--alias', role, '--jinja'];
    const cpuOnly = exe.includes(`${path.sep}cpu${path.sep}`);
    if (platform === 'darwin' && cpuOnly) args.push('-ngl', '0');        // macOS has one build: "cpu" = keep the GPU off
    else if (!/--fit\b/.test(help)) args.push('-ngl', '999');          // older builds: put every layer on the graphics card
    if (/--reasoning-budget\b/.test(help)) args.push('--reasoning-budget', '0'); // no hidden "thinking": answers come straight away
    const eyes = vision && model.mmproj && fs.existsSync(path.resolve(modelsDir, model.mmproj));
    if (eyes) args.push('--mmproj', path.resolve(modelsDir, model.mmproj));
    const proc = spawnImpl(exe, args, { cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const s = { proc, port: PORTS[role], model: file, repo: model.repo, variant: cpuOnly ? 'cpu' : 'vulkan', state: 'loading', context: ctx, vision: Boolean(eyes), sees: null, error: null, startedAt: Date.now(), tail: [] };
    servers[role] = s;
    writeState(dir, { [`pid_${role}`]: proc.pid });
    const keep = (d) => { for (const line of String(d).split(/\r?\n/)) if (line.trim()) { s.tail.push(line.slice(0, 300)); if (s.tail.length > 30) s.tail.shift(); } };
    proc.stdout.on('data', keep);
    proc.stderr.on('data', keep);
    proc.on('exit', (code) => {
      if (servers[role] !== s) return;
      s.state = s.stopping ? 'stopped' : 'crashed';
      if (!s.stopping) { s.error = `llama-server stopped (code ${code}): ${s.tail.slice(-3).join(' | ')}`; logError(`Local ${role} model: ${s.error}`); }
    });
    // Wait until the model is loaded (llama-server answers /health with 200).
    (async () => {
      const deadline = Date.now() + 10 * 60e3;
      while (Date.now() < deadline && servers[role] === s && s.state === 'loading') {
        try { const r = await fetchImpl(`http://127.0.0.1:${s.port}/health`); if (r.ok) { s.state = 'ready'; log(`Local ${role} model ready: ${model.repo} (${s.variant}, port ${s.port})`); break; } } catch { /* still starting */ }
        await new Promise((r) => setTimeout(r, s.poll || 1500));
      }
      if (s.state === 'loading') { s.state = 'crashed'; s.error = 'הטעינה לקחה יותר מדי זמן'; }
    })();
    return s;
  }

  // ---------- which models are in memory ----------
  // Both models stay loaded only when they fit together. Otherwise the small one waits in memory for the frequent small jobs,
  // and the main one is loaded when a job needs it and leaves a few minutes after the last one.
  let options = null;            // { variant, context } while the built-in engine is in use, else null
  let together = true;
  let turn = Promise.resolve();  // loading and unloading happen one at a time
  const users = { main: 0, agent: 0, helper: 0 };
  let idleTimer = null;
  let helperTimer = null;
  let lastMain = 0;              // when the last request to the main model ended
  const other = { main: 'agent', agent: 'main' };
  const activeModel = (role) => { const f = readState(dir)[role]; return f ? installed().find((m) => m.file === f) || null : null; };
  const inTurn = (fn) => { const run = turn.then(fn); turn = run.catch(() => {}); return run; };

  async function planContext(role) {
    const m = activeModel(role);
    if (!m) return 8192;
    const o = activeModel(other[role]);
    return autoContext((m.size || 0) / 1e9, await hardware().catch(() => null), { otherGb: together && o && o.file !== m.file ? (o.size || 0) / 1e9 : 0 });
  }
  async function settled(role) { // wait for a model that is being loaded
    while (servers[role]?.state === 'loading') await new Promise((r) => setTimeout(r, Math.min(300, servers[role].poll || 300)));
    return servers[role]?.state === 'ready';
  }

  async function startConfigured(env = process.env) {
    if (String(env.LOCAL_ENGINE || '') !== 'builtin') { options = null; return; }
    options = { variant: ['vulkan', 'cpu'].includes(env.LOCAL_GPU) ? env.LOCAL_GPU : undefined, context: Number(env.LOCAL_CONTEXT) || undefined };
    const main = activeModel('main'); const agent = activeModel('agent');
    const hw = await hardware().catch(() => null);
    together = !main || !agent || fitsTogether((main.size || 0) / 1e9, (agent.size || 0) / 1e9, options.variant === 'cpu' && hw ? { ...hw, vram_gb: 0 } : hw);
    if (!together) log('Local AI: the two models do not fit in memory together - the main one is loaded only when it is needed');
    for (const role of together ? ['main', 'agent'] : ['agent']) await inTurn(() => startServer(role, options)).catch((e) => logError(`Local ${role} model did not start: ${e.message}`));
  }

  /**
   * Call before a request to a built-in model; returns the function to call when the request is done. Loads the model first when
   * it is not in memory (which may unload the other one). Does nothing when another engine is in use.
   */
  async function acquire(role) {
    if (!options || !activeModel(role)) return () => {};
    clearTimeout(idleTimer);
    await inTurn(async () => {
      if (servers[role]?.state === 'ready') { users[role] += 1; return; }
      if (servers[role]?.state !== 'loading') {
        if (!together) {
          while (users[other[role]] > 0) await new Promise((r) => setTimeout(r, 100));
          await stopServer(other[role]);
        }
        if (servers.helper && !(await besideHelper(role))) await stopHelper();
        const s = await startServer(role, options);
        if (s?.state === 'no-runtime') throw new Error('מנוע llama.cpp לא מותקן (הגדרות › מודלים מקומיים)');
        if (together && !servers.helper && !servers[other[role]]) await startServer(other[role], options); // it had to leave for a role model
      }
      if (!(await settled(role))) throw new Error(`המודל המקומי לא נטען${/memory|alloc|oom|vram/i.test(servers[role]?.error || '') ? ': אין מספיק זיכרון. כדאי לבחור מודל קטן יותר' : ''}`);
      users[role] += 1;
    });
    let done = false;
    return () => { if (!done) { done = true; users[role] -= 1; if (role === 'main') lastMain = Date.now(); if (!together && role === 'main') scheduleIdle(); } };
  }

  // ---------- one more model at a time, for the optional roles (roles.js) ----------
  const gbOf = (file) => (installed().find((m) => m.file === file)?.size || 0) / 1e9;
  const memory = async () => { const hw = await hardware().catch(() => null); return hw && options?.variant === 'cpu' ? { ...hw, vram_gb: 0 } : hw; };
  const loadedNow = () => ['main', 'agent'].filter((r) => ['ready', 'loading'].includes(servers[r]?.state));
  async function besideHelper(role) {
    const others = [...new Set([role, ...loadedNow()])].map((r) => gbOf(activeModel(r)?.file));
    return mayShare(gbOf(servers.helper.model), others, await memory());
  }
  async function stopHelper() { clearTimeout(helperTimer); while (users.helper > 0) await new Promise((r) => setTimeout(r, 100)); await stopServer('helper'); }
  /** The role model leaves; the models that are normally in memory come back. */
  async function helperLeaves() {
    if (users.helper > 0) return;
    await stopServer('helper');
    if (!options) return;
    for (const role of together ? ['main', 'agent'] : ['agent']) if (!servers[role] && (together || !servers.main)) await startServer(role, options);
  }
  function scheduleHelperIdle() {
    clearTimeout(helperTimer);
    helperTimer = setTimeout(() => inTurn(helperLeaves).catch((e) => logError(`Local AI: ${e.message}`)), idleMs);
    helperTimer.unref?.();
  }
  /** Wait until the main model has rested: a summary is many requests, and swapping models between them would take minutes. */
  async function mainRests(signal, maxMs = 10 * 60e3) {
    const until = Date.now() + maxMs;
    while (users.main > 0 || Date.now() - lastMain < settleMs) {
      if (signal?.aborted) throw new Error('העבודה בוטלה');
      if (Date.now() > until) throw new Error('המודל הראשי עסוק');
      await new Promise((r) => setTimeout(r, Math.min(200, settleMs || 200)));
    }
  }
  /**
   * An installed model for one job -> { url, slot, context, sees, release }. The main or agent model is used where it is; any other
   * one is loaded into the helper slot, after whatever does not fit next to it has left. sees(): did the engine confirm images?
   */
  async function acquireModel(file, { vision = false, signal = null } = {}) {
    if (!options) throw new Error('המנוע המובנה לא פעיל');
    const m = installed().find((x) => x.file === file);
    if (!m) throw new Error('המודל שנבחר לא נמצא במחשב');
    const use = (slot, release) => ({ url: `http://127.0.0.1:${PORTS[slot]}/v1`, slot, context: servers[slot]?.context || 8192, sees: () => engineSees(slot), release });
    const slot = ['main', 'agent'].find((r) => activeModel(r)?.file === file && (!vision || r === 'main'));
    if (slot) return use(slot, await acquire(slot));
    if (vision) { const why = projectorProblem(m.mmproj && path.resolve(modelsDir, m.mmproj)); if (why) throw new Error(why); }
    const loaded = () => servers.helper?.state === 'ready' && servers.helper.model === file && (!vision || servers.helper.vision);
    if (!loaded() && !mayShare(gbOf(file), loadedNow().map((r) => gbOf(activeModel(r)?.file)), await memory())) await mainRests(signal);
    clearTimeout(helperTimer);
    try {
      await inTurn(async () => {
        if (signal?.aborted) throw new Error('העבודה בוטלה');
        if (!loaded()) {
          await stopHelper();
          if (!mayShare(gbOf(file), loadedNow().map((r) => gbOf(activeModel(r)?.file)), await memory())) {
            clearTimeout(idleTimer);
            for (const r of ['main', 'agent']) { while (users[r] > 0) await new Promise((go) => setTimeout(go, 100)); await stopServer(r); }
          }
          const s = await startServer('helper', { ...options, context: options.context || autoContext(gbOf(file), await memory()), file, vision });
          if (s?.state === 'no-runtime') throw new Error('מנוע llama.cpp לא מותקן (הגדרות › מודלים מקומיים)');
          while (servers.helper?.state === 'loading' && !signal?.aborted) await new Promise((r) => setTimeout(r, Math.min(300, servers.helper.poll || 300)));
          if (signal?.aborted) { await stopServer('helper'); throw new Error('העבודה בוטלה'); }
          if (!loaded()) throw new Error('המודל שנבחר לתפקיד לא נטען');
        }
        users.helper += 1;
      });
    } catch (e) { scheduleHelperIdle(); throw e; } // also brings back what had to leave
    let done = false;
    return use('helper', () => { if (!done) { done = true; users.helper -= 1; scheduleHelperIdle(); } });
  }
  /** Asks the running engine itself (llama-server /props) whether it takes images. Anything but a clear yes is a no. */
  async function engineSees(slot) {
    const s = servers[slot];
    if (s?.state !== 'ready' || !s.vision) return false;
    if (s.sees === null) {
      try { const r = await fetchImpl(`http://127.0.0.1:${s.port}/props`, { signal: AbortSignal.timeout(5000) }); s.sees = r.ok && (await r.json())?.modalities?.vision === true; } catch { return false; }
    }
    return s.sees;
  }
  function scheduleIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => inTurn(async () => {
      if (users.main > 0 || !options || together || !servers.main) return;
      await stopServer('main');
      await startServer('agent', options);
    }).catch((e) => logError(`Local AI: ${e.message}`)), idleMs);
    idleTimer.unref?.();
  }
  /** May a small job go to the agent model right now, without unloading the main one? */
  const isReady = (role) => servers[role]?.state === 'ready';
  /** Like acquire(), but never loads anything: null = not in memory now (the caller does without it). */
  function tryAcquire(role) {
    if (!options) return () => {};
    if (!isReady(role)) return null;
    users[role] += 1;
    let done = false;
    return () => { if (!done) { done = true; users[role] -= 1; } };
  }
  /** The context a built-in model has, or will be loaded with; null when another engine is in use. */
  async function contextOf(role) { return options && activeModel(role) ? servers[role]?.context || options.context || planContext(role) : null; }
  async function stopServers() { clearTimeout(idleTimer); clearTimeout(helperTimer); options = null; await inTurn(async () => { for (const role of Object.keys(PORTS)) await stopServer(role); }); }

  function stopAll() {
    for (const s of Object.values(servers)) { try { s.stopping = true; s.proc?.kill(); } catch { /* gone */ } }
  }

  function status() {
    const pub = (s) => (s ? { state: s.state, model: s.model, repo: s.repo, variant: s.variant, port: s.port, context: s.context || null, error: s.error } : { state: 'off' });
    return { servers: { main: pub(servers.main), agent: pub(servers.agent), helper: pub(servers.helper) }, on_demand: Boolean(options) && !together, runtime: runtimeStatus(), jobs: [...jobs.values()].map(publicJob), state: readState(dir) };
  }

  return { hardware, catalog, files, recommend, autoSetup, get setup() { return setupRun; }, benchmark, downloadModel, cancel, installed, setActive, removeModel, installRuntime, runtimeStatus, resumePending, startServer, startConfigured, stopServer, stopServers, stopAll, acquire, acquireModel, register, tryAcquire, isReady, contextOf, localModels, startScan, scanStatus, cancelScan, adopt, quote, status, dir };
}

/**
 * Rank catalog models for this computer. Pure (tested).
 * main:   DictaLM first, always: the pinned models in their fixed order (also one that is too large, `selectable: false`), then other
 *         DictaLM models. After them the other families: practical ones up to ~6GB (less on a small computer), then bigger ones, `larger`.
 *         Exactly one is `recommended`: a fitting GPU Dicta first, then practical RAM Dicta, then another selectable Dicta; other families only if none fits.
 * agent:  small (1.5-4.6B). Worth its download only next to a main model of another class, and only when both fit in memory
 *         together: `agent_useful` says so.
 */
function rankModels(models, hw, { now = Date.now() } = {}) {
  const ageDays = (m) => (now - Date.parse(m.created || 0)) / 86400e3;
  const practical = !hw ? DEFAULT_MAX_GB : hw.vram_gb >= 8 ? DEFAULT_MAX_GB : hw.vram_gb >= 6 ? 4 : hw.vram_gb >= 4 ? 3 : hw.ram_gb >= 12 ? 3 : 1.5;
  const score = (m, role) => {
    let s = 0;
    if (m.hebrew) s += 40;
    if (ageDays(m) <= 270) s += 25;
    s -= Math.min(ageDays(m), 720) / 30;               // newer is better
    if (m.fit === 'gpu') s += 30; else s += role === 'agent' ? 10 : -10;
    if (role === 'main') s += Math.min(m.params_b, 40) * 1.5;  // bigger summarizes better, while it fits
    // Specialists (coding, agents, vision-only, "thinking") suit plain Hebrew summaries and sorting less well.
    if (/agent|coder|swe|math|reason|thinking|omni|mobile|-vl|vl-/i.test(m.name)) s -= 25;
    else s += m.params_b >= 1.5 ? 10 : -10;
    s += Math.log10(1 + (m.downloads || 0)) * 2;       // widely used = fewer broken uploads
    return Math.round(s * 10) / 10;
  };
  const all = models.map((m) => { const fit = hw ? fitOf(m.est_gb, hw) : m.fit; return { ...m, fit, selectable: fit !== 'no' }; });
  const runs = all.filter((m) => m.selectable);
  const best = (list, role) => list.map((m) => ({ ...m, score: score(m, role) })).sort((a, b) => b.score - a.score);
  const usable = best(runs.filter((m) => m.params_b >= 1.5 && !m.dicta), 'main');
  const normal = usable.filter((m) => m.est_gb <= practical && !m.opt_in_large);
  const larger = usable.filter((m) => m.est_gb > practical || m.opt_in_large).map((m) => ({ ...m, larger: true }));
  const pins = curated.DICTA_PINS.map((repo) => all.find((m) => m.repo === repo)).filter(Boolean);
  const moreDicta = best(runs.filter((m) => m.dicta && m.params_b >= 1.5 && !pins.includes(m)), 'main').slice(0, 2);
  const dicta = [...pins, ...moreDicta].map((m) => ({ ...m, larger: m.est_gb > practical || Boolean(m.opt_in_large) }));
  const main = [...dicta, ...normal.slice(0, 3), ...larger.slice(0, normal.length ? 3 : 1)];
  const agent = best(runs.filter((m) => m.role === 'agent'), 'agent').sort((a, b) => b.dicta - a.dicta).slice(0, 5);
  const able = (m) => m.selectable && m.params_b >= 3;
  const first = dicta.find((m) => able(m) && m.fit === 'gpu') || dicta.find((m) => m.selectable && m.fit === 'gpu') || dicta.find((m) => able(m) && m.est_gb <= practical) || dicta.find((m) => m.selectable && m.est_gb <= practical) || dicta.find((m) => m.selectable) || normal.find(able) || normal[0] || larger[0];
  const small = agent.find((a) => a.repo !== first?.repo);
  const why = (m, role) => [
    m.fit === 'gpu' ? `נכנס לכרטיס המסך (${hw?.vram_gb || '?'}GB)` : m.fit === 'no' ? 'גדול מדי למחשב הזה' : 'רץ מהזיכרון הרגיל, לאט יותר',
    m.tested === 'synthetic' ? 'נבדק על טקסט סינתטי בלבד' : m.inference_verified === false ? 'טרם נבדק בפועל' : null,
    m.hebrew ? 'משפחת מודלים שמתמודדת טוב עם עברית' : null,
    `פורסם ${m.created ? new Date(m.created).toLocaleDateString('he-IL') : ''}`,
    role === 'main' ? `${m.params_b} מיליארד פרמטרים, כ-${m.est_gb}GB` : `קטן ומהיר (${m.params_b}B) לעבודות מיון`,
  ].filter(Boolean);
  return {
    main: main.map((m) => ({ ...m, recommended: m.repo === first?.repo, why: why(m, 'main') })),
    agent: agent.map((m, i) => ({ ...m, recommended: i === 0, why: why(m, 'agent') })),
    agent_useful: Boolean(first && small && first.params_b > AGENT_MAX_B && fitsTogether(first.est_gb, small.est_gb, hw)),
  };
}

module.exports = { officialName, createLocalAI, applyEnv, buildCatalog, pickFiles, pickRuntime, runtimeAssetRe, rankModels, fitOf, fitsTogether, mayShare, sameFileOnDisk, autoContext, suggestLocal, suggestLocalAgent, netReason, tarExe, paramsB, readState, writeState, PORTS, PUBLISHERS };
