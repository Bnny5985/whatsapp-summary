// p2p.js against a stand-in bridge program: what the settings screen is told about the internet connection.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('a relay that connects late (or drops later) shows up in the status', { skip: process.platform === 'win32' && 'the stand-in is a #! script' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p2p-'));
  const bin = path.join(dir, 'fake-bridge');
  // Gives up waiting for a relay at startup, like the real bridge after 30s; then: connected, and later dropped.
  fs.writeFileSync(bin, `#!${process.execPath}
const out = (o) => console.log(JSON.stringify(o));
out({ event: 'ready', nodeId: 'ab'.repeat(32), ports: [1] });
out({ event: 'offline' });
let n = 0;
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.cmd === 'shutdown') process.exit(0);
  out({ id: m.id, ok: true, online: ++n === 1, relayUrl: 'https://relay.example./', devices: [], pairing: null });
}).on('close', () => process.exit(0));
`, { mode: 0o755 });
  process.env.P2P_BRIDGE_PATH = bin;
  process.env.P2P_ENABLED = '1';
  const p2p = require('../p2p').createP2P({ port: 1, dataDir: dir });
  try {
    p2p.start();
    assert.strictEqual((await p2p.status()).online, true);
    assert.strictEqual((await p2p.status()).online, false);
  } finally {
    await p2p.stop();
    delete process.env.P2P_BRIDGE_PATH;
    delete process.env.P2P_ENABLED;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
