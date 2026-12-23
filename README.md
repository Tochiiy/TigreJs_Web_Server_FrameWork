<h1 align="center">🐯 Tigre.js</h1>

<p align="center">
  A small, Express-style web framework written in strict TypeScript.<br />
  Routing, middleware, error handling, uploads, static files, views and an optional uWebSockets.js transport.
</p>

<p align="center">
  <img alt="npm version" src="https://img.shields.io/npm/v/tigre.js?color=e6a817" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue" />
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D24-3c873a" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6" />
  <img alt="Tests" src="https://img.shields.io/badge/tests-91%20passing-brightgreen" />
  <img alt="Module" src="https://img.shields.io/badge/module-ESM-f7df1e" />
</p>

## ✨ Features

- 🧭 **Routing** — `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS` and `:params`; first registered match wins.
- 🧩 **Middleware** — ordered chain with `next()`, async support, prefixed mounting and standalone routers.
- 🚨 **Error handling** — four-argument error handlers, sync/async error capture and `err.status` support.
- 📥 **Body parsing** — JSON, URL-encoded, text and raw `Buffer` bodies with a configurable limit.
- 📎 **Uploads** — in-memory `multipart/form-data` parsing with file/field limits and safe filenames.
- 📁 **Static files** — streaming `GET`/`HEAD` serving, MIME types, dotfile and path/symlink escape protection.
- 🖼️ **Views** — cached templates, a built-in escaping engine and support for custom view engines.
- ⚡ **uWebSockets.js transport** — run the same handlers on `node:http` or uWebSockets.js with streaming and backpressure.

## 📦 Installation

```bash
npm install tigre.js
```

Requires Node.js `>= 24` and an ESM project (`"type": "module"`).

## 🚀 Quick Start

```ts
import { App } from "tigre.js";

const app = new App();

app.get("/", (req, res) => {
    res.send("Welcome to Tigre.js 🐯");
});

app.get("/users/:id", (req, res, params) => {
    res.json({ id: params.id, query: req.query });
});

await app.createServer(3000);
console.log("Server running on http://localhost:3000");
```

To run the same app on uWebSockets.js, change the start call:

```ts
import { App, listen } from "tigre.js";

const app = new App();
app.get("/", (req, res) => res.send("Served by uWebSockets.js ⚡"));

listen(app, 3000, () => {
    console.log("Server running on http://localhost:3000");
});
```

## 🧭 Routing

```ts
app.get("/posts/:slug", (req, res, params) => {
    res.json({ slug: params.slug });
});

app.post("/posts", (req, res) => {
    res.status(201).json({ received: req.body });
});

app.delete("/posts/:id", (req, res, params) => {
    res.status(204).send("");
});
```

Mount a standalone router under a prefix:

```ts
import { App, Router } from "tigre.js";

const api = new Router();
api.get("/health", (req, res) => res.json({ ok: true }));

const app = new App();
app.use("/api", api); // GET /api/health
```

Params are URL-decoded and available as the third handler argument and `req.params`. Registering the same method and path twice throws.

## 🧩 Middleware & Error Handling

```ts
app.use(async (req, res, next) => {
    await loadUser(req);
    next();
});

app.get("/secret", (req, res) => {
    throw Object.assign(new Error("Forbidden"), { status: 403 });
});

// Four parameters marks an error handler
app.use((err, req, res, next) => {
    res.status(err.status ?? 500).json({ error: err.message });
});
```

- Call `next()` to continue; send a response to stop.
- Sync throws, rejected promises and `next(error)` all reach error handlers.
- `err.status` / `err.statusCode` in the `400–599` range is used; other errors become `500`.
- 5xx responses never expose internals; the error is logged server-side.

## 📥 Body Parsing & Uploads

An `App` automatically parses JSON, URL-encoded and text bodies before user middleware. The default limit is 100 KiB:

```ts
const app = new App({ bodyLimit: 1024 * 1024 }); // 1 MiB

app.post("/echo", (req, res) => {
    res.json({ body: req.body });
});
```

For `multipart/form-data`, mount `multipart()` explicitly:

```ts
import { App, multipart } from "tigre.js";

const app = new App();

app.use(multipart({
    limit: 5 * 1024 * 1024,
    maxFiles: 4,
    maxFields: 50,
    maxFileSize: 2 * 1024 * 1024,
}));

app.post("/upload", (req, res) => {
    res.json({
        fields: req.body,
        file: req.file?.filename ?? null,
        count: req.files?.length ?? 0,
    });
});
```

Each file in `req.files` has `field`, `filename` (sanitized), `clientName` (original, escape before display), `type`, `size` and `bytes`. Size and count failures return `413`; malformed bodies return `400`.

## 📁 Static Files

```ts
import { App, serveStaticFiles } from "tigre.js";

const app = new App();
app.use(serveStaticFiles("public", { index: "index.html" }));

app.get("/api/hello", (req, res) => res.json({ message: "fallthrough works" }));
```

Serves `GET`/`HEAD` only, streams files with backpressure, and falls through on a miss. Dotfiles, traversal paths and symlinks outside the root are blocked.

## 🖼️ Views

```ts
import { App, tiny } from "tigre.js";

const app = new App();
app.set("views", "views");
app.set("view engine", tiny);

app.get("/hello/:name", async (req, res) => {
    await res.render("hello.html", { name: req.params?.name ?? "world" });
});
```

`views/hello.html`:

```html
<h1>Hello {{ name }}</h1>
```

`tiny` replaces `{{ key }}` and dotted paths, HTML-escaping every value. Any `(source, locals) => string` function works as an engine. Templates are cached and view names cannot escape the views directory. `res.render()` is async, so await it in handlers.

## ⚡ uWebSockets.js Transport

```ts
import { App, listen } from "tigre.js";

const app = new App();
app.get("/", (req, res) => res.send("fast"));

const server = listen(app, 3000, () => {
    console.log("listening on :3000");
});

// server.close();
```

| Transport | Start | Runtime |
| --- | --- | --- |
| `node:http` | `await app.createServer(3000)` | Built into Node.js |
| uWebSockets.js | `listen(app, 3000, callback)` | Native addon, loaded lazily |

The adapter supports streamed responses, `HEAD` without a body, backpressure via `drain`, aborted requests and case-insensitive headers. The native addon is only loaded when `listen()` is called.

## 📚 Response API

| Method | Description |
| --- | --- |
| `res.send(body)` | Sends a string, HTML, object/array (JSON) or `Buffer`; sets `Content-Type` and `Content-Length` when not set. |
| `res.json(body)` | Sends JSON with `application/json; charset=utf-8`. |
| `res.status(code)` | Sets `statusCode` and returns `res`. |
| `res.redirect(location, code = 302)` | Sends a redirect. |
| `res.render(name, locals?)` | Renders a view and sends HTML. |
| `res.setHeader` / `getHeader` / `removeHeader` | Header helpers. |
| `res.writeHead` / `write` / `end` | Node-style streaming and response control. |

Handlers receive `req.method`, `req.url`, `req.path`, `req.query`, `req.headers` (lowercase names), `req.params`, `req.body`, `req.files` and `req.file`.

## 🗂️ Project Structure

```text
src/
├── index.ts        public exports
├── app.ts          App, middleware registration, server startup, error handling
├── router.ts       Router and :params matching
├── chain.ts        middleware/error chain runner
├── middleware.ts   bodyParser and logger
├── body.ts         body reading and parsing
├── multipart.ts    multipart/form-data parsing
├── response.ts     res helpers
├── static.ts       static file middleware
├── views.ts        view renderer and tiny engine
├── uWebSocket.ts   uWebSockets.js adapter and listen()
└── main.ts         demo server for npm run dev

test/               91 tests with node:test (unit + real uWebSockets.js)
```

## 🛠️ Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run the demo server with `--watch`. |
| `npm run typecheck` | Type-check with strict TypeScript. |
| `npm test` | Run all test suites. |
| `npm run build` | Compile `src/` to `dist/` with declarations. |

## 📄 License

MIT. See [LICENSE](./LICENSE).
