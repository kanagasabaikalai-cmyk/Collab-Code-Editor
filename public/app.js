"use strict";

const $ = (id) => document.getElementById(id);
const input = $("input");
const mirror = $("mirror");
const gutterInner = $("gutter-inner");

// ---------- identity & room ----------
function safeStorage(op, key, value) {
  try { return op === "get" ? localStorage.getItem(key) : localStorage.setItem(key, value); } catch { return null; }
}
let roomId = location.pathname.slice(1).toLowerCase();
if (!/^[a-z0-9-]{1,40}$/.test(roomId)) {
  roomId = Math.random().toString(36).slice(2, 8);
  history.replaceState(null, "", "/" + roomId);
}
const nameInput = $("name");
nameInput.value = safeStorage("get", "collab-name") || "Guest-" + Math.floor(Math.random() * 900 + 100);

// ---------- state ----------
let ws = null;
let sync = null; // OT.Synchronizer, created on "init"
let lastValue = ""; // what the textarea contained after the last processed change
let myId = null;
let users = new Map(); // id -> {id, name, color, cursor}
let language = "javascript";
let retry = 0;

function setStatus(text, cls) {
  $("status").textContent = text;
  $("status").className = "status " + (cls || "");
}

// ---------- rendering (highlight + remote carets + gutter) ----------
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function render() {
  const text = input.value;
  const tokens = tokenize(text, language);
  const carets = [...users.values()]
    .filter((u) => u.id !== myId && Number.isInteger(u.cursor))
    .map((u) => ({ pos: Math.min(u.cursor, text.length), user: u }))
    .sort((a, b) => a.pos - b.pos);

  const frag = document.createDocumentFragment();
  let ci = 0;
  const emitCarets = (upTo) => {
    while (ci < carets.length && carets[ci].pos <= upTo) {
      const span = document.createElement("span");
      span.className = "caret";
      span.dataset.name = carets[ci].user.name;
      span.style.setProperty("--caret", carets[ci].user.color);
      frag.append(span);
      ci++;
    }
  };
  // Emit plain/styled text between `from` and `to`, splitting at caret positions.
  const emitText = (from, to, cls) => {
    let at = from;
    while (at < to) {
      emitCarets(at);
      const next = ci < carets.length && carets[ci].pos < to ? carets[ci].pos : to;
      const piece = text.slice(at, next);
      if (cls) {
        const span = document.createElement("span");
        span.className = cls;
        span.textContent = piece;
        frag.append(span);
      } else frag.append(piece);
      at = next;
    }
  };

  let pos = 0;
  for (const t of tokens) {
    if (t.s < pos) continue;
    emitText(pos, t.s, "");
    emitText(t.s, t.e, t.cls);
    pos = t.e;
  }
  emitText(pos, text.length, "");
  emitCarets(Infinity);
  frag.append("\n"); // keeps the mirror as tall as the textarea when text ends in a newline
  mirror.replaceChildren(frag);

  const lines = text.split("\n").length;
  const here = text.slice(0, input.selectionStart).split("\n").length;
  if (gutterInner.childElementCount !== lines) {
    const g = document.createDocumentFragment();
    for (let i = 1; i <= lines; i++) {
      const d = document.createElement("div");
      d.className = "line";
      d.textContent = i;
      g.append(d);
    }
    gutterInner.replaceChildren(g);
  }
  gutterInner.querySelector(".here")?.classList.remove("here");
  gutterInner.children[here - 1]?.classList.add("here");
  syncScroll();
}

function syncScroll() {
  mirror.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
  gutterInner.style.transform = `translateY(${-input.scrollTop}px)`;
}

function renderUsers() {
  const box = $("users");
  box.replaceChildren();
  for (const u of users.values()) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const dot = document.createElement("i");
    dot.style.background = u.color;
    chip.append(dot, u.name + (u.id === myId ? " (you)" : ""));
    box.append(chip);
  }
}

// ---------- networking ----------
function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const qs = new URLSearchParams({ room: roomId, name: nameInput.value.trim() });
  ws = new WebSocket(`${proto}://${location.host}/?${qs}`);
  setStatus(retry ? "Reconnecting…" : "Connecting…");

  ws.onopen = () => { retry = 0; };
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    handleMessage(m);
  };
  ws.onclose = () => {
    input.disabled = true; // block edits that could never be delivered
    sync = null;
    setStatus("Disconnected, retrying…", "bad");
    setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
  };
}

function handleMessage(m) {
  if (m.t === "init") {
    myId = m.id;
    language = m.language;
    $("language").value = language;
    input.value = lastValue = m.doc;
    sync = new OT.Synchronizer(m.rev);
    users = new Map(m.users.map((u) => [u.id, u]));
    input.disabled = false;
    setStatus("Connected", "ok");
    renderUsers();
    scheduleRender();
  } else if (m.t === "ack") {
    const next = sync?.ack();
    if (next) send(next);
    sendCursor();
  } else if (m.t === "op" && sync) {
    const op = sync.remote(m.op);
    applyRemote(op); // also shifts every remote cursor
    scheduleRender();
  } else if (m.t === "users") {
    users = new Map(m.users.map((u) => [u.id, u]));
    renderUsers();
    scheduleRender();
  } else if (m.t === "cursor") {
    const u = users.get(m.id);
    if (u) { u.cursor = m.pos; scheduleRender(); }
  } else if (m.t === "language") {
    language = m.language;
    $("language").value = language;
    scheduleRender();
  }
}

/** Apply an already-transformed remote op to the textarea without disturbing the local caret. */
function applyRemote(op) {
  const start = OT.transformIndex(input.selectionStart, op);
  const end = OT.transformIndex(input.selectionEnd, op);
  const top = input.scrollTop;
  const left = input.scrollLeft;
  input.value = lastValue = OT.apply(lastValue, op);
  input.setSelectionRange(start, end);
  input.scrollTop = top;
  input.scrollLeft = left;
  for (const u of users.values()) if (u.id !== myId) u.cursor = OT.transformIndex(u.cursor ?? 0, op);
}

// ---------- local edits ----------
function onLocalChange() {
  if (!sync) return;
  const value = input.value;
  if (value === lastValue) return;
  const op = OT.diff(lastValue, value);
  lastValue = value;
  const msg = sync.local(op);
  if (msg) send(msg);
  scheduleRender();
}
input.addEventListener("input", onLocalChange);

input.addEventListener("keydown", (e) => {
  if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    input.setRangeText("  ", input.selectionStart, input.selectionEnd, "end");
    onLocalChange();
  }
});

let cursorTimer = null;
function sendCursor() {
  if (!sync) return;
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => send({ t: "cursor", pos: input.selectionStart }), 40);
  scheduleRender();
}
document.addEventListener("selectionchange", () => { if (document.activeElement === input) sendCursor(); });
input.addEventListener("scroll", syncScroll);

// ---------- controls ----------
$("language").addEventListener("change", (e) => {
  language = e.target.value;
  send({ t: "language", language });
  scheduleRender();
});

nameInput.addEventListener("change", () => {
  safeStorage("set", "collab-name", nameInput.value.trim());
  if (ws) ws.close(); // reconnect so the new name is used; onclose schedules the retry
});

$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    $("copy").textContent = "Copied!";
  } catch {
    $("copy").textContent = "Copy failed";
  }
  setTimeout(() => ($("copy").textContent = "Copy invite link"), 1500);
});

connect();
