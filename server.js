const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true }
});

// code -> { userId, x, y, z, muted, socketId, inCallWith, radioChannel }
const sessions = new Map();

app.use(cors());
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function validCode(value) {
  return typeof value === 'string' && /^\d{6}$/.test(value);
}

function validUserId(value) {
  return (typeof value === 'string' && /^-?\d+$/.test(value)) ||
    (Number.isSafeInteger(value) && value !== 0);
}

// 1. ROBLOX: Registrace 6místného kódu
app.post('/register-code', (req, res) => {
  const { code, userId } = req.body || {};
  if (!validCode(code) || !validUserId(userId)) {
    return res.status(400).json({ error: 'Invalid code or userId' });
  }

  const id = String(userId);
  for (const [oldCode, s] of sessions.entries()) {
    if (s.userId === id) sessions.delete(oldCode);
  }

  sessions.set(code, {
    userId: id,
    x: 0,
    y: 0,
    z: 0,
    muted: false,
    socketId: null,
    inCallWith: null,
    radioChannel: 'none'
  });

  return res.json({ ok: true });
});

// 2. ROBLOX: Synchronizace pozic, hovorů a stavu mikrofonů
app.post('/roblox-sync', (req, res) => {
  const players = req.body && req.body.players;
  const activeCalls = (req.body && req.body.activeCalls) || {};

  if (!Array.isArray(players)) {
    return res.status(400).json({ error: 'players must be an array' });
  }

  const muteStatuses = {};
  const allPositions = [];

  for (const input of players) {
    if (!input || !validUserId(input.userId)) continue;
    const uid = String(input.userId);

    for (const session of sessions.values()) {
      if (session.userId === uid) {
        session.x = Number(input.x) || 0;
        session.y = Number(input.y) || 0;
        session.z = Number(input.z) || 0;
        session.inCallWith = activeCalls[uid] ? String(activeCalls[uid]) : null;

        if (session.socketId) {
          muteStatuses[uid] = session.muted;
        }

        allPositions.push({
          userId: uid,
          x: session.x,
          y: session.y,
          z: session.z,
          inCallWith: session.inCallWith,
          radioChannel: session.radioChannel
        });
      }
    }
  }

  io.to('voice-world').emit('positions-update', allPositions);
  return res.json({ muteStatuses });
});

function leaveVoiceWorld(socket) {
  const code = socket.data.code;
  if (!code) return;

  const session = sessions.get(code);
  if (session && session.socketId === socket.id) {
    session.socketId = null;
    session.radioChannel = 'none';
  }

  socket.to('voice-world').emit('peer-left', { id: socket.id });
  socket.leave('voice-world');
  socket.data.code = null;
  socket.data.userId = null;
}

// 3. WEB: Připojení, změna vysílačky a přenos hlasu
io.on('connection', (socket) => {
  socket.on('join-with-code', (payload) => {
    const code = typeof payload === 'string' ? payload.trim() : (payload && String(payload.code).trim());
    const session = sessions.get(code);

    if (!session) {
      socket.emit('voice-error', { message: 'Neplatný kód! Zkontroluj číslo v Robloxu.' });
      return;
    }

    leaveVoiceWorld(socket);

    const existingPeers = [];
    for (const otherSession of sessions.values()) {
      if (otherSession.socketId && otherSession.socketId !== socket.id) {
        existingPeers.push({ id: otherSession.socketId, userId: otherSession.userId });
      }
    }

    session.socketId = socket.id;
    session.muted = false;
    session.radioChannel = 'none';
    socket.data.code = code;
    socket.data.userId = session.userId;
    socket.join('voice-world');

    const currentPositions = Array.from(sessions.values()).map((s) => ({
      userId: s.userId,
      x: s.x,
      y: s.y,
      z: s.z,
      inCallWith: s.inCallWith,
      radioChannel: s.radioChannel
    }));

    socket.emit('joined', {
      userId: session.userId,
      positions: currentPositions
    });
    socket.emit('existing-peers', existingPeers);
    socket.to('voice-world').emit('peer-joined', { id: socket.id, userId: session.userId });
  });

  socket.on('set-radio', (payload) => {
    const code = socket.data.code;
    if (!code) return;
    const channel = payload && typeof payload.channel === 'string' ? payload.channel : 'none';
    const session = sessions.get(code);
    if (session) {
      session.radioChannel = channel;
    }
  });

  socket.on('toggle-mute', (payload) => {
    const code = socket.data.code;
    if (!code) return;
    const muted = Boolean(payload && payload.muted);
    const session = sessions.get(code);
    if (session) {
      session.muted = muted;
      socket.to('voice-world').emit('peer-mute', { id: socket.id, userId: session.userId, muted });
    }
  });

  socket.on('signal', (payload) => {
    const targetId = payload && payload.to;
    if (typeof targetId !== 'string' || !payload.signal) return;
    io.to(targetId).emit('signal', { from: socket.id, signal: payload.signal });
  });

  socket.on('disconnect', () => leaveVoiceWorld(socket));
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', () => {
  console.log(`Emergency Czechia Voice Server running on port ${port}`);
});
