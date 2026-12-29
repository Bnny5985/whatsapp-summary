// Tiny made-up GGUF files for the tests: a valid header, no real weights.
const fs = require('fs');
const os = require('os');
const path = require('path');

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const kvStr = (k, v) => Buffer.concat([str(k), u32(8), str(v)]);
const kvNum = (k, v) => Buffer.concat([str(k), u32(4), u32(v)]);

/** `params` is what the header claims (a tensor type the reader does not know takes no bytes); `fill` changes the file size. */
function gguf({ arch = 'qwen3', name = 'Fiction', params = 4e9, chat = true, whole = true, split = 0, fill = 64, vision = false } = {}) {
  const kv = [kvStr('general.architecture', arch), kvStr('general.name', name), kvNum('general.file_type', 15), kvNum(`${arch}.context_length`, 32768),
    ...(chat ? [kvStr('tokenizer.chat_template', '{{x}}')] : []), ...(split ? [kvNum('split.count', split)] : []), ...(vision ? [Buffer.concat([str('clip.has_vision_encoder'), u32(7), Buffer.from([1])])] : [])];
  // A file that is cut off claims an F32 tensor that is not there.
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(1), u64(kv.length), ...kv, str('w'), u32(1), u64(params), u32(whole ? 99 : 0), u64(0)]);
  return Buffer.concat([head, Buffer.alloc((32 - (head.length % 32)) % 32), Buffer.alloc(fill)]);
}
const put = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file; };
const tmp = (prefix = 'wb-models-') => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

module.exports = { gguf, put, tmp };
