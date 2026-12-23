import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import { Router, type Request, type RouteHandler } from "./router.ts";
import { response } from "./response.ts";
import { isErrorHandler, run, type ErrorMiddleware, type Layer, type Middleware, type NextFunction } from "./chain.ts";
import { bodyParser } from "./middleware.ts";
import { views } from "./views.ts";

// routers expose handle(req, res, next) so app.use() can mount them directly
interface Mountable {
    handle(req: Request, res: ServerResponse, next: NextFunction): void | Promise<void>;
}

// "/api/" -> "/api", "/" -> "" so the root prefix matches everything and strips nothing
function normalizePrefix(raw: string): string {
    const withSlash = raw.startsWith("/") ? raw : `/${raw}`;
    return withSlash === "/" ? "" : withSlash.replace(/\/+$/, "");
}

// prefix match on a segment boundary so "/api" does not capture "/apiary"
function matchesPrefix(path: string, prefix: string): boolean {
    return prefix === "" || path === prefix || path.startsWith(prefix + "/");
}

interface PrefixScope {
    restorePath(): void;
    next: NextFunction;
}

function enterPrefix(req: Request, prefix: string, next: NextFunction): PrefixScope | null {
    if (!matchesPrefix(req.path, prefix)) return null;

    const full = req.path;
    const previousBase = req.baseUrl ?? "";
    req.path = full.slice(prefix.length) || "/";
    req.baseUrl = previousBase + prefix;

    let restored = false;
    const restorePath = (): void => {
        if (restored) return;
        restored = true;
        req.path = full;
        req.baseUrl = previousBase;
    };

    return {
        restorePath,
        next: (error?: unknown) => {
            restorePath();
            next(error);
        },
    };
}

// returns a value so the chain waits for async layers, and restores the path on success or failure
function settlePrefix(result: void | Promise<void>, scope: PrefixScope): void | Promise<void> {
    if (result && typeof result.then === "function") {
        return result.then(
            () => scope.restorePath(),
            (reason) => scope.next(reason),
        );
    }
    scope.restorePath();
}

function prefixLayer(prefix: string, layer: Layer): Layer {
    if (isErrorHandler(layer)) {
        return (error: unknown, req: Request, res: ServerResponse, next: NextFunction): void | Promise<void> => {
            const scope = enterPrefix(req, prefix, next);
            if (!scope) {
                next(error);
                return;
            }
            try {
                return settlePrefix(layer(error, req, res, scope.next), scope);
            } catch (thrown) {
                scope.next(thrown);
            }
        };
    }

    return (req: Request, res: ServerResponse, next: NextFunction): void | Promise<void> => {
        const scope = enterPrefix(req, prefix, next);
        if (!scope) {
            next();
            return;
        }
        try {
            return settlePrefix(layer(req, res, scope.next), scope);
        } catch (thrown) {
            scope.next(thrown);
        }
    };
}

function asLayer(thing: Layer | Mountable): Layer {
    if (typeof thing === "function") return thing;
    return (req: Request, res: ServerResponse, next: NextFunction) => thing.handle(req, res, next);
}

// Express-style status: err.status or err.statusCode in the 4xx/5xx range, otherwise 500
function errorStatus(err: unknown): number {
    if (typeof err !== "object" || err === null) return 500;
    const candidate = err as { status?: unknown; statusCode?: unknown };
    const raw = typeof candidate.status === "number" ? candidate.status : candidate.statusCode;
    return typeof raw === "number" && Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500;
}

function errorResponse(err: unknown): { status: number; message: string } {
    const status = errorStatus(err);
    if (status === 413) return { status, message: "Payload Too Large" };
    if (status === 400) return { status, message: "Bad Request" };
    if (status >= 500) return { status, message: "Internal Server Error" };
    // 4xx messages are written for the client; 5xx details stay out of the response
    const message =
        typeof err === "object" && err !== null && "message" in err && typeof err.message === "string" && err.message
            ? err.message
            : STATUS_CODES[status] ?? "Error";
    return { status, message };
}

// sends an error response, or just closes one whose headers already went out
function sendFailure(res: ServerResponse, err: unknown): void {
    if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
    }
    const { status, message } = errorResponse(err);
    res.removeHeader("Content-Type");
    res.status(status).send(message);
}

export class App {
    private router = new Router();
    private middleware: Layer[];
    private settings = new Map<string, unknown>();
    private templates = new Map<string, string>();
    private renderView = views({ settings: this.settings, cache: this.templates });

    constructor({ bodyLimit }: { bodyLimit?: number } = {}) {
        // body parsing runs automatically before any middleware registered with use()
        this.middleware = [bodyParser({ limit: bodyLimit })];
    }

    // middleware calls next() to continue; send a response instead to stop
    use(handler: Middleware): this;
    // 4-arg handlers catch errors from middleware and route handlers
    use(handler: ErrorMiddleware): this;
    // mount a router (or anything shaped like one) before the app's own routes
    use(handler: Mountable): this;
    use(...handlers: Middleware[]): this;
    use(...handlers: (Layer | Mountable)[]): this;
    // mount handlers under a path prefix: /api/users -> /users inside the layer
    use(prefix: string, ...handlers: Middleware[]): this;
    use(prefix: string, ...handlers: (Layer | Mountable)[]): this;
    use(first: string | Layer | Mountable, ...rest: (Layer | Mountable)[]): this {
        if (typeof first === "string") {
            const prefix = normalizePrefix(first);
            for (const thing of rest) {
                this.middleware.push(prefixLayer(prefix, asLayer(thing)));
            }
            return this;
        }
        this.middleware.push(asLayer(first));
        for (const thing of rest) {
            this.middleware.push(asLayer(thing));
        }
        return this;
    }

    // one method per http verb, all stored through the router
    get(path: string, ...handlers: RouteHandler[]): this {
        this.router.get(path, ...handlers);
        return this;
    }

    post(path: string, ...handlers: RouteHandler[]): this {
        this.router.post(path, ...handlers);
        return this;
    }

    put(path: string, ...handlers: RouteHandler[]): this {
        this.router.put(path, ...handlers);
        return this;
    }

    patch(path: string, ...handlers: RouteHandler[]): this {
        this.router.patch(path, ...handlers);
        return this;
    }

    delete(path: string, ...handlers: RouteHandler[]): this {
        this.router.delete(path, ...handlers);
        return this;
    }

    options(path: string, ...handlers: RouteHandler[]): this {
        this.router.options(path, ...handlers);
        return this;
    }

    head(path: string, ...handlers: RouteHandler[]): this {
        this.router.head(path, ...handlers);
        return this;
    }

    // settings are a plain map: "views" is the template directory, "view engine" the render function
    set(key: string, value: unknown): this {
        this.settings.set(key, value);
        return this;
    }

    // returns the rendered template; res.render() calls this and sends the result as HTML
    render(name: string, locals: Record<string, unknown> = {}): Promise<string> {
        return this.renderView(name, locals);
    }

    // runs for every request, from node:http or another transport that provides the same shapes
    handle = async (req: IncomingMessage, res: ServerResponse) => {
        const request = req as Request;
        // helper methods like res.send() available for every response, including 400/404
        Object.setPrototypeOf(res, response);
        res.app = this;

        // split the raw target like Express does: "//host/x" stays a path and ".." is not resolved away
        const raw = request.url ?? "/";
        const mark = raw.indexOf("?");
        request.path = mark === -1 ? raw : raw.slice(0, mark);
        request.query = mark === -1 ? {} : Object.fromEntries(new URLSearchParams(raw.slice(mark + 1)));
        request.baseUrl = "";

        // error handlers go last, like Express: they catch any failure once, in registration order
        const normal: Middleware[] = [];
        const errors: ErrorMiddleware[] = [];
        for (const layer of this.middleware) {
            if (isErrorHandler(layer)) errors.push(layer);
            else normal.push(layer);
        }
        // middleware runs in order, then the router, then error handlers, then 404
        const routerLayer: Middleware = (req, res, next) => this.router.handle(req, res, next);
        const notFound: Middleware = (req, res) => {
            res.status(404).send(`Cannot ${req.method} ${req.url}`);
        };

        try {
            await run([...normal, routerLayer, ...errors, notFound], request, res);
        } catch (err) {
            const { status } = errorResponse(err);
            // client mistakes like bad JSON are not server faults; only 5xx gets a stack trace
            if (status >= 500) console.error(err);
            sendFailure(res, err);
        }
    };

    // resolves once the server is listening, rejects if the port cannot be bound
    async createServer(port: number = 3000) {
        const server = createServer(this.handle);
        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => reject(err);
            server.once("error", onError);
            server.listen(port, () => {
                server.off("error", onError);
                // keep post-listen errors logged instead of crashing the process
                server.on("error", (err) => console.error(err));
                resolve();
            });
        });
        return server;
    }
}
