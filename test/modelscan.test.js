// Looking for models on this computer: several synthetic roots, what is never entered, limits, cancelling, duplicates, reuse in place.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { gguf, put, tmp } = require('./gguf-fixture');
const { scanForModels, checkFolder, parseDrives } = require('../modelscan');
const { findLocalModels } = require('../localmodels');
const ai = require('../localai');

const HW = { ram_gb: 32, vram_gb: 12, cpu_cores: 8, gpus: [{ name: 'Fictional GPU', vram_gb: 12 }], suggested_gpu: 'vulkan', platform: 'win32' };
const names = (r) => r.files.map((f) => path.basename(f)).sort();
const settle = async (inst) => { for (let i = 0; i < 500 && inst.scanStatus().state === 'running'; i++) await new Promise((r) => setTimeout(r, 10)); return inst.scanStatus(); };

test('scan: finds GGUF files under several roots and stays out of system, private, hidden and linked folders', async () => {
  const c = tmp(); const f = tmp(); const outside = tmp();
  put(path.join(c, 'Users', 'someone', 'Downloads', 'a.gguf'), gguf());
  put(path.join(f, 'AI', 'deep', 'er', 'b.GGUF'), gguf());
  put(path.join(f, '.lmstudio', 'models', 'p', 'r', 'c.gguf'), gguf());
  put(path.join(f, 'notes.txt'), 'private');
  for (const no of ['Windows', 'Program Files', 'ProgramData', '$Recycle.Bin', 'System Volume Information', path.join('Users', 'someone', 'AppData'), path.join('x', 'node_modules'), '.secret']) put(path.join(c, no, 'no.gguf'), gguf());
  put(path.join(c, 'botdata', 'no.gguf'), gguf());
  put(path.join(outside, 'linked.gguf'), gguf());
  fs.symlinkSync(outside, path.join(f, 'link'), 'junction');
  const opened = [];
  const r = await scanForModels({ roots: [c, f], skip: [path.join(c, 'botdata')], onProgress: (p) => opened.push(p.root) });
  assert.deepStrictEqual(names(r), ['a.gguf', 'b.GGUF', 'c.gguf']);
  assert.strictEqual(r.stopped, null);
  assert.ok(opened.includes(c) && opened.includes(f));
});

test('scan: a folder the user chose is searched even inside a private area; limits and cancel end it and say so', async () => {
  const c = tmp();
  put(path.join(c, 'AppData', 'Local', 'my-models', 'x', 'a.gguf'), gguf());
  assert.strictEqual((await scanForModels({ roots: [path.join(c, 'AppData', 'Local', 'my-models')] })).files.length, 1);
  for (let i = 0; i < 30; i++) put(path.join(c, `d${i}`, 'm.gguf'), gguf());
  assert.strictEqual((await scanForModels({ roots: [c], limits: { maxDirs: 5 } })).stopped, 'limit');
  assert.strictEqual((await scanForModels({ roots: [c], limits: { timeMs: -1 } })).stopped, 'time');
  const stop = new AbortController();
  const r = await scanForModels({ roots: [c], signal: stop.signal, onProgress: (p) => { if (p.dirs === 4) stop.abort(); } });
  assert.strictEqual(r.stopped, 'cancelled');
  assert.ok(r.dirs < 10);
});

test('chosen folder: must be a real folder on a fixed local drive, never a network path or a system folder', () => {
  const d = tmp(); const drives = [path.parse(d).root];
  assert.strictEqual(checkFolder(`"${d}"`, { drives }), d);
  for (const bad of ['', 'models', '\\\\server\\share', '//server/share', path.join(d, 'missing'), null]) assert.throws(() => checkFolder(bad, { drives }), undefined, String(bad));
  assert.throws(() => checkFolder(d, { drives: [] }), /כונן/);
  assert.throws(() => checkFolder(put(path.join(d, 'file.gguf'), 'x'), { drives }));
  assert.throws(() => checkFolder('C:\\Windows\\System32', { drives: ['C:\\'], platform: 'win32' }));
});

test('drives: fixed local disks only; a cloud disk that pretends to be one is left out', () => {
  const out = JSON.stringify([{ DeviceID: 'C:', DriveType: 3, VolumeName: '' }, { DeviceID: 'F:', DriveType: 3, VolumeName: 'Data' }, { DeviceID: 'G:', DriveType: 3, VolumeName: 'Google Drive' }, { DeviceID: 'Z:', DriveType: 4, VolumeName: 'nas' }, { DeviceID: 'E:', DriveType: 2, VolumeName: '' }]);
  assert.deepStrictEqual(parseDrives(out), ['C:\\', 'F:\\']);
  assert.deepStrictEqual(parseDrives('{"DeviceID":"C:","DriveType":3}'), ['C:\\']);
  assert.deepStrictEqual(parseDrives('oops'), []);
});

test('found files: copies become one, custom Dicta is recognised by its header, a broken Dicta is shown with a reason', () => {
  const home = tmp(); const f = tmp();
  const same = gguf({ name: 'Qwen Fiction' });
  put(path.join(home, '.lmstudio', 'models', 'lab', 'Qwen-Fiction-4B-GGUF', 'q.gguf'), same);
  const extra = [
    put(path.join(f, 'backup', 'q-copy.gguf'), same),
    put(path.join(f, 'mine', 'my-hebrew-model.gguf'), gguf({ arch: 'nemotron_h', name: 'DictaLM 3.0 Nemotron 12B Instruct', params: 12.3e9 })),
    put(path.join(f, 'mine', 'DictaLM-3.0-24B-Thinking-Q4_K_M.gguf'), gguf({ arch: 'llama', name: '', params: 23.6e9, whole: false })),
    put(path.join(f, 'mine', 'broken-other.gguf'), gguf({ whole: false })),
    put(path.join(f, 'mine', 'dictation-tool.gguf'), gguf({ name: 'Dictation', chat: false })),
    path.join(f, 'gone.gguf'),
  ];
  const list = findLocalModels({ home, env: {}, extra });
  assert.strictEqual(list.length, 3);
  const q = list.find((m) => m.label === 'Qwen-Fiction-4B');
  assert.deepStrictEqual([q.source, q.copies], ['LM Studio', 1]);
  const d12 = list.find((m) => m.label === 'my-hebrew-model');
  assert.deepStrictEqual([d12.dicta, d12.pin, d12.problem, d12.folder], [true, 'dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF', null, path.join(f, 'mine')]);
  assert.match(list.find((m) => /24B/.test(m.label)).problem, /לא שלם/);
});

test('a vision file is attached only when the folder leaves no doubt whose it is', () => {
  const home = tmp(); const f = tmp();
  const mm = gguf({ arch: 'clip' });
  put(path.join(f, 'one', 'mmproj.gguf'), mm); put(path.join(f, 'many', 'mmproj.gguf'), mm);
  const extra = [put(path.join(f, 'one', 'a.gguf'), gguf({ fill: 65 })), path.join(f, 'one', 'mmproj.gguf'), put(path.join(f, 'many', 'b.gguf'), gguf({ fill: 66 })), put(path.join(f, 'many', 'c.gguf'), gguf({ fill: 67 }))];
  const list = findLocalModels({ home, env: {}, extra });
  assert.deepStrictEqual(list.map((m) => [m.label, Boolean(m.mmproj)]).sort(), [['a', true], ['b', false], ['c', false]]);
});

test('engine: whole-computer scan, remembered after a restart, Dicta first, used in place; no path in the status that phones see', async () => {
  const dir = tmp(); const home = tmp(); const c = tmp(); const f = tmp();
  put(path.join(c, 'dl', 'Qwen3.5-9B-Q4_K_M.gguf'), gguf({ name: 'Qwen3.5 9B', params: 9e9 }));
  const dicta = put(path.join(f, 'models', 'DictaLM-3.0-Nemotron-12B-Instruct-Q4_K_M.gguf'), gguf({ arch: 'nemotron_h', name: 'Dicta', params: 12.3e9 }));
  put(path.join(f, 'models', 'DictaLM-3.0-1.7B-Instruct.gguf'), gguf({ name: 'Dicta small', params: 1.72e9 }));
  const make = () => ai.createLocalAI({ dir, hardwareInfo: HW, drives: async () => [c, f], scan: (o) => findLocalModels({ home, env: {}, ...o }), fetchImpl: async () => { throw new Error('no network'); } });
  let inst = make();
  assert.deepStrictEqual([inst.scanStatus().state, inst.scanStatus().at], ['idle', null]);
  assert.strictEqual((await inst.localModels()).length, 0);
  await inst.startScan({ all: true });
  const done = await settle(inst);
  assert.deepStrictEqual([done.state, done.found, done.stopped], ['done', 3, null]);
  inst = make();
  assert.ok(inst.scanStatus().at, 'not scanned again by itself after a restart');
  const list = await inst.localModels();
  assert.deepStrictEqual(list.map((m) => m.dicta), [true, true, false]);
  assert.deepStrictEqual([list.find((m) => m.suggested).label, list.find((m) => m.suggested_agent).label], ['DictaLM-3.0-Nemotron-12B-Instruct-Q4_K_M', 'DictaLM-3.0-1.7B-Instruct']);
  assert.strictEqual(list[0].folder, path.join(f, 'models'));
  assert.ok(!JSON.stringify(inst.status()).includes(path.basename(f)));
  const before = fs.readFileSync(dicta);
  await inst.adopt(list[0].id, 'main');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'models')).filter((x) => !x.endsWith('.json')), [], 'nothing was copied');
  assert.ok(fs.readFileSync(dicta).equals(before));
  assert.strictEqual((await inst.localModels())[0].active_main, true);
});

test('engine: one scan at a time, it can be cancelled, a chosen folder is added; damaged and too large files cannot be chosen', async () => {
  const dir = tmp(); const home = tmp(); const f = tmp();
  for (let i = 0; i < 200; i++) fs.mkdirSync(path.join(f, `d${i}`));
  put(path.join(f, 'pick', 'DictaLM-3.0-24B-Thinking.gguf'), gguf({ whole: false }));
  const inst = ai.createLocalAI({ dir, hardwareInfo: HW, drives: async () => [path.parse(f).root], scan: (o) => findLocalModels({ home, env: {}, ...o }) });
  await inst.startScan({ folder: f });
  await assert.rejects(inst.startScan({ folder: f }), /כבר/);
  inst.cancelScan();
  assert.strictEqual((await settle(inst)).stopped, 'cancelled');
  await inst.startScan({ folder: path.join(f, 'pick') });
  await settle(inst);
  assert.ok(inst.scanStatus().folders.includes(path.join(f, 'pick')));
  const [bad] = await inst.localModels();
  assert.deepStrictEqual([bad.selectable, /לא שלם/.test(bad.problem)], [false, true]);
  await assert.rejects(inst.adopt(bad.id, 'main'), /לא שלם/);
  await assert.rejects(inst.startScan({ folder: path.join(f, 'nope') }));
  const big = ai.createLocalAI({ dir: tmp(), hardwareInfo: HW, scan: () => [{ id: 'x', source: 's', label: 'DictaLM-3.0-24B-Thinking', dicta: true, repo: 'r', path: 'p', size: 60e9, params_b: 24, arch: 'llama', problem: null }] });
  const [huge] = await big.localModels();
  assert.deepStrictEqual([huge.fit, huge.selectable, huge.suggested], ['no', false, false]);
  await assert.rejects(big.adopt('x', 'main'), /גדול/);
});

test('models the app downloaded itself are candidates too, and choosing one downloads and copies nothing', async () => {
  const dir = tmp();
  put(path.join(dir, 'models', 'o__q.gguf'), gguf({ name: 'Qwen own' }));
  put(path.join(dir, 'models', 'o__q.gguf.json'), JSON.stringify({ repo: 'o/Qwen-own-4B-GGUF', file: 'o__q.gguf', size: 3e9 }));
  const inst = ai.createLocalAI({ dir, hardwareInfo: HW, scan: () => [] });
  const [own] = await inst.localModels();
  assert.strictEqual(own.label, 'Qwen-own-4B');
  assert.strictEqual(await inst.adopt(own.id, 'main'), 'o__q.gguf');
  assert.strictEqual(ai.readState(dir).main, 'o__q.gguf');
});
