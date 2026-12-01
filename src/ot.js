/**
 * Operational Transformation for plain text.
 * Shared by the browser and the Node server (UMD).
 *
 * An operation is an array of components that walks over the whole document:
 *   positive integer n  -> retain n characters
 *   negative integer -n -> delete n characters
 *   string s            -> insert s
 *
 * Example: turning "hello" into "help!" is [3, -2, "p!"]  (retain "hel", delete "lo", insert "p!").
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.OT = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const isRetain = (c) => typeof c === "number" && c > 0;
  const isDelete = (c) => typeof c === "number" && c < 0;
  const isInsert = (c) => typeof c === "string" && c.length > 0;

  /** True if `op` is structurally valid (used to validate untrusted client input). */
  function isValidOp(op, maxInsert = 100000) {
    if (!Array.isArray(op) || op.length > 10000) return false;
    let inserted = 0;
    for (const c of op) {
      if (typeof c === "string") {
        inserted += c.length;
        if (c.length === 0 || inserted > maxInsert) return false;
      } else if (!Number.isInteger(c) || c === 0) return false;
    }
    return true;
  }

  /** Merge neighbouring components, drop no-ops, and put inserts before deletes. */
  function normalize(op) {
    const out = [];
    const push = (c) => {
      if (c === 0 || c === "") return;
      const last = out[out.length - 1];
      if (isRetain(c) && isRetain(last)) out[out.length - 1] = last + c;
      else if (isDelete(c) && isDelete(last)) out[out.length - 1] = last + c;
      else if (isInsert(c) && isInsert(last)) out[out.length - 1] = last + c;
      else if (isInsert(c) && isDelete(last)) {
        // canonical order: insert before delete
        const prev = out[out.length - 2];
        if (isInsert(prev)) out[out.length - 2] = prev + c;
        else out.splice(out.length - 1, 0, c);
      } else out.push(c);
    };
    op.forEach(push);
    return out;
  }

  const baseLength = (op) => op.reduce((n, c) => (typeof c === "string" ? n : n + Math.abs(c)), 0);
  const targetLength = (op) =>
    op.reduce((n, c) => (typeof c === "string" ? n + c.length : isRetain(c) ? n + c : n), 0);

  /** Apply an operation to a string. Throws if the op was built for a different document length. */
  function apply(doc, op) {
    if (baseLength(op) !== doc.length) {
      throw new Error(`Operation length ${baseLength(op)} does not match document length ${doc.length}`);
    }
    let pos = 0;
    let out = "";
    for (const c of op) {
      if (isRetain(c)) {
        out += doc.slice(pos, pos + c);
        pos += c;
      } else if (isInsert(c)) out += c;
      else pos += -c;
    }
    return out;
  }

  /**
   * Transform two concurrent operations a and b (both applying to the same document).
   * Returns [a', b'] such that apply(apply(d, a), b') === apply(apply(d, b), a').
   * When both insert at the same position, `a`'s text goes first.
   */
  function transform(a, b) {
    const a1 = [];
    const b1 = [];
    let i = 0;
    let j = 0;
    let opA = a[i++];
    let opB = b[j++];

    while (opA !== undefined || opB !== undefined) {
      if (isInsert(opA)) {
        a1.push(opA);
        b1.push(opA.length);
        opA = a[i++];
        continue;
      }
      if (isInsert(opB)) {
        a1.push(opB.length);
        b1.push(opB);
        opB = b[j++];
        continue;
      }
      if (opA === undefined || opB === undefined) {
        throw new Error("Cannot transform: operations apply to documents of different length");
      }
      let min;
      if (isRetain(opA) && isRetain(opB)) {
        if (opA > opB) { min = opB; opA -= opB; opB = b[j++]; }
        else if (opA === opB) { min = opA; opA = a[i++]; opB = b[j++]; }
        else { min = opA; opB -= opA; opA = a[i++]; }
        a1.push(min);
        b1.push(min);
      } else if (isDelete(opA) && isDelete(opB)) {
        // both delete the same text: nothing left to do for either
        if (-opA > -opB) { opA -= opB; opB = b[j++]; }
        else if (opA === opB) { opA = a[i++]; opB = b[j++]; }
        else { opB -= opA; opA = a[i++]; }
      } else if (isDelete(opA) && isRetain(opB)) {
        if (-opA > opB) { min = opB; opA += opB; opB = b[j++]; }
        else if (-opA === opB) { min = opB; opA = a[i++]; opB = b[j++]; }
        else { min = -opA; opB += opA; opA = a[i++]; }
        a1.push(-min);
      } else {
        // retain in a, delete in b
        if (opA > -opB) { min = -opB; opA += opB; opB = b[j++]; }
        else if (opA === -opB) { min = opA; opA = a[i++]; opB = b[j++]; }
        else { min = opA; opB += opA; opA = a[i++]; }
        b1.push(-min);
      }
    }
    return [normalize(a1), normalize(b1)];
  }

  /**
   * Compose two sequential operations: a (doc -> mid) then b (mid -> final) into one op,
   * so that apply(doc, compose(a, b)) === apply(apply(doc, a), b).
   */
  function compose(a, b) {
    const out = [];
    let i = 0;
    let j = 0;
    let opA = a[i++];
    let opB = b[j++];
    while (opA !== undefined || opB !== undefined) {
      if (isDelete(opA)) { out.push(opA); opA = a[i++]; continue; }
      if (isInsert(opB)) { out.push(opB); opB = b[j++]; continue; }
      if (opA === undefined || opB === undefined) {
        throw new Error("Cannot compose: operation lengths do not line up");
      }
      if (isRetain(opA) && isRetain(opB)) {
        if (opA > opB) { out.push(opB); opA -= opB; opB = b[j++]; }
        else if (opA === opB) { out.push(opA); opA = a[i++]; opB = b[j++]; }
        else { out.push(opA); opB -= opA; opA = a[i++]; }
      } else if (isInsert(opA) && isRetain(opB)) {
        if (opA.length > opB) { out.push(opA.slice(0, opB)); opA = opA.slice(opB); opB = b[j++]; }
        else if (opA.length === opB) { out.push(opA); opA = a[i++]; opB = b[j++]; }
        else { out.push(opA); opB -= opA.length; opA = a[i++]; }
      } else if (isInsert(opA) && isDelete(opB)) {
        // text inserted by a is deleted again by b: it cancels out
        if (opA.length > -opB) { opA = opA.slice(-opB); opB = b[j++]; }
        else if (opA.length === -opB) { opA = a[i++]; opB = b[j++]; }
        else { opB += opA.length; opA = a[i++]; }
      } else {
        // retain in a, delete in b
        if (opA > -opB) { out.push(opB); opA += opB; opB = b[j++]; }
        else if (opA === -opB) { out.push(opB); opA = a[i++]; opB = b[j++]; }
        else { out.push(-opA); opB += opA; opA = a[i++]; }
      }
    }
    return normalize(out);
  }

  /** Build an operation that turns `oldText` into `newText` (single contiguous replace). */
  function diff(oldText, newText) {
    let start = 0;
    const maxStart = Math.min(oldText.length, newText.length);
    while (start < maxStart && oldText[start] === newText[start]) start++;
    let endOld = oldText.length;
    let endNew = newText.length;
    while (endOld > start && endNew > start && oldText[endOld - 1] === newText[endNew - 1]) {
      endOld--;
      endNew--;
    }
    return normalize([
      start,
      -(endOld - start),
      newText.slice(start, endNew),
      oldText.length - endOld,
    ]);
  }

  /** Where does a cursor at `index` end up after `op` is applied? */
  function transformIndex(index, op) {
    let result = index;
    let pos = 0;
    for (const c of op) {
      if (pos > index) break;
      if (isRetain(c)) pos += c;
      else if (isInsert(c)) result += c.length;
      else {
        const n = -c;
        result -= Math.min(n, Math.max(0, index - pos));
        pos += n;
      }
    }
    return result;
  }

  /**
   * Client-side sync state machine.
   *  - `inflight`: the one op sent to the server and not yet acknowledged
   *  - `buffer`:   everything typed since, composed into a single op
   * Because at most one message is outstanding, traffic is bounded by round-trip time
   * no matter how fast the user types or pastes.
   */
  class Synchronizer {
    constructor(revision = 0) {
      this.rev = revision;
      this.inflight = null;
      this.buffer = null;
    }
    /** A local edit happened. Returns a message to send, or null if it was buffered. */
    local(op) {
      if (!this.inflight) {
        this.inflight = op;
        return { t: "op", rev: this.rev, op };
      }
      this.buffer = this.buffer ? compose(this.buffer, op) : op;
      return null;
    }
    /** The server acknowledged our in-flight op. Returns the next message to send, if any. */
    ack() {
      this.rev++;
      this.inflight = this.buffer;
      this.buffer = null;
      return this.inflight ? { t: "op", rev: this.rev, op: this.inflight } : null;
    }
    /** A remote op arrived. Returns the op to apply to the local document. */
    remote(op) {
      if (this.inflight) {
        const [opPrime, inflightPrime] = transform(op, this.inflight);
        op = opPrime;
        this.inflight = inflightPrime;
      }
      if (this.buffer) {
        const [opPrime, bufferPrime] = transform(op, this.buffer);
        op = opPrime;
        this.buffer = bufferPrime;
      }
      this.rev++;
      return op;
    }
  }

  return { isValidOp, normalize, baseLength, targetLength, apply, transform, compose, diff, transformIndex, Synchronizer };
});
