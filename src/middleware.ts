import { LIMIT, parseBody, read } from "./body.ts";
import type { Middleware } from "./chain.ts";

// reads and parses req.body before later middleware and route handlers run
export function bodyParser({ limit = LIMIT }: { limit?: number } = {}): Middleware {
    return async (req, res, next) => {
        // GET and HEAD don't carry a body we parse; an already-parsed body is left alone
        if (req.method === "GET" || req.method === "HEAD" || req.body !== undefined) {
            next();
            return;
        }

        // multipart() needs the raw stream, so leave multipart bodies for it
        if (req.headers["content-type"]?.trim().toLowerCase().startsWith("multipart/")) {
            next();
            return;
        }

        try {
            req.body = parseBody(await read(req, limit), req.headers["content-type"]);
            next();
        } catch (error) {
            if (error instanceof Error) {
                // BODY_TOO_LARGE becomes 413, anything else (bad json, stream error) 400
                Object.assign(error, { status: "code" in error && error.code === "BODY_TOO_LARGE" ? 413 : 400 });
            }
            next(error);
        }
    };
}

// logs method, url, status and duration once the response finishes
export function logger({ log = console.log }: { log?: (line: string) => void } = {}): Middleware {
    return (req, res, next) => {
        const started = process.hrtime.bigint();

        res.on("finish", () => {
            const ms = Number(process.hrtime.bigint() - started) / 1e6;
            log(`${req.method} ${req.url} ${res.statusCode} ${ms.toFixed(1)}ms`);
        });
        next();
    };
}
