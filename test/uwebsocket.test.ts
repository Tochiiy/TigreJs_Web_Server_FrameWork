import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HttpRequest, HttpResponse } from "uWebSockets.js";
import { App } from "../src/app.ts";
import { read } from "../src/body.ts";
import { multipart } from "../src/multipart.ts";
import { serveStaticFiles } from "../src/static.ts";
import { createUwsHandler } from "../src/uWebSocket.ts";

class FakeResponse {
    statusLine = "";
    headers: Array<[string, string]> = [];
    chunks: Buffer[] = [];
    finished = false;
    closed = false;
    streaming = false;
    endedWithoutBody = false;
    reportedLength: number | undefined;
    dataHandler: ((chunk: ArrayBuffer, isLast: boolean) => void) | undefined;
    abortedHandler: (() => void) | undefined;
    writableHandler: ((offset: number) => boolean) | undefined;
    done: Promise<void>;
    private resolveDone!: () => void;

    constructor() {
        this.done = new Promise((resolve) => {
            this.resolveDone = resolve;
        });
    }

    get body(): string {
        return Buffer.concat(this.chunks).toString("utf8");
    }

    writeStatus(status: string): FakeResponse {
        this.statusLine = status;
        return this;
    }

    writeHeader(key: string, value: string): FakeResponse {
        this.headers.push([key, value]);
        return this;
    }

    write(chunk: string | ArrayBuffer | ArrayBufferView): boolean {
        this.streaming = true;
        const data = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
        if (data.length > 0) this.chunks.push(data);
        return true;
    }

    // real uWS drops the body passed to end() once chunked writes have started
    end(body?: string | ArrayBuffer | ArrayBufferView): FakeResponse {
        if (this.finished) return this;
        const data = body === undefined ? Buffer.alloc(0) : typeof body === "string" ? Buffer.from(body) : Buffer.from(body as Uint8Array);
        if (!this.streaming && data.length > 0) this.chunks.push(data);
        this.finished = true;
        this.resolveDone();
        return this;
    }

    endWithoutBody(reportedContentLength?: number): FakeResponse {
        this.finished = true;
        this.endedWithoutBody = true;
        this.reportedLength = reportedContentLength;
        this.resolveDone();
        return this;
    }

    close(): FakeResponse {
        this.closed = true;
        this.abortedHandler?.();
        this.resolveDone();
        return this;
    }

    cork(cb: () => void): FakeResponse {
        cb();
        return this;
    }

    onWritable(handler: (offset: number) => boolean): FakeResponse {
        this.writableHandler = handler;
        return this;
    }

    onAborted(handler: () => void): FakeResponse {
        this.abortedHandler = handler;
        return this;
    }

    onData(handler: (chunk: ArrayBuffer, isLast: boolean) => void): FakeResponse {
        this.dataHandler = handler;
        return this;
    }

    deliver(chunks: string[]): void {
        const buffers = chunks.map((chunk) => Buffer.from(chunk));
        if (buffers.length === 0) {
            this.dataHandler?.(new ArrayBuffer(0), true);
            return;
        }
        buffers.forEach((buffer, index) => {
            const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
            this.dataHandler?.(copy, index === buffers.length - 1);
            // uWS neuters its buffer after the callback returns
            new Uint8Array(copy).fill(0);
        });
    }

    abort(): void {
        this.abortedHandler?.();
        this.resolveDone();
    }
}

class FakeRequest {
    private readonly url: string;
    private readonly query: string;
    private readonly method: string;
    private readonly headers: Record<string, string>;

    constructor(url: string, query: string, method: string, headers: Record<string, string>) {
        this.url = url;
        this.query = query;
        this.method = method;
        this.headers = headers;
    }

    getUrl(): string {
        return this.url;
    }
    getQuery(): string {
        return this.query;
    }
    getMethod(): string {
        return this.method;
    }
    forEach(cb: (key: string, value: string) => void): void {
        for (const [key, value] of Object.entries(this.headers)) cb(key, value);
    }
}

function tick(ms = 0): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

interface DispatchOptions {
    method?: string;
    url: string;
    query?: string;
    headers?: Record<string, string>;
    chunks?: string[];
    deliver?: boolean;
    deliverDelay?: number;
}

async function dispatch(app: App, options: DispatchOptions): Promise<FakeResponse> {
    const res = new FakeResponse();
    const req = new FakeRequest(options.url, options.query ?? "", options.method ?? "GET", options.headers ?? {});
    createUwsHandler(app)(res as unknown as HttpResponse, req as unknown as HttpRequest);
    if (options.chunks && options.deliver !== false) {
        const chunks = options.chunks;
        setTimeout(() => res.deliver(chunks), options.deliverDelay ?? 0);
    }
    await Promise.race([res.done, tick(1000).then(() => Promise.reject(new Error("response timed out")))]);
    await tick(5);
    return res;
}

test("GET routes, query strings and response helpers work over the adapter", async () => {
    const app = new App();
    app.get("/ping", (req, res) => {
        res.json({ pong: req.query.x ?? null });
    });
    const res = await dispatch(app, { url: "/ping", query: "x=1" });
    assert.equal(res.statusLine, "200 OK");
    assert.equal(res.body, JSON.stringify({ pong: "1" }));
    assert.deepEqual(res.headers, [["content-type", "application/json; charset=utf-8"]]);
});

test("POST JSON bodies parse, including zero-length POSTs without onData", async () => {
    const app = new App();
    app.post("/echo", (req, res) => res.send(req.body));
    app.post("/empty", (req, res) => res.send("empty ok"));

    const json = await dispatch(app, {
        method: "POST",
        url: "/echo",
        headers: { "Content-Type": "application/json", "Content-Length": "13" },
        chunks: ['{"a":', "1}"],
    });
    assert.equal(json.statusLine, "200 OK");
    assert.equal(json.body, JSON.stringify({ a: 1 }));

    const empty = await dispatch(app, {
        method: "POST",
        url: "/empty",
        headers: { "Content-Type": "application/json", "Content-Length": "0" },
        chunks: [],
    });
    assert.equal(empty.statusLine, "200 OK");
    assert.equal(empty.body, "empty ok");
});

test("write backpressure waits for drain and onWritable reports whether the drained write succeeded", async () => {
    const app = new App();
    const outcomes: boolean[] = [];
    app.get("/stream", (req, res) => {
        outcomes.push(res.write("a"));
        outcomes.push(res.write("b"));
        let drains = 0;
        res.on("drain", () => {
            drains++;
            if (drains === 1) outcomes.push(res.write("c"));
            else res.end("d");
        });
    });

    const res = new FakeResponse();
    const write = res.write.bind(res);
    let calls = 0;
    res.write = (chunk) => {
        calls++;
        write(chunk);
        return calls !== 2 && calls !== 3;
    };
    createUwsHandler(app)(
        res as unknown as HttpResponse,
        new FakeRequest("/stream", "", "GET", {}) as unknown as HttpRequest,
    );

    assert.deepEqual(outcomes, [true, false]);
    assert.equal(res.finished, false);
    assert.equal(res.writableHandler?.(0), false, "a failed write during drain must return false");
    assert.equal(res.finished, false);
    assert.equal(res.writableHandler?.(0), true);
    await res.done;
    assert.deepEqual(outcomes, [true, false, false]);
    assert.equal(res.body, "abcd");
});

test("callback-style next() and streaming responses finish correctly", async () => {
    const app = new App();
    app.use((req, res, next) => {
        setTimeout(next, 10);
    });
    app.get("/later", (req, res) => res.send("later ok"));
    app.get("/stream", (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("part1");
        setTimeout(() => res.end("part2"), 15);
    });

    const later = await dispatch(app, { url: "/later" });
    assert.equal(later.body, "later ok");

    const stream = await dispatch(app, { url: "/stream" });
    assert.equal(stream.statusLine, "200 OK");
    assert.equal(stream.body, "part1part2");
    assert.deepEqual(stream.headers, [["content-type", "text/plain"]]);
});

test("over-limit chunked bodies return 413 instead of crashing on req.off", async () => {
    const app = new App({ bodyLimit: 3 });
    app.post("/upload", (req, res) => res.send("never"));
    const res = await dispatch(app, {
        method: "POST",
        url: "/upload",
        headers: { "Content-Type": "text/plain", "Transfer-Encoding": "chunked" },
        chunks: ["12", "3456"],
    });
    assert.equal(res.statusLine, "413 Payload Too Large");
    assert.equal(res.body, "Payload Too Large");
});

test("body chunks arriving before an async parser are buffered, not dropped", async () => {
    const app = new App();
    app.use(async (req, res, next) => {
        await tick(15);
        next();
    });
    app.use(multipart());
    app.post("/upload", (req, res) => res.json({ fields: req.body, files: req.files?.length ?? 0 }));

    const body = [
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
    const res = await dispatch(app, {
        method: "POST",
        url: "/upload",
        headers: { "Content-Type": "multipart/form-data; boundary=tigre" },
        chunks: [body.slice(0, 40), body.slice(40)],
    });
    assert.equal(res.statusLine, "200 OK");
    assert.deepEqual(JSON.parse(res.body), { fields: { title: "hello" }, files: 1 });
});

test("static GET streams files and HEAD reports Content-Length without a body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "uws-static-"));
    await writeFile(join(dir, "a.txt"), "hello static file");
    const app = new App();
    app.use(serveStaticFiles(dir));

    const get = await dispatch(app, { url: "/a.txt" });
    assert.equal(get.statusLine, "200 OK");
    assert.equal(get.body, "hello static file");
    assert.deepEqual(get.headers, [["content-type", "text/plain; charset=utf-8"]]);

    const head = await dispatch(app, { method: "HEAD", url: "/a.txt" });
    assert.equal(head.statusLine, "200 OK");
    assert.equal(head.endedWithoutBody, true);
    assert.equal(head.reportedLength, Buffer.byteLength("hello static file"));
    assert.equal(head.body, "");
    assert.deepEqual(head.headers, [["content-type", "text/plain; charset=utf-8"]]);
});

test("response header names are case-insensitive and not duplicated", async () => {
    const app = new App();
    app.get("/headers", (req, res) => {
        res.setHeader("X-Test", "a");
        res.setHeader("x-test", "b");
        res.setHeader("content-type", "application/custom");
        res.send("ok");
    });
    const res = await dispatch(app, { url: "/headers" });
    assert.equal(res.statusLine, "200 OK");
    assert.equal(res.body, "ok");
    assert.deepEqual(res.headers, [
        ["x-test", "b"],
        ["content-type", "application/custom"],
    ]);
});

test("writeHead marks headersSent so a handler that finishes later is not routed to 404", async () => {
    const app = new App();
    let sentAfterWriteHead = false;
    app.get("/piped", (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        sentAfterWriteHead = res.headersSent;
        setTimeout(() => res.end("piped ok"), 15);
    });

    const res = await dispatch(app, { url: "/piped" });
    assert.equal(sentAfterWriteHead, true);
    assert.equal(res.statusLine, "200 OK");
    assert.equal(res.body, "piped ok");
});

test("request.destroy aborts a pending body read instead of leaving it hanging", async () => {
    let seen: (IncomingMessage & { destroy(error?: Error): unknown }) | undefined;
    let outcome: Promise<string> | undefined;
    const app = {
        handle(req: IncomingMessage) {
            seen = req as IncomingMessage & { destroy(error?: Error): unknown };
            outcome = read(req).then(() => "resolved", (error: Error) => error.message);
            return new Promise<void>(() => {});
        },
    } as unknown as App;

    const res = new FakeResponse();
    createUwsHandler(app)(
        res as unknown as HttpResponse,
        new FakeRequest("/slow", "", "POST", { "content-length": "10" }) as unknown as HttpRequest,
    );
    await tick(5);
    seen?.destroy(new Error("stop"));
    assert.equal(await outcome, "stop");
});

test("client aborts reject in-flight body reads and destroy closes the socket", async () => {
    const app = new App();
    app.post("/slow", (req, res) => res.send("never"));
    const res = new FakeResponse();
    createUwsHandler(app)(
        res as unknown as HttpResponse,
        new FakeRequest("/slow", "", "POST", { "content-length": "10", "content-type": "text/plain" }) as unknown as HttpRequest,
    );
    await tick(5);
    res.abort();
    await tick(20);
    assert.equal(res.closed, false, "an aborted socket is not closed again");
    assert.equal(res.chunks.length, 0);

    const destroyApp = new App();
    destroyApp.get("/destroy", (req, res) => {
        res.destroy();
    });
    const destroyed = await dispatch(destroyApp, { url: "/destroy" });
    assert.equal(destroyed.closed, true);
});
