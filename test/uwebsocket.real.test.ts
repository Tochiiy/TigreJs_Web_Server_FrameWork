import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TemplatedApp } from "uWebSockets.js";
import { App } from "../src/app.ts";
import { multipart } from "../src/multipart.ts";
import { serveStaticFiles } from "../src/static.ts";
import { listen } from "../src/uWebSocket.ts";

const available = (() => {
    try {
        createRequire(import.meta.url)("uWebSockets.js");
        return true;
    } catch {
        return false;
    }
})();

function tick(ms = 0): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Reply {
    status: number | undefined;
    headers: http.IncomingHttpHeaders;
    rawHeaders: string[];
    body: Buffer;
}

function request(
    port: number,
    { method = "GET", path = "/", headers = {}, body, chunks }: { method?: string; path?: string; headers?: Record<string, string>; body?: string; chunks?: string[] },
): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
            const parts: Buffer[] = [];
            res.on("data", (chunk: Buffer) => parts.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(parts) }));
        });
        req.on("error", reject);
        if (chunks) {
            for (const chunk of chunks) req.write(chunk);
            req.end();
        } else {
            req.end(body);
        }
    });
}

test("real uWebSockets.js transport serves the framework end to end", { skip: !available && "uWebSockets.js is not installed" }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "tigre-uws-"));
    await writeFile(join(dir, "file.txt"), "hello real uws file");
    const big = Buffer.alloc(4 * 1024 * 1024, "a");
    await writeFile(join(dir, "big.bin"), big);

    const app = new App({ bodyLimit: 8 });
    app.use(async (req, res, next) => {
        await tick(2);
        next();
    });
    app.use(serveStaticFiles(dir));
    app.use(multipart());
    app.get("/ping", (req, res) => res.json({ q: req.query.x ?? null }));
    app.get("/stream", (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("part1");
        setTimeout(() => res.end("part2"), 15);
    });
    app.get("/headers", (req, res) => {
        res.setHeader("X-Test", "a");
        res.setHeader("x-test", "b");
        res.setHeader("content-type", "application/custom");
        res.send("headers ok");
    });
    app.get("/boom", () => {
        throw Object.assign(new Error("teapot"), { status: 418 });
    });
    app.get("/destroy", (req, res) => {
        res.destroy();
    });
    app.post("/echo", (req, res) => res.send(req.body));
    app.post("/empty", (req, res) => res.send("empty ok"));
    app.post("/text", (req, res) => res.send(req.body));
    app.post("/upload", (req, res) => res.json({ fields: req.body, files: req.files?.length ?? 0 }));
    app.head("/head", (req, res) => {
        res.setHeader("Content-Length", "12");
        res.end();
    });

    const port = 23000 + Math.floor(Math.random() * 20000);
    let server: TemplatedApp | undefined;
    await new Promise<void>((resolve) => {
        server = listen(app, port, resolve);
    });

    try {
        const ping = await request(port, { path: "/ping?x=1" });
        assert.equal(ping.status, 200);
        assert.equal(ping.body.toString(), '{"q":"1"}');
        assert.equal(ping.rawHeaders.filter((value, i) => i % 2 === 0 && value.toLowerCase() === "content-length").length, 1);

        const json = await request(port, { method: "POST", path: "/echo", headers: { "Content-Type": "application/json" }, body: '{"a":1}' });
        assert.equal(json.status, 200);
        assert.equal(json.body.toString(), '{"a":1}');

        const empty = await request(port, { method: "POST", path: "/empty" });
        assert.equal(empty.status, 200);
        assert.equal(empty.body.toString(), "empty ok");

        const streamed = await request(port, { path: "/stream" });
        assert.equal(streamed.status, 200);
        assert.equal(streamed.body.toString(), "part1part2");
        assert.equal(streamed.headers["transfer-encoding"], "chunked");

        const limited = await request(port, {
            method: "POST",
            path: "/text",
            headers: { "Content-Type": "text/plain" },
            chunks: ["1234", "567890"],
        });
        assert.equal(limited.status, 413);
        assert.equal(limited.body.toString(), "Payload Too Large");

        const form = [
            "--tigre",
            'Content-Disposition: form-data; name="title"',
            "",
            "hello",
            "--tigre",
            'Content-Disposition: form-data; name="file"; filename="a.txt"',
            "Content-Type: text/plain",
            "",
            "file bytes",
            "--tigre--",
            "",
        ].join("\r\n");
        const upload = await request(port, {
            method: "POST",
            path: "/upload",
            headers: { "Content-Type": "multipart/form-data; boundary=tigre" },
            chunks: [form.slice(0, 40), form.slice(40)],
        });
        assert.equal(upload.status, 200);
        assert.deepEqual(JSON.parse(upload.body.toString()), { fields: { title: "hello" }, files: 1 });

        const file = await request(port, { path: "/file.txt" });
        assert.equal(file.status, 200);
        assert.equal(file.body.toString(), "hello real uws file");

        const head = await request(port, { method: "HEAD", path: "/file.txt" });
        assert.equal(head.status, 200);
        assert.equal(head.body.length, 0);
        assert.equal(head.headers["content-length"], String(Buffer.byteLength("hello real uws file")));
        assert.equal(head.rawHeaders.filter((value, i) => i % 2 === 0 && value.toLowerCase() === "content-length").length, 1);

        const computedHead = await request(port, { method: "HEAD", path: "/head" });
        assert.equal(computedHead.status, 200);
        assert.equal(computedHead.body.length, 0);
        assert.equal(computedHead.headers["content-length"], "12");

        const headers = await request(port, { path: "/headers" });
        assert.equal(headers.status, 200);
        assert.equal(headers.body.toString(), "headers ok");
        assert.equal(headers.headers["x-test"], "b");
        assert.equal(headers.headers["content-type"], "application/custom");

        const notFound = await request(port, { path: "/nope" });
        assert.equal(notFound.status, 404);
        assert.equal(notFound.body.toString(), "Cannot GET /nope");

        const boom = await request(port, { path: "/boom" });
        assert.equal(boom.status, 418);
        assert.equal(boom.body.toString(), "teapot");

        await new Promise<void>((resolve) => {
            const req = http.get({ host: "127.0.0.1", port, path: "/destroy", agent: false }, () => resolve());
            req.on("error", () => resolve());
        });
        await tick(20);
        assert.equal((await request(port, { path: "/ping?x=2" })).status, 200);

        await new Promise<void>((resolve, reject) => {
            const req = http.get({ host: "127.0.0.1", port, path: "/big.bin", agent: false }, (res) => {
                const parts: Buffer[] = [];
                res.pause();
                setTimeout(() => {
                    res.on("data", (chunk: Buffer) => parts.push(chunk));
                    res.on("end", () => {
                        try {
                            assert.equal(res.statusCode, 200);
                            const body = Buffer.concat(parts);
                            assert.equal(body.length, big.length);
                            assert.equal(body.subarray(0, 4).toString(), "aaaa");
                            resolve();
                        } catch (error) {
                            reject(error);
                        }
                    });
                    res.on("error", reject);
                    res.resume();
                }, 100);
            });
            req.on("error", reject);
        });

        const aborted = await new Promise<boolean>((resolve) => {
            const socket = net.connect(port, "127.0.0.1", () => {
                socket.write("POST /text HTTP/1.1\r\nHost: tigre\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\n12345");
                setTimeout(() => {
                    socket.destroy();
                    resolve(true);
                }, 30);
            });
            socket.on("error", () => resolve(false));
        });
        assert.equal(aborted, true);
        await tick(80);
        assert.equal((await request(port, { path: "/ping?x=3" })).status, 200);
    } finally {
        server?.close();
        await tick(20);
    }
});
