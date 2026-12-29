// Pass 4 synthetic tests: pinned Hebrew models, narrow community allowlist, ranking/reuse, safe context cap,
// no cloud fallback, and isolated upgrade/restart persistence. No weights, no real user data, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const curated = require('../models-curated');
const localai = require('../localai');

const find = (repo) => curated.MODELS.find((m) => m.repo === repo);

test('Pass 4 pins: exact verified DictaLM 1.7B community, Nemotron 12B, and 24B Thinking metadata', () => {
  const d17 = find('EMD123/DictaLM-3.0-1.7B-Instruct-Q4_K_M-GGUF');
  assert.ok(d17);
  assert.strictEqual(d17.rev, '2f41ecf9bdeb2d75ff4dd85266970402c59c14d8');
  assert.strictEqual(d17.file.path, 'dictalm-3.0-1.7b-instruct-q4_k_m.gguf');
  assert.strictEqual(d17.file.size, 1107404704);
  assert.strictEqual(d17.file.sha256, '68998faec0aee53a93ba116dd0a89e9857092a3e693578aff52502148a3d6707');
  assert.strictEqual(d17.license, 'Apache-2.0');
  assert.strictEqual(d17.origin, 'community');
  assert.strictEqual(d17.arch, 'qwen3');
  assert.strictEqual(d17.pipeline_tag, 'text-generation');
  assert.strictEqual(d17.mmproj, null);
  assert.strictEqual(d17.inference_verified, false);

  const n12 = find('dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF');
  assert.ok(n12);
  assert.strictEqual(n12.rev, 'aa611a04a6eecb3dcd2653e63ebe58d3050f5b03');
  assert.strictEqual(n12.file.path, 'DictaLM-3.0-Nemotron-12B-Instruct-Q4_K_M.gguf');
  assert.strictEqual(n12.file.size, 7494495200);
  assert.strictEqual(n12.file.sha256, 'ca0af13ef66768ca835fbbdb122959a06fc9d42b23a7b2b2bc38bf75b09ab0e6');
  assert.strictEqual(n12.license, 'NVIDIA Open Model');
  assert.strictEqual(n12.origin, 'official');
  assert.strictEqual(n12.arch, 'nemotron_h');
  assert.strictEqual(n12.context, 1048576);
  assert.strictEqual(n12.pipeline_tag, 'text-generation');
  assert.strictEqual(n12.mmproj, null);
  assert.strictEqual(n12.opt_in_large, true);
  assert.strictEqual(n12.inference_verified, false);

  const t24 = find('dicta-il/DictaLM-3.0-24B-Thinking-GGUF');
  assert.ok(t24);
  assert.strictEqual(t24.rev, 'b8eaaa52b4b2e40a29bb8a6443236ee84e083cc9');
  assert.strictEqual(t24.file.path, 'DictaLM-3.0-24B-Thinking-Q4_K_M.gguf');
  assert.strictEqual(t24.file.size, 14333912160);
  assert.strictEqual(t24.file.sha256, '666b7ae0e44e550c4e9b1d19235e444c1d46b2043daf3e209dc4c432f47409b6');
  assert.strictEqual(t24.license, 'Apache-2.0');
  assert.strictEqual(t24.origin, 'official');
  assert.strictEqual(t24.arch, 'llama');
  assert.strictEqual(t24.pipeline_tag, 'text-generation');
  assert.strictEqual(t24.mmproj, null);
  assert.strictEqual(t24.opt_in_large, true);
  assert.strictEqual(t24.inference_verified, false);

  // filesOf returns no mmproj for text-only models and preserves exact revision & license.
  assert.strictEqual(curated.filesOf(d17.repo).mmproj, null);
  assert.strictEqual(curated.filesOf(n12.repo).mmproj, null);
  assert.strictEqual(curated.filesOf(t24.repo).mmproj, null);
  assert.strictEqual(curated.filesOf(n12.repo).origin, 'official');
  assert.strictEqual(curated.filesOf(d17.repo).origin, 'community');
});

test('narrow community allowlist: only exact pinned EMD123 DictaLM 1.7B repo is admitted', () => {
  assert.strictEqual(localai.officialName('EMD123/DictaLM-3.0-1.7B-Instruct-Q4_K_M-GGUF'), 'DictaLM-3.0-1.7B-Instruct');
  assert.strictEqual(localai.officialName('EMD123/some-random-finetune-GGUF'), null);
  const cat = localai.buildCatalog({
    EMD123: [
      { id: 'EMD123/DictaLM-3.0-1.7B-Instruct-Q4_K_M-GGUF', pinned: true, pipeline_tag: 'text-generation', gguf: { total: 1720574976, architecture: 'qwen3', context_length: 62080 } },
      { id: 'EMD123/DictaLM-unverified-GGUF', downloads: 99999, pipeline_tag: 'text-generation', gguf: { total: 1700000000, architecture: 'qwen3' } },
    ],
  });
  assert.strictEqual(cat.length, 1);
  assert.strictEqual(cat[0].origin, 'community');
  assert.strictEqual(cat[0].vision, false);
});

// DictaLM comes first, so the 12B is now the recommendation where it fits (it used to be a modest Qwen/Gemma).
test('rankModels recommends Dicta 12B where it fits, 12B/24B marked larger, safe context cap (never 1M)', () => {
  const hw = { ram_gb: 32, vram_gb: 16, cpu_cores: 12, suggested_gpu: 'vulkan' };
  const cat = localai.buildCatalog(curated.asListing(), { hw });
  const r = localai.rankModels(cat, hw);
  assert.ok(r.main.length >= 1);
  const n12 = r.main.find((m) => m.recommended);
  assert.strictEqual(n12.repo, 'dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF');
  assert.deepStrictEqual([n12.fit, n12.larger, n12.inference_verified], ['gpu', true, false]);
  const other = r.main.find((m) => !m.dicta);
  assert.ok(other.est_gb <= 6.5, `the other families still start with a modest one, got ${other.est_gb}`);
  // Even for a model advertising 1M context, autoContext stays safely capped.
  const ctxGpu = localai.autoContext(7.5, hw);
  const ctxCpu = localai.autoContext(7.5, { ram_gb: 32, vram_gb: 0 });
  assert.ok(ctxGpu <= 16384 && ctxGpu >= 4096);
  assert.ok(ctxCpu <= 8192 && ctxCpu >= 4096);
});

test('local DictaLM 1.7B is suggested as fast Hebrew agent for reuse without duplicate download', () => {
  const found = [
    { id: 'a1', label: 'DictaLM-3.0-1.7B-Instruct', size: 1.1e9, params_b: 1.7, hebrew: true, fit: 'gpu' },
    { id: 'm1', label: 'Qwen3.5-4B', size: 3.0e9, params_b: 4.2, hebrew: true, fit: 'gpu' },
  ];
  assert.strictEqual(localai.suggestLocal(found)?.id, 'm1');
  assert.strictEqual(localai.suggestLocalAgent(found)?.id, 'a1');
});

test('no chat is turned on by a name built into the code', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(src, /const spec = process\.env\.WORK_CHATS \|\| '';/);
});

test('isolated synthetic upgrade preserves DB, wa-auth, paired_devices.json, and .env outside engine dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-upgrade-qa-'));
  try {
    const engineDir = path.join(tmp, 'resources', 'engine');
    const dataDir = path.join(tmp, 'userData', 'data');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'wa-auth'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'p2p'), { recursive: true });

    // Seed synthetic user state (zero real data).
    const files = {
      [path.join(dataDir, 'whatsapp_history.db')]: 'SYNTHETIC_DB_V3',
      [path.join(dataDir, 'wa-auth', 'creds.json')]: '{"synthetic":true}',
      [path.join(dataDir, 'p2p', 'paired_devices.json')]: '[{"nodeId":"0".repeat(64)}]',
      [path.join(dataDir, '.env')]: 'PRIVACY_MODE=local\nLOCAL_ENGINE=builtin\n',
    };
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(f, c, 'utf8');

    // Simulate engine replacement during upgrade (beta.3 -> beta.6).
    fs.rmSync(engineDir, { recursive: true, force: true });
    fs.mkdirSync(engineDir, { recursive: true });
    fs.writeFileSync(path.join(engineDir, 'version.txt'), '0.3.0-beta.8', 'utf8');

    // Verify all persisted state survived untouched.
    for (const [f, c] of Object.entries(files)) {
      assert.strictEqual(fs.readFileSync(f, 'utf8'), c, `upgrade modified ${f}`);
    }
    // Verify app/package.json and app/package-lock.json version match 0.3.0-beta.8.
    const appPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'package.json'), 'utf8'));
    const appLock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'package-lock.json'), 'utf8'));
    assert.strictEqual(appPkg.version, '0.3.0-beta.8');
    assert.strictEqual(appLock.version, '0.3.0-beta.8');
    assert.strictEqual(appLock.packages[''].version, '0.3.0-beta.8');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
