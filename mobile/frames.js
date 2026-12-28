// Two layers of framing for the phone link.
//
// 1. Relay envelope (outside the encryption, the only thing the relay reads):
//      byte 0      kind: 1 hello, 2 data, 3 bye
//      bytes 1-16  connId: the relay's id of one phone connection (phones send zeros; the relay fills it in)
//      rest        payload (a Noise handshake message or an encrypted transport frame)
// 2. Tunnel message (inside the encryption): 4-byte big-endian JSON length, the JSON, then a binary body.
//      { t: 'req', id, method, path, headers }      + request body
//      { t: 'res', id, status, headers, more }      + first part of the response body
//      { t: 'chunk', id, more }                     + next part
//      { t: 'notice', id, text, at }                  a notification for the phone
//      { t: 'ack', id }                               the phone got notice <id>
// Buffer here also exists in the Cloudflare Worker (nodejs_compat), so the relay shares this file.
const KINDS = { hello: 1, data: 2, bye: 3 };
const KIND_NAMES = { 1: 'hello', 2: 'data', 3: 'bye' };
const CONN_ID_LEN = 16;
const CHUNK_SIZE = 512 * 1024;

function envelope(kind, connId, payload = Buffer.alloc(0)) {
  const k = KINDS[kind];
  if (!k) throw new Error(`envelope: unknown kind ${kind}`);
  if (!connId || connId.length !== CONN_ID_LEN) throw new Error('envelope: connId must be 16 bytes');
  return Buffer.concat([Buffer.from([k]), Buffer.from(connId), Buffer.from(payload)]);
}

function openEnvelope(buf) {
  const b = Buffer.from(buf);
  if (b.length < 1 + CONN_ID_LEN) throw new Error('envelope: frame too short');
  const kind = KIND_NAMES[b[0]];
  if (!kind) throw new Error('envelope: unknown kind');
  return { kind, connId: b.subarray(1, 1 + CONN_ID_LEN), payload: b.subarray(1 + CONN_ID_LEN) };
}

function encodeMessage(obj, body = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(obj));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length);
  return Buffer.concat([len, json, Buffer.from(body)]);
}

function decodeMessage(buf) {
  const b = Buffer.from(buf);
  if (b.length < 4) throw new Error('message: too short');
  const n = b.readUInt32BE(0);
  if (b.length < 4 + n) throw new Error('message: truncated');
  let msg;
  try { msg = JSON.parse(b.subarray(4, 4 + n).toString()); } catch { throw new Error('message: bad JSON'); }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') throw new Error('message: missing type');
  return { msg, body: b.subarray(4 + n) };
}

function splitBody(body) {
  const b = Buffer.from(body || Buffer.alloc(0));
  if (!b.length) return [b];
  const parts = [];
  for (let i = 0; i < b.length; i += CHUNK_SIZE) parts.push(b.subarray(i, i + CHUNK_SIZE));
  return parts;
}

module.exports = { CONN_ID_LEN, CHUNK_SIZE, envelope, openEnvelope, encodeMessage, decodeMessage, splitBody };
