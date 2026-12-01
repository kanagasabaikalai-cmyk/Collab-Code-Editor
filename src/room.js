/**
 * A Room owns one document: its text, revision history and connected users.
 * It knows nothing about sockets, so it can be unit-tested directly.
 */
const OT = require("./ot");

const MAX_DOC_LENGTH = 500000;
const MAX_HISTORY = 5000;
const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#0aa5a5", "#d2308f", "#808000"];
const LANGUAGES = new Set(["javascript", "python", "java", "c", "cpp", "html", "css", "json", "text"]);

class Room {
  constructor(id, doc = "", language = "javascript") {
    this.id = id;
    this.doc = doc;
    this.language = LANGUAGES.has(language) ? language : "javascript";
    this.history = []; // history[i] is the op that moved the doc from revision base+i to base+i+1
    this.base = 0;
    this.users = new Map(); // userId -> { id, name, color, cursor, send }
    this.nextUserId = 1;
    this.dirty = false;
  }

  get revision() {
    return this.base + this.history.length;
  }

  publicUsers() {
    return [...this.users.values()].map(({ id, name, color, cursor }) => ({ id, name, color, cursor }));
  }

  broadcast(message, exceptId = null) {
    const text = JSON.stringify(message);
    for (const u of this.users.values()) if (u.id !== exceptId) u.send(text);
  }

  join(name, send) {
    const id = this.nextUserId++;
    const cleanName = String(name || "").replace(/[^\w .-]/g, "").trim().slice(0, 20) || `Guest ${id}`;
    const user = { id, name: cleanName, color: COLORS[(id - 1) % COLORS.length], cursor: 0, send };
    this.users.set(id, user);
    this.sendInit(user);
    this.broadcast({ t: "users", users: this.publicUsers() }, id);
    return user;
  }

  sendInit(user) {
    user.send(JSON.stringify({
      t: "init", id: user.id, doc: this.doc, rev: this.revision,
      language: this.language, users: this.publicUsers(),
    }));
  }

  leave(userId) {
    if (this.users.delete(userId)) this.broadcast({ t: "users", users: this.publicUsers() });
  }

  /**
   * Handle an operation from a client based on revision `rev`.
   * Returns { ok: true } or { ok: false, error }.
   */
  receiveOp(userId, rev, op) {
    const user = this.users.get(userId);
    if (!user) return { ok: false, error: "unknown user" };
    if (!Number.isInteger(rev) || rev < this.base || rev > this.revision) {
      this.sendInit(user); // client is too far behind (or lying): resynchronise it
      return { ok: false, error: "bad revision, resynced" };
    }
    if (!OT.isValidOp(op)) return { ok: false, error: "invalid op" };

    // Bring the op up to date against everything the client has not seen yet.
    // History ops are `a`, the incoming op is `b`; clients use the same rule.
    let transformed = op;
    try {
      for (let r = rev; r < this.revision; r++) {
        transformed = OT.transform(this.history[r - this.base], transformed)[1];
      }
      if (OT.baseLength(transformed) !== this.doc.length) throw new Error("length mismatch");
      if (OT.targetLength(transformed) > MAX_DOC_LENGTH) return this.reject(user, "document too large");
      this.doc = OT.apply(this.doc, transformed);
    } catch {
      return this.reject(user, "op does not fit document");
    }

    this.history.push(transformed);
    if (this.history.length > MAX_HISTORY) {
      this.history.shift();
      this.base++;
    }
    this.dirty = true;
    user.cursor = OT.transformIndex(user.cursor, transformed);
    user.send(JSON.stringify({ t: "ack" }));
    this.broadcast({ t: "op", id: userId, op: transformed }, userId);
    return { ok: true };
  }

  reject(user, error) {
    this.sendInit(user); // reset that client to the authoritative state
    return { ok: false, error };
  }

  setCursor(userId, pos) {
    const user = this.users.get(userId);
    if (!user || !Number.isInteger(pos) || pos < 0 || pos > this.doc.length) return;
    user.cursor = pos;
    this.broadcast({ t: "cursor", id: userId, pos }, userId);
  }

  setLanguage(userId, language) {
    if (!this.users.has(userId) || !LANGUAGES.has(language)) return;
    this.language = language;
    this.dirty = true;
    this.broadcast({ t: "language", language }, userId);
  }
}

module.exports = { Room, MAX_DOC_LENGTH, LANGUAGES };
