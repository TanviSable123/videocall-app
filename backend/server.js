const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 5000);
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "http://localhost:5173";
const TOKEN_SECRET = process.env.TOKEN_SECRET || "dev-secret-change-me";
const TOKEN_TTL_MS = 1000 * 60 * 60 * 8;
const MAX_SIGNAL_BYTES = 80_000;
const MAX_COLLAB_BYTES = 1_500_000;

const app = express();
app.use(cors({ origin: CLIENT_ORIGIN }));
app.use(express.json({ limit: "2mb" }));

const users = new Map();
const rooms = new Map();

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 32, "sha256").toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, expected] = stored.split(":");
  const actual = crypto.pbkdf2Sync(password, salt, 120000, 32, "sha256").toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function sign(payload) {
  return crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("base64url");
}

function createToken(user) {
  const body = Buffer.from(
    JSON.stringify({ id: user.id, name: user.name, exp: Date.now() + TOKEN_TTL_MS }),
  ).toString("base64url");
  return `${body}.${sign(body)}`;
}

function parseToken(token) {
  if (!token || typeof token !== "string") return null;
  const [body, signature] = token.split(".");
  if (!body || !signature || signature !== sign(body)) return null;
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  if (!payload.exp || payload.exp < Date.now()) return null;
  return payload;
}

function approxSize(value) {
  return Buffer.byteLength(JSON.stringify(value || {}), "utf8");
}

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, { users: new Map(), files: [], strokes: [] });
  }
  return rooms.get(roomId);
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

app.post("/api/auth", (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 40);
  const password = String(req.body?.password || "");

  if (name.length < 2 || password.length < 6) {
    return res.status(400).json({ message: "Use a name and a password of at least 6 characters." });
  }

  const key = name.toLowerCase();
  const existing = users.get(key);

  if (existing && !verifyPassword(password, existing.passwordHash)) {
    return res.status(401).json({ message: "That name is taken with a different password." });
  }

  const user = existing || {
    id: crypto.randomUUID(),
    name,
    passwordHash: hashPassword(password),
  };

  users.set(key, user);
  res.json({ token: createToken(user), user: { id: user.id, name: user.name } });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: CLIENT_ORIGIN },
  maxHttpBufferSize: MAX_COLLAB_BYTES,
});

io.use((socket, next) => {
  const user = parseToken(socket.handshake.auth?.token);
  if (!user) return next(new Error("Authentication required"));
  socket.user = user;
  next();
});

io.on("connection", (socket) => {
  socket.on("join-room", ({ roomId }) => {
    const safeRoomId = String(roomId || "room-1").trim().slice(0, 80);
    const room = getRoom(safeRoomId);
    socket.join(safeRoomId);
    socket.roomId = safeRoomId;
    room.users.set(socket.id, { socketId: socket.id, id: socket.user.id, name: socket.user.name });

    socket.emit("room-users", {
      users: [...room.users.values()].filter((user) => user.socketId !== socket.id),
      files: room.files.slice(-12),
      strokes: room.strokes.slice(-300),
    });

    socket.to(safeRoomId).emit("user-joined", {
      socketId: socket.id,
      id: socket.user.id,
      name: socket.user.name,
    });
  });

  socket.on("webrtc-offer", (payload) => {
    if (approxSize(payload) <= MAX_SIGNAL_BYTES) {
      io.to(payload.target).emit("webrtc-offer", { ...payload, from: socket.id, name: socket.user.name });
    }
  });

  socket.on("webrtc-answer", (payload) => {
    if (approxSize(payload) <= MAX_SIGNAL_BYTES) {
      io.to(payload.target).emit("webrtc-answer", { ...payload, from: socket.id });
    }
  });

  socket.on("webrtc-ice", (payload) => {
    if (approxSize(payload) <= MAX_SIGNAL_BYTES) {
      io.to(payload.target).emit("webrtc-ice", { ...payload, from: socket.id });
    }
  });

  socket.on("collab-message", (payload) => {
    if (!socket.roomId || approxSize(payload) > MAX_COLLAB_BYTES) return;
    socket.to(socket.roomId).emit("collab-message", { ...payload, from: socket.id, name: socket.user.name });
  });

  socket.on("file-share", (payload) => {
    if (!socket.roomId || approxSize(payload) > MAX_COLLAB_BYTES) return;
    const room = getRoom(socket.roomId);
    const file = { ...payload, from: socket.id, name: socket.user.name, createdAt: Date.now() };
    room.files.push(file);
    room.files = room.files.slice(-12);
    io.to(socket.roomId).emit("file-share", file);
  });

  socket.on("whiteboard-draw", (payload) => {
    if (!socket.roomId || approxSize(payload) > MAX_SIGNAL_BYTES) return;
    const room = getRoom(socket.roomId);
    room.strokes.push(payload);
    room.strokes = room.strokes.slice(-300);
    socket.to(socket.roomId).emit("whiteboard-draw", { ...payload, from: socket.id });
  });

  socket.on("whiteboard-clear", (payload) => {
    if (!socket.roomId) return;
    getRoom(socket.roomId).strokes = [];
    socket.to(socket.roomId).emit("whiteboard-clear", payload);
  });

  socket.on("disconnect", () => {
    if (!socket.roomId) return;
    const room = getRoom(socket.roomId);
    room.users.delete(socket.id);
    socket.to(socket.roomId).emit("user-left", { socketId: socket.id });
    if (room.users.size === 0) rooms.delete(socket.roomId);
  });
});

server.listen(PORT, () => {
  console.log(`RTC backend running on http://localhost:${PORT}`);
});
