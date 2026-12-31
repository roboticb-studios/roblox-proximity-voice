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

// code -> { userId, serverId, x, y, z, muted, socketId, inCallWith, radioChannel }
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

// 1. ROBLOX: Registrace 6místného kódu včetně ID konkrétního Roblox serveru (JobId)
app.post('/register-code', (req, res) => {
  const { code, userId, serverId } = req.body || {};
  if (!validCode(code) || !validUserId(userId)) {
    return res.status(400).json({ error: 'Invalid code or userId' });
  }

  const id = String(userId);
  const room = String(serverId || 'studio-server');

  for (const [oldCode, s] of sessions.entries()) {
    if (s.userId === id) sessions.delete(oldCode);
  }

  sessions.set(code, {
    userId: id,
    serverId: room,
    x: 0,
    y: 0,
    z: 0,
    muted: false,
    socketId: null,
    inCallWith: null,
    radioChannel: 'none'
  });

  console.log(`[Server ${room}] Registrován kód ${code} pro hráče ${id}`);
  return res.json({ ok: true });
});

// 2. ROBLOX: Synchronizace pozic, hovorů a stavu mikrofonů pro konkrétní Roblox server
app.post('/roblox-sync', (req, res) => {
  const players = req.body && req.body.players;
  const activeCalls = (req.body && req.body.activeCalls) || {};
  const room = String((req.body && req.body.serverId) || 'studio-server');

  if (!Array.isArray(players)) {
    return res.status(400).json({ error: 'players must be an array' });
  }

  const muteStatuses = {};
  const serverPositions = [];

  for (const input of players) {
    if (!input || !validUserId(input.userId)) continue;
    const uid = String(input.userId);

    for (const session of sessions.values()) {
      if (session.userId === uid && session.serverId === room) {
        session.x = Number(input.x) || 0;
        session.y = Number(input.y) || 0;
        session.z = Number(input.z) || 0;
        session.inCallWith = activeCalls[uid] ? String(activeCalls[uid]) : null;

        if (session.socketId) {
          muteStatuses[uid] = session.muted;
        }

        serverPositions.push({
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

  // Odešleme pozice POUZE hráčům ze stejného Roblox serveru
  io.to(`server:${room}`).emit('positions-update', serverPositions);
  return res.json({ muteStatuses });
});

function leaveVoiceWorld(socket) {
  const code = socket.data.code;
  const room = socket.data.serverId;
  if (!code) return;

  const session = sessions.get(code);
  if (session && session.socketId === socket.id) {
    session.socketId = null;
    session.radioChannel = 'none';
  }

  if (room) {
    socket.to(`server:${room}`).emit('peer-left', { id: socket.id });
    socket.leave(`server:${room}`);
  }
  socket.data.code = null;
  socket.data.userId = null;
  socket.data.serverId = null;
}

// 3. WEB: Připojení do místnosti konkrétního Roblox serveru
io.on('connection', (socket) => {
  socket.on('join-with-code', (payload) => {
    const code = typeof payload === 'string' ? payload.trim() : (payload && String(payload.code).trim());
    const session = sessions.get(code);

    if (!session) {
      socket.emit('voice-error', { message: 'Neplatný kód! Zkontroluj číslo v Robloxu.' });
      return;
    }

    leaveVoiceWorld(socket);

    const room = session.serverId;
    const existingPeers = [];
    const currentPositions = [];

    for (const otherSession of sessions.values()) {
      if (otherSession.serverId === room) {
        if (otherSession.socketId && otherSession.socketId !== socket.id) {
          existingPeers.push({ id: otherSession.socketId, userId: otherSession.userId });
        }
        currentPositions.push({
          userId: otherSession.userId,
          x: otherSession.x,
          y: otherSession.y,
          z: otherSession.z,
          inCallWith: otherSession.inCallWith,
          radioChannel: otherSession.radioChannel
        });
      }
    }

    session.socketId = socket.id;
    session.muted = false;
    session.radioChannel = 'none';
    socket.data.code = code;
    socket.data.userId = session.userId;
    socket.data.serverId = room;
    socket.join(`server:${room}`);

    socket.emit('joined', {
      userId: session.userId,
      serverId: room,
      positions: currentPositions
    });
    socket.emit('existing-peers', existingPeers);
    socket.to(`server:${room}`).emit('peer-joined', { id: socket.id, userId: session.userId });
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
    const room = socket.data.serverId;
    if (!code || !room) return;
    const muted = Boolean(payload && payload.muted);
    const session = sessions.get(code);
    if (session) {
      session.muted = muted;
      socket.to(`server:${room}`).emit('peer-mute', { id: socket.id, userId: session.userId, muted });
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
  console.log(`Emergency Czechia Multi-Server Voice running on port ${port}`);
});
