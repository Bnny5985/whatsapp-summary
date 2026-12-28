// Noise_IK_25519_ChaChaPoly_SHA256 (Noise Protocol Framework, revision 34), built only on node:crypto.
// IK: the phone (initiator) already knows the PC's static key from the pairing QR; the PC (responder)
// learns the phone's static key from message 1 and checks it against its list of paired phones.
//   <- s
//   ...
//   -> e, es, s, ss
//   <- e, ee, se
const crypto = require('crypto');

const PROTOCOL = 'Noise_IK_25519_ChaChaPoly_SHA256';
const HASHLEN = 32;
const DHLEN = 32;
const TAGLEN = 16;
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

const fail = () => new Error('noise: decrypt failed');

// ---------- X25519 with raw 32-byte keys ----------
const privObj = (raw) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
const pubObj = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });

function keyPairFromPrivate(privateKey) {
  if (!Buffer.isBuffer(privateKey) || privateKey.length !== DHLEN) throw new Error('noise: private key must be 32 bytes');
  const publicKey = crypto.createPublicKey(privObj(privateKey)).export({ type: 'spki', format: 'der' }).subarray(-DHLEN);
  return { publicKey: Buffer.from(publicKey), privateKey: Buffer.from(privateKey) };
}

function generateKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync('x25519');
  return keyPairFromPrivate(Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-DHLEN)));
}

function dh(keyPair, publicKey) {
  if (!Buffer.isBuffer(publicKey) || publicKey.length !== DHLEN) throw fail();
  try { return crypto.diffieHellman({ privateKey: privObj(keyPair.privateKey), publicKey: pubObj(publicKey) }); } catch { throw fail(); }
}

// ---------- hash / HKDF ----------
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const hmac = (key, ...parts) => crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest();
function hkdf2(chainingKey, ikm) {
  const temp = hmac(chainingKey, ikm);
  const out1 = hmac(temp, Buffer.from([1]));
  const out2 = hmac(temp, out1, Buffer.from([2]));
  return [out1, out2];
}

// ---------- CipherState ----------
function nonceBytes(n) {
  const b = Buffer.alloc(12);
  b.writeBigUInt64LE(n, 4);
  return b;
}

class CipherState {
  constructor(key = null) { this.k = key; this.n = 0n; }
  hasKey() { return this.k !== null; }
  encryptWithAd(ad, plaintext) {
    if (!this.k) return Buffer.from(plaintext);
    const c = crypto.createCipheriv('chacha20-poly1305', this.k, nonceBytes(this.n), { authTagLength: TAGLEN });
    c.setAAD(ad, { plaintextLength: plaintext.length });
    const out = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
    this.n += 1n;
    return out;
  }
  decryptWithAd(ad, ciphertext) {
    if (!this.k) return Buffer.from(ciphertext);
    if (ciphertext.length < TAGLEN) throw fail();
    const body = ciphertext.subarray(0, ciphertext.length - TAGLEN);
    try {
      const d = crypto.createDecipheriv('chacha20-poly1305', this.k, nonceBytes(this.n), { authTagLength: TAGLEN });
      d.setAAD(ad, { plaintextLength: body.length });
      d.setAuthTag(ciphertext.subarray(ciphertext.length - TAGLEN));
      const out = Buffer.concat([d.update(body), d.final()]);
      this.n += 1n; // only after success: a forged frame does not move the counter
      return out;
    } catch { throw fail(); }
  }
  // Transport messages: no associated data. A replayed or reordered frame fails (the counter moved on).
  encrypt(plaintext) { return this.encryptWithAd(Buffer.alloc(0), plaintext); }
  decrypt(ciphertext) { return this.decryptWithAd(Buffer.alloc(0), ciphertext); }
}

// ---------- SymmetricState ----------
class SymmetricState {
  constructor() {
    const name = Buffer.from(PROTOCOL);
    this.h = name.length <= HASHLEN ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)]) : sha256(name);
    this.ck = Buffer.from(this.h);
    this.cs = new CipherState();
  }
  mixKey(ikm) { const [ck, k] = hkdf2(this.ck, ikm); this.ck = ck; this.cs = new CipherState(k); }
  mixHash(data) { this.h = sha256(this.h, data); }
  encryptAndHash(pt) { const ct = this.cs.encryptWithAd(this.h, pt); this.mixHash(ct); return ct; }
  decryptAndHash(ct) { const pt = this.cs.decryptWithAd(this.h, ct); this.mixHash(ct); return pt; }
  split() { const [k1, k2] = hkdf2(this.ck, Buffer.alloc(0)); return [new CipherState(k1), new CipherState(k2)]; }
}

// ---------- HandshakeState for IK ----------
class Handshake {
  constructor({ initiator, s, rs = null, prologue = Buffer.alloc(0), e = null }) {
    if (!s || !Buffer.isBuffer(s.privateKey)) throw new Error('noise: static key pair required');
    if (initiator && (!Buffer.isBuffer(rs) || rs.length !== DHLEN)) throw new Error('noise: initiator needs the responder key');
    this.initiator = initiator;
    this.s = s;
    this.e = e;
    this.rs = rs;
    this.re = null;
    this.step = 0; // 0: message 1 next, 1: message 2 next, 2: done
    this.ss = new SymmetricState();
    this.ss.mixHash(prologue);
    this.ss.mixHash(initiator ? rs : s.publicKey); // pre-message "<- s"
  }
  get remoteStatic() { return this.rs; }
  get complete() { return this.step === 2; }
  get handshakeHash() { return this.ss.h; }

  writeMessage(payload = Buffer.alloc(0)) {
    const mine = (this.initiator && this.step === 0) || (!this.initiator && this.step === 1);
    if (!mine) throw new Error('noise: not our turn to write');
    const st = this.ss;
    if (!this.e) this.e = generateKeyPair();
    const parts = [this.e.publicKey];
    st.mixHash(this.e.publicKey);
    if (this.step === 0) {
      st.mixKey(dh(this.e, this.rs)); // es
      parts.push(st.encryptAndHash(this.s.publicKey)); // s
      st.mixKey(dh(this.s, this.rs)); // ss
    } else {
      st.mixKey(dh(this.e, this.re)); // ee
      st.mixKey(dh(this.e, this.rs)); // se
    }
    parts.push(st.encryptAndHash(payload));
    this.step += 1;
    return Buffer.concat(parts);
  }

  readMessage(message) {
    const mine = (!this.initiator && this.step === 0) || (this.initiator && this.step === 1);
    if (!mine) throw new Error('noise: not our turn to read');
    const st = this.ss;
    if (!Buffer.isBuffer(message) || message.length < DHLEN + TAGLEN) throw fail();
    let off = 0;
    this.re = Buffer.from(message.subarray(0, DHLEN)); off += DHLEN;
    st.mixHash(this.re);
    if (this.step === 0) {
      st.mixKey(dh(this.s, this.re)); // es
      const encS = message.subarray(off, off + DHLEN + TAGLEN); off += DHLEN + TAGLEN;
      if (encS.length !== DHLEN + TAGLEN) throw fail();
      this.rs = st.decryptAndHash(encS); // s
      st.mixKey(dh(this.s, this.rs)); // ss
    } else {
      st.mixKey(dh(this.e, this.re)); // ee
      st.mixKey(dh(this.s, this.re)); // se
    }
    const payload = st.decryptAndHash(message.subarray(off));
    this.step += 1;
    return payload;
  }

  // { send, recv } for this side. Only after both handshake messages.
  split() {
    if (!this.complete) throw new Error('noise: handshake not complete');
    const [c1, c2] = this.ss.split();
    return this.initiator ? { send: c1, recv: c2 } : { send: c2, recv: c1 };
  }
}

const createInitiator = ({ s, rs, prologue, e = null }) => new Handshake({ initiator: true, s, rs, prologue, e });
const createResponder = ({ s, prologue, e = null }) => new Handshake({ initiator: false, s, prologue, e });

module.exports = { PROTOCOL, generateKeyPair, keyPairFromPrivate, createInitiator, createResponder, CipherState };
