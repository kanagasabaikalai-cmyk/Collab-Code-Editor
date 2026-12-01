# CollabCode: Real-Time Collaborative Code Editor

Multiple people edit the same file at the same time and always end up with identical text, like a tiny Google Docs for code.
Built with **Node.js (zero npm dependencies)**, a **hand-written WebSocket server (RFC 6455)** and an **Operational Transformation (OT)** engine.

## Features

- Live multi-user editing with conflict-free merging (concurrent edits converge)
- Remote cursors with name labels, presence list, current-line highlight
- Syntax highlighting for JavaScript, Python, Java, C, C++, HTML, CSS, JSON
- Shareable room links (`/my-room`), documents persist to disk and reload
- Automatic reconnect with exponential backoff
- Light/dark theme, works on mobile widths

## Run it

Requires Node.js 22+. There is nothing to install.

```bash
npm start                 # http://localhost:3000   (PORT=4000 npm start to change)
npm test                  # 17 tests
```

Open the URL in two browser windows, copy the invite link, and type in both.

## How it works

```
 Browser A ──┐                         ┌── Browser B
  textarea   │  ops over WebSocket     │   textarea
  Synchronizer ─────────►  Room  ◄──────  Synchronizer
             │  (retain/insert/delete) │
             └───────  OT transform ───┘
```

- **`src/ot.js`**: the OT core, shared by browser and server. An operation is a list like `[3, -2, "p!"]` (keep 3 chars, delete 2, insert "p!").
  `transform(a, b)` rewrites two concurrent operations so that applying them in either order gives the same text. `compose` merges consecutive operations.
- **Client `Synchronizer`**: keeps one operation in flight and composes everything typed meanwhile into a single buffered op. Network traffic is therefore bounded by round-trip time, however fast you type or paste.
- **`src/room.js`**: the server's source of truth. Incoming ops are transformed against any history the client hasn't seen, applied, acknowledged to the sender and broadcast to everyone else.
- **`src/ws.js`**: a WebSocket implementation using only `http` and `crypto`: handshake, masking, fragmentation, ping/pong, close codes, 1 MB message limit.

## Testing

- 5,000 random pairs of concurrent operations must converge (`transform`)
- 3,000 random pairs must satisfy `apply(a then b) == apply(compose(a, b))`
- A simulated server with two clients and randomized delivery order must converge
- Integration tests use Node's real `WebSocket` client against the running server (convergence, late joiners, persistence, bad input)
- The handshake is checked against the RFC 6455 example key

## Security and robustness

- Every incoming operation is validated (types, size, length must match the document) and bad ones trigger a resync instead of corrupting state
- Room ids are whitelisted (`[a-z0-9-]{1,40}`), preventing path traversal into the data folder
- Cross-origin WebSocket connections are rejected; per-connection flood limit; document size and room/user caps
- All text from other users is rendered with `textContent`, never `innerHTML`, so shared code or names cannot inject script

## Known limitations (good to mention honestly in interviews)

- Edits typed in the instant before a connection drops are lost on reconnect (the editor is locked while offline)
- The editor is a `<textarea>` with a highlighted overlay, so it suits files of thousands of lines, not hundreds of thousands
- One server process holds all rooms in memory; scaling out would need sticky sessions or a shared pub/sub (e.g. Redis)
- Rooms are public to anyone with the link; there are no accounts

## Ideas to extend it

- Undo/redo that only undoes your own edits
- Multi-file projects and a file tree
- Run code in a sandbox, show output to everyone
- Redis pub/sub for horizontal scaling
