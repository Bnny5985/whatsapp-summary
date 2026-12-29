// Model stores of other programs, partial downloads, and never downloading a file that is already here. Synthetic files, no network.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { gguf, put, tmp } = require('./gguf-fixture');
const { scanForModels, programFolders } = require('../modelscan');
const { findLocalModels, projectorProblem } = require('../localmodels');
const ai = require('../localai');

const HW = { ram_gb: 32, vram_gb: 12, cpu_cores: 8, gpus: [], suggested_gpu: 'vulkan', platform: 'win32' };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('stores in unusual places: Ollama by its manifests, Hugging Face by its snapshots; downloads in progress are not listed', async () => {
  const disk = tmp(); const home = tmp();
  const a = gguf({ name: 'Ollama fiction' }); const b = gguf({ name: 'HF fiction', fill: 80 });
  const store = path.join(disk, 'AI', 'ollama-models');
  put(path.join(store, 'blobs', `sha256-${sha(a)}`), a);
  const manifest = (hash) => JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${hash}` }] });
  put(path.join(store, 'manifests', 'registry.ollama.ai', 'library', 'fiction', '4b'), manifest(sha(a)));
  put(path.join(store, 'manifests', 'registry.ollama.ai', 'library', 'half', '4b'), manifest('0'.repeat(64)));
  put(path.join(store, 'blobs', `sha256-${'0'.repeat(64)}-partial`), a.subarray(0, 60));
  const repo = path.join(disk, 'hf', 'models--lab--Fiction-GGUF');
  put(path.join(repo, 'snapshots', 'rev1', 'Fiction-Q4_K_M.gguf'), b);
  put(path.join(repo, 'blobs', `${'1'.repeat(64)}.incomplete`), b.subarray(0, 60));
  put(path.join(disk, 'dl', 'other.gguf.part'), a);
  put(path.join(disk, 'dl', 'cut.gguf'), gguf({ whole: false }));
  const found = await scanForModels({ roots: [disk] });
  assert.deepStrictEqual(found.stores.map((s) => s.kind).sort(), ['hf', 'ollama']);
  const list = findLocalModels({ home, env: {}, extra: found.files, stores: found.stores });
  assert.deepStrictEqual(list.map((m) => [m.source, m.label, m.repo]).sort(), [['Hugging Face', 'Fiction-Q4_K_M', 'lab/Fiction-GGUF'], ['Ollama', 'fiction:4b', 'ollama/fiction']]);
});

test('every quantisation of a model is listed on its own, and of a split model only the first part is looked at', () => {
  const home = tmp(); const d = tmp();
  const extra = [put(path.join(d, 'M-Q4_K_M.gguf'), gguf({ fill: 64 })), put(path.join(d, 'M-Q8_0.gguf'), gguf({ fill: 128 })), put(path.join(d, 'Big-00002-of-00003.gguf'), gguf({ fill: 96 }))];
  assert.deepStrictEqual(findLocalModels({ home, env: {}, extra }).map((m) => m.label), ['M-Q4_K_M', 'M-Q8_0']);
});

test('vision file: must be whole and really be for images', () => {
  const d = tmp();
  assert.strictEqual(projectorProblem(put(path.join(d, 'ok.gguf'), gguf({ arch: 'clip', vision: true }))), null);
  for (const [name, data] of [['text', gguf()], ['audio', gguf({ arch: 'clip' })], ['cut', gguf({ arch: 'clip', vision: true, whole: false })], ['junk', 'x']]) assert.ok(projectorProblem(put(path.join(d, name), data)), name);
  assert.ok(projectorProblem(null));
});

test('known programs inside AppData are found by name only, and only when they exist', () => {
  const env = { APPDATA: tmp(), LOCALAPPDATA: tmp() };
  assert.deepStrictEqual(programFolders({ env, platform: 'win32' }), []);
  fs.mkdirSync(path.join(env.APPDATA, 'Jan', 'data'), { recursive: true });
  fs.mkdirSync(path.join(env.APPDATA, 'PrivateChat', 'data'), { recursive: true });
  assert.deepStrictEqual(programFolders({ env, platform: 'win32' }), [path.join(env.APPDATA, 'Jan', 'data')]);
});

test('the identical file is used where it is: same size and checksum or name; another size or another checksum is another file', () => {
  const pick = { size: 100, sha256: 'a'.repeat(64), quant: 'Q4_K_M' };
  const m = (x) => [{ size: 100, quant: 'Q4_K_M', label: 'm', repo: 'local/m', path: '/x/m-Q4_K_M.gguf', sha256: null, pin: null, problem: null, ...x }];
  assert.ok(ai.sameFileOnDisk(m(), 'o/m-GGUF', pick));
  assert.ok(ai.sameFileOnDisk(m({ label: 'z', path: '/z', sha256: pick.sha256 }), 'o/m-GGUF', pick));
  for (const no of [{ size: 101 }, { sha256: 'b'.repeat(64) }, { quant: 'Q8_0' }, { problem: 'cut' }, { label: 'z', repo: 'local/z', path: '/x/z.gguf' }]) assert.strictEqual(ai.sameFileOnDisk(m(no), 'o/m-GGUF', pick), null, JSON.stringify(no));
});

test('download: an existing identical file costs nothing and is not copied; a download that already runs is continued instead', async () => {
  const body = gguf({ name: 'Fiction' }); const elsewhere = tmp();
  const file = put(path.join(elsewhere, 'm-Q4_K_M.gguf'), body);
  const fetched = [];
  const make = (dir) => ai.createLocalAI({ dir, hardwareInfo: HW, platform: 'linux', scan: () => findLocalModels({ home: tmp(), env: {}, extra: [file] }), fetchImpl: async (u) => {
    if (u.includes('/tree/')) return new Response(JSON.stringify([{ type: 'file', path: 'm-Q4_K_M.gguf', size: body.length, lfs: { oid: sha(body) } }]));
    fetched.push(u); return new Response(body);
  } });
  const dir = tmp(); const inst = make(dir);
  const q = await inst.quote({ main: { repo: 'o/m' }, agent: null });
  assert.deepStrictEqual([q.items[0].reused, q.items[0].bytes], [true, 0]);
  await inst.downloadModel({ repo: 'o/m', role: 'main' });
  assert.deepStrictEqual(fetched, []);
  assert.ok(inst.installed().some((m) => m.external && m.active_main));
  assert.ok(!fs.readdirSync(path.join(dir, 'models')).some((f) => f.endsWith('.gguf')));
  const dir2 = tmp(); put(path.join(dir2, 'models', 'o__m__m-Q4_K_M.gguf.part'), body.subarray(0, 40));
  const running = make(dir2);
  assert.strictEqual((await running.quote({ main: { repo: 'o/m' }, agent: null })).items[0].reused, false);
});

test('packaging: every engine file is in the list, and server and page have the same version', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const f of ['jobqueue.js', 'roles.js', 'textfacts.js']) assert.ok(read('scripts/build-engine.js').includes(`'${f}'`), f);
  assert.strictEqual(/UI_VERSION = (\d+)/.exec(read('ui.html'))[1], /SERVER_VERSION = (\d+)/.exec(read('web.js'))[1]);
});
