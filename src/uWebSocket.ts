import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { HttpRequest, HttpResponse, TemplatedApp } from "uWebSockets.js";
import type { App } from "./app.ts";

type Listener = (...args: any[]) => void;

// uWebSockets.js is native and optional at import time, so only load it when this transport starts
function loadUws(): typeof import("uWebSockets.js") {
    return createRequire(import.meta.url)("uWebSockets.js") as typeof import("uWebSockets.js");
}

// the parser only calls onData with the body when a length or chunked framing was declared
function hasRequestBody(headers: Record<string, string>): boolean {
    return headers["transfer-encoding"] !== undefined || headers["content-length"] !== undefined;
}

function requestFrom(uwsReq: HttpRequest, uwsRes: HttpResponse, method: string) {
    // uWS reuses its request object after this handler returns, so every field is copied now
    const query = uwsReq.getQuery();
    const url = uwsReq.getUrl() + (query ? `?${query}` : "");
    const headers: Record<string, string> = {};
    uwsReq.forEach((key, value) => {
        headers[key.toLowerCase()] = value;
    });

    const dataListeners: Array<(chunk: Buffer) => void> = [];
    const endListeners: Array<() => void> = [];
    const errorListeners: Array<(error: Error) => void> = [];
    const pending: Buffer[] = [];
    let flowing = false;
    let ended = !hasRequestBody(headers);
    let endedEmitted = false;
    let flushQueued = false;
    let aborted = false;
    let abortError: Error | undefined;
    let readableEnded = false;

    const emitEnd = (): void => {
        if (endedEmitted || aborted) return;
        endedEmitted = true;
        readableEnded = true;
        for (const listener of endListeners.splice(0)) listener();
    };

    const flush = (): void => {
        flushQueued = false;
        if (aborted) return;
        while (pending.length > 0) {
            if (dataListeners.length === 0) {
                // a listener that left (e.g. body limit hit) means nobody wants the rest
                if (flowing) pending.length = 0;
                break;
            }
            const chunk = pending.shift();
            if (!chunk) break;
            for (const listener of [...dataListeners]) {
                if (aborted) return;
                listener(chunk);
            }
        }
        if (ended && pending.length === 0) emitEnd();
    };

    const maybeFlush = (): void => {
        if (flushQueued || aborted) return;
        if (pending.length > 0 && dataListeners.length === 0) return;
        if (pending.length === 0 && !ended) return;
        if (dataListeners.length === 0 && (pending.length > 0 || endListeners.length === 0)) return;
        flushQueued = true;
        queueMicrotask(flush);
    };

    const request = {
        url,
        method,
        headers,
        get readableEnded(): boolean {
            return readableEnded;
        },
        on(event: string, listener: Listener) {
            if (event === "data") {
                dataListeners.push(listener as (chunk: Buffer) => void);
                flowing = true;
                maybeFlush();
            } else if (event === "end") {
                endListeners.push(listener as () => void);
                maybeFlush();
            } else if (event === "error") {
                errorListeners.push(listener as (error: Error) => void);
                // the stream may already have been aborted before this listener arrived
                if (aborted && abortError) queueMicrotask(() => (listener as (error: Error) => void)(abortError as Error));
            }
            return request;
        },
        off(event: string, listener: Listener) {
            const remove = <T extends Listener>(list: T[]): void => {
                const index = list.indexOf(listener as T);
                if (index !== -1) list.splice(index, 1);
            };
            if (event === "data") remove(dataListeners);
            else if (event === "end") remove(endListeners);
            else if (event === "error") remove(errorListeners);
            return request;
        },
        removeListener(event: string, listener: Listener) {
            return request.off(event, listener);
        },
        pause() {
            return request;
        },
        resume() {
            flowing = true;
            maybeFlush();
            return request;
        },
        // a stopped request stream rejects pending reads and drops later chunks; no socket close
        destroy(error: Error = new Error("request destroyed")) {
            request.abort(error);
            return request;
        },
        abort(error: Error) {
            if (aborted) return;
            aborted = true;
            abortError = error;
            pending.length = 0;
            for (const listener of errorListeners.splice(0)) listener(error);
            dataListeners.length = 0;
            endListeners.length = 0;
        },
    };

    // onData must be attached synchronously; uWS hands chunks to the callback and neuters them on return
    uwsRes.onData((chunk, isLast) => {
        if (aborted) return;
        if (chunk.byteLength > 0) {
            const copy = Buffer.from(new Uint8Array(chunk));
            if (!(flowing && dataListeners.length === 0)) pending.push(copy);
        }
        if (isLast) ended = true;
        maybeFlush();
    });

    return { request, abort: (error: Error) => request.abort(error) };
}

interface AdapterResponse {
    statusCode: number;
    writableEnded: boolean;
    destroyed: boolean;
    readonly headersSent: boolean;
    readonly writable: boolean;
    readonly writableFinished: boolean;
    setHeader(name: string, value: unknown): AdapterResponse;
    getHeader(name: string): string | undefined;
    removeHeader(name: string): AdapterResponse;
    writeHead(status: number, headersOrMessage?: string | Record<string, unknown>, headers?: Record<string, unknown>): AdapterResponse;
    write(chunk: string | Uint8Array): boolean;
    end(body?: string | Uint8Array): AdapterResponse;
    destroy(error?: unknown): AdapterResponse;
    on(event: string, listener: Listener): AdapterResponse;
    once(event: string, listener: Listener): AdapterResponse;
    off(event: string, listener: Listener): AdapterResponse;
    removeListener(event: string, listener: Listener): AdapterResponse;
    emit(event: string, ...args: unknown[]): boolean;
}

function responseFrom(uwsRes: HttpResponse, method: string, onAbort: () => void): AdapterResponse {
    // unlike node:http, header names must be matched without regard to case
    const headers = new Map<string, string>();
    const listeners = new Map<string, Array<{ fn: Listener; once: boolean }>>();
    const isHead = method === "HEAD";
    let statusMessage: string | undefined;
    let headSent = false;
    let headDeclared = false;
    let chunked = false;
    let aborted = false;
    let waitingForDrain = false;
    let drainFailed = false;

    const addListener = (event: string, listener: Listener, once: boolean): void => {
        const list = listeners.get(event);
        if (list) list.push({ fn: listener, once });
        else listeners.set(event, [{ fn: listener, once }]);
    };

    const removeListener = (event: string, listener: Listener): void => {
        const list = listeners.get(event);
        if (!list) return;
        const index = list.findIndex((entry) => entry.fn === listener);
        if (index !== -1) list.splice(index, 1);
    };

    const emit = (event: string, ...args: unknown[]): boolean => {
        const list = listeners.get(event);
        if (!list || list.length === 0) return false;
        for (const entry of [...list]) {
            if (entry.once) removeListener(event, entry.fn);
            entry.fn(...args);
        }
        return true;
    };

    const applyHeaders = (extra: Record<string, unknown>): void => {
        for (const [key, value] of Object.entries(extra)) {
            if (value !== undefined) headers.set(key.toLowerCase(), String(value));
        }
    };

    const sendHead = (): void => {
        if (headSent) return;
        headSent = true;
        const text = statusMessage ?? STATUS_CODES[res.statusCode] ?? "";
        uwsRes.writeStatus(text ? `${res.statusCode} ${text}` : String(res.statusCode));
        // uWS writes Content-Length itself; sending ours too would duplicate the header
        for (const [key, value] of headers) {
            if (key === "content-length") continue;
            uwsRes.writeHeader(key, value);
        }
    };

    const res: AdapterResponse = {
        statusCode: 200,
        writableEnded: false,
        destroyed: false,

        get headersSent() {
            return headSent || headDeclared;
        },
        get writable() {
            return !res.writableEnded && !aborted && !res.destroyed;
        },
        get writableFinished() {
            return res.writableEnded;
        },

        setHeader(name, value) {
            if (value !== undefined) headers.set(String(name).toLowerCase(), String(value));
            return res;
        },
        getHeader(name) {
            return headers.get(String(name).toLowerCase());
        },
        removeHeader(name) {
            headers.delete(String(name).toLowerCase());
            return res;
        },
        writeHead(status, headersOrMessage, extra) {
            res.statusCode = status;
            headDeclared = true;
            if (typeof headersOrMessage === "string") {
                statusMessage = headersOrMessage;
                if (extra) applyHeaders(extra);
            } else if (headersOrMessage) {
                applyHeaders(headersOrMessage);
            }
            return res;
        },

        write(chunk) {
            if (isHead) return true;
            if (res.writableEnded || aborted || res.destroyed) return false;
            if (chunk.length === 0) return true;
            let ok = true;
            uwsRes.cork(() => {
                sendHead();
                ok = uwsRes.write(chunk);
            });
            chunked = true;
            if (!ok) {
                waitingForDrain = true;
                drainFailed = true;
            }
            return ok;
        },
        end(body = "") {
            if (res.writableEnded || aborted || res.destroyed) return res;
            res.writableEnded = true;
            const last = typeof body === "string" ? body : Buffer.from(body);
            if (isHead) {
                const raw = headers.get("content-length");
                const reported = raw === undefined ? undefined : Number(raw);
                uwsRes.cork(() => {
                    sendHead();
                    if (reported !== undefined && Number.isFinite(reported)) uwsRes.endWithoutBody(reported);
                    else uwsRes.endWithoutBody();
                });
            } else {
                uwsRes.cork(() => {
                    sendHead();
                    if (chunked) {
                        if (last.length > 0) uwsRes.write(last);
                        uwsRes.end();
                    } else {
                        uwsRes.end(last);
                    }
                });
            }
            emit("finish");
            return res;
        },
        destroy(error) {
            if (res.destroyed) return res;
            res.destroyed = true;
            res.writableEnded = true;
            if (error !== undefined) emit("error", error);
            emit("close");
            onAbort();
            if (!aborted) {
                aborted = true;
                uwsRes.close();
            }
            return res;
        },

        on(event, listener) {
            addListener(event, listener, false);
            return res;
        },
        once(event, listener) {
            addListener(event, listener, true);
            return res;
        },
        off(event, listener) {
            removeListener(event, listener);
            return res;
        },
        removeListener(event, listener) {
            removeListener(event, listener);
            return res;
        },
        emit,
    };

    // uWS expects true only if the writes attempted while draining succeeded; false waits for the next writable event
    uwsRes.onWritable(() => {
        if (!waitingForDrain) return true;
        waitingForDrain = false;
        drainFailed = false;
        emit("drain");
        return !drainFailed;
    });

    uwsRes.onAborted(() => {
        if (aborted) return;
        aborted = true;
        waitingForDrain = false;
        res.writableEnded = true;
        res.destroyed = true;
        onAbort();
        emit("close");
    });

    return res;
}

// one request handler for the uWS route; exported so tests can drive it with a stand-in transport
export function createUwsHandler(app: Pick<App, "handle">): (uwsRes: HttpResponse, uwsReq: HttpRequest) => void {
    return (uwsRes, uwsReq) => {
        const method = uwsReq.getMethod().toUpperCase();
        const { request, abort } = requestFrom(uwsReq, uwsRes, method);
        const res = responseFrom(uwsRes, method, () => abort(new Error("request aborted")));
        // uWS does not await handlers; App.handle handles its own errors, this only catches setup failures
        void app.handle(request as unknown as IncomingMessage, res as unknown as ServerResponse).catch((error: unknown) => {
            console.error(error);
            res.destroy();
        });
    };
}

export function listen(app: App, port: number = 3000, callback?: () => void): TemplatedApp {
    const server = loadUws().App();
    server.any("/*", createUwsHandler(app));
    server.listen(Number(port), (token) => {
        if (!token) throw new Error(`could not listen on port ${port}`);
        callback?.();
    });
    return server;
}
