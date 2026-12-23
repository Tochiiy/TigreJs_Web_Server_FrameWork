import { LIMIT, limitExceeded, read } from "./body.ts";
import type { Middleware } from "./chain.ts";

export interface MultipartFile {
    field: string;
    filename: string;
    // raw client-supplied name; escape before showing it, never use it as a path
    clientName: string;
    type: string;
    size: number;
    bytes: Buffer;
}

export interface MultipartOptions {
    maxFiles?: number;
    maxFields?: number;
    maxFileSize?: number;
}

// size and count limits are 413; malformed or stream errors stay 400
const limitCodes = new Set(["BODY_TOO_LARGE", "TOO_MANY_FIELDS", "TOO_MANY_FILES", "FILE_TOO_LARGE"]);

// keeps only the base name of an upload, dropping paths, dotfiles and control characters
export function safeFilename(name = "", fallback = "upload"): string {
    const last = String(name).split(/[/\\]/).pop() ?? "";

    const cleaned = last
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/^\.+/, "")
        .trim();

    return cleaned === "" ? fallback : cleaned.slice(0, 255);
}

// pulls the boundary out of "multipart/form-data; boundary=..." or quoted version
export function boundaryOf(contentType = ""): string | null {
    const match = /;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!match) return null;
    const boundary = (match[1] ?? match[2] ?? "").trim();
    return boundary || null;
}

// one part's headers are ordinary HTTP headers
function headersOf(block: string): Record<string, string> {
    const headers: Record<string, string> = Object.create(null);
    for (const line of block.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    return headers;
}

function dispositionOf(value: string): { name?: string; filename?: string } {
    const name = /;\s*name="([^"]*)"/i.exec(value);
    const filename = /;\s*filename="([^"]*)"/i.exec(value);
    return { name: name?.[1], filename: filename?.[1] };
}

export function parse(
    body: Buffer,
    boundary: string,
    { maxFiles = 10, maxFields = 100, maxFileSize = Infinity }: MultipartOptions = {},
): { fields: Record<string, string>; files: MultipartFile[] } {
    const separator = Buffer.from(`--${boundary}`);
    const fields: Record<string, string> = Object.create(null);
    const files: MultipartFile[] = [];

    // shortcut: scans for the boundary anywhere in the data; upgrade to a streaming parser if binary files can contain boundary-like bytes
    let at = body.indexOf(separator);
    while (at !== -1) {
        const after = at + separator.length;
        // "--boundary--" closes the body
        if (body[after] === 0x2d && body[after + 1] === 0x2d) break;

        // skip the CRLF (or LF) ending the boundary line
        let start = after;
        if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
        else if (body[start] === 0x0a) start += 1;
        else break;

        const next = body.indexOf(separator, start);
        if (next === -1) break;

        // drop the line break before the next boundary
        let end = next;
        if (body[end - 1] === 0x0a) end -= 1;
        if (body[end - 1] === 0x0d) end -= 1;

        const raw = body.subarray(start, end);
        let headerEnd = raw.indexOf("\r\n\r\n");
        let bodyStart = headerEnd + 4;
        if (headerEnd === -1) {
            headerEnd = raw.indexOf("\n\n");
            bodyStart = headerEnd + 2;
        }
        if (headerEnd === -1) {
            at = next;
            continue;
        }

        const headers = headersOf(raw.subarray(0, headerEnd).toString("utf8"));
        const { name, filename } = dispositionOf(headers["content-disposition"] ?? "");
        if (!name) {
            at = next;
            continue;
        }

        const content = raw.subarray(bodyStart);
        if (filename === undefined) {
            if (Object.keys(fields).length >= maxFields && !(name in fields)) {
                throw limitExceeded("Too many fields", "TOO_MANY_FIELDS");
            }
            fields[name] = content.toString("utf8");
        } else {
            if (files.length >= maxFiles) {
                throw limitExceeded("Too many files", "TOO_MANY_FILES");
            }
            if (content.length > maxFileSize) {
                throw limitExceeded("File too large", "FILE_TOO_LARGE");
            }

            files.push({
                field: name,
                filename: safeFilename(filename),
                clientName: filename,
                type: headers["content-type"] ?? "application/octet-stream",
                size: content.length,
                bytes: Buffer.from(content),
            });
        }
        at = next;
    }

    return { fields, files };
}

// parses multipart/form-data into req.body (fields), req.files and req.file (first file)
export function multipart({ limit = LIMIT, ...options }: { limit?: number } & MultipartOptions = {}): Middleware {
    return async (req, res, next) => {
        // another multipart() already parsed this request; reading the ended stream again would hang
        if (req.files !== undefined) {
            next();
            return;
        }
        const contentType = req.headers["content-type"] ?? "";
        const boundary = contentType.trim().toLowerCase().startsWith("multipart/") ? boundaryOf(contentType) : null;
        // leave other requests for the other body middleware
        if (!boundary) {
            next();
            return;
        }

        try {
            const { fields, files } = parse(await read(req, limit), boundary, options);
            req.body = fields;
            req.files = files;
            req.file = files[0];
            next();
        } catch (error) {
            if (error instanceof Error) {
                const limited = "code" in error && typeof error.code === "string" && limitCodes.has(error.code);
                Object.assign(error, { status: limited ? 413 : 400 });
            }
            next(error);
        }
    };
}
