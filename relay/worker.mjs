// Cloudflare Worker + Durable Object relay: one Durable Object per PC room, WebSocket hibernation,
// the same room logic as the Node test relay (room.js). The relay never sees keys or plaintext.
import roomLib from './room.js';

const { createRoom, checkPcSecret, ROOM_ID_RE } = roomLib;
const IDLE_MS = 90 * 24 * 60 * 60 * 1000; // rooms idle 90 days are dropped
const OPEN = 1;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/') return new Response('relay ok');
    const m = url.pathname.match(/^\/room\/([^/]+)$/);
    const role = url.searchParams.get('role');
    if (!m || !ROOM_ID_RE.test(m[1]) || !['pc', 'phone'].includes(role)) return new Response('bad request', { status: 400 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(request);
  },
};

// Each socket's attachment survives hibernation: { role, connId, seq, state: 'waiting'|'confirmed'|'evicted' }.
export class Room {
  constructor(ctx) {
    this.ctx = ctx;
    this.room = createRoom();
    this.handles = new Map(); // WebSocket -> handle
    // After hibernation the sockets are still open but memory is gone: rebuild without announcing anything.
    // Skip closed or evicted sockets, and of several PC sockets keep only the newest.
    const live = ctx.getWebSockets().filter((ws) => ws.readyState === OPEN && ws.deserializeAttachment()?.state !== 'evicted');
    const pcs = live.filter((ws) => ws.deserializeAttachment()?.role === 'pc').sort((a, b) => b.deserializeAttachment().seq - a.deserializeAttachment().seq);
    for (const old of pcs.slice(1)) this.evict(old);
    for (const ws of live) if (ws.deserializeAttachment()?.role === 'phone') this.attach(ws, true);
    if (pcs[0]) this.attach(pcs[0], true);
  }

  evict(ws) {
    try { ws.serializeAttachment({ ...ws.deserializeAttachment(), state: 'evicted' }); } catch { /* closed */ }
    try { ws.close(1000); } catch { /* closed */ }
  }

  attach(ws, restore) {
    const a = ws.deserializeAttachment();
    const peer = {
      send: (buf) => { try { ws.send(buf); } catch { /* closed */ } },
      close: () => this.evict(ws),
      mark: (state) => { try { ws.serializeAttachment({ ...ws.deserializeAttachment(), state }); } catch { /* closed */ } },
    };
    const h = a.role === 'pc'
      ? this.room.attachPc(peer, { restore })
      : this.room.attachPhone(peer, { restore, connId: Buffer.from(a.connId, 'hex'), confirmed: a.state === 'confirmed' });
    this.handles.set(ws, h);
    return h;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get('role');
    if (role === 'pc') {
      // The first PC to use this room registers its secret; later PC connections must present the same one.
      const stored = (await this.ctx.storage.get('pc_hash')) || null;
      const auth = checkPcSecret(stored, url.searchParams.get('secret'));
      if (!auth.ok) return new Response('forbidden', { status: 403 });
      if (auth.registered) await this.ctx.storage.put('pc_hash', auth.hash);
    }
    const [client, server] = Object.values(new WebSocketPair());
    // A phone's connId must survive hibernation, so it is made here and kept in the socket's attachment.
    const connId = role === 'phone' ? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('') : '';
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role, connId, seq: Date.now(), state: 'waiting' });
    this.room.sweep();
    this.attach(server, false);
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const h = this.handles.get(ws);
    if (!h) return;
    if (typeof message === 'string') return this.evict(ws);
    h.onFrame(Buffer.from(message));
  }

  webSocketClose(ws) {
    const h = this.handles.get(ws);
    this.handles.delete(ws);
    if (h) h.onClose();
  }

  webSocketError(ws) { this.webSocketClose(ws); }

  // Unused rooms are dropped (the PC secret too: a PC that comes back after 90+ days registers again).
  async alarm() {
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    await this.ctx.storage.deleteAll();
  }
}
