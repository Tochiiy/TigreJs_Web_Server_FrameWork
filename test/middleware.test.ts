import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import test from "node:test";
import { run, type Middleware } from "../src/chain.ts";
import { bodyParser, logger } from "../src/middleware.ts";
import { multipart, safeFilename, type MultipartFile, type MultipartOptions } from "../src/multipart.ts";
import type { Request } from "../src/router.ts";

function fakeRequest(method: string, headers: Record<string, string> = {}): PassThrough {
    const stream = new PassThrough();
    Object.assign(stream, { method, headers });
    return stream;
}

function multipartBody(boundary: string, parts: { headers: string; content: string }[]): Buffer {
    const chunks = parts.flatMap((part) => [
        Buffer.from(`--${boundary}\r\n${part.headers}\r\n\r\n`),
        Buffer.from(part.content),
        Buffer.from("\r\n"),
    ]);
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return Buffer.concat(chunks);
}

function fakeResponse(): ServerResponse {
    return { writableEnded: false } as unknown as ServerResponse;
}

test("bodyParser reads and parses a json body", async () => {
    const stream = fakeRequest("POST", { "content-type": "application/json" });
    stream.end('{"a":1}');
    const req = stream as unknown as Request;
    const layers: Middleware[] = [bodyParser()];

    await run(layers, req, fakeResponse());
    assert.deepEqual(req.body, { a: 1 });
});

test("bodyParser skips GET and enforces a custom limit", async () => {
    const get = { method: "GET", headers: {} } as unknown as Request;
    await run([bodyParser()], get, fakeResponse());
    assert.equal(get.body, undefined);

    const stream = fakeRequest("POST", { "content-type": "text/plain", "content-length": "9" });
    stream.end("123456789");
    await assert.rejects(
        run([bodyParser({ limit: 8 })], stream as unknown as Request, fakeResponse()),
        (error: unknown) => error instanceof Error && "status" in error && error.status === 413,
    );
});

test("bodyParser marks invalid json errors with status 400", async () => {
    const stream = fakeRequest("POST", { "content-type": "application/json" });
    stream.end("{");
    await assert.rejects(
        run([bodyParser()], stream as unknown as Request, fakeResponse()),
        (error: unknown) => error instanceof SyntaxError && "status" in error && error.status === 400,
    );
});

test("bodyParser skips a request that already has a parsed body", async () => {
    const req = { method: "POST", headers: { "content-type": "application/json" }, body: { a: 1 } } as unknown as Request;
    await run([bodyParser()], req, fakeResponse());
    assert.deepEqual(req.body, { a: 1 });
});

test("multipart parses fields and files into req.body, req.files and req.file", async () => {
    const boundary = "tigre";
    const body = multipartBody(boundary, [
        { headers: 'Content-Disposition: form-data; name="title"', content: "hello" },
        {
            headers: 'Content-Disposition: form-data; name="file"; filename="../../hello.txt"\r\nContent-Type: text/plain',
            content: "file bytes",
        },
    ]);
    const stream = fakeRequest("POST", { "content-type": `multipart/form-data; boundary="${boundary}"` });
    stream.end(body);
    const req = stream as unknown as Request;

    await run([multipart()], req, fakeResponse());

    assert.deepEqual({ ...(req.body as Record<string, string>) }, { title: "hello" });
    assert.equal(req.files?.length, 1);
    const file: MultipartFile | undefined = req.files?.[0];
    assert.equal(file?.field, "file");
    assert.equal(file?.filename, "hello.txt");
    assert.equal(file?.clientName, "../../hello.txt");
    assert.equal(file?.type, "text/plain");
    assert.equal(file?.size, 10);
    assert.equal(file?.bytes.toString("utf8"), "file bytes");
    assert.equal(req.file, file);
});

test("multipart enforces count and size limits on fields and files", async () => {
    const boundary = "tigre";
    const filePart = (name: string, content = "123456") => ({
        headers: `Content-Disposition: form-data; name="${name}"; filename="../../a.txt"`,
        content,
    });
    const fieldPart = (name: string, content: string) => ({
        headers: `Content-Disposition: form-data; name="${name}"`,
        content,
    });
    const runMultipart = (parts: { headers: string; content: string }[], options: MultipartOptions = {}) => {
        const body = multipartBody(boundary, parts);
        const stream = fakeRequest("POST", {
            "content-type": `multipart/form-data; boundary=${boundary}`,
            "content-length": String(body.length),
        });
        stream.end(body);
        return run([multipart(options)], stream as unknown as Request, fakeResponse());
    };
    const limited = (code: string) => (error: unknown) =>
        error instanceof Error && "code" in error && error.code === code && "status" in error && error.status === 413;

    await assert.rejects(runMultipart([filePart("a"), filePart("b")], { maxFiles: 1 }), limited("TOO_MANY_FILES"));
    await assert.rejects(runMultipart([filePart("a")], { maxFileSize: 5 }), limited("FILE_TOO_LARGE"));
    await assert.rejects(runMultipart([fieldPart("a", "1"), fieldPart("b", "2")], { maxFields: 1 }), limited("TOO_MANY_FIELDS"));

    // an exact-size file and overwriting an existing field stay within the limits
    const body = multipartBody(boundary, [
        fieldPart("a", "1"),
        fieldPart("a", "2"),
        filePart("doc", "12345"),
    ]);
    const stream = fakeRequest("POST", {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": String(body.length),
    });
    stream.end(body);
    const req = stream as unknown as Request;
    await run([multipart({ maxFields: 1, maxFileSize: 5 })], req, fakeResponse());
    assert.deepEqual({ ...(req.body as Record<string, string>) }, { a: "2" });
    assert.equal(req.file?.filename, "a.txt");
    assert.equal(req.file?.clientName, "../../a.txt");
});

test("safeFilename strips paths, dotfiles and control characters", () => {
    assert.equal(safeFilename("C:\\Users\\me\\.env"), "env");
    assert.equal(safeFilename("../../evil.txt"), "evil.txt");
    assert.equal(safeFilename("bad\u0000name\n.txt"), "badname.txt");
    assert.equal(safeFilename("..."), "upload");
    assert.equal(safeFilename("", "file"), "file");
    assert.equal(safeFilename("a".repeat(300)).length, 255);
});

test("multipart skips other content types and enforces a custom limit after bodyParser", async () => {
    const plain = fakeRequest("POST", { "content-type": "application/json" });
    plain.end("{}");
    const req = plain as unknown as Request;
    await run([multipart()], req, fakeResponse());
    assert.equal(req.body, undefined);
    assert.equal(req.files, undefined);

    const boundary = "tigre";
    const body = multipartBody(boundary, [
        { headers: 'Content-Disposition: form-data; name="title"', content: "hello" },
    ]);
    const stream = fakeRequest("POST", {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": String(body.length),
    });
    stream.end(body);
    await assert.rejects(
        run([bodyParser(), multipart({ limit: 8 })], stream as unknown as Request, fakeResponse()),
        (error: unknown) => error instanceof Error && "status" in error && error.status === 413,
    );
});

test("multipart handles LF-only bodies", async () => {
    const body = Buffer.from('--b\nContent-Disposition: form-data; name="a"\n\n1\n--b--\n');
    const stream = fakeRequest("POST", { "content-type": "multipart/form-data; boundary=b" });
    stream.end(body);
    const req = stream as unknown as Request;

    await run([multipart()], req, fakeResponse());
    assert.deepEqual({ ...(req.body as Record<string, string>) }, { a: "1" });
});

test("logger logs method, url, status and duration when the response finishes", async () => {
    const lines: string[] = [];
    const res = Object.assign(new EventEmitter(), { statusCode: 201, writableEnded: false }) as unknown as ServerResponse;
    const req = { method: "GET", url: "/ping?x=1" } as unknown as Request;

    await run([logger({ log: (line) => lines.push(line) })], req, res);
    assert.deepEqual(lines, []);

    (res as unknown as EventEmitter).emit("finish");
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /^GET \/ping\?x=1 201 \d+\.\d+ms$/);
});
