// DictaLM comes before every other family, all three pinned models are always shown, and nothing that does not fit can be chosen.
const test = require('node:test');
const assert = require('node:assert');
const ai = require('../localai');
const curated = require('../models-curated');

const D17 = 'EMD123/DictaLM-3.0-1.7B-Instruct-Q4_K_M-GGUF';
const D12 = 'dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF';
const D24 = 'dicta-il/DictaLM-3.0-24B-Thinking-GGUF';
const rank = (hw, lists = curated.asListing()) => ai.rankModels(ai.buildCatalog(lists, { hw }), hw);

test('the three pinned Dicta models lead the list on every computer, in the same order, before Qwen and Gemma', () => {
  for (const hw of [{ ram_gb: 64, vram_gb: 24 }, { ram_gb: 32, vram_gb: 12 }, { ram_gb: 16, vram_gb: 8 }, { ram_gb: 8, vram_gb: 0 }]) {
    const r = rank(hw);
    assert.deepStrictEqual(r.main.slice(0, 3).map((m) => m.repo), [D12, D24, D17], JSON.stringify(hw));
    assert.ok(r.main.length > 3 && r.main.slice(3).every((m) => /^(qwen|gemma)/i.test(m.name)));
    assert.strictEqual(r.agent[0].repo, D17);
    assert.strictEqual(r.main.filter((m) => m.recommended).length, 1);
    assert.ok(r.main.find((m) => m.recommended).selectable);
  }
});

test('what is recommended: the 12B where it fits; too large ones stay visible, say so, and are not selectable', () => {
  const pick = (hw) => rank(hw).main.find((m) => m.recommended);
  assert.strictEqual(pick({ ram_gb: 32, vram_gb: 12 }).repo, D12);
  const small = rank({ ram_gb: 8, vram_gb: 0 });
  assert.deepStrictEqual(small.main.slice(0, 3).map((m) => [m.fit, m.selectable]), [['no', false], ['no', false], ['ram', true]]);
  assert.match(small.main[0].why.join(' '), /גדול מדי/);
  assert.strictEqual(pick({ ram_gb: 8, vram_gb: 0 }).repo, D17, 'only tiny models are practical here: the Dicta one');
  const mid = pick({ ram_gb: 12, vram_gb: 6 });
  assert.strictEqual(mid.repo, D17, 'Dicta stays the default even when only the small Hebrew model fits');
  assert.strictEqual(pick({ ram_gb: 32, vram_gb: 0 }).repo, D17, 'CPU-only starts small; 12B remains available as a deliberate larger choice');
});

test('labels stay truthful: 1.7B checked on synthetic text only, 12B and 24B not run yet', () => {
  const r = rank({ ram_gb: 64, vram_gb: 24 });
  assert.deepStrictEqual(r.main.slice(0, 3).map((m) => [m.inference_verified, m.tested]), [[false, null], [false, null], [false, 'synthetic']]);
});

test('another publisher\'s upload of the same model never hides the pinned one', () => {
  const row = { id: 'bartowski/dicta-il_DictaLM-3.0-24B-Thinking-GGUF', createdAt: '2026-12-01', downloads: 9e5, pipeline_tag: 'text-generation', gguf: { total: 23.6e9 } };
  const c = ai.buildCatalog({ ...curated.asListing(), bartowski: [row] });
  assert.ok(c.some((m) => m.repo === D24) && !c.some((m) => m.repo === row.id));
});

test('on this computer: a usable Dicta wins over a larger Qwen, a tested one over an untested one, the smallest is for sorting', () => {
  const q = { id: 'q', label: 'Qwen3.6-35B', size: 5e9, params_b: 35, hebrew: true, fit: 'gpu', selectable: true };
  const d12 = { id: 'd12', label: 'x', dicta: true, pin: D12, size: 7.5e9, params_b: 12.3, hebrew: true, fit: 'gpu', selectable: true };
  const d24 = { id: 'd24', label: 'x', dicta: true, pin: D24, size: 14e9, params_b: 23.6, hebrew: true, fit: 'ram', selectable: true };
  const d17 = { id: 'd17', label: 'x', dicta: true, pin: D17, size: 1.1e9, params_b: 1.7, hebrew: true, fit: 'ram', selectable: true };
  assert.strictEqual(ai.suggestLocal([q, d24, d12]).id, 'd12');
  assert.strictEqual(ai.suggestLocal([q, d12, { ...d24, tested: { passed: 5, of: 5, ok: true } }]).id, 'd24');
  assert.strictEqual(ai.suggestLocal([q, { ...d12, selectable: false }]).id, 'q');
  assert.strictEqual(ai.suggestLocalAgent([{ ...q, id: 'q4', params_b: 4 }, d17]).id, 'd17');
});
