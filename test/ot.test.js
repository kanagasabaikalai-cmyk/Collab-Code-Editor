const test = require("node:test");
const assert = require("node:assert");
const OT = require("../src/ot");

// Deterministic PRNG so failures are reproducible.
function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

function randomOp(doc, rand) {
  const op = [];
  let pos = 0;
  while (pos < doc.length || rand() < 0.3) {
    const r = rand();
    if (pos < doc.length && r < 0.4) {
      const n = 1 + Math.floor(rand() * Math.min(4, doc.length - pos));
      op.push(n); pos += n;
    } else if (pos < doc.length && r < 0.6) {
      const n = 1 + Math.floor(rand() * Math.min(4, doc.length - pos));
      op.push(-n); pos += n;
    } else if (r < 0.9) {
      op.push("xyz".slice(0, 1 + Math.floor(rand() * 3)).replace(/./g, () => "abcdef"[Math.floor(rand() * 6)]));
    } else if (pos >= doc.length) break;
  }
  if (pos < doc.length) op.push(doc.length - pos);
  return OT.normalize(op);
}

test("apply: retain, delete, insert", () => {
  assert.strictEqual(OT.apply("hello", [3, -2, "p!"]), "help!");
  assert.strictEqual(OT.apply("", ["abc"]), "abc");
  assert.throws(() => OT.apply("abc", [5]), /does not match/);
});

test("transform: both insert at same position is deterministic", () => {
  const doc = "ab";
  const a = [1, "X", 1];
  const b = [1, "Y", 1];
  const [a1, b1] = OT.transform(a, b);
  assert.strictEqual(OT.apply(OT.apply(doc, a), b1), OT.apply(OT.apply(doc, b), a1));
  assert.strictEqual(OT.apply(OT.apply(doc, a), b1), "aXYb");
});

test("transform: overlapping deletes", () => {
  const doc = "abcdef";
  const a = [1, -3, 2];
  const b = [2, -3, 1];
  const [a1, b1] = OT.transform(a, b);
  assert.strictEqual(OT.apply(OT.apply(doc, a), b1), "af");
  assert.strictEqual(OT.apply(OT.apply(doc, b), a1), "af");
});

test("transform converges on 5000 random concurrent operation pairs", () => {
  const rand = rng(42);
  for (let n = 0; n < 5000; n++) {
    const len = Math.floor(rand() * 12);
    let doc = "";
    for (let k = 0; k < len; k++) doc += "abcdefghij"[Math.floor(rand() * 10)];
    const a = randomOp(doc, rand);
    const b = randomOp(doc, rand);
    const [a1, b1] = OT.transform(a, b);
    const left = OT.apply(OT.apply(doc, a), b1);
    const right = OT.apply(OT.apply(doc, b), a1);
    assert.strictEqual(left, right, `diverged: doc=${JSON.stringify(doc)} a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);
  }
});

test("diff builds an op that turns old text into new text", () => {
  const rand = rng(7);
  for (let n = 0; n < 500; n++) {
    const a = Array.from({ length: Math.floor(rand() * 15) }, () => "abc"[Math.floor(rand() * 3)]).join("");
    const b = Array.from({ length: Math.floor(rand() * 15) }, () => "abc"[Math.floor(rand() * 3)]).join("");
    assert.strictEqual(OT.apply(a, OT.diff(a, b)), b);
  }
  assert.deepStrictEqual(OT.diff("same", "same"), [4]);
});

test("transformIndex moves cursors with inserts and deletes", () => {
  assert.strictEqual(OT.transformIndex(5, [2, "XX", 8]), 7);
  assert.strictEqual(OT.transformIndex(5, [2, -2, 6]), 3);
  assert.strictEqual(OT.transformIndex(1, [2, "XX", 8]), 1);
});

test("isValidOp rejects malformed input", () => {
  assert.ok(OT.isValidOp([1, "a", -2]));
  for (const bad of [null, "x", [0], [1.5], [""], [{}], [true], Array(20000).fill(1)]) {
    assert.ok(!OT.isValidOp(bad), JSON.stringify(bad)?.slice(0, 30));
  }
});

test("Synchronizer: two clients with queued edits converge via a simulated server", () => {
  const rand = rng(99);
  for (let round = 0; round < 200; round++) {
    let server = "start";
    const history = [];
    const clients = [0, 1].map(() => ({ doc: server, sync: new OT.Synchronizer(0), inbox: [] }));
    const outbox = []; // messages in flight to the server: {from, msg}

    const serverReceive = ({ from, msg }) => {
      let op = msg.op;
      // Server-side rule (must match the client): history op is `a`, incoming op is `b`.
      for (let r = msg.rev; r < history.length; r++) op = OT.transform(history[r], op)[1];
      server = OT.apply(server, op);
      history.push(op);
      clients.forEach((c, i) => c.inbox.push(i === from ? { ack: true } : { op }));
    };

    for (let step = 0; step < 12; step++) {
      const i = Math.floor(rand() * 2);
      const c = clients[i];
      const action = rand();
      if (action < 0.5) {
        const op = randomOp(c.doc, rand);
        c.doc = OT.apply(c.doc, op);
        const msg = c.sync.local(op);
        if (msg) outbox.push({ from: i, msg });
      } else if (action < 0.8 && outbox.length) {
        // deliver the oldest in-flight message from any client (preserves per-client order)
        const idx = outbox.findIndex(() => true);
        serverReceive(outbox.splice(idx, 1)[0]);
      } else if (c.inbox.length) {
        const m = c.inbox.shift();
        if (m.ack) {
          const next = c.sync.ack();
          if (next) outbox.push({ from: i, msg: next });
        } else c.doc = OT.apply(c.doc, c.sync.remote(m.op));
      }
    }
    // drain everything
    let guard = 0;
    while ((outbox.length || clients.some((c) => c.inbox.length)) && guard++ < 1000) {
      if (outbox.length) serverReceive(outbox.shift());
      clients.forEach((c, i) => {
        while (c.inbox.length) {
          const m = c.inbox.shift();
          if (m.ack) {
            const next = c.sync.ack();
            if (next) outbox.push({ from: i, msg: next });
          } else c.doc = OT.apply(c.doc, c.sync.remote(m.op));
        }
      });
    }
    assert.strictEqual(clients[0].doc, server, `client 0 diverged in round ${round}`);
    assert.strictEqual(clients[1].doc, server, `client 1 diverged in round ${round}`);
  }
});

test("compose: apply(doc, compose(a, b)) equals applying a then b (3000 random pairs)", () => {
  const rand = rng(1234);
  for (let n = 0; n < 3000; n++) {
    const len = Math.floor(rand() * 12);
    const doc = Array.from({ length: len }, () => "abcdefghij"[Math.floor(rand() * 10)]).join("");
    const a = randomOp(doc, rand);
    const mid = OT.apply(doc, a);
    const b = randomOp(mid, rand);
    const composed = OT.compose(a, b);
    assert.strictEqual(OT.apply(doc, composed), OT.apply(mid, b),
      `compose broke: doc=${JSON.stringify(doc)} a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);
  }
});

test("Synchronizer buffers fast typing into one message per round trip", () => {
  const sync = new OT.Synchronizer(0);
  let doc = "";
  const sent = [];
  for (const ch of "hello world") {
    const op = OT.diff(doc, doc + ch);
    doc += ch;
    const msg = sync.local(op);
    if (msg) sent.push(msg);
  }
  assert.strictEqual(sent.length, 1, "only the first keystroke is sent immediately");
  const next = sync.ack();
  assert.ok(next, "remaining 10 keystrokes go out as ONE composed op");
  assert.strictEqual(OT.apply("h", next.op), "hello world");
  assert.strictEqual(sync.ack(), null);
});
