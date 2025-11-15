// server.js
// Express serves /public and the same HTTP server upgrades to WebSocket for signaling.
// Multi-peer mesh rooms: offer/answer/ICE are forwarded within a room so participants see/hear each other.
// Designed for a single Render Web Service (one port), with long-lived WS support.

import path from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import compression from 'compression';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------- Express: static, headers, and health ----------
const app = express();
app.disable('x-powered-by');

// Keep CSP off for this simple demo since inline styles/scripts may be used; set other basic protections.
app.use(helmet({ contentSecurityPolicy: false })); // avoids blocking inline code in a small demo app [web:93]
app.use(compression());
app.use(morgan('tiny'));

// Helpful cache controls during dev to avoid stale app.js/index
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-store'); // always fetch latest HTML [web:93]
  }
  next();
});

// Serve static assets from /public
const PUBLIC_DIR = path.join(__dirname, 'public');
app.use(express.static(PUBLIC_DIR)); // static serving pattern with Express [web:93][web:95]

// Health check
app.get('/health', (_req, res) => res.json({ ok: true })); // for platform monitoring [web:101]

// Optional: quick endpoint to confirm the server process responds
app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html')); // root SPA entry [web:93]
});

// ---------- HTTP server + WebSocket on same port ----------
const server = http.createServer(app); // one server handles HTTP + WS upgrade [web:94][web:101]
const wss = new WebSocketServer({ server });

// ---------- In-memory room state ----------
const rooms = new Map(); // roomId -> Set<WebSocket> [web:101]
const peers = new Map(); // ws -> { roomId: string, id: string, alive: boolean } [web:101]

// Utilities
function sendSafe(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(obj));
  }
} // defensively send JSON only on OPEN sockets [web:101]

function isNonEmptyStr(x) {
  return typeof x === 'string' && x.trim().length > 0;
} // basic input validation [web:101]

function isSignalType(t) {
  return t === 'offer' || t === 'answer' || t === 'ice';
} // signaling message whitelist [web:101]

// Room helpers
function joinRoom(ws, roomId, id) {
  if (!rooms.has(roomId)) rooms.set(roomId, new Set());
  rooms.get(roomId).add(ws);
  peers.set(ws, { roomId, id, alive: true });
  console.log('[JOIN]', id, '->', roomId, 'peers:', rooms.get(roomId).size);
} // track membership for fan-out [web:101]

function leaveRoom(ws) {
  const info = peers.get(ws);
  if (!info) return;
  const { roomId, id } = info;
  const set = rooms.get(roomId);
  if (set) {
    set.delete(ws);
    if (set.size === 0) rooms.delete(roomId);
  }
  peers.delete(ws);
  console.log('[LEAVE]', id, 'from', roomId);
  broadcast(roomId, ws, { type: 'peer-left', from: id }); // notify others to remove tiles [web:101]
}

function broadcast(roomId, fromWs, payload) {
  const set = rooms.get(roomId);
  if (!set) return;
  for (const client of set) {
    if (client !== fromWs && client.readyState === client.OPEN) {
      client.send(JSON.stringify(payload));
    }
  }
} // room-wide fan-out except sender [web:101]

// ---------- WebSocket handling ----------
wss.on('connection', (ws) => {
  // Initialize presence
  peers.set(ws, { roomId: '', id: '', alive: true });

  ws.on('pong', () => {
    const p = peers.get(ws);
    if (p) p.alive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return; }

    // Expect: { type, roomId, from, to?, data }
    if (msg.type === 'join') {
      if (!isNonEmptyStr(msg.roomId) || !isNonEmptyStr(msg.from)) return;
      joinRoom(ws, String(msg.roomId), String(msg.from));

      // Tell others a peer joined
      broadcast(msg.roomId, ws, { type: 'peer-joined', from: msg.from }); // triggers callers to send offers [web:101]

      // Reply with current peers so joiner calls them
      const set = rooms.get(msg.roomId) || new Set();
      const list = [...set]
        .filter(x => x !== ws)
        .map(x => peers.get(x)?.id)
        .filter(Boolean);
      sendSafe(ws, { type: 'peers', peers: list }); // seeds initial offers [web:101]
      return;
    }

    // Must be in room to forward signals
    const info = peers.get(ws);
    if (!info || !isNonEmptyStr(info.roomId) || !isNonEmptyStr(info.id)) return;

    // Offer/answer/ICE relay
    if (isSignalType(msg.type)) {
      const set = rooms.get(info.roomId);
      if (!set) return;
      for (const other of set) {
        if (other === ws || other.readyState !== other.OPEN) continue;
        const pid = peers.get(other)?.id;
        if (msg.to && pid !== msg.to) continue; // targeted message
        other.send(JSON.stringify({ ...msg, from: info.id }));
      }
      console.log('[SIG]', msg.type, 'from', info.id, msg.to ? 'to ' + msg.to : 'broadcast', 'in', info.roomId);
    }
  });

  ws.on('close', () => {
    leaveRoom(ws);
  });

  ws.on('error', (e) => {
    console.warn('[WS ERROR]', e?.message || e);
  });
});

// ---------- Heartbeat to clear dead sockets ----------
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    const p = peers.get(ws);
    if (!p) return;
    if (p.alive === false) {
      try { ws.terminate(); } catch {}
      leaveRoom(ws);
      return;
    }
    p.alive = false;
    try { ws.ping(); } catch {}
  });
}, 30000); // 30s ping/pong to prune disconnected clients [web:101]

wss.on('close', () => clearInterval(interval));

// ---------- Start server ----------
const PORT = process.env.PORT || 8080;
server.listen(PORT, () => {
  console.log(`HTTP/WebSocket server running on port ${PORT}`);
});
