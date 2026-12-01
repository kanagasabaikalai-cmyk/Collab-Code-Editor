const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const OT = require("../src/ot");
const { Room } = require("../src/room");
const { createServer } = require("../src/server");
const { acceptKey } = require("../src/ws");

// ---------- Room (no sockets) ----------
function fakeUser(room, name) {
  const inbox = [];
  const user = room.join(name, (t) => inbox.push(JSON.parse(t)));
  return { user, inbox, last: (type) => [...inbox].reverse().find((m) => m.t === type) };
}

test("Room: concurrent edits from two users converge", () => {
  const room = new Room("r", "hello world");
  const a = fakeUser(room, "Ann");
  const b = fakeUser(room, "Bob");
  const annOp = OT.diff("hello world", "HELLO world"); // ["HELLO", -5, 6]
  // Both edit revision 0 at the same time; Bob's op arrives second and must be transformed.
  assert.ok(room.receiveOp(a.user.id, 0, annOp).ok);
  assert.ok(room.receiveOp(b.user.id, 0, [11, "!"]).ok);
  assert.strictEqual(room.doc, "HELLO world!");
  assert.strictEqual(room.revision, 2);
  assert.ok(a.last("ack") && b.last("ack"));
  // Ann already applied her own edit locally; Bob's op arrives already transformed for her.
  const forAnn = a.inbox.find((m) => m.t === "op");
  assert.strictEqual(OT.apply("HELLO world", forAnn.op), "HELLO world!");
});

test("Room: rejects invalid ops and resyncs liars", () => {
  const room = new Room("r", "abc");
  const a = fakeUser(room, "Ann");
  assert.strictEqual(room.receiveOp(a.user.id, 0, ["x", 99]).ok, false); // wrong length
  assert.strictEqual(room.doc, "abc");
  assert.strictEqual(room.receiveOp(a.user.id, 999, [3]).ok, false); // future revision
  assert.strictEqual(room.receiveOp(a.user.id, 0, "nope").ok, false);
  assert.ok(a.last("init"), "client gets an authoritative snapshot");
  assert.strictEqual(room.revision, 0);
});

test("Room: sanitises names and language", () => {
  const room = new Room("r", "", "klingon");
  assert.strictEqual(room.language, "javascript");
  const a = fakeUser(room, "<img src=x onerror=1>");
  assert.ok(!/[<>=]/.test(a.user.name));
  room.setLanguage(a.user.id, "python");
  room.setLanguage(a.user.id, "evil");
  assert.strictEqual(room.language, "python");
});

// ---------- WebSocket handshake ----------
test("acceptKey matches the RFC 6455 example", () => {
  assert.strictEqual(acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

// ---------- Full integration using Node's built-in WebSocket client ----------
function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-"));
  const server = createServer({ dataDir: dir, saveDelayMs: 20 });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve({ server, dir, port: server.address().port })));
}

function client(port, room, name) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?room=${room}&name=${name}`);
  const c = { ws, doc: "", sync: null, inbox: [], waiters: [] };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    c.inbox.push(m);
    if (m.t === "init") { c.doc = m.doc; c.sync = new OT.Synchronizer(m.rev); c.id = m.id; }
    else if (m.t === "ack") { const n = c.sync.ack(); if (n) ws.send(JSON.stringify(n)); }
    else if (m.t === "op") c.doc = OT.apply(c.doc, c.sync.remote(m.op));
    c.waiters = c.waiters.filter((w) => !w(m));
  };
  c.edit = (newText) => {
    const op = OT.diff(c.doc, newText);
    c.doc = newText;
    const msg = c.sync.local(op);
    if (msg) ws.send(JSON.stringify(msg));
  };
  c.until = (pred) => new Promise((res, rej) => {
    if (pred()) return res();
    const t = setTimeout(() => rej(new Error("timeout")), 3000);
    c.waiters.push(() => (pred() ? (clearTimeout(t), res(), true) : false));
  });
  return c;
}

test("integration: two real WebSocket clients edit the same document and converge", async () => {
  const { server, dir, port } = await startServer();
  try {
    const a = client(port, "demo", "Ann");
    const b = client(port, "demo", "Bob");
    await Promise.all([a.until(() => a.sync), b.until(() => b.sync)]);

    a.edit("const a = 1;\n");
    b.edit("// Bob was here\n");
    await new Promise((r) => setTimeout(r, 150));
    a.edit(a.doc + "console.log(a);\n");
    await new Promise((r) => setTimeout(r, 300));

    assert.strictEqual(a.doc, b.doc, "both clients see the same text");
    assert.ok(a.doc.includes("const a = 1;") && a.doc.includes("Bob was here") && a.doc.includes("console.log"));
    assert.ok(a.inbox.some((m) => m.t === "users" && m.users.length === 2), "presence broadcast");

    // A late joiner receives the current document.
    const c = client(port, "demo", "Cy");
    await c.until(() => c.sync);
    assert.strictEqual(c.doc, a.doc);

    // Persistence: after everyone leaves, the document is saved to disk.
    [a, b, c].forEach((x) => x.ws.close());
    await new Promise((r) => setTimeout(r, 300));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "demo.json"), "utf8"));
    assert.strictEqual(saved.doc, a.doc);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("integration: bad room id and cross-origin connections are refused", async () => {
  const { server, port } = await startServer();
  try {
    const bad = new WebSocket(`ws://127.0.0.1:${port}/?room=../etc/passwd&name=x`);
    const code = await new Promise((res) => { bad.onclose = (e) => res(e.code); bad.onerror = () => {}; });
    assert.notStrictEqual(code, 1000);

    // Raw handshake with a foreign Origin header must get a 400.
    const status = await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.write(`GET /?room=x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://evil.example\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
      });
      s.once("data", (d) => { resolve(d.toString().split("\r\n")[0]); s.destroy(); });
    });
    assert.match(status, /400/);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("HTTP: serves the app, shared OT module, and blocks path traversal", async () => {
  const { server, port } = await startServer();
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.strictEqual((await fetch(base + "/")).status, 200);
    assert.strictEqual((await fetch(base + "/my-room")).status, 200);
    const ot = await fetch(base + "/ot.js");
    assert.match(await ot.text(), /Operational Transformation/);
    const sneaky = await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`GET /../src/server.js HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
      s.once("data", (d) => { resolve(d.toString().split("\r\n")[0]); s.destroy(); });
    });
    assert.match(sneaky, /40[34]/);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});
