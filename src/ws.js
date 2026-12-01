/**
 * Minimal WebSocket (RFC 6455) server built on Node's http + crypto, no dependencies.
 * Supports text frames, fragmentation, ping/pong, close, and a payload size limit.
 */
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD = 1024 * 1024; // 1 MB per message

function acceptKey(key) {
  return crypto.createHash("sha1").update(key + GUID).digest("base64");
}

/** Encode a server->client frame (servers never mask). */
function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class Connection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => this.finish());
    socket.on("error", () => this.finish());
  }

  send(text) {
    if (this.closed) return;
    this.socket.write(encodeFrame(0x1, Buffer.from(text, "utf8")));
  }

  close(code = 1000) {
    if (this.closed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    this.socket.write(encodeFrame(0x8, payload));
    this.socket.end();
    this.finish();
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (!this.closed) {
      const frame = this.readFrame();
      if (!frame) break;
      this.handleFrame(frame);
    }
  }

  /** Parse one complete frame from the buffer, or return null if more bytes are needed. */
  readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_PAYLOAD)) return this.fail(1009);
      len = Number(big);
      offset = 10;
    }
    if (len > MAX_PAYLOAD) return this.fail(1009);
    if (!masked) return this.fail(1002); // clients must mask
    if (buf.length < offset + 4 + len) return null;
    const mask = buf.subarray(offset, offset + 4);
    const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = buf.subarray(offset + 4 + len);
    return { fin, opcode, payload };
  }

  fail(code) {
    this.buffer = Buffer.alloc(0);
    this.close(code);
    return null;
  }

  handleFrame({ fin, opcode, payload }) {
    if (opcode === 0x8) return this.close(1000);
    if (opcode === 0x9) return void this.socket.write(encodeFrame(0xa, payload)); // ping -> pong
    if (opcode === 0xa) return; // pong
    if (opcode === 0x1 || opcode === 0x2) {
      this.fragments = [payload];
      this.fragmentOpcode = opcode;
    } else if (opcode === 0x0) {
      if (!this.fragments.length) return this.fail(1002);
      this.fragments.push(payload);
    } else return this.fail(1002);

    const total = this.fragments.reduce((n, p) => n + p.length, 0);
    if (total > MAX_PAYLOAD) return void this.fail(1009);
    if (fin) {
      const message = Buffer.concat(this.fragments);
      this.fragments = [];
      if (this.fragmentOpcode === 0x1) this.emit("message", message.toString("utf8"));
    }
  }
}

/** Attach WebSocket upgrade handling to an http.Server. `onConnect(conn, req)` is called per client. */
function attach(server, onConnect, { verifyOrigin } = {}) {
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const ok = req.headers.upgrade?.toLowerCase() === "websocket" && key && req.headers["sec-websocket-version"] === "13";
    if (!ok || (verifyOrigin && !verifyOrigin(req))) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
    );
    onConnect(new Connection(socket), req);
  });
}

module.exports = { attach, acceptKey, encodeFrame, MAX_PAYLOAD };
