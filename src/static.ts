import { once } from "node:events";
import { createReadStream, type Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Middleware } from "./chain.ts";

const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
};

// keeps the root itself and anything beneath it, but not a sibling like "/public-evil"
function inside(base: string, file: string): boolean {
    const prefix = base.endsWith(sep) ? base : base + sep;
    return file === base || file.startsWith(prefix);
}

// serves files under root for GET/HEAD requests, falling through to routes and 404 when absent
export function serveStaticFiles(root: string, { index = "index.html" }: { index?: string } = {}): Middleware {
    const base = resolve(root);

    return async (req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
            next();
            return;
        }

        let wanted: string;
        try {
            wanted = decodeURIComponent(req.path);
        } catch {
            next();
            return;
        }

        const full = join(base, wanted);
        // like Express serve-static's default: dotfiles and dot-directories are never served
        if (!inside(base, full) || wanted.split(/[\\/]/).some((part) => part.startsWith("."))) {
            next();
            return;
        }

        let file = full;
        let info: Stats;
        try {
            info = await stat(file);
            if (info.isDirectory()) {
                file = join(file, index);
                info = await stat(file);
            }
            if (!info.isFile()) {
                next();
                return;
            }
            // follow symlinks and make sure the real target is still under the root
            const realBase = await realpath(base);
            const realFile = await realpath(file);
            if (!inside(realBase, realFile)) {
                next();
                return;
            }
            file = realFile;
        } catch {
            next();
            return;
        }

        // wait for the file to open before sending 200 so a race still falls through cleanly
        const stream = createReadStream(file);
        try {
            await once(stream, "open");
        } catch {
            next();
            return;
        }

        res.writeHead(200, {
            "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
            "Content-Length": info.size,
        });

        if (req.method === "HEAD") {
            stream.destroy();
            res.end();
            return;
        }

        try {
            await pipeline(stream, res);
        } catch (error) {
            // headers are already out; drop the connection unless the client already went away
            if (!res.destroyed) console.error(error);
            res.destroy();
        }
    };
}
