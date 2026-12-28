// A local relay for tests and development: the same room logic as the Cloudflare Worker, on Node + ws.
//   node relay/dev-server.js [port]
const http = require('http');
const { WebSocketServer } = require('ws');
const { createRoom, checkPcSecret, ROOM_ID_RE, MAX_FRAME, PENDING_MS } = require('./room');

function startDevRelay({ port = 0, host = '127.0.0.1' } = {}) {
  const rooms = new Map();
  const pcHashes = new Map(); // room id -> registered PC secret hash (the Worker keeps it in storage)
  const sweeper = setInterval(() => { for (const r of rooms.values()) r.sweep(); }, PENDING_MS / 2);
  sweeper.unref();
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/' ? 200 : 400, { 'Content-Type': 'text/plain' });
    res.end(req.url === '/' ? 'relay ok' : 'bad request');
  });
  // ws enforces a hard cap above the room's own limit, so the room decides what is too big.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME * 2 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/room\/([^/]+)$/);
    const role = url.searchParams.get('role');
    if (!m || !ROOM_ID_RE.test(m[1]) || !['pc', 'phone'].includes(role)) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const id = m[1];
    if (role === 'pc') {
      const auth = checkPcSecret(pcHashes.get(id) || null, url.searchParams.get('secret'));
      if (!auth.ok) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      if (auth.registered) pcHashes.set(id, auth.hash);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!rooms.has(id)) rooms.set(id, createRoom());
      const room = rooms.get(id);
      const peer = { send: (buf) => { if (ws.readyState === 1) ws.send(buf); }, close: () => ws.close() };
      const h = role === 'pc' ? room.attachPc(peer) : room.attachPhone(peer);
      ws.on('message', (data, isBinary) => (isBinary ? h.onFrame(Buffer.from(data)) : ws.close(1003, 'binary only')));
      ws.on('close', () => { h.onClose(); if (room.empty) rooms.delete(id); });
      ws.on('error', () => ws.close());
    });
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const { port: p } = server.address();
      resolve({
        url: `ws://${host}:${p}`,
        close: () => new Promise((r) => {
          clearInterval(sweeper);
          for (const c of wss.clients) c.terminate();
          wss.close();
          server.close(() => r());
        }),
      });
    });
  });
}

module.exports = { startDevRelay };

if (require.main === module) {
  startDevRelay({ port: Number(process.argv[2] || 8787) }).then((r) => console.log(`dev relay on ${r.url}`));
}
