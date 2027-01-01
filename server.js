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

function getRoomPositions(room) {
  const list = [];
  for (const s of sessions.values()) {
    if (s.serverId === room) {
      list.push({
        userId: s.userId,
        x: s.x,
        y: s.y,
        z: s.z,
        inCallWith: s.inCallWith,
        radioChannel: s.radioChannel,
        connected: Boolean(s.socketId)
      });
    }
  }
  return list;
}

// Odpojí hráče z webu i ze seznamu relací, když opustí Roblox
function kickPlayerFromWeb(userId, room) {
  const uid = String(userId);
  for (const [code, session] of sessions.entries()) {
    if (session.userId === uid && (!room || session.serverId === room)) {
      const targetSocketId = session.socketId;
      const targetRoom = session.serverId;
      sessions.delete(code);

      if (targetSocketId) {
        const clientSocket = io.sockets.sockets.get(targetSocketId);
        if (clientSocket) {
          clientSocket.emit('force-disconnect', {
            message: 'Byl jsi odpojen, protože jsi opustil hru v Robloxu.'
          });
          clientSocket.disconnect(true);
        }
        io.to(`server:${targetRoom}`).emit('peer-left', { id: targetSocketId });
      }
      io.to(`server:${targetRoom}`).emit('positions-update', getRoomPositions(targetRoom));
    }
  }
}

// 1. ROBLOX: Registrace 6místného kódu
app.post('/register-code', (req, res) => {
  const { code, userId, serverId } = req.body || {};
  if (!validCode(code) || !validUserId(userId)) {
    return res.status(400).json({ error: 'Invalid code or userId' });
  }

  const id = String(userId);
  const room = String(serverId || 'studio-test-server');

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

  return res.json({ ok: true });
});

// 2. ROBLOX: Okamžité odpojení hráče při odchodu ze hry
app.post('/player-left', (req, res) => {
  const { userId, serverId } = req.body || {};
  if (validUserId(userId)) {
    kickPlayerFromWeb(String(userId), serverId ? String(serverId) : null);
  }
  return res.json({ ok: true });
});

// 3. ROBLOX: Synchronizace pozic, hovorů a kontrola odpojených hráčů
app.post('/roblox-sync', (req, res) => {
  const players = req.body && req.body.players;
  const activeCalls = (req.body && req.body.activeCalls) || {};
  const room = String((req.body && req.body.serverId) || 'studio-test-server');

  if (!Array.isArray(players)) {
    return res.status(400).json({ error: 'players must be an array' });
  }

  const activeUserIds = new Set();
  const muteStatuses = {};

  for (const input of players) {
    if (!input || !validUserId(input.userId)) continue;
    const uid = String(input.userId);
    activeUserIds.add(uid);

    for (const session of sessions.values()) {
      if (session.userId === uid && session.serverId === room) {
        session.x = Number(input.x) || 0;
        session.y = Number(input.y) || 0;
        session.z = Number(input.z) || 0;
        session.inCallWith = activeCalls[uid] ? String(activeCalls[uid]) : null;

        if (session.socketId) {
          muteStatuses[uid] = session.muted;
        }
      }
    }
  }

  // Pojistka: Pokud hráč na tomto Roblox serveru už není, odpojíme ho i z webu
  for (const session of Array.from(sessions.values())) {
    if (session.serverId === room && !activeUserIds.has(session.userId)) {
      kickPlayerFromWeb(session.userId, room);
    }
  }

  io.to(`server:${room}`).emit('positions-update', getRoomPositions(room));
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

// 4. WEB: Připojení, vysílačky a WebRTC signalizace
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

    for (const otherSession of sessions.values()) {
      if (otherSession.serverId === room && otherSession.socketId && otherSession.socketId !== socket.id) {
        existingPeers.push({
          id: otherSession.socketId,
          userId: otherSession.userId,
          muted: otherSession.muted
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
      positions: getRoomPositions(room)
    });
    socket.emit('existing-peers', existingPeers);
    socket.to(`server:${room}`).emit('peer-joined', { id: socket.id, userId: session.userId });
  });

  socket.on('set-radio', (payload) => {
    const code = socket.data.code;
    const room = socket.data.serverId;
    if (!code) return;
    const channel = payload && typeof payload.channel === 'string' ? payload.channel : 'none';
    const session = sessions.get(code);
    if (session) {
      session.radioChannel = channel;
      if (room) io.to(`server:${room}`).emit('positions-update', getRoomPositions(room));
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
    io.to(targetId).emit('signal', {
      from: socket.id,
      userId: socket.data.userId,
      signal: payload.signal
    });
  });

  socket.on('disconnect', () => leaveVoiceWorld(socket));
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', () => {
  console.log(`Emergency Czechia Voice Server running on port ${port}`);
});
