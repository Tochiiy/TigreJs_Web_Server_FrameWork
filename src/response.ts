import { ServerResponse } from "node:http";
import type { App } from "./app.ts";

declare module "node:http" {
    interface ServerResponse {
        app?: App;
        send(body: unknown): void;
        json(body: unknown): void;
        status(code: number): ServerResponse;
        redirect(location: string, code?: number): void;
        render(name: string, locals?: Record<string, unknown>): Promise<void>;
    }
}

// response prototype with helper methods layered on top of node's own
export const response = Object.create(ServerResponse.prototype) as ServerResponse;

response.send = function send(this: ServerResponse, body: unknown): void {
    let payload: string | Buffer;
    let type = "text/plain; charset=utf-8";

    if (Buffer.isBuffer(body)) {
        payload = body;
        type = "application/octet-stream";
    } else if (typeof body === "object" && body !== null) {
        payload = JSON.stringify(body);
        type = "application/json; charset=utf-8";
    } else {
        payload = String(body);
        if (/^\s*</.test(payload)) {
            type = "text/html; charset=utf-8";
        }
    }

    this.writeHead(this.statusCode, {
        "Content-Type": this.getHeader("Content-Type") ?? type,
        "Content-Length": Buffer.byteLength(payload),
    });
    this.end(payload);
};

response.json = function json(this: ServerResponse, body: unknown): void {
    this.setHeader("Content-Type", "application/json; charset=utf-8");
    this.send(JSON.stringify(body));
};

response.status = function status(this: ServerResponse, code: number): ServerResponse {
    this.statusCode = code;
    return this;
};

response.redirect = function redirect(this: ServerResponse, location: string, code: number = 302): void {
    this.writeHead(code, { Location: location, "Content-Length": 0 });
    this.end();
};

// renders with the app's view engine and sends HTML; handlers should await this before returning
response.render = async function render(
    this: ServerResponse,
    name: string,
    locals: Record<string, unknown> = {},
): Promise<void> {
    if (!this.app) throw new Error("render() needs an App response");
    const html = await this.app.render(name, locals);
    this.setHeader("Content-Type", "text/html; charset=utf-8");
    this.send(html);
};