// Finding, checking and loading local models. Tiny made-up GGUF headers, a fake llama-server process, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const ai = require('../localai');
const curated = require('../models-curated');
const { readGguf, findLocalModels } = require('../localmodels');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lm-test-'));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const kvStr = (k, v) => Buffer.concat([str(k), u32(8), str(v)]);
const kvNum = (k, v) => Buffer.concat([str(k), u32(4), u32(v)]);
/** A valid GGUF with one F32 tensor of `n` values. */
function gguf({ arch = 'qwen35', chat = true, n = 64, extra = [], cut = 0 } = {}) {
  const kv = [kvStr('general.architecture', arch), kvStr('general.name', 'Fiction'), kvNum('general.file_type', 15), kvNum(`${arch}.context_length`, 32768),
    Buffer.concat([str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(2), str('a'), str('ב')]), ...(chat ? [kvStr('tokenizer.chat_template', '{{x}}')] : []), ...extra];
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(kv.length), ...kv, str('w'), u32(1), u64(n), u32(0), u64(0)]);
  const pad = Buffer.alloc((32 - (head.length % 32)) % 32);
  return Buffer.concat([head, pad, Buffer.alloc(n * 4 - cut)]);
}
const put = (f, b) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); };

test('GGUF header: what it is, and whether the file is whole', () => {
  const d = tmp();
  put(path.join(d, 'ok.gguf'), gguf()); put(path.join(d, 'cut.gguf'), gguf({ cut: 8 })); put(path.join(d, 'junk.gguf'), Buffer.from('GGUF????????'));
  const g = readGguf(path.join(d, 'ok.gguf'));
  assert.deepStrictEqual([g.arch, g.params, g.context, g.quant, g.chat, g.complete], ['qwen35', 64, 32768, 'Q4_K_M', true, true]);
  assert.strictEqual(readGguf(path.join(d, 'cut.gguf')).complete, false);
  assert.throws(() => readGguf(path.join(d, 'junk.gguf')));
});

function fakeHome() {
  const home = tmp();
  const lib = path.join(home, 'my models');
  put(path.join(home, '.lmstudio', 'settings.json'), JSON.stringify({ downloadsFolder: lib }));
  put(path.join(lib, 'lab', 'Qwen-Fiction-4B-GGUF', 'q.gguf'), gguf());
  put(path.join(lib, 'lab', 'Qwen-Fiction-4B-GGUF', 'mmproj-q.gguf'), gguf({ arch: 'clip' }));
  put(path.join(lib, 'lab', 'half-GGUF', 'h.gguf'), gguf({ cut: 100 }));
  put(path.join(lib, 'lab', 'base-GGUF', 'b.gguf'), gguf({ chat: false }));
  const blob = gguf({ n: 128 }); const sha = crypto.createHash('sha256').update(blob).digest('hex');
  put(path.join(home, '.ollama', 'models', 'blobs', `sha256-${sha}`), blob);
  put(path.join(home, '.ollama', 'models', 'manifests', 'registry.ollama.ai', 'library', 'fiction', 'latest'), JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${sha}` }] }));
  return { home, blob: path.join(home, '.ollama', 'models', 'blobs', `sha256-${sha}`) };
}
const HW = { ram_gb: 32, vram_gb: 12, cpu_cores: 8, gpus: [{ name: 'Fictional GPU', vram_gb: 12 }], suggested_gpu: 'vulkan', platform: 'win32' };

test('scan: whole chat models from LM Studio and Ollama; half-downloaded, base and vision files are left out', () => {
  const { home } = fakeHome();
  assert.deepStrictEqual(findLocalModels({ home, env: {} }).map((m) => [m.source, m.label, Boolean(m.mmproj)]).sort(), [['LM Studio', 'Qwen-Fiction-4B', true], ['Ollama', 'fiction:latest', false]]);
});

test('reuse: the file is used in place, not copied, the dashboard gets no path, and "remove" leaves it alone', async () => {
  const { home, blob } = fakeHome(); const dir = tmp();
  const inst = ai.createLocalAI({ dir, hardwareInfo: HW, scan: () => findLocalModels({ home, env: {} }), fetchImpl: async () => { throw new Error('no network'); } });
  const list = await inst.localModels();
  assert.ok(!JSON.stringify(list).includes(path.basename(home)));
  const file = await inst.adopt(list.find((m) => m.source === 'Ollama').id, 'main');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'models')), [`${file}.json`]);
  assert.strictEqual(inst.installed()[0].verified, 'sha256');
  const env = { LOCAL_ENGINE: 'builtin', LLM_CONTEXT_TOKENS: '8192' };
  assert.strictEqual(ai.applyEnv(env, dir).main, true);
  assert.ok(!('LLM_CONTEXT_TOKENS' in env), 'automatic context');
  await inst.removeModel(file);
  assert.ok(fs.existsSync(blob));
  fs.writeFileSync(blob, Buffer.concat([fs.readFileSync(blob).subarray(0, -4), Buffer.from('oops')])); // same size, other content
  await assert.rejects(inst.adopt(list.find((m) => m.source === 'Ollama').id, 'main'), /SHA-256/);
});

test('context and "both in memory" follow the real memory', () => {
  const small = { ram_gb: 16, vram_gb: 6 }; const none = { ram_gb: 8, vram_gb: 0 };
  assert.strictEqual(ai.autoContext(3, HW), 16384);
  assert.ok(ai.autoContext(3, small) >= 8192);
  assert.ok(ai.autoContext(3, none) <= 8192, 'processor only: a short prompt');
  assert.strictEqual(ai.autoContext(11.5, { ram_gb: 16, vram_gb: 12 }), 4096);
  assert.strictEqual(ai.fitsTogether(5, 3, HW), true);
  assert.strictEqual(ai.fitsTogether(8, 3, HW), false);
});

// ---------- catalog ----------
const row = (id, b) => ({ id, createdAt: new Date().toISOString(), downloads: 9e4, pipeline_tag: 'text-generation', gguf: { total: b * 1e9 } });
test('catalog: live, then cache, then the built-in list - always saying where it came from and why', async () => {
  const dir = tmp(); let mode = 'dns';
  const fetchImpl = async (u, o) => {
    assert.ok(o.signal, 'every catalog request has a time limit');
    if (mode === 'dns') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (mode === 'limit') return new Response('slow down', { status: 429 });
    if (mode === 'empty') return new Response('[]');
    return new Response(JSON.stringify(u.includes('unsloth') ? [row('unsloth/gemma-9-fiction-4b-it-GGUF', 4)] : [row('ggml-org/Qwen9-fiction-4B-GGUF', 4)]));
  };
  const inst = ai.createLocalAI({ dir, hardwareInfo: HW, scan: () => [], fetchImpl });
  let c = await inst.catalog();
  assert.strictEqual(c.source, 'curated');
  assert.match(c.error, /DNS/);
  assert.deepStrictEqual(new Set(c.models.map((m) => m.repo)), new Set(curated.MODELS.map((m) => m.repo)));
  assert.ok(c.models.every((m) => m.downloads === null), 'no made-up numbers');
  const rec = await inst.recommend();
  assert.ok(rec.main.length && rec.main[0].recommended);
  mode = 'ok'; c = await inst.catalog();
  assert.deepStrictEqual([c.source, c.error, c.models.length], ['live', null, 5]);
  assert.ok(c.models.some(m => m.origin === 'community' && m.inference_verified === false));
  assert.ok(c.models.filter(m => m.opt_in_large).length === 2);
  mode = 'empty'; c = await inst.catalog({ refresh: true });
  assert.deepStrictEqual([c.source, c.models.length], ['cache', 5], 'an empty answer does not replace a good list');
  mode = 'limit'; c = await inst.catalog({ refresh: true });
  assert.strictEqual(c.source, 'cache'); assert.match(c.error, /VPN/);
  fs.writeFileSync(path.join(dir, 'catalog.json'), '{"fetched_at":"2099-01-01"}');
  assert.strictEqual((await inst.catalog()).source, 'curated', 'a damaged cache is ignored');
});

test('built-in list: complete entries, and the exact pinned file when the details cannot be read', async () => {
  for (const m of curated.MODELS) for (const f of [m.file, ...(m.mmproj ? [m.mmproj] : [])]) assert.ok(/^[0-9a-f]{64}$/.test(f.sha256) && f.size > 1e8 && /^[0-9a-f]{40}$/.test(m.rev));
  const inst = ai.createLocalAI({ dir: tmp(), hardwareInfo: HW, platform: 'win32', arch: 'x64', freeDisk: () => 5e9, scan: () => [], fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  const m = curated.MODELS[0];
  const q = await inst.quote({ main: { repo: m.repo }, agent: null });
  assert.strictEqual(q.total, m.file.size + m.mmproj.size + q.runtime);
  assert.ok(q.runtime > 0);
  assert.strictEqual(q.enough_disk, false, '5GB free is not enough with the spare');
  await assert.rejects(inst.downloadModel({ repo: m.repo, role: 'main' }), /מקום בדיסק/);
  await assert.rejects(inst.files('someone/unknown-GGUF'), /לא הצלחתי/);
});

test('suggestion: one recommended model that runs here; of the other families the practical ones first; an agent only when it helps and fits', () => {
  const list = (hw) => ai.rankModels(ai.buildCatalog(curated.asListing(), { hw }), hw);
  for (const hw of [{ ram_gb: 64, vram_gb: 24 }, HW, { ram_gb: 16, vram_gb: 8 }, { ram_gb: 16, vram_gb: 0 }, { ram_gb: 8, vram_gb: 0 }]) {
    const r = list(hw);
    const top = r.main.find((m) => m.recommended); const other = r.main.find((m) => !m.dicta);
    assert.ok(top && top.fit !== 'no', JSON.stringify(hw));
    assert.ok(other && !other.larger && other.est_gb <= 6 && other.fit !== 'no', JSON.stringify(hw));
    if (r.agent_useful) assert.ok(ai.fitsTogether(top.est_gb, r.agent.find((a) => a.repo !== top.repo).est_gb, hw));
  }
  assert.ok(list(HW).main.some((m) => m.larger));
  assert.strictEqual(list({ ram_gb: 8, vram_gb: 0 }).agent_useful, false);
});

// ---------- loading ----------
function engine({ mainGb, agentGb, idleMs = 60 }) {
  const dir = tmp(); const live = new Set(); const seen = []; let most = 0;
  for (const [f, size] of [['big.gguf', mainGb], ['small.gguf', agentGb]]) { put(path.join(dir, 'models', f), 'x'); put(path.join(dir, 'models', `${f}.json`), JSON.stringify({ repo: `o/${f}`, file: f, size: size * 1e9 })); }
  ai.writeState(dir, { main: 'big.gguf', agent: 'small.gguf' });
  put(path.join(dir, 'llama', 'cpu', 'llama-server'), '');
  const spawnImpl = (exe, args) => {
    const p = new EventEmitter(); const role = args[args.indexOf('--alias') + 1];
    Object.assign(p, { pid: 0, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { p.exitCode = 0; live.delete(role); setImmediate(() => p.emit('exit', 0)); } });
    live.add(role); most = Math.max(most, live.size); seen.push([role, Number(args[args.indexOf('-c') + 1])]);
    return p;
  };
  // "--help" of the empty stand-in fails, which only means "no optional switches".
  const inst = ai.createLocalAI({ dir, hardwareInfo: HW, platform: 'linux', scan: () => [], idleMs, spawnImpl, fetchImpl: async () => new Response('ok') });
  return { inst, live, seen, most: () => most };
}
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(fn()); };
const ENV = { LOCAL_ENGINE: 'builtin' };

test('models that fit together both stay loaded', async () => {
  const e = engine({ mainGb: 5, agentGb: 2 });
  await e.inst.startConfigured(ENV);
  await until(() => e.inst.isReady('main') && e.inst.isReady('agent'));
  assert.strictEqual(e.inst.status().on_demand, false);
  await e.inst.stopServers();
});

test('models that do not fit are never in memory together: the main one loads for a job and leaves after it', async () => {
  const e = engine({ mainGb: 9, agentGb: 2.5 });
  await e.inst.startConfigured(ENV);
  await until(() => e.inst.isReady('agent'));
  assert.deepStrictEqual([...e.live], ['agent']);
  const [a, b] = await Promise.all([e.inst.acquire('main'), e.inst.acquire('main')]);
  assert.deepStrictEqual([...e.live], ['main']);
  assert.strictEqual(e.inst.tryAcquire('agent'), null, 'small jobs do without the agent meanwhile');
  a();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepStrictEqual([...e.live], ['main'], 'still in use by the second job');
  b();
  await until(() => e.inst.isReady('agent') && !e.live.has('main'));
  assert.strictEqual(e.most(), 1);
  assert.strictEqual(e.seen.filter(([r]) => r === 'main').length, 1);
  assert.strictEqual(await e.inst.contextOf('main'), e.seen.find(([r]) => r === 'main')[1]);
  await e.inst.stopServers();
  assert.strictEqual(e.live.size, 0);
});
