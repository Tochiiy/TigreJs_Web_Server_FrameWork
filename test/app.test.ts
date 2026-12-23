import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { App } from "../src/app.ts";
import type { ErrorMiddleware } from "../src/chain.ts";
import { multipart } from "../src/multipart.ts";
import { Router, type RouteHandler } from "../src/router.ts";

async function startApp(t: TestContext, app: App): Promise<string> {
    const server = await app.createServer(0);
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
}

function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
    });
}

test("get() routes, ignores query string, falls back to 404", async (t) => {
    const app = new App();
    app.get("/ping", (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("pong");
    });
    const base = await startApp(t, app);

    const ping = await fetch(`${base}/ping?x=1`);
    assert.equal(ping.status, 200);
    assert.equal(await ping.text(), "pong");

    const post = await fetch(`${base}/ping`, { method: "POST" });
    assert.equal(post.status, 404);
    assert.equal(await post.text(), "Cannot POST /ping");

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
});

test("each HTTP method registers separately and supports chaining", async (t) => {
    const app = new App();
    const send = (text: string): RouteHandler => (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(text);
    };

    app
        .post("/items", send("created"))
        .put("/items", send("replaced"))
        .patch("/items", send("patched"))
        .delete("/items", send("deleted"));
    const base = await startApp(t, app);

    for (const [method, body] of [["POST", "created"], ["PUT", "replaced"], ["PATCH", "patched"], ["DELETE", "deleted"]]) {
        const res = await fetch(`${base}/items`, { method });
        assert.equal(res.status, 200);
        assert.equal(await res.text(), body);
    }

    const unregistered = await fetch(`${base}/items`);
    assert.equal(unregistered.status, 404);
});

test("hands :params to the handler", async (t) => {
    const app = new App();
    app.get("/users/:id", (req, res, params) => {
        const body = JSON.stringify(params);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
    });
    const base = await startApp(t, app);

    const found = await fetch(`${base}/users/42`);
    assert.equal(found.status, 200);
    assert.deepEqual(await found.json(), { id: "42" });

    const missing = await fetch(`${base}/users`);
    assert.equal(missing.status, 404);
});

test("exposes req.path and req.query to handlers", async (t) => {
    const app = new App();
    app.get("/users/:id", (req, res) => {
        const body = JSON.stringify({ path: req.path, query: req.query });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
    });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/users/42?tab=posts&tag=a&tag=b&q=hello%20world`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
        path: "/users/42",
        query: { tab: "posts", tag: "b", q: "hello world" },
    });
});

test("double-slash and dot-segment targets are not rewritten and cannot bypass path checks", async (t) => {
    const app = new App();
    app.use((req, res, next) => {
        if (req.path.startsWith("/admin")) {
            res.status(403).send("forbidden");
            return;
        }
        next();
    });
    app.get("/", (req, res) => {
        res.end("home");
    });
    app.get("/admin/panel", (req, res) => {
        res.send("admin");
    });
    app.get("/secret", (req, res) => {
        res.send("secret");
    });
    const base = await startApp(t, app);
    const port = Number(new URL(base).port);

    assert.deepEqual(await rawGet(port, "/admin/panel"), { status: 403, body: "forbidden" });
    assert.deepEqual(await rawGet(port, "//admin/panel"), { status: 404, body: "Cannot GET //admin/panel" });
    assert.deepEqual(await rawGet(port, "/x/../admin/panel"), { status: 404, body: "Cannot GET /x/../admin/panel" });
    assert.deepEqual(await rawGet(port, "//admin/secret"), { status: 404, body: "Cannot GET //admin/secret" });
    assert.deepEqual(await rawGet(port, "//"), { status: 404, body: "Cannot GET //" });

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.equal(await home.text(), "home");

    const secret = await fetch(`${base}/secret`);
    assert.equal(secret.status, 200);
    assert.equal(await secret.text(), "secret");
});

test("route handlers that stream after returning finish instead of falling through to 404", async (t) => {
    let logged = 0;
    t.mock.method(console, "error", () => {
        logged++;
    });
    const app = new App();
    app.get("/stream", (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("part1");
        setTimeout(() => res.end("part2"), 25);
    });
    const router = new Router();
    router.get("/piped", (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        Readable.from(["a", "b"]).pipe(res);
    });
    app.use(router);
    const base = await startApp(t, app);

    const stream = await fetch(`${base}/stream`);
    assert.equal(stream.status, 200);
    assert.equal(await stream.text(), "part1part2");

    const piped = await fetch(`${base}/piped`);
    assert.equal(piped.status, 200);
    assert.equal(await piped.text(), "ab");

    const silent = await fetch(`${base}/silent`);
    assert.equal(silent.status, 404);
    assert.equal(logged, 0);
});

test("res.send() sets content type and byte length", async (t) => {
    const app = new App();
    app.get("/", (req, res) => {
        res.send("café");
    });
    app.get("/missing", (req, res) => {
        res.statusCode = 404;
        res.send("gone");
    });
    const base = await startApp(t, app);

    const ok = await fetch(`${base}/`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(ok.headers.get("content-length"), String(Buffer.byteLength("café")));
    assert.equal(await ok.text(), "café");

    const missing = await fetch(`${base}/missing`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "gone");
});

test("res.send() sniffs JSON, HTML, Buffer and keeps a set Content-Type", async (t) => {
    const app = new App();
    app.get("/json", (req, res) => {
        res.send({ ok: true });
    });
    app.get("/html", (req, res) => {
        res.send("  <h1>hi</h1>");
    });
    app.get("/bytes", (req, res) => {
        res.send(Buffer.from("hi"));
    });
    app.get("/custom", (req, res) => {
        res.setHeader("Content-Type", "application/vnd.test+json");
        res.send("{}");
    });
    const base = await startApp(t, app);

    const json = await fetch(`${base}/json`);
    assert.equal(json.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(json.headers.get("content-length"), String(Buffer.byteLength('{"ok":true}')));
    assert.deepEqual(await json.json(), { ok: true });

    const html = await fetch(`${base}/html`);
    assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await html.text(), "  <h1>hi</h1>");

    const bytes = await fetch(`${base}/bytes`);
    assert.equal(bytes.headers.get("content-type"), "application/octet-stream");
    assert.equal(bytes.headers.get("content-length"), "2");
    assert.equal(await bytes.text(), "hi");

    const custom = await fetch(`${base}/custom`);
    assert.equal(custom.headers.get("content-type"), "application/vnd.test+json");
    assert.equal(await custom.text(), "{}");
});

test("res.send() on a circular object returns 500 with plain-text headers and keeps serving", async (t) => {
    t.mock.method(console, "error", () => {});
    const app = new App();
    app.get("/circular", (req, res) => {
        const body: Record<string, unknown> = {};
        body.self = body;
        res.send(body);
    });
    app.get("/circular-json", (req, res) => {
        const body: Record<string, unknown> = {};
        body.self = body;
        res.json(body);
    });
    app.get("/ok", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const circular = await fetch(`${base}/circular`);
    assert.equal(circular.status, 500);
    assert.equal(circular.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(circular.headers.get("content-length"), String(Buffer.byteLength("Internal Server Error")));
    assert.equal(await circular.text(), "Internal Server Error");

    const circularJson = await fetch(`${base}/circular-json`);
    assert.equal(circularJson.status, 500);
    assert.equal(circularJson.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(await circularJson.text(), "Internal Server Error");

    const ok = await fetch(`${base}/ok`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");
});

test("res.status() chains into send() and json()", async (t) => {
    const app = new App();
    app.get("/created", (req, res) => {
        res.status(201).json({ id: 1 });
    });
    app.get("/gone", (req, res) => {
        res.status(410).send("gone");
    });
    const base = await startApp(t, app);

    const created = await fetch(`${base}/created`);
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(created.headers.get("content-length"), String(Buffer.byteLength('{"id":1}')));
    assert.deepEqual(await created.json(), { id: 1 });

    const gone = await fetch(`${base}/gone`);
    assert.equal(gone.status, 410);
    assert.equal(gone.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(await gone.text(), "gone");
});

test("res.redirect() sends Location with 302 by default and a custom code", async (t) => {
    const app = new App();
    app.get("/old", (req, res) => {
        res.redirect("/new");
    });
    app.get("/moved", (req, res) => {
        res.redirect("/permanent", 301);
    });
    const base = await startApp(t, app);

    const old = await fetch(`${base}/old`, { redirect: "manual" });
    assert.equal(old.status, 302);
    assert.equal(old.headers.get("location"), "/new");
    assert.equal(old.headers.get("content-length"), "0");
    assert.equal(await old.text(), "");

    const moved = await fetch(`${base}/moved`, { redirect: "manual" });
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get("location"), "/permanent");
});

test("mounted routers set req.params, decline to later routers and app routes", async (t) => {
    const first = new Router();
    first.get("/first/:id", (req, res, params) => {
        res.json({ first: params.id, seen: req.params?.id });
    });
    const second = new Router();
    second.get("/second/:id", (req, res, params) => {
        res.json({ second: params.id });
    });
    const app = new App();
    app.use(first).use(second);
    app.get("/third/:id", (req, res, params) => {
        res.json({ third: params.id });
    });
    const base = await startApp(t, app);

    const one = await fetch(`${base}/first/1`);
    assert.equal(one.status, 200);
    assert.deepEqual(await one.json(), { first: "1", seen: "1" });

    const two = await fetch(`${base}/second/2`);
    assert.equal(two.status, 200);
    assert.deepEqual(await two.json(), { second: "2" });

    const three = await fetch(`${base}/third/3`);
    assert.equal(three.status, 200);
    assert.deepEqual(await three.json(), { third: "3" });

    const missing = await fetch(`${base}/missing`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "Cannot GET /missing");
});

test("use(prefix, router) strips the path, sets baseUrl and restores after declining", async (t) => {
    const api = new Router();
    api.get("/users/:id", (req, res, params) => {
        res.json({ path: req.path, baseUrl: req.baseUrl, id: params.id });
    });
    const app = new App();
    app.use("/api/", api);
    app.use((req, res, next) => {
        if (req.path === "/api/missing") {
            res.json({ restored: req.path, baseUrl: req.baseUrl });
            return;
        }
        next();
    });
    app.get("/apiary", (req, res) => {
        res.send(`outside:${req.path}:${req.baseUrl ?? ""}`);
    });
    const base = await startApp(t, app);

    const hit = await fetch(`${base}/api/users/42`);
    assert.equal(hit.status, 200);
    assert.deepEqual(await hit.json(), { path: "/users/42", baseUrl: "/api", id: "42" });

    const missed = await fetch(`${base}/api/missing`);
    assert.equal(missed.status, 200);
    assert.deepEqual(await missed.json(), { restored: "/api/missing", baseUrl: "" });

    const apiary = await fetch(`${base}/apiary`);
    assert.equal(apiary.status, 200);
    assert.equal(await apiary.text(), "outside:/apiary:");
});

test("use accepts multiple handlers and async prefixed handlers with a root mount", async (t) => {
    const calls: string[] = [];
    const app = new App();
    app.use(
        async (req, res, next) => {
            calls.push(`first:${req.path}`);
            await Promise.resolve();
            next();
        },
        (req, res, next) => {
            calls.push(`second:${req.path}`);
            next();
        },
    );
    app.use("/", (req, res, next) => {
        calls.push(`root:${req.path}:${req.baseUrl ?? ""}`);
        next();
    });
    app.use(
        "/api",
        async (req, res, next) => {
            calls.push(`pre1:${req.path}:${req.baseUrl}`);
            await Promise.resolve();
            next();
        },
        (req, res, next) => {
            calls.push(`pre2:${req.path}:${req.baseUrl}`);
            next();
        },
    );
    app.use((req, res, next) => {
        calls.push(`after:${req.path}:${req.baseUrl ?? ""}`);
        next();
    });
    app.get("/api/ping", (req, res) => {
        calls.push(`route:${req.path}:${req.baseUrl}`);
        res.send("pong");
    });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/api/ping`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "pong");
    assert.deepEqual(calls, [
        "first:/api/ping",
        "second:/api/ping",
        "root:/api/ping:",
        "pre1:/ping:/api",
        "pre2:/ping:/api",
        "after:/api/ping:",
        "route:/api/ping:",
    ]);
});

test("prefixed errors restore the path and prefixed error middleware matches by prefix", async (t) => {
    t.mock.method(console, "error", () => {});
    const app = new App();
    const prefixed: ErrorMiddleware = (error, req, res, next) => {
        res.status(502).json({ path: req.path, baseUrl: req.baseUrl, message: (error as Error).message });
    };
    app.use("/api", prefixed);
    app.use("/api", async (req, res, next) => {
        if (req.path === "/boom") throw new Error("api boom");
        next();
    });
    app.get("/plain", () => {
        throw new Error("plain boom");
    });
    app.get("/api/ok", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const apiBoom = await fetch(`${base}/api/boom`);
    assert.equal(apiBoom.status, 502);
    assert.deepEqual(await apiBoom.json(), { path: "/boom", baseUrl: "/api", message: "api boom" });

    const plainBoom = await fetch(`${base}/plain`);
    assert.equal(plainBoom.status, 500);
    assert.equal(await plainBoom.text(), "Internal Server Error");

    const ok = await fetch(`${base}/api/ok`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");
});

test("a matched route that never responds declines to 404", async (t) => {
    const router = new Router();
    router.get("/silent", () => {});
    const app = new App();
    app.use(router);
    const base = await startApp(t, app);

    const res = await fetch(`${base}/silent`);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), "Cannot GET /silent");
});

test("an error in a mounted router reaches error middleware", async (t) => {
    t.mock.method(console, "error", () => {});
    const router = new Router();
    router.get("/boom", () => {
        throw new Error("sub boom");
    });
    const onError: ErrorMiddleware = (error, req, res, next) => {
        res.status(502).send(`caught: ${(error as Error).message}`);
    };
    const app = new App();
    app.use(onError);
    app.use(router);
    const base = await startApp(t, app);

    const res = await fetch(`${base}/boom`);
    assert.equal(res.status, 502);
    assert.equal(await res.text(), "caught: sub boom");
});

test("use() chains and runs middleware in order before the handler", async (t) => {
    const app = new App();
    const calls: string[] = [];
    app.use(async (req, res, next) => {
        await Promise.resolve();
        calls.push("first");
        next();
    })
        .use((req, res, next) => {
            calls.push("second");
            next();
        })
        .get("/ping", (req, res) => {
            calls.push("handler");
            res.send("pong");
        });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/ping`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "pong");
    assert.deepEqual(calls, ["first", "second", "handler"]);
});

test("middleware can short-circuit the handler", async (t) => {
    const app = new App();
    app.use((req, res, next) => {
        if (req.path === "/admin") {
            res.status(401).send("Unauthorized");
            return;
        }
        next();
    });
    app.get("/admin", (req, res) => {
        res.send("secret");
    });
    app.get("/public", (req, res) => {
        res.send("open");
    });
    const base = await startApp(t, app);

    const admin = await fetch(`${base}/admin`);
    assert.equal(admin.status, 401);
    assert.equal(await admin.text(), "Unauthorized");

    const open = await fetch(`${base}/public`);
    assert.equal(open.status, 200);
    assert.equal(await open.text(), "open");
});

test("middleware can read the parsed req.body and stop the chain", async (t) => {
    const app = new App();
    app.use((req, res) => {
        res.json({ seen: req.body });
    });
    app.post("/echo", (req, res) => {
        res.send("handler");
    });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "tigre" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { seen: { name: "tigre" } });
});

test("callback-style middleware can call next() asynchronously", async (t) => {
    const app = new App();
    const calls: string[] = [];
    app.use((req, res, next) => {
        setTimeout(() => {
            calls.push("late");
            next();
        }, 15);
    });
    app.get("/late", (req, res) => {
        calls.push("route");
        res.send("late ok");
    });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/late`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "late ok");
    assert.deepEqual(calls, ["late", "route"]);
});

test("a failing middleware returns 500 and the server keeps serving", async (t) => {
    t.mock.method(console, "error", () => {});
    const app = new App();
    app.use((req, res, next) => {
        if (req.path === "/boom") throw new Error("boom");
        next();
    });
    app.use(async (req, res, next) => {
        if (req.path === "/reject") throw new Error("reject");
        next();
    });
    app.get("/boom", (req, res) => {
        res.send("never");
    });
    app.get("/reject", (req, res) => {
        res.send("never");
    });
    app.get("/ok", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const boom = await fetch(`${base}/boom`);
    assert.equal(boom.status, 500);
    assert.equal(await boom.text(), "Internal Server Error");

    const reject = await fetch(`${base}/reject`);
    assert.equal(reject.status, 500);
    assert.equal(await reject.text(), "Internal Server Error");

    const ok = await fetch(`${base}/ok`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");
});

test("a route runs multiple handlers in order with the same params", async (t) => {
    const app = new App();
    const calls: string[] = [];
    app.get(
        "/users/:id",
        (req, res, params) => {
            calls.push(`first:${params.id}`);
        },
        (req, res, params) => {
            calls.push(`second:${params.id}`);
            res.send("done");
        },
    );
    app.get(
        "/stop",
        (req, res) => {
            calls.push("stop");
            res.status(401).send("no");
        },
        (req, res) => {
            calls.push("never");
            res.send("secret");
        },
    );
    const base = await startApp(t, app);

    const multi = await fetch(`${base}/users/42`);
    assert.equal(multi.status, 200);
    assert.equal(await multi.text(), "done");

    const stop = await fetch(`${base}/stop`);
    assert.equal(stop.status, 401);
    assert.equal(await stop.text(), "no");
    assert.deepEqual(calls, ["first:42", "second:42", "stop"]);
});

test("a failing route handler stops later handlers and returns 500", async (t) => {
    t.mock.method(console, "error", () => {});
    const app = new App();
    const calls: string[] = [];
    app.get(
        "/boom",
        () => {
            calls.push("first");
            throw new Error("boom");
        },
        () => {
            calls.push("second");
        },
    );
    const base = await startApp(t, app);

    const boom = await fetch(`${base}/boom`);
    assert.equal(boom.status, 500);
    assert.equal(await boom.text(), "Internal Server Error");
    assert.deepEqual(calls, ["first"]);
});

test("error middleware catches route handler failures", async (t) => {
    t.mock.method(console, "error", () => {});
    const app = new App();
    const onError: ErrorMiddleware = (error, req, res, next) => {
        res.status(502).send(`caught: ${(error as Error).message}`);
    };
    app.use(onError);
    app.get("/boom", () => {
        throw new Error("boom");
    });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/boom`);
    assert.equal(res.status, 502);
    assert.equal(await res.text(), "caught: boom");
});

test("error middleware catches next(error) and rejected middleware", async (t) => {
    const app = new App();
    app.use((req, res, next) => {
        if (req.path === "/next") {
            next(new Error("nope"));
            return;
        }
        next();
    });
    app.use(async (req, res, next) => {
        if (req.path === "/reject") throw new Error("late");
        next();
    });
    const onError: ErrorMiddleware = (error, req, res, next) => {
        res.status(500).send(`handled: ${(error as Error).message}`);
    };
    app.use(onError);
    app.get("/next", (req, res) => {
        res.send("never");
    });
    app.get("/reject", (req, res) => {
        res.send("never");
    });
    app.get("/ok", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const nextError = await fetch(`${base}/next`);
    assert.equal(nextError.status, 500);
    assert.equal(await nextError.text(), "handled: nope");

    const rejected = await fetch(`${base}/reject`);
    assert.equal(rejected.status, 500);
    assert.equal(await rejected.text(), "handled: late");

    const ok = await fetch(`${base}/ok`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");
});

test("an error middleware can pass a new error to the next error middleware", async (t) => {
    t.mock.method(console, "error", () => {});
    const app = new App();
    const wrap: ErrorMiddleware = (error, req, res, next) => {
        next(new Error(`wrapped: ${(error as Error).message}`));
    };
    const reply: ErrorMiddleware = (error, req, res, next) => {
        res.status(503).send((error as Error).message);
    };
    app.use(wrap);
    app.use(reply);
    app.get("/boom", () => {
        throw new Error("boom");
    });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/boom`);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), "wrapped: boom");
});

test("error handlers run once, in order, for middleware and route errors", async (t) => {
    let logged = 0;
    t.mock.method(console, "error", () => {
        logged++;
    });
    const calls: string[] = [];
    const app = new App();
    const one: ErrorMiddleware = (error, req, res, next) => {
        calls.push(`one:${(error as Error).message}`);
        next(new Error("two"));
    };
    const two: ErrorMiddleware = (error, req, res, next) => {
        calls.push(`two:${(error as Error).message}`);
        throw new Error("three");
    };
    app.use((req, res, next) => {
        if (req.path === "/mid") throw new Error("mid");
        next();
    });
    app.use(one);
    app.use(two);
    app.get("/route", () => {
        throw new Error("route");
    });
    const base = await startApp(t, app);

    const mid = await fetch(`${base}/mid`);
    assert.equal(mid.status, 500);
    assert.equal(await mid.text(), "Internal Server Error");
    assert.deepEqual(calls, ["one:mid", "two:two"]);
    assert.equal(logged, 1);
    calls.length = 0;

    const route = await fetch(`${base}/route`);
    assert.equal(route.status, 500);
    assert.equal(await route.text(), "Internal Server Error");
    assert.deepEqual(calls, ["one:route", "two:two"]);
    assert.equal(logged, 2);
});

test("an error handler that calls next() continues to the 404 layer", async (t) => {
    const app = new App();
    const pass: ErrorMiddleware = (error, req, res, next) => {
        next();
    };
    app.use(pass);
    app.get("/boom", () => {
        throw new Error("boom");
    });
    const base = await startApp(t, app);

    const res = await fetch(`${base}/boom`);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), "Cannot GET /boom");
});

test("thrown errors keep 4xx status and message, hide 5xx details and log only 5xx", async (t) => {
    let logged = 0;
    t.mock.method(console, "error", () => {
        logged++;
    });
    const app = new App();
    app.get("/unauth", () => {
        throw Object.assign(new Error("login required"), { status: 401 });
    });
    app.get("/teapot", () => {
        throw Object.assign(new Error("short and stout"), { statusCode: 418 });
    });
    app.get("/down", () => {
        throw Object.assign(new Error("database password leaked"), { status: 503 });
    });
    const base = await startApp(t, app);

    const unauth = await fetch(`${base}/unauth`);
    assert.equal(unauth.status, 401);
    assert.equal(await unauth.text(), "login required");

    const teapot = await fetch(`${base}/teapot`);
    assert.equal(teapot.status, 418);
    assert.equal(await teapot.text(), "short and stout");
    assert.equal(logged, 0);

    const down = await fetch(`${base}/down`);
    assert.equal(down.status, 503);
    assert.equal(await down.text(), "Internal Server Error");
    assert.equal(logged, 1);
});

test("invalid JSON returns 400 without logging a server error", async (t) => {
    let logged = 0;
    t.mock.method(console, "error", () => {
        logged++;
    });
    const app = new App();
    app.post("/echo", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const bad = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
    });
    assert.equal(bad.status, 400);
    assert.equal(await bad.text(), "Bad Request");
    assert.equal(logged, 0);
});

test("registering multipart twice parses once instead of hanging", async (t) => {
    const app = new App();
    app.use(multipart());
    app.use(multipart());
    app.post("/upload", (req, res) => {
        res.json({
            title: (req.body as Record<string, string>).title,
            files: req.files?.length ?? 0,
        });
    });
    const base = await startApp(t, app);

    const boundary = "tigre";
    const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="title"',
        "",
        "hello",
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="a.txt"',
        "Content-Type: text/plain",
        "",
        "file bytes",
        `--${boundary}--`,
        "",
    ].join("\r\n");
    const res = await fetch(`${base}/upload`, {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { title: "hello", files: 1 });
});

test("multipart middleware parses uploads alongside json body parsing", async (t) => {
    const app = new App();
    app.use(multipart());
    app.post("/upload", (req, res) => {
        const fields = req.body as Record<string, string>;
        res.json({
            title: fields.title,
            filename: req.file?.filename,
            content: req.file?.bytes.toString("utf8"),
        });
    });
    app.post("/json", (req, res) => {
        res.json(req.body);
    });
    const base = await startApp(t, app);

    const boundary = "tigre";
    const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="title"',
        "",
        "hello",
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="hello.txt"',
        "Content-Type: text/plain",
        "",
        "file bytes",
        `--${boundary}--`,
        "",
    ].join("\r\n");
    const upload = await fetch(`${base}/upload`, {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
    });
    assert.equal(upload.status, 200);
    assert.deepEqual(await upload.json(), { title: "hello", filename: "hello.txt", content: "file bytes" });

    const json = await fetch(`${base}/json`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"a":1}',
    });
    assert.equal(json.status, 200);
    assert.deepEqual(await json.json(), { a: 1 });
});

test("multipart limit errors return 413", async (t) => {
    const app = new App();
    app.use(multipart({ maxFileSize: 4 }));
    app.post("/upload", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const boundary = "tigre";
    const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="a.txt"',
        "",
        "12345",
        `--${boundary}--`,
        "",
    ].join("\r\n");
    const res = await fetch(`${base}/upload`, {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
    });
    assert.equal(res.status, 413);
    assert.equal(await res.text(), "Payload Too Large");
});

test("body parser errors reach error middleware with their status", async (t) => {
    const app = new App();
    const onError: ErrorMiddleware = (error, req, res, next) => {
        const status = error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : 500;
        res.status(status).send(`status:${status}`);
    };
    app.use(onError);
    app.post("/items", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const bad = await fetch(`${base}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
    });
    assert.equal(bad.status, 400);
    assert.equal(await bad.text(), "status:400");

    const big = await fetch(`${base}/items`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "x".repeat(100 * 1024 + 1),
    });
    assert.equal(big.status, 413);
    assert.equal(await big.text(), "status:413");
});

test("constructor bodyLimit caps request bodies", async (t) => {
    const app = new App({ bodyLimit: 8 });
    app.post("/echo", (req, res) => {
        res.json(req.body);
    });
    const base = await startApp(t, app);

    const ok = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"a":1}',
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { a: 1 });

    const big = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"a":123}',
    });
    assert.equal(big.status, 413);
    assert.equal(await big.text(), "Payload Too Large");
});

test("parses req.body for json and urlencoded requests", async (t) => {
    const app = new App();
    app.post("/echo", (req, res) => {
        res.json(req.body);
    });
    const base = await startApp(t, app);

    const json = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ name: "tigre" }),
    });
    assert.equal(json.status, 200);
    assert.deepEqual(await json.json(), { name: "tigre" });

    const form = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "a=1&b=hello%20world",
    });
    assert.equal(form.status, 200);
    assert.deepEqual(await form.json(), { a: "1", b: "hello world" });
});

test("invalid json body returns 400 and the server keeps serving", async (t) => {
    const app = new App();
    app.post("/echo", (req, res) => {
        res.send("ok");
    });
    app.get("/ok", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const bad = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
    });
    assert.equal(bad.status, 400);
    assert.equal(await bad.text(), "Bad Request");

    const ok = await fetch(`${base}/ok`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");
});

test("oversized body returns 413 and the server keeps serving", async (t) => {
    const app = new App();
    app.post("/echo", (req, res) => {
        res.send("ok");
    });
    const base = await startApp(t, app);

    const big = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "x".repeat(100 * 1024 + 1),
    });
    assert.equal(big.status, 413);
    assert.equal(await big.text(), "Payload Too Large");

    const ok = await fetch(`${base}/echo`, { method: "POST" });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");
});

test("a failing handler returns 500 and the server keeps serving", async (t) => {
    t.mock.method(console, "error", () => {});
    const app = new App();
    app.get("/boom", async () => {
        throw new Error("boom");
    });
    app.get("/ok", (req, res) => {
        res.end("ok");
    });
    const base = await startApp(t, app);

    const boom = await fetch(`${base}/boom`);
    assert.equal(boom.status, 500);
    assert.equal(await boom.text(), "Internal Server Error");

    const ok = await fetch(`${base}/ok`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");
});
