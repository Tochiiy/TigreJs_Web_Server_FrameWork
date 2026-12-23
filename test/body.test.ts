import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import test from "node:test";
import { limitExceeded, parseBody, read } from "../src/body.ts";

function fakeRequest(headers: Record<string, string> = {}): PassThrough {
    const stream = new PassThrough();
    Object.assign(stream, { headers });
    return stream;
}

test("limitExceeded returns an error carrying the code", () => {
    const error = limitExceeded("too many files", "TOO_MANY_FILES");
    assert.equal(error.message, "too many files");
    assert.equal(error.code, "TOO_MANY_FILES");
});

test("read collects all chunks into one buffer", async () => {
    const stream = fakeRequest();
    stream.write(Buffer.from("caf"));
    stream.write(Buffer.from("é"));
    stream.end();

    const body = await read(stream as unknown as IncomingMessage);
    assert.equal(Buffer.isBuffer(body), true);
    assert.equal(body.toString("utf8"), "café");
});

test("read resolves with an empty buffer once the stream has already ended", async () => {
    const stream = fakeRequest();
    stream.end(Buffer.from("abc"));

    const first = await read(stream as unknown as IncomingMessage);
    assert.equal(first.toString("utf8"), "abc");
    const second = await read(stream as unknown as IncomingMessage);
    assert.equal(second.length, 0);
});

test("read rejects when the stream errors", async () => {
    const stream = fakeRequest();
    const pending = read(stream as unknown as IncomingMessage);
    stream.destroy(new Error("boom"));
    await assert.rejects(pending, /boom/);
});

test("read rejects bodies over the limit, declared or streamed", async () => {
    const declared = fakeRequest({ "content-length": String(100 * 1024 + 1) });
    await assert.rejects(read(declared as unknown as IncomingMessage), { code: "BODY_TOO_LARGE" });

    const streamed = fakeRequest();
    const pending = read(streamed as unknown as IncomingMessage, 8);
    streamed.write(Buffer.from("12345"));
    streamed.end(Buffer.from("6789"));
    await assert.rejects(pending, { code: "BODY_TOO_LARGE" });
});

test("read accepts a body exactly at the custom limit", async () => {
    const stream = fakeRequest({ "content-length": "4" });
    stream.end(Buffer.from("abcd"));

    const body = await read(stream as unknown as IncomingMessage, 4);
    assert.equal(body.toString("utf8"), "abcd");
});

test("parseBody handles json, urlencoded, text and falls back to the raw buffer", () => {
    assert.deepEqual(parseBody(Buffer.from('{"a":1}'), "application/json; charset=utf-8"), { a: 1 });
    assert.deepEqual(parseBody(Buffer.from("[1,2]"), "Application/JSON"), [1, 2]);
    assert.deepEqual(parseBody(Buffer.from("a=1&b=hello%20world"), "application/x-www-form-urlencoded; charset=utf-8"), {
        a: "1",
        b: "hello world",
    });
    assert.equal(parseBody(Buffer.from("hi"), "Text/Plain; charset=utf-8"), "hi");

    const raw = Buffer.from([1, 2, 3]);
    assert.equal(parseBody(raw, "application/octet-stream"), raw);
    assert.equal(parseBody(raw, undefined), raw);
    // empty body is undefined even when the content type would parse as JSON
    assert.equal(parseBody(Buffer.alloc(0), "application/json"), undefined);
});

test("parseBody throws on invalid JSON", () => {
    assert.throws(() => parseBody(Buffer.from("{"), "application/json"), SyntaxError);
});
