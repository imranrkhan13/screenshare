const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ─── ICE SERVERS ─────────────────────────────────────────────────────────────
const DEFAULT_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'turn:a.relay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:a.relay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
];

app.get('/ice', (req, res) => res.json(DEFAULT_ICE));

// ─── SESSION STORE ────────────────────────────────────────────────────────────
// sessions: { [token]: { host: ws|null, viewers: Set<ws>, createdAt, chatLog: [] } }
const sessions = {};

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randToken(len = 6) {
  let t = '';
  for (let i = 0; i < len; i++) t += CHARS[Math.floor(Math.random() * CHARS.length)];
  return t;
}

// Clean up expired sessions (older than 8 hours)
setInterval(() => {
  const cutoff = Date.now() - 8 * 60 * 60 * 1000;
  for (const token in sessions) {
    if (sessions[token].createdAt < cutoff) {
      console.log('[SESSION] Expired:', token);
      delete sessions[token];
    }
  }
}, 10 * 60 * 1000);

// ─── WEBSOCKET SIGNALING ──────────────────────────────────────────────────────
wss.on('connection', (ws) => {
  let currentToken = null;
  let currentRole = null; // 'host' | 'viewer'
  let viewerId = null;

  const ping = setInterval(() => {
    if (ws.readyState === ws.OPEN) ws.ping();
  }, 20000);

  function send(obj) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  }

  function broadcast(token, obj, excludeWs = null) {
    const s = sessions[token];
    if (!s) return;
    if (s.host && s.host !== excludeWs && s.host.readyState === 1) {
      s.host.send(JSON.stringify(obj));
    }
    for (const v of s.viewers) {
      if (v !== excludeWs && v.readyState === 1) v.send(JSON.stringify(obj));
    }
  }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const { type, token, ...rest } = msg;

    // ── HOST: create a new session ──
    if (type === 'host') {
      let t = token || randToken();
      if (sessions[t]?.host?.readyState === 1) t = randToken();
      sessions[t] = sessions[t] || { createdAt: Date.now(), viewers: new Set(), chatLog: [] };
      sessions[t].host = ws;
      sessions[t].createdAt = Date.now();
      currentToken = t;
      currentRole = 'host';
      const viewerCount = sessions[t].viewers.size;
      send({ type: 'hosted', token: t, viewerCount });
      console.log(`[WS] Host registered: ${t}`);
    }

    // ── VIEWER: join an existing session ──
    if (type === 'view') {
      if (!token) return send({ type: 'error', message: 'no-token' });
      const t = token.toUpperCase().trim();
      const s = sessions[t];
      if (!s || !s.host || s.host.readyState !== 1) {
        return send({ type: 'error', message: 'session-not-found' });
      }
      viewerId = crypto.randomBytes(6).toString('hex');
      s.viewers.add(ws);
      currentToken = t;
      currentRole = 'viewer';
      send({ type: 'joined', token: t, viewerId });
      // Send chat history to joining viewer
      if (s.chatLog && s.chatLog.length > 0) {
        send({ type: 'chat-history', messages: s.chatLog });
      }
      s.host.send(JSON.stringify({ type: 'viewer-joined', viewerId, viewerCount: s.viewers.size }));
      console.log(`[WS] Viewer ${viewerId} joined: ${t}`);
    }

    // ── VIEWER: request host to create an offer ──
    if (type === 'request-offer') {
      const s = sessions[currentToken];
      if (!s?.host || s.host.readyState !== 1) return;
      s.host.send(JSON.stringify({ type: 'request-offer', viewerId: viewerId || rest.viewerId }));
    }

    // ── HOST → VIEWER: WebRTC offer ──
    if (type === 'offer') {
      const s = sessions[currentToken];
      if (!s) return;
      const target = rest.viewerId;
      for (const v of s.viewers) {
        if (v._viewerId === target && v.readyState === 1) {
          v.send(JSON.stringify({ type: 'offer', sdp: rest.sdp }));
          break;
        }
      }
    }

    // ── Attach viewerId to ws ──
    if (type === 'identify') {
      ws._viewerId = rest.viewerId;
    }

    // ── VIEWER → HOST: WebRTC answer ──
    if (type === 'answer') {
      const s = sessions[currentToken];
      if (s?.host?.readyState === 1) {
        s.host.send(JSON.stringify({ type: 'answer', sdp: rest.sdp, viewerId: viewerId || rest.viewerId }));
      }
    }

    // ── ICE candidates ──
    if (type === 'ice') {
      const s = sessions[currentToken];
      if (!s) return;
      if (currentRole === 'host') {
        const target = rest.viewerId;
        for (const v of s.viewers) {
          if (v._viewerId === target && v.readyState === 1) {
            v.send(JSON.stringify({ type: 'ice', candidate: rest.candidate }));
            break;
          }
        }
      } else {
        if (s.host?.readyState === 1) {
          s.host.send(JSON.stringify({ type: 'ice', candidate: rest.candidate, viewerId }));
        }
      }
    }

    // ── CHAT: relay messages to all other participants ──
    if (type === 'chat-msg') {
      const s = sessions[currentToken];
      if (!s) return;
      // Sanitize and store in chat log (keep last 200 messages)
      const chatMsg = { ...msg };
      s.chatLog = s.chatLog || [];
      s.chatLog.push(chatMsg.msg);
      if (s.chatLog.length > 200) s.chatLog.shift();
      // Relay to everyone else
      broadcast(currentToken, chatMsg, ws);
      console.log(`[CHAT] ${currentToken}: ${chatMsg.msg?.sender}: ${(chatMsg.msg?.text || '').slice(0, 50)}`);
    }

    // ── CHAT: typing indicator (relay, don't store) ──
    if (type === 'chat-typing') {
      broadcast(currentToken, msg, ws);
    }

    // ── CHAT: reaction (relay, update log) ──
    if (type === 'chat-reaction') {
      const s = sessions[currentToken];
      if (s) {
        // Optionally update stored message reactions here if needed
        broadcast(currentToken, msg, ws);
      }
    }

    // ── HOST: stop sharing ──
    if (type === 'stop-share') {
      const s = sessions[currentToken];
      if (s) {
        for (const v of s.viewers) {
          if (v.readyState === 1) v.send(JSON.stringify({ type: 'host-stopped' }));
        }
        delete sessions[currentToken];
      }
      console.log(`[WS] Host stopped: ${currentToken}`);
    }

    // ── Session info ──
    if (type === 'ping-session') {
      const s = sessions[token?.toUpperCase()];
      const active = !!(s?.host?.readyState === 1);
      send({ type: 'session-info', active, viewerCount: active ? s.viewers.size : 0 });
    }
  });

  ws.on('close', () => {
    clearInterval(ping);
    if (!currentToken || !sessions[currentToken]) return;
    const s = sessions[currentToken];

    if (currentRole === 'host') {
      for (const v of s.viewers) {
        if (v.readyState === 1) v.send(JSON.stringify({ type: 'host-stopped' }));
      }
      delete sessions[currentToken];
      console.log(`[WS] Host disconnected: ${currentToken}`);
    } else if (currentRole === 'viewer') {
      s.viewers.delete(ws);
      if (s.host?.readyState === 1) {
        s.host.send(JSON.stringify({ type: 'viewer-left', viewerId, viewerCount: s.viewers.size }));
      }
      console.log(`[WS] Viewer ${viewerId} left: ${currentToken}`);
    }
  });

  ws.on('error', (e) => console.error('[WS] Error:', e.message));
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`Vault Screen running on http://localhost:${PORT}`));