import assert from "node:assert/strict";
import test from "node:test";
import { METHODS, Router } from "../src/router.ts";

const handler = () => {};

test("add rejects a duplicate method and path", () => {
    const router = new Router();
    router.add("GET", "/users", [handler]);

    assert.throws(() => router.add("GET", "/users", [() => {}]), /already registered/);
    router.add("POST", "/users", [handler]);
    router.add("GET", "/users/:id", [handler]);
});

test("verb helpers chain and share the duplicate guard", () => {
    assert.deepEqual([...METHODS], ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

    const router = new Router();
    assert.equal(router.get("/get", handler), router);
    assert.equal(router.post("/post", handler), router);
    assert.equal(router.put("/put", handler), router);
    assert.equal(router.patch("/patch", handler), router);
    assert.equal(router.delete("/delete", handler), router);
    assert.equal(router.head("/head", handler), router);
    assert.equal(router.options("/options", handler), router);

    for (const method of METHODS) {
        assert.equal(router.find(method, `/${method.toLowerCase()}`)?.route.handlers[0], handler);
    }
    assert.throws(() => router.get("/get", () => {}), /already registered/);
});

test("find matches both method and path", () => {
    const router = new Router();
    router.add("GET", "/users", [handler]);

    assert.equal(router.find("GET", "/users")?.route.handlers[0], handler);
    assert.equal(router.find("POST", "/users"), undefined);
    assert.equal(router.find("GET", "/users/1"), undefined);
});

test("find captures :params and compares literal segments", () => {
    const router = new Router();
    router.add("GET", "/users/:id/posts/:postId", [handler]);

    const match = router.find("GET", "/users/42/posts/hello%20world");
    assert.equal(match?.route.handlers[0], handler);
    assert.deepEqual(match?.params, { id: "42", postId: "hello world" });

    assert.equal(router.find("POST", "/users/42/posts/7"), undefined);
    assert.equal(router.find("GET", "/users/42/posts"), undefined);
    assert.equal(router.find("GET", "/users/42/posts/7/extra"), undefined);
    assert.equal(router.find("GET", "/users/42/notes/7"), undefined);
});

test("find allows a trailing slash but not empty segments, keeps case, survives bad escapes", () => {
    const router = new Router();
    router.add("GET", "/users/:id", [handler]);
    router.add("GET", "/", [handler]);

    assert.deepEqual(router.find("GET", "/users/42/")?.params, { id: "42" });
    assert.deepEqual(router.find("GET", "/users/42")?.params, { id: "42" });
    assert.equal(router.find("GET", "/users/"), undefined);
    assert.equal(router.find("GET", "//users/42"), undefined);
    assert.equal(router.find("GET", "/users//42"), undefined);
    assert.equal(router.find("GET", "//"), undefined);
    assert.equal(router.find("GET", "/")?.route.handlers[0], handler);
    assert.equal(router.find("GET", "/USERS/42"), undefined);
    assert.deepEqual(router.find("GET", "/users/%E0%A4%A")?.params, { id: "%E0%A4%A" });
});
