const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { attach } = require("./ws");
const { Room } = require("./room");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const OT_FILE = path.join(__dirname, "ot.js");
const ROOM_ID = /^[a-z0-9-]{1,40}$/;
const MAX_ROOMS = 200;
const MAX_USERS_PER_ROOM = 20;
const MAX_MESSAGES_PER_SECOND = 200; // backstop only: the client sends at most ~1 op per round trip

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
};

function createServer({ dataDir = path.join(__dirname, "..", "data"), saveDelayMs = 1000 } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const rooms = new Map();
  const timers = new Map();

  const roomFile = (id) => path.join(dataDir, `${id}.json`);

  function loadRoom(id) {
    if (rooms.has(id)) return rooms.get(id);
    if (rooms.size >= MAX_ROOMS) return null;
    let doc = "";
    let language;
    try {
      ({ doc, language } = JSON.parse(fs.readFileSync(roomFile(id), "utf8")));
    } catch { /* new room */ }
    const room = new Room(id, typeof doc === "string" ? doc : "", language);
    rooms.set(id, room);
    return room;
  }

  function save(room) {
    if (!room.dirty) return;
    room.dirty = false;
    fs.writeFile(roomFile(room.id), JSON.stringify({ doc: room.doc, language: room.language }), () => {});
  }

  function scheduleSave(room) {
    if (timers.has(room.id)) return;
    timers.set(room.id, setTimeout(() => { timers.delete(room.id); save(room); }, saveDelayMs));
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let file;
    if (url.pathname === "/ot.js") file = OT_FILE; // the same OT code runs in the browser
    else if (url.pathname === "/" || ROOM_ID.test(url.pathname.slice(1))) file = path.join(PUBLIC_DIR, "index.html");
    else file = path.join(PUBLIC_DIR, path.normalize(url.pathname));

    if (file !== OT_FILE && !file.startsWith(PUBLIC_DIR + path.sep)) { // block path traversal
      res.writeHead(403).end("Forbidden");
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) return void res.writeHead(404).end("Not found");
      res.writeHead(200, {
        "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache",
      });
      res.end(data);
    });
  });

  // Reject cross-site WebSocket connections: a page on another origin must not be able to join rooms.
  const verifyOrigin = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true; // non-browser clients
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  };

  attach(server, (conn, req) => {
    const url = new URL(req.url, "http://localhost");
    const roomId = (url.searchParams.get("room") || "").toLowerCase();
    const room = ROOM_ID.test(roomId) ? loadRoom(roomId) : null;
    if (!room || room.users.size >= MAX_USERS_PER_ROOM) return conn.close(1008);

    const user = room.join(url.searchParams.get("name"), (text) => conn.send(text));
    let windowStart = Date.now();
    let count = 0;

    conn.on("message", (text) => {
      const now = Date.now();
      if (now - windowStart > 1000) { windowStart = now; count = 0; }
      if (++count > MAX_MESSAGES_PER_SECOND) return conn.close(1008); // flood protection

      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (!msg || typeof msg !== "object") return;

      if (msg.t === "op") {
        if (room.receiveOp(user.id, msg.rev, msg.op).ok) scheduleSave(room);
      } else if (msg.t === "cursor") room.setCursor(user.id, msg.pos);
      else if (msg.t === "language") { room.setLanguage(user.id, msg.language); scheduleSave(room); }
    });

    conn.on("close", () => {
      room.leave(user.id);
      if (room.users.size === 0) { // last user left: persist and free memory
        clearTimeout(timers.get(room.id));
        timers.delete(room.id);
        save(room);
        rooms.delete(room.id);
      }
    });
  }, { verifyOrigin });

  server.rooms = rooms;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer().listen(port, () => console.log(`Collaborative editor running at http://localhost:${port}`));
}

module.exports = { createServer };
