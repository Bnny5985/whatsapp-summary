// Cloudflare Worker + Durable Object relay: one Durable Object per PC room, WebSocket hibernation,
// the same room logic as the Node test relay (room.js). The relay never sees keys or plaintext.
import roomLib from './room.js';

const { createRoom, ROOM_ID_RE } = roomLib;
const IDLE_MS = 90 * 24 * 60 * 60 * 1000; // rooms idle 90 days are dropped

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

export class Room {
  constructor(ctx) {
    this.ctx = ctx;
    this.room = createRoom();
    this.handles = new Map(); // WebSocket -> handle
    // After hibernation the sockets are still open but memory is gone: rebuild without announcing again.
    for (const ws of ctx.getWebSockets()) this.attach(ws, true);
  }

  attach(ws, restore) {
    const [role, connHex] = this.ctx.getTags(ws);
    const peer = { send: (buf) => { try { ws.send(buf); } catch { /* closed */ } }, close: () => { try { ws.close(1000); } catch { /* closed */ } } };
    const h = role === 'pc'
      ? this.room.attachPc(peer, { restore })
      : this.room.attachPhone(peer, { restore, connId: connHex ? Buffer.from(connHex, 'hex') : null });
    if (h) this.handles.set(ws, h);
    return h;
  }

  async fetch(request) {
    const role = new URL(request.url).searchParams.get('role');
    const [client, server] = Object.values(new WebSocketPair());
    // A phone's connId must survive hibernation, so it is made here and kept in the socket's tags.
    const connHex = role === 'phone' ? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('') : '';
    this.ctx.acceptWebSocket(server, [role, connHex]);
    if (!this.attach(server, false)) server.close(1013, 'room full');
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const h = this.handles.get(ws);
    if (!h) return;
    if (typeof message === 'string') return ws.close(1003, 'binary only');
    h.onFrame(Buffer.from(message));
  }

  webSocketClose(ws) {
    const h = this.handles.get(ws);
    this.handles.delete(ws);
    if (h) h.onClose();
  }

  webSocketError(ws) { this.webSocketClose(ws); }

  async alarm() {
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    await this.ctx.storage.deleteAll();
  }
}
