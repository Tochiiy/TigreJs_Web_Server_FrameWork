import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { App } from "../src/app.ts";
import type { ErrorMiddleware } from "../src/chain.ts";
import { tiny } from "../src/views.ts";

async function startApp(t: TestContext, app: App): Promise<string> {
    const server = await app.createServer(0);
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
}

test("tiny substitutes escaped values, supports dot paths and skips missing ones", () => {
    const out = tiny("<p>{{ user.name }}|{{missing}}|{{ raw }}</p>", {
        user: { name: "<Ada & Co>" },
        raw: "'quoted' \"double\"",
    });
    assert.equal(out, "<p>&lt;Ada &amp; Co&gt;||&#39;quoted&#39; &quot;double&quot;</p>");
    assert.equal(tiny("{{ a.b }}", { a: null }), "");
});

test("app.render() uses the configured engine and caches the template file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tigre-views-"));
    const file = join(dir, "hello.html");
    await writeFile(file, "<h1>Hi {{ name }}</h1>");

    const calls: string[] = [];
    const app = new App()
        .set("views", dir)
        .set("view engine", (source: string, locals: Record<string, unknown>) => {
            calls.push(source);
            return tiny(source, locals);
        });

    assert.equal(await app.render("hello.html", { name: "Tigre" }), "<h1>Hi Tigre</h1>");
    await writeFile(file, "<h1>Changed {{ name }}</h1>");
    assert.equal(await app.render("hello.html", { name: "Tigre" }), "<h1>Hi Tigre</h1>");
    assert.deepEqual(calls, ["<h1>Hi {{ name }}</h1>", "<h1>Hi {{ name }}</h1>"]);
});

test("res.render() sends HTML through routes and lets error handlers catch failures", async (t) => {
    let logged = 0;
    t.mock.method(console, "error", () => {
        logged++;
    });
    const dir = await mkdtemp(join(tmpdir(), "tigre-views-"));
    await writeFile(join(dir, "page.html"), "<p>{{ title }}</p>");

    const onError: ErrorMiddleware = (error, req, res, next) => {
        res.status(500).send(`caught: ${(error as Error).message}`);
    };
    const app = new App().set("views", dir).set("view engine", tiny);
    app.use(onError);
    app.get("/page", (req, res) => res.render("page.html", { title: "News & <views>" }));
    app.get("/escape", (req, res) => res.render("../outside.html"));
    const base = await startApp(t, app);

    const page = await fetch(`${base}/page`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await page.text(), "<p>News &amp; &lt;views&gt;</p>");

    const escape = await fetch(`${base}/escape`);
    assert.equal(escape.status, 500);
    assert.match(await escape.text(), /caught: view \.\.\/outside\.html is outside/);

    const plain = new App();
    plain.get("/nope", (req, res) => res.render("x.html"));
    const plainBase = await startApp(t, plain);
    const noEngine = await fetch(`${plainBase}/nope`);
    assert.equal(noEngine.status, 500);
    assert.equal(await noEngine.text(), "Internal Server Error");
    assert.equal(logged, 1);
});
