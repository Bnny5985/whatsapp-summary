// A short list of models that is always available, for when the live catalog (Hugging Face) or the list of llama.cpp releases
// (GitHub) cannot be reached. Every size, checksum and revision was copied from the publishers' own API on `verified_at`;
// nothing here is estimated. A download is still checked against the SHA-256 below, so an outdated entry can only fail loudly.
const VERIFIED_AT = '2026-12-28T00:00:00.000Z';

const APPROVED_COMMUNITY = new Set(['EMD123/DictaLM-3.0-1.7B-Instruct-Q4_K_M-GGUF']);
const isApprovedCommunity = (repo) => APPROVED_COMMUNITY.has(String(repo || ''));

const file = (path, size, sha256) => ({ path, size, sha256 });
const MODELS = [
  { repo: 'ggml-org/Qwen3.5-4B-GGUF', rev: '8d43d974efc48399cb58957ad49c8b26bf5a109c', created: '2026-11-12T09:06:12.000Z', params: 4205751296, arch: 'qwen35', context: 262144, pipeline_tag: 'image-text-to-text', origin: 'official',
    file: file('Qwen3.5-4B-Q4_K_M.gguf', 3032091584, '217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14'),
    mmproj: file('mmproj-Qwen3.5-4B-BF16.gguf', 675569120, 'aebc8a348f0be53d0eb7efc28fd2a42aa224c800a6c83fc9d42d5b96c7fa47c0') },
  { repo: 'lmstudio-community/gemma-4-E4B-it-GGUF', rev: '99210a71094c6aa8559f764e0cadedd7d89de94d', created: '2026-04-01T19:30:26.000Z', params: 7518069290, arch: 'gemma4', context: 131072, pipeline_tag: 'image-text-to-text', origin: 'official',
    file: file('gemma-4-E4B-it-Q4_K_M.gguf', 5335291936, '0ffb122c8b6921f13cbc34186e052524d0b5803b17f4867b7197a561400b3770'),
    mmproj: file('mmproj-gemma-4-E4B-it-BF16.gguf', 991551840, 'bdfc4935857658dfdc8d1adebfa3897c2fec8b3323410f4f73ade36d6efa02be') },
  { repo: 'lmstudio-community/gemma-4-E2B-it-GGUF', rev: 'eed445ccfb8aef2e279df1a97e133baf06e443b4', created: '2026-04-01T19:28:53.000Z', params: 4647450147, arch: 'gemma4', context: 131072, pipeline_tag: 'image-text-to-text', origin: 'official',
    file: file('gemma-4-E2B-it-Q4_K_M.gguf', 3427880384, '71e6e8cb64a76da1a734fb8f6ba389d2784950d9902f5e87244fca0a15190c94'),
    mmproj: file('mmproj-gemma-4-E2B-it-BF16.gguf', 986833248, '04125f8e2a1135824e48064c32157356704e6681a9f3af669af321a3c70c39d7') },
  { repo: 'lmstudio-community/Qwen3.5-9B-GGUF', rev: '1379f25c6b505a3fc737bd7818cb09389cf807c1', created: '2026-03-02T13:34:46.000Z', params: 8953803264, arch: 'qwen35', context: 262144, pipeline_tag: 'image-text-to-text', origin: 'official',
    file: file('Qwen3.5-9B-Q4_K_M.gguf', 5627044256, 'cd76ec205963b3b33350093e6904d9de16c4e666fd104e1f632d25c7f15f2a13'),
    mmproj: file('mmproj-Qwen3.5-9B-BF16.gguf', 921704480, '330d17547bfdbcd0e7a0cb3f4b06b4ceeac0aaa1e449122d9d66ef957aeb74b3') },
  { repo: 'unsloth/gemma-4-12b-it-GGUF', rev: 'fc034cfff751157913579611efad8462ac1be606', created: '2026-05-29T11:25:59.000Z', params: 11907350576, arch: 'gemma4', context: 262144, pipeline_tag: 'image-text-to-text', origin: 'official',
    file: file('gemma-4-12b-it-Q4_K_M.gguf', 7121861440, '0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42'),
    mmproj: file('mmproj-BF16.gguf', 175115840, '2e269f906eb15169ee9ce880ea649bd6d42d4964c21f8ede10d0d0efc738bcbb') },
  { repo: 'lmstudio-community/Qwen3.5-2B-GGUF', rev: 'bb84e11355a036e28f080c7793fa6d22b7c4e344', created: '2026-03-02T13:34:40.000Z', params: 1881825088, arch: 'qwen35', context: 262144, pipeline_tag: 'image-text-to-text', origin: 'official',
    file: file('Qwen3.5-2B-Q4_K_M.gguf', 1270808032, '0bfe35afc9f05b7fac3fa04925e051ac7939a42a8a17ea11afc99701bea826cc'),
    mmproj: file('mmproj-Qwen3.5-2B-BF16.gguf', 671372416, '31a8b681d34e70eaef158f7bacf1bc726a7a29babd185119ab3ebf402890dfbc') },
  // Verified Hebrew text-only candidates (metadata & b13747 arch identifier verified 2026-12-28; real inference not yet run).
  { repo: 'EMD123/DictaLM-3.0-1.7B-Instruct-Q4_K_M-GGUF', rev: '2f41ecf9bdeb2d75ff4dd85266970402c59c14d8', created: '2026-02-03T03:02:32.000Z', params: 1720574976, arch: 'qwen3', context: 62080,
    pipeline_tag: 'text-generation', origin: 'community', license: 'Apache-2.0', inference_verified: false, tested: 'synthetic', // run on synthetic text only
    file: file('dictalm-3.0-1.7b-instruct-q4_k_m.gguf', 1107404704, '68998faec0aee53a93ba116dd0a89e9857092a3e693578aff52502148a3d6707'),
    mmproj: null },
  { repo: 'dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF', rev: 'aa611a04a6eecb3dcd2653e63ebe58d3050f5b03', created: '2025-12-10T16:20:10.000Z', params: 12310001152, arch: 'nemotron_h', context: 1048576,
    pipeline_tag: 'text-generation', origin: 'official', license: 'NVIDIA Open Model', opt_in_large: true, inference_verified: false,
    file: file('DictaLM-3.0-Nemotron-12B-Instruct-Q4_K_M.gguf', 7494495200, 'ca0af13ef66768ca835fbbdb122959a06fc9d42b23a7b2b2bc38bf75b09ab0e6'),
    mmproj: null },
  { repo: 'dicta-il/DictaLM-3.0-24B-Thinking-GGUF', rev: 'b8eaaa52b4b2e40a29bb8a6443236ee84e083cc9', created: '2025-12-04T22:22:22.000Z', params: 23572403200, arch: 'llama', context: 65280,
    pipeline_tag: 'text-generation', origin: 'official', license: 'Apache-2.0', opt_in_large: true, inference_verified: false,
    file: file('DictaLM-3.0-24B-Thinking-Q4_K_M.gguf', 14333912160, '666b7ae0e44e550c4e9b1d19235e444c1d46b2043daf3e209dc4c432f47409b6'),
    mmproj: null },
];

const RUNTIME_TAG = 'b13747';
const asset = (name, size, sha) => ({ name, size, digest: `sha256:${sha}`, browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${RUNTIME_TAG}/${name}` });
/** Same shape as GitHub's list of releases, so localai.pickRuntime() reads it. */
const RELEASES = [{ tag_name: RUNTIME_TAG, assets: [
  asset('llama-b13747-bin-win-vulkan-x64.zip', 31199959, 'd59fc922d5e0a133ea489d1167b1887c5b1e890160aa5a9b499b4d7e013b6b62'),
  asset('llama-b13747-bin-win-cpu-x64.zip', 27795074, '35421f4353be56745c2e6465d765b7551fcab62389ef39ce38bd83eceea3e19c'),
  asset('llama-b13747-bin-macos-arm64.tar.gz', 17927314, '87464f483e936986ea70a4b7c195ee1ef73f6a9afefcd998168e7682752dadd9'),
] }];

/** The list in the shape of the Hugging Face listing, by publisher, so it goes through the same filters as the live one. */
function asListing() {
  const out = {};
  for (const m of MODELS) (out[m.repo.split('/')[0]] ||= []).push({
    id: m.repo, createdAt: m.created, downloads: null, pinned: true,
    pipeline_tag: m.pipeline_tag || (m.mmproj ? 'image-text-to-text' : 'text-generation'),
    origin: m.origin || 'official', license: m.license || null, opt_in_large: Boolean(m.opt_in_large),
    inference_verified: m.inference_verified !== false, tested: m.tested || null,
    gguf: { total: m.params, architecture: m.arch, context_length: m.context },
  });
  return out;
}
/** The pinned files of a listed model, in the shape of localai.pickFiles(), or null. */
function filesOf(repo) {
  const m = MODELS.find((x) => x.repo === repo);
  return m ? {
    options: [{ ...m.file, quant: 'Q4_K_M' }], recommended: m.file.path, mmproj: m.mmproj || null, rev: m.rev, pinned: true,
    origin: m.origin || 'official', license: m.license || null, inference_verified: m.inference_verified !== false,
  } : null;
}

// ---------- DictaLM comes first ----------
// The pinned models in the order they are offered for summaries: the 12B, the larger 24B, and the 1.7B (meant for sorting).
const DICTA_PINS = ['dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF', 'dicta-il/DictaLM-3.0-24B-Thinking-GGUF', 'EMD123/DictaLM-3.0-1.7B-Instruct-Q4_K_M-GGUF'];
const DICTA_NAMES = [/dictalm-3-0-nemotron-12b-instruct/, /dictalm-3-0-24b-thinking/, /dictalm-3-0-1-7b-instruct/];
/** "DictaLM-3.0...", "my-dicta-q4" - but not "dictation". */
const isDicta = (text) => /dicta(?!t)/i.test(String(text || ''));
/** Which pinned model a file on the disk is: by its exact size, else by its name. Another quantisation of it counts too. */
function dictaPin({ size, names = [] }) {
  const exact = MODELS.find((m) => DICTA_PINS.includes(m.repo) && m.file.size === size);
  if (exact) return exact.repo;
  const plain = names.map((n) => String(n || '').toLowerCase().replace(/[\s_.-]+/g, '-'));
  const i = DICTA_NAMES.findIndex((re) => plain.some((n) => re.test(n)));
  return i < 0 ? null : DICTA_PINS[i];
}

module.exports = { VERIFIED_AT, DICTA_PINS, isDicta, dictaPin, MODELS, RELEASES, APPROVED_COMMUNITY, isApprovedCommunity, asListing, filesOf };
