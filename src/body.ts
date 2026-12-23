import type { IncomingMessage } from "node:http";

export const LIMIT = 100 * 1024;

// error factory for size limits; code lets middleware map it to a status
export function limitExceeded<C extends string>(message: string, code: C): Error & { code: C } {
    return Object.assign(new Error(message), { code });
}

function tooLarge(): Error & { code: "BODY_TOO_LARGE" } {
    return limitExceeded("Body is too large", "BODY_TOO_LARGE");
}

// collect the whole request body into one buffer, up to max bytes
export function read(req: IncomingMessage, max: number = LIMIT): Promise<Buffer> {
    // a consumed stream will never emit "end" again, so reading it twice would hang forever
    if (req.readableEnded) return Promise.resolve(Buffer.alloc(0));

    // fail fast when the client declares a body over the limit
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > max) {
        return Promise.reject(tooLarge());
    }

    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;

        const onData = (chunk: Buffer) => {
            size += chunk.length;
            // enforce on real bytes too: chunked requests have no content-length
            if (size > max) {
                req.off("data", onData);
                req.resume();
                reject(tooLarge());
                return;
            }
            chunks.push(chunk);
        };

        req.on("data", onData);
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

// "application/json; charset=utf-8" -> "application/json"
function mediaType(header: string | undefined): string {
    return (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function urlencoded(raw: string): Record<string, string> {
    return Object.fromEntries(new URLSearchParams(raw));
}

export function parseBody(buffer: Buffer, contentType: string | undefined): unknown {
    // no bytes means no body to parse, whatever the content type claims
    if (buffer.length === 0) return undefined;

    const type = mediaType(contentType);

    if (type === "application/json") {
        return JSON.parse(buffer.toString("utf8"));
    }

    if (type === "application/x-www-form-urlencoded") {
        return urlencoded(buffer.toString("utf8"));
    }

    if (type.startsWith("text/")) {
        return buffer.toString("utf8");
    }

    return buffer;
}
