import type { IncomingMessage, ServerResponse } from "node:http";
import { run, type Middleware, type NextFunction } from "./chain.ts";
import type { MultipartFile } from "./multipart.ts";

// http methods the router knows how to match
export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof METHODS)[number];

// values captured from :params in the path, e.g. { id: "42" }
export type RouteParams = Record<string, string>;

// incoming request plus the url parts attached before routing
export interface Request extends IncomingMessage {
    path: string;
    query: Record<string, string>;
    // parsed body, set for matched routes whose method can carry one
    body?: unknown;
    // path prefix stripped by a mounted app.use(prefix, ...) layer
    baseUrl?: string;
    // populated by Router.handle when a route with :params matches
    params?: RouteParams;
    // populated by multipart() for multipart/form-data requests
    files?: MultipartFile[];
    file?: MultipartFile;
}

// receives the request, the response and the captured params
export type RouteHandler = (req: Request, res: ServerResponse, params: RouteParams) => void | Promise<void>;

export interface Route {
    method: HttpMethod;
    path: string;
    handlers: RouteHandler[];
}

// a matched route plus the params taken from the url
export interface RouteMatch {
    route: Route;
    params: RouteParams;
}

// "/users/42/" -> ["users", "42"]; empty segments are kept so "//users" never matches "/users"
function splitPath(path: string): string[] {
    if (path === "/") return [];
    const trimmed = path.startsWith("/") ? path.slice(1) : path;
    const withoutTrailing = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
    return withoutTrailing.split("/").map(safeDecode);
}

// keep the raw text for malformed escapes like "%E0%A4%A" instead of throwing
function safeDecode(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

export class Router {
    private routes: Route[] = [];

    // one method per http verb, all stored through add()
    get(path: string, ...handlers: RouteHandler[]): this {
        return this.register("GET", path, handlers);
    }

    post(path: string, ...handlers: RouteHandler[]): this {
        return this.register("POST", path, handlers);
    }

    put(path: string, ...handlers: RouteHandler[]): this {
        return this.register("PUT", path, handlers);
    }

    patch(path: string, ...handlers: RouteHandler[]): this {
        return this.register("PATCH", path, handlers);
    }

    delete(path: string, ...handlers: RouteHandler[]): this {
        return this.register("DELETE", path, handlers);
    }

    head(path: string, ...handlers: RouteHandler[]): this {
        return this.register("HEAD", path, handlers);
    }

    options(path: string, ...handlers: RouteHandler[]): this {
        return this.register("OPTIONS", path, handlers);
    }

    private register(method: HttpMethod, path: string, handlers: RouteHandler[]): this {
        this.add(method, path, handlers);
        return this;
    }

    // layer shape: mount a router with app.use(router) and decline unmatched paths
    async handle(req: Request, res: ServerResponse, next: NextFunction): Promise<void> {
        const match = this.find(req.method as HttpMethod, req.path);
        if (!match) {
            next();
            return;
        }

        req.params = match.params;
        const layers: Middleware[] = match.route.handlers.map((handler) => async (req, res, next) => {
            await handler(req, res, match.params);
            if (res.writableEnded || res.destroyed) return;
            // headers already went out: the handler is still streaming, so wait instead of declining to 404
            if (res.headersSent) {
                await new Promise<void>((resolve) => {
                    const done = () => {
                        res.off("finish", done);
                        res.off("close", done);
                        resolve();
                    };
                    res.once("finish", done);
                    res.once("close", done);
                });
                return;
            }
            next();
        });

        try {
            await run(layers, req, res);
        } catch (error) {
            next(error);
            return;
        }

        // every handler declined without answering, so the next router or 404 gets a turn
        if (!res.writableEnded && !res.headersSent && !res.destroyed) next();
    }

    add(method: HttpMethod, path: string, handlers: RouteHandler[]): void {
        // the first matching route wins, so a duplicate would never run
        if (this.routes.some((route) => route.method === method && route.path === path)) {
            throw new Error(`Route ${method} ${path} is already registered`);
        }
        this.routes.push({ method, path, handlers });
    }

    // first route that matches both method and path wins
    find(method: HttpMethod, path: string): RouteMatch | undefined {
        const segments = splitPath(path);

        for (const route of this.routes) {
            if (route.method !== method) continue;

            const params = this.match(route, segments);
            if (params !== undefined) return { route, params };
        }

        return undefined;
    }

    // checks one route against the url segments, returns its params on match
    private match(route: Route, segments: string[]): RouteParams | undefined {
        const pattern = splitPath(route.path);
        if (pattern.length !== segments.length) return undefined;

        const params: RouteParams = {};
        for (const [i, token] of pattern.entries()) {
            const segment = segments[i] ?? "";

            // ":name" captures the whole segment, everything else must match exactly
            if (token.startsWith(":") && token.length > 1) {
                // an empty segment is not a param value, so /users//42 does not match /users/:id
                if (segment === "") return undefined;
                params[token.slice(1)] = segment;
            } else if (token !== segment) {
                return undefined;
            }
        }

        return params;
    }
}
