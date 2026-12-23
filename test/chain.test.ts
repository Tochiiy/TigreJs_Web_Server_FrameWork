import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import test from "node:test";
import { run, type ErrorMiddleware, type Layer, type Middleware } from "../src/chain.ts";
import type { Request } from "../src/router.ts";

const req = {} as Request;
const res = {} as ServerResponse;

function mockRes(): { res: ServerResponse; end: () => void } {
    const state = { writableEnded: false };
    return {
        res: state as unknown as ServerResponse,
        end: () => {
            state.writableEnded = true;
        },
    };
}

function eventRes(): { res: ServerResponse; end: () => void } {
    const mock = Object.assign(new EventEmitter(), { writableEnded: false }) as unknown as ServerResponse;
    return {
        res: mock,
        end: () => {
            (mock as unknown as { writableEnded: boolean }).writableEnded = true;
            mock.emit("finish");
        },
    };
}

test("run calls layers in order through next()", async () => {
    const order: string[] = [];
    const { res: mock, end } = eventRes();
    const layers: Middleware[] = [
        async (req, res, next) => {
            await Promise.resolve();
            order.push("one");
            next();
        },
        (req, res, next) => {
            order.push("two");
            next();
        },
        () => {
            order.push("three");
            end();
        },
    ];

    await run(layers, req, mock);
    assert.deepEqual(order, ["one", "two", "three"]);
});

test("run waits for a callback-style layer and resumes when it calls next() later", async () => {
    const order: string[] = [];
    const { res: mock, end } = eventRes();
    const layers: Middleware[] = [
        (req, res, next) => {
            order.push("start");
            setTimeout(() => {
                order.push("next");
                next();
            }, 10);
        },
        () => {
            order.push("second");
            end();
        },
    ];

    await run(layers, req, mock);
    assert.deepEqual(order, ["start", "next", "second"]);
});

test("run stops when a layer returns after ending the response or resolves a promise", async () => {
    const { res: mock, end } = eventRes();
    const syncOrder: string[] = [];
    await run(
        [
            () => {
                syncOrder.push("stop");
                end();
            },
            () => {
                syncOrder.push("never");
            },
        ],
        req,
        mock,
    );
    assert.deepEqual(syncOrder, ["stop"]);

    const asyncOrder: string[] = [];
    const asyncLayers: Middleware[] = [
        async () => {
            await Promise.resolve();
            asyncOrder.push("async-stop");
        },
        () => {
            asyncOrder.push("never");
        },
    ];
    await run(asyncLayers, req, eventRes().res);
    assert.deepEqual(asyncOrder, ["async-stop"]);
});

test("run treats next(null) and next(false) as no error", async () => {
    const seen: string[] = [];
    const { res: mock, end } = eventRes();
    const onError: ErrorMiddleware = (error, req, res, next) => {
        seen.push("error");
    };
    const nullNext: Middleware = (req, res, next) => {
        next(null);
    };
    const falseNext: Middleware = (req, res, next) => {
        next(false);
    };
    const finish: Middleware = (req, res) => {
        seen.push("normal");
        end();
    };
    const layers: Layer[] = [nullNext, falseNext, finish, onError];

    await run(layers, req, mock);
    assert.deepEqual(seen, ["normal"]);
});

test("run rejects on sync, async and next(error) failures", async () => {
    const sync: Middleware[] = [
        () => {
            throw new Error("sync");
        },
    ];
    await assert.rejects(run(sync, req, res), /sync/);

    const asyncLayers: Middleware[] = [
        async () => {
            throw new Error("async");
        },
    ];
    await assert.rejects(run(asyncLayers, req, res), /async/);

    const viaNext: Middleware[] = [
        (req, res, next) => {
            next(new Error("next"));
        },
    ];
    await assert.rejects(run(viaNext, req, res), /next/);
});

test("run ignores a second next() call from the same layer", async () => {
    const order: string[] = [];
    const { res: mock, end } = eventRes();
    const layers: Middleware[] = [
        (req, res, next) => {
            next();
            next();
        },
        () => {
            order.push("second");
            end();
        },
    ];
    await run(layers, req, mock);
    assert.deepEqual(order, ["second"]);
});

test("run skips to error handlers on throw, rejection and next(error)", async () => {
    const seen: string[] = [];
    const { res: mock, end } = mockRes();
    const before: Middleware = (req, res, next) => {
        seen.push("before");
        next();
    };
    const boom: Middleware = async () => {
        throw new Error("async");
    };
    const skipped: Middleware = () => {
        seen.push("skipped");
    };
    const caught: ErrorMiddleware = (error, req, res, next) => {
        seen.push(`caught:${(error as Error).message}`);
        end();
    };

    await run([before, boom, skipped, caught], req, mock);
    assert.deepEqual(seen, ["before", "caught:async"]);
});

test("an error handler can call next() to resume normal layers", async () => {
    const seen: string[] = [];
    const fail: Middleware = (req, res, next) => next(new Error("first"));
    const onError: ErrorMiddleware = (error, req, res, next) => {
        seen.push("error");
        next();
    };
    const resumed: Middleware = (req, res, next) => {
        seen.push("resumed");
        next();
    };

    await run([fail, onError, resumed], req, res);
    assert.deepEqual(seen, ["error", "resumed"]);
});

test("run passes a new error to the next error handler and rejects when unhandled", async () => {
    const fail: Middleware = () => {
        throw new Error("first");
    };
    const wrap: ErrorMiddleware = (error, req, res, next) => {
        next(new Error("second"));
    };
    const rethrow: ErrorMiddleware = (error, req, res, next) => {
        throw new Error(`third:${(error as Error).message}`);
    };

    await assert.rejects(run([fail, wrap, rethrow], req, res), /third:second/);
});

test("run rejects when an error handler returns without ending the response", async () => {
    const fail: Middleware = () => {
        throw new Error("raw");
    };
    const ignore: ErrorMiddleware = (error, req, res, next) => {};

    await assert.rejects(run([fail, ignore], req, res), /raw/);
});

test("run starts in error mode with initialError", async () => {
    const seen: string[] = [];
    const { res: mock, end } = mockRes();
    const normal: Middleware = () => {
        seen.push("normal-skipped");
    };
    const onError: ErrorMiddleware = (error, req, res, next) => {
        seen.push((error as Error).message);
        end();
    };

    await run([normal, onError], req, mock, new Error("seed"));
    assert.deepEqual(seen, ["seed"]);
});
