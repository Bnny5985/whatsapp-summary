// Models that are already on this computer (LM Studio, Ollama, files found by modelscan.js): checked and used where they are, never copied.
// Only file headers are read here. No model is loaded, nothing is written, and no path leaves this module except to localai.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { isDicta, dictaPin } = require('./models-curated');

// ---------- GGUF header ----------

const MAX_HEADER = 256 * 2 ** 20; // the word lists of big models take tens of MB
// ggml tensor types -> [values per block, bytes per block]. An unknown (newer) type only skips the exact size check.
const TYPES = {
  0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34], 10: [256, 84], 11: [256, 110], 12: [256, 144], 13: [256, 176],
  14: [256, 210], 15: [256, 292], 16: [256, 66], 17: [256, 74], 18: [256, 98], 19: [256, 50], 20: [32, 18], 21: [256, 110], 22: [256, 82], 23: [256, 84],
  24: [1, 1], 25: [1, 2], 26: [1, 4], 27: [1, 8], 28: [1, 8], 29: [256, 56], 30: [1, 2],
};
const FILE_TYPES = { 0: 'F32', 1: 'F16', 2: 'Q4_0', 7: 'Q8_0', 14: 'Q4_K_S', 15: 'Q4_K_M', 16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L', 30: 'IQ4_XS', 32: 'BF16' };

class Reader {
  constructor(fd, size) { this.fd = fd; this.size = size; this.pos = 0; this.buf = Buffer.alloc(0); this.start = 0; }
  take(n) {
    if (n > MAX_HEADER || this.pos + n > this.size || this.pos + n > MAX_HEADER) throw new Error('header too long or cut off');
    if (this.pos < this.start || this.pos + n > this.start + this.buf.length) {
      const want = Math.min(Math.max(n, 2 ** 20), this.size - this.pos);
      const b = Buffer.alloc(want);
      let got = 0;
      while (got < want) { const r = fs.readSync(this.fd, b, got, want - got, this.pos + got); if (!r) throw new Error('cut off'); got += r; }
      this.buf = b; this.start = this.pos;
    }
    const s = this.buf.subarray(this.pos - this.start, this.pos - this.start + n);
    this.pos += n;
    return s;
  }
  u32() { return this.take(4).readUInt32LE(0); }
  u64() { const n = Number(this.take(8).readBigUInt64LE(0)); if (!Number.isSafeInteger(n)) throw new Error('bad number'); return n; }
  str() { return this.take(this.u64()).toString('utf8'); }
  value(type) {
    switch (type) {
      case 0: return this.take(1).readUInt8(0);
      case 1: return this.take(1).readInt8(0);
      case 2: return this.take(2).readUInt16LE(0);
      case 3: return this.take(2).readInt16LE(0);
      case 4: return this.u32();
      case 5: return this.take(4).readInt32LE(0);
      case 6: return this.take(4).readFloatLE(0);
      case 7: return this.take(1)[0] !== 0;
      case 8: return this.str();
      case 9: { // a list: skipped, only its length is kept
        const t = this.u32(); const n = this.u64();
        const width = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }[t];
        if (width) { for (let left = n * width; left > 0;) { const s = Math.min(left, 2 ** 20); this.take(s); left -= s; } } else if (t === 8 || t === 9) for (let i = 0; i < n; i++) this.value(t); else throw new Error('bad list');
        return { length: n };
      }
      case 10: case 11: case 12: { const b = this.take(8); return type === 12 ? b.readDoubleLE(0) : Number(type === 10 ? b.readBigUInt64LE(0) : b.readBigInt64LE(0)); }
      default: throw new Error('bad value type');
    }
  }
}

/** Header of a GGUF file: { arch, name, params, context, quant, chat, split, complete }. Throws when it is not a valid one. */
function readGguf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const r = new Reader(fd, size);
    if (r.take(4).toString('latin1') !== 'GGUF') throw new Error('not a GGUF file');
    const version = r.u32();
    if (version < 2 || version > 3) throw new Error('unsupported GGUF version');
    const tensors = r.u64(); const pairs = r.u64();
    if (tensors > 1e5 || pairs > 1e5) throw new Error('bad header');
    const kv = {};
    for (let i = 0; i < pairs; i++) { const k = r.str(); kv[k] = r.value(r.u32()); }
    let params = 0; let end = 0;
    for (let i = 0; i < tensors; i++) {
      r.str();
      const dims = Array.from({ length: r.u32() }, () => r.u64());
      const type = r.u32(); const offset = r.u64();
      const count = dims.reduce((a, b) => a * b, 1);
      params += count;
      const [per, bytes] = TYPES[type] || [1, 0];
      end = Math.max(end, offset + Math.ceil(count / per) * bytes);
    }
    const align = Number(kv['general.alignment']) || 32;
    const data = Math.ceil(r.pos / align) * align;
    const arch = String(kv['general.architecture'] || '');
    return {
      arch, name: String(kv['general.name'] || ''), params, context: Number(kv[`${arch}.context_length`]) || null, quant: FILE_TYPES[kv['general.file_type']] || '?',
      chat: typeof kv['tokenizer.chat_template'] === 'string', embedding: kv[`${arch}.pooling_type`] !== undefined, split: Number(kv['split.count']) || 1,
      vision: kv['clip.has_vision_encoder'] === true,
      complete: tensors > 0 && data + end <= size,
    };
  } finally { fs.closeSync(fd); }
}

// ---------- where other programs keep their models ----------

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const list = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };

function lmStudioFolders(home) {
  const roots = ['.lmstudio', path.join('.cache', 'lm-studio')].map((d) => path.join(home, d));
  const chosen = roots.map((r) => readJson(path.join(r, 'settings.json'))?.downloadsFolder).filter((d) => typeof d === 'string' && path.isAbsolute(d));
  return [...new Set([...chosen, ...roots.map((r) => path.join(r, 'models'))])];
}
/** <publisher>/<repo>/<file>.gguf */
function lmStudioFiles(root) {
  const out = [];
  for (const pub of list(root)) for (const repo of pub.isDirectory() ? list(path.join(root, pub.name)) : []) {
    if (!repo.isDirectory()) continue;
    const dir = path.join(root, pub.name, repo.name);
    const files = list(dir).filter((f) => f.isFile() && /\.gguf$/i.test(f.name)).map((f) => f.name);
    const mm = files.find((f) => /mmproj/i.test(f));
    for (const f of files) if (!/mmproj/i.test(f)) out.push({ source: 'LM Studio', path: path.join(dir, f), label: repo.name.replace(/[-_.]?GGUF$/i, ''), repo: `${pub.name}/${repo.name}`, mmproj: mm ? path.join(dir, mm) : null });
  }
  return out;
}
/** manifests/<registry>/<library>/<model>/<tag> names the weights by their SHA-256; the file is blobs/sha256-<hash>. */
function ollamaFiles(root) {
  const out = [];
  const walk = (d, parts) => {
    for (const e of list(d)) {
      if (e.isDirectory() && parts.length < 4) { walk(path.join(d, e.name), [...parts, e.name]); continue; }
      if (!e.isFile() || parts.length < 2) continue;
      const layers = readJson(path.join(d, e.name))?.layers;
      const layer = Array.isArray(layers) && layers.find((l) => l?.mediaType === 'application/vnd.ollama.image.model');
      const sha = /^sha256:([0-9a-f]{64})$/.exec(layer?.digest || '')?.[1];
      if (sha) out.push({ source: 'Ollama', path: path.join(root, 'blobs', `sha256-${sha}`), label: `${parts[parts.length - 1]}:${e.name}`, repo: `ollama/${parts[parts.length - 1]}`, sha256: sha, mmproj: null });
    }
  };
  walk(path.join(root, 'manifests'), []);
  return out;
}

/** Where Hugging Face tools keep downloads: the chosen folder, or the usual one. */
const hfHub = (home, env) => [env.HF_HUB_CACHE, env.HUGGINGFACE_HUB_CACHE, env.HF_HOME && path.join(env.HF_HOME, 'hub')].find((d) => d && path.isAbsolute(d)) || path.join(home, '.cache', 'huggingface', 'hub');
const LATER_PART = /-(?!00001)\d{5}-of-\d{5}\.gguf$/i;
/**
 * models--<org>--<repo>/snapshots/<revision>/<file>: a link to blobs/<sha256>, or a real file where links are not allowed. Only a
 * link that stays inside the same model folder is followed. A download in progress (blobs/<hash>.incomplete) is not in snapshots.
 */
function hfFiles(hub) {
  const out = [];
  for (const m of list(hub)) {
    const id = /^models--([\w.-]+?)--([\w.-]+)$/.exec(m.name);
    if (!id || !m.isDirectory()) continue;
    const base = path.join(hub, m.name);
    const inside = (f) => { try { const real = fs.realpathSync.native(f); return real.startsWith(fs.realpathSync.native(base) + path.sep) ? real : null; } catch { return null; } };
    const walk = (dir, depth) => {
      const entries = list(dir);
      const files = entries.filter((e) => (e.isFile() || e.isSymbolicLink()) && /\.gguf$/i.test(e.name)).map((e) => ({ name: e.name, real: inside(path.join(dir, e.name)) })).filter((f) => f.real);
      const mm = files.filter((f) => /mmproj/i.test(f.name));
      for (const f of files) {
        if (mm.includes(f) || LATER_PART.test(f.name)) continue;
        const sha = path.basename(f.real);
        out.push({ source: 'Hugging Face', path: f.real, label: f.name.replace(/\.gguf$/i, ''), repo: `${id[1]}/${id[2]}`, sha256: /^[0-9a-f]{64}$/.test(sha) ? sha : null, mmproj: mm.length === 1 ? mm[0].real : null });
      }
      if (depth < 3) for (const e of entries) if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
    };
    walk(path.join(base, 'snapshots'), 0);
  }
  return out;
}

/** Files from a search of the disk, as entries. The vision add-on is attached only to the single model of its folder. */
function scannedFiles(paths) {
  const byDir = new Map();
  for (const p of paths) byDir.set(path.dirname(p), [...(byDir.get(path.dirname(p)) || []), p]);
  const out = [];
  for (const [dir, all] of byDir) {
    const mm = all.filter((p) => /mmproj/i.test(path.basename(p)));
    // Of a model in several parts only the first one is looked at.
    const models = all.filter((p) => !mm.includes(p) && !LATER_PART.test(p));
    for (const p of models) {
      const label = path.basename(p).replace(/\.gguf$/i, '');
      out.push({ source: 'קובץ במחשב', path: p, label, repo: `local/${label}`, folder: dir, mmproj: mm.length === 1 && models.length === 1 ? mm[0] : null });
    }
  }
  return out;
}

const headers = new Map(); // file + size + time -> its header, so that asking again does not read everything again
function headerOf(file, st) {
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (!headers.has(key)) {
    if (headers.size > 2500) headers.clear();
    let g = null;
    try { g = readGguf(file); } catch { /* not a model, or cut off in the header */ }
    headers.set(key, g);
  }
  return headers.get(key);
}
// Headers are kept between runs (by file, size and time), so that a later search opens only files that are new or changed.
function saveHeaders(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, headers: [...headers] }));
}
function loadHeaders(file) {
  const saved = readJson(file);
  if (saved?.v !== 1 || !Array.isArray(saved.headers)) return;
  for (const x of saved.headers) if (Array.isArray(x) && typeof x[0] === 'string' && (x[1] === null || typeof x[1]?.arch === 'string') && !headers.has(x[0])) headers.set(x[0], x[1]);
}
/** Why a file cannot serve as the vision part of a model, or null. The engine confirms the pair once both are loaded (roles.js). */
function projectorProblem(file) {
  if (!file) return 'אין למודל קובץ ראייה (mmproj)';
  let g;
  try { g = readGguf(file); } catch { return 'קובץ הראייה לא תקין'; }
  return !g.complete ? 'קובץ הראייה לא שלם' : g.arch !== 'clip' || !g.vision ? 'קובץ הראייה לא מתאים לתמונות' : null;
}

/** Everything the app wants to know about one file, or null when it is not a chat model. A Dicta that cannot be used says why. */
function describe(f) {
  let st;
  try { st = fs.statSync(f.path); } catch { return null; }
  if (!st.isFile() || (st.size > 2 ** 20 && st.blocks === 0)) return null; // a cloud placeholder: reading it would download it
  const g = headerOf(f.path, st);
  const names = [f.label, f.repo, path.basename(f.path), g?.name];
  const pin = dictaPin({ size: st.size, names });
  const dicta = Boolean(pin) || names.some(isDicta);
  if (g && (g.embedding || g.arch === 'clip')) return null;
  const problem = !g || (!g.complete && g.split <= 1) ? 'הקובץ לא שלם או לא תקין' : g.split > 1 ? 'המודל מחולק לכמה קבצים' : !g.chat ? 'חסרה בקובץ תבנית שיחה' : null;
  if (problem && !dicta) return null;
  return { ...f, id: crypto.createHash('sha256').update(f.path).digest('hex').slice(0, 16), size: st.size, name: g?.name || '', arch: g?.arch || '', params_b: g ? Math.round(g.params / 1e8) / 10 : 0,
    context: g?.context || null, quant: g?.quant || '?', sha256: f.sha256 || null, dicta, pin, problem, copies: 0 };
}
/** The same model in two places is shown once (the first one stays). Compared by size and header: big files are not hashed for this. */
function dedupe(list) {
  const out = new Map(); const seen = new Set();
  for (const m of list) {
    const file = process.platform === 'linux' ? m.path : m.path.toLowerCase();
    if (seen.has(file)) continue;
    seen.add(file);
    const key = m.problem ? file : [m.size, m.arch, m.params_b, m.context, m.quant, m.name || path.basename(file), m.dicta].join('|');
    const first = out.get(key);
    if (first) { first.copies += 1; first.also.push(m.path); } else out.set(key, { ...m, copies: m.copies || 0, also: [...(m.also || [])] });
  }
  return [...out.values()];
}

/**
 * Chat models that this computer already has, largest last. `path` and `also` (copies) are for localai.js only; the dashboard gets
 * the rest. `extra`, `stores`: files and model folders found by a search of the disk. Only a DictaLM is listed when it cannot be used, with `problem`.
 * -> [{ id, source, label, repo, path, folder, mmproj, size, name, arch, params_b, context, quant, sha256, dicta, pin, problem, copies, also }]
 */
function findLocalModels({ home = os.homedir(), env = process.env, limit = 200, extra = [], stores = [] } = {}) {
  const found = [
    ...lmStudioFolders(home).flatMap(lmStudioFiles),
    ...ollamaFiles(env.OLLAMA_MODELS && path.isAbsolute(env.OLLAMA_MODELS) ? env.OLLAMA_MODELS : path.join(home, '.ollama', 'models')),
    ...hfFiles(hfHub(home, env)),
    ...stores.flatMap((s) => (s?.kind === 'ollama' ? ollamaFiles(s.path) : s?.kind === 'hf' ? hfFiles(s.path) : [])),
  ];
  const all = dedupe([...found, ...scannedFiles(extra)].slice(0, 2500).map(describe).filter(Boolean));
  // With very many models a Dicta is never the one left out.
  return all.sort((a, b) => b.dicta - a.dicta).slice(0, limit).sort((a, b) => a.size - b.size);
}

/** Full check before a file is used: Ollama names the file by its checksum; elsewhere the header and all tensors must be there. */
async function verifyLocalModel(m) {
  const g = readGguf(m.path);
  if (!g.complete) throw new Error('הקובץ לא שלם');
  if (!m.sha256) return 'structure';
  const hash = crypto.createHash('sha256');
  for await (const c of fs.createReadStream(m.path, { highWaterMark: 4 * 2 ** 20 })) hash.update(c);
  if (hash.digest('hex') !== m.sha256) throw new Error('הקובץ פגום (בדיקת SHA-256 נכשלה)');
  return 'sha256';
}

module.exports = { readGguf, describe, dedupe, findLocalModels, verifyLocalModel, projectorProblem, saveHeaders, loadHeaders };
