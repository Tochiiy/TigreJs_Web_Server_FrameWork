import type { ServerResponse } from "node:http";
import type { Request } from "./router.ts";

// a middleware calls next() to continue; returning without calling it stops the chain
export type NextFunction = (error?: unknown) => void;

export type Middleware = (req: Request, res: ServerResponse, next: NextFunction) => void | Promise<void>;

// error handlers take 4 args so run can tell them apart by arity, like Express
export type ErrorMiddleware = (error: unknown, req: Request, res: ServerResponse, next: NextFunction) => void | Promise<void>;

export type Layer = Middleware | ErrorMiddleware;

export function isErrorHandler(layer: Layer): layer is ErrorMiddleware {
    return layer.length === 4;
}

// runs layers in order; errors skip normal layers and go to the next error handler
export function run(layers: Layer[], req: Request, res: ServerResponse, initialError?: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
        let index = 0;

        const advance = (errored: boolean, error?: unknown): void => {
            let layer: Layer | undefined;
            while ((layer = layers[index++]) !== undefined) {
                if (isErrorHandler(layer) === errored) break;
            }

            if (!layer) {
                if (errored) reject(error);
                else resolve();
                return;
            }

            let continued = false;
            let stopWaiting: (() => void) | undefined;

            const proceed = (err?: unknown): void => {
                if (continued) return;
                continued = true;
                stopWaiting?.();
                stopWaiting = undefined;
                // Express-style: only null, undefined and false mean "no error"
                const failed = err !== undefined && err !== null && err !== false;
                advance(failed, failed ? err : undefined);
            };

            const stop = (): void => {
                if (continued) return;
                continued = true;
                stopWaiting = undefined;
                // an error handler that neither calls next() nor ends the response leaves it unhandled
                if (errored && !res.writableEnded) reject(error);
                else resolve();
            };

            // callback-style layer returned without next(): wait for next() or for the response to end
            const wait = (): void => {
                if (res.writableEnded) {
                    stop();
                    return;
                }
                const done = (): void => {
                    stopWaiting?.();
                    stopWaiting = undefined;
                    stop();
                };
                stopWaiting = () => {
                    res.off("finish", done);
                    res.off("close", done);
                };
                res.once("finish", done);
                res.once("close", done);
            };

            try {
                const result = isErrorHandler(layer)
                    ? layer(error, req, res, proceed)
                    : (layer as Middleware)(req, res, proceed);
                if (result && typeof result.then === "function") {
                    result.then(stop, (reason) => {
                        if (continued) return;
                        continued = true;
                        stopWaiting?.();
                        stopWaiting = undefined;
                        advance(true, reason);
                    });
                } else if (errored) {
                    stop();
                } else if (!continued) {
                    wait();
                }
            } catch (thrown) {
                if (!continued) {
                    continued = true;
                    stopWaiting?.();
                    stopWaiting = undefined;
                    advance(true, thrown);
                }
            }
        };

        advance(initialError !== undefined, initialError);
    });
}
