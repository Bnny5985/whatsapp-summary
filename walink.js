// Linking this computer to a WhatsApp account: the QR code (first choice) and the 8-character code (fallback).
// Not to be confused with p2p.js, whose QR code pairs OUR phone app with this computer.
//
// Whoever scans the QR code gets this computer linked to their account, so it is handled like a password:
//  - it lives in memory only, never on disk and never in the log;
//  - the raw text is turned into an SVG here (no online QR service) and is not kept;
//  - it is dropped when WhatsApp replaces it, after a short time, on any change of the connection (linked, closed...)
//    and when the user moves to the 8-character code.
// web.js hands it out to this computer only (GET /api/wa/qr).
const { qrSvg } = require('./p2p');

const QR_TTL_MS = 60 * 1000; // WhatsApp shows the first code for 60 seconds and the next ones for 20

/**
 * @param {object}   o
 * @param {function} o.link    () => compat.link (wa/compat.js): { needed, needsRestart, problem, pair(phone), restart() }
 * @param {number}   [o.ttlMs]
 * @param {function} [o.now]   clock (tests)
 */
function createWaLink({ link, ttlMs = QR_TTL_MS, now = Date.now }) {
  let mode = 'qr'; // 'qr' | 'code': after asking for an 8-character code, new QR codes are ignored until the user goes back
  let current = null; // { svg, until }
  let timer = null;

  function clear() {
    clearTimeout(timer);
    timer = null;
    current = null;
  }

  return {
    onQr(raw) {
      if (mode !== 'qr' || !raw) return;
      clear();
      current = { svg: qrSvg(raw), until: now() + ttlMs };
      timer = setTimeout(clear, ttlMs);
      timer.unref?.();
    },
    /** Every connection change ends the life of the code on the screen. */
    onState(state) {
      clear();
      if (state === 'linked' || state === 'open') mode = 'qr'; // for the next time this computer has to be linked
    },
    /** What the linking screen shows. needsStart: no code will come by itself, the user has to ask for one.
     *  problem: { code, attempts, retryInSec }, only while WhatsApp keeps closing the connection before a code arrives. */
    qr() {
      if (current && (now() >= current.until || !link().needed)) clear();
      const problem = current ? null : link().problem;
      return {
        svg: current ? current.svg : null,
        expiresIn: current ? Math.ceil((current.until - now()) / 1000) : 0,
        needsStart: link().needed && (mode === 'code' || link().needsRestart),
        ...(problem ? { problem } : {}),
      };
    },
    /** Back to (or restart of) the QR code. An 8-character code that was not used yet stops working. */
    async showQr() {
      if (mode === 'qr' && !link().needsRestart) {
        if (link().problem) await link().restart(); // "try again now"
        return;
      }
      const before = mode;
      clear();
      mode = 'qr'; // before the restart: the new code may arrive while we wait
      try { await link().restart(); } catch (err) { mode = before; throw err; }
    },
    async pair(phone) {
      clear();
      mode = 'code';
      return link().pair(phone);
    },
  };
}

module.exports = { createWaLink, QR_TTL_MS };
