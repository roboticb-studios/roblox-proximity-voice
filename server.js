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
const sessions = new Map();

app.use(cors());
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function validCode(value) {
  return typeof value === 'string' && /^\d{6}$/.test(value);
}

function getSession(code) {
  let session = sessions.get(code);
  if (!session) {
    session = { players: new Map(), sockets: new Set() };
    sessions.set(code, session);
  }
  return session;
}

function validUserId(value) {
  return (typeof value === 'string' && /^\d+$/.test(value)) ||
    (Number.isSafeInteger(value) && value > 0);
}

app.post('/register-code', (req, res) => {
  const { code, userId } = req.body || {};
  if (!validCode(code) || !validUserId(userId)) {
    return res.status(400).json({ error: 'code must be 6 digits and userId must be a positive Roblox user ID.' });
  }

  const id = String(userId);
  const session = getSession(code);
  const player = session.players.get(id) || { userId: id, x: null, y: null, z: null, muted: false, socketId: null };
  session.players.set(id, player);
  return res.json({ ok: true });
});

app.post('/roblox-sync', (req, res) => {
  const players = req.body && req.body.players;
  if (!Array.isArray(players)) {
    return res.status(400).json({ error: 'players must be an array.' });
  }

  for (const player of players) {
    if (!player || !validUserId(player.userId) ||
        ![player.x, player.y, player.z].every(Number.isFinite)) {
      return res.status(400).json({ error: 'Each player must include a valid userId and finite x, y, and z coordinates.' });
    }
  }

  const muteStatuses = {};
  for (const input of players) {
    const userId = String(input.userId);
    muteStatuses[userId] = false;
    for (const [code, session] of sessions) {
      const registeredPlayer = session.players.get(userId);
      if (!registeredPlayer) continue;

      registeredPlayer.x = input.x;
      registeredPlayer.y = input.y;
      registeredPlayer.z = input.z;
      muteStatuses[userId] = registeredPlayer.muted;

      const positions = Array.from(session.players.values())
        .filter((player) => player.x !== null)
        .map(({ userId: id, x, y, z }) => ({ userId: id, x, y, z }));
      io.to(code).emit('positions-update', positions);
    }
  }

  return res.json({ muteStatuses });
});

function leaveVoiceRoom(socket) {
  const code = socket.data.code;
  if (!code) return;

  const session = sessions.get(code);
  if (session) {
    session.sockets.delete(socket.id);
    const player = session.players.get(socket.data.userId);
    if (player && player.socketId === socket.id) player.socketId = null;
  }

  socket.to(code).emit('peer-left', { id: socket.id });
  socket.leave(code);
  socket.data.code = null;
  socket.data.userId = null;
}

io.on('connection', (socket) => {
  socket.on('join-with-code', (payload) => {
    const code = typeof payload === 'string' ? payload : payload && payload.code;
    if (!validCode(code)) {
      socket.emit('voice-error', { message: 'Enter a valid 6-digit code.' });
      return;
    }

    leaveVoiceRoom(socket);
    const session = getSession(code);
    const existingPeers = Array.from(session.sockets, (socketId) => {
      const peer = io.sockets.sockets.get(socketId);
      return peer && { id: peer.id, userId: peer.data.userId };
    }).filter(Boolean);
    const player = Array.from(session.players.values()).find((candidate) => !candidate.socketId);
    const userId = player ? player.userId : socket.id;

    if (player) player.socketId = socket.id;
    session.sockets.add(socket.id);
    socket.data.code = code;
    socket.data.userId = userId;
    socket.join(code);

    socket.emit('joined', {
      userId,
      positions: Array.from(session.players.values())
        .filter((candidate) => candidate.x !== null)
        .map(({ userId: id, x, y, z }) => ({ userId: id, x, y, z }))
    });
    socket.emit('existing-peers', existingPeers);
    socket.to(code).emit('peer-joined', { id: socket.id, userId });
  });

  socket.on('toggle-mute', (payload) => {
    const code = socket.data.code;
    if (!code) return;
    const muted = Boolean(payload && payload.muted);
    const session = sessions.get(code);
    const player = session && session.players.get(socket.data.userId);
    if (player) player.muted = muted;
    socket.to(code).emit('peer-mute', { id: socket.id, userId: socket.data.userId, muted });
  });

  socket.on('signal', (payload) => {
    const code = socket.data.code;
    const targetId = payload && payload.to;
    if (!code || typeof targetId !== 'string' || !payload.signal) return;
    const target = io.sockets.sockets.get(targetId);
    if (!target || target.data.code !== code) return;
    target.emit('signal', { from: socket.id, signal: payload.signal });
  });

  socket.on('disconnect', () => leaveVoiceRoom(socket));
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', () => {
  console.log(`Roblox proximity voice server listening on port ${port}`);
});
