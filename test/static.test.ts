import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { App } from "../src/app.ts";
import { serveStaticFiles } from "../src/static.ts";

async function tempDir(t: TestContext): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "tigre-static-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}

async function startApp(t: TestContext, app: App): Promise<string> {
    const server = await app.createServer(0);
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
}

test("static serves files, index, HEAD and falls through to routes and 404", async (t) => {
    const root = await tempDir(t);
    await writeFile(join(root, "hello.txt"), "hello");
    await writeFile(join(root, "hello world.txt"), "spaced");
    await writeFile(join(root, "index.html"), "<h1>home</h1>");
    await writeFile(join(root, ".env"), "SECRET=1");
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), "secret");
    await mkdir(join(root, "empty"));
    const app = new App();
    app.use(serveStaticFiles(root));
    app.get("/api", (req, res) => {
        res.send("api");
    });
    const base = await startApp(t, app);

    const file = await fetch(`${base}/hello.txt`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(file.headers.get("content-length"), "5");
    assert.equal(await file.text(), "hello");

    const spaced = await fetch(`${base}/hello%20world.txt`);
    assert.equal(spaced.status, 200);
    assert.equal(await spaced.text(), "spaced");

    const head = await fetch(`${base}/hello.txt`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "5");
    assert.equal(await head.text(), "");

    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await index.text(), "<h1>home</h1>");

    const empty = await fetch(`${base}/empty`);
    assert.equal(empty.status, 404);
    assert.equal(await empty.text(), "Cannot GET /empty");

    const api = await fetch(`${base}/api`);
    assert.equal(api.status, 200);
    assert.equal(await api.text(), "api");

    const post = await fetch(`${base}/hello.txt`, { method: "POST" });
    assert.equal(post.status, 404);
    assert.equal(await post.text(), "Cannot POST /hello.txt");

    const missing = await fetch(`${base}/missing.txt`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "Cannot GET /missing.txt");

    for (const hiddenPath of ["/.env", "/%2eenv", "/.git/config"]) {
        const hidden = await fetch(`${base}${hiddenPath}`);
        assert.equal(hidden.status, 404);
        assert.equal(await hidden.text(), `Cannot GET ${hiddenPath}`);
    }
});

test("static blocks traversal, sibling prefixes and symlink escapes", async (t) => {
    const parent = await tempDir(t);
    const root = join(parent, "public");
    const sibling = join(parent, "public-evil");
    await mkdir(root);
    await mkdir(sibling);
    await writeFile(join(parent, "secret.txt"), "secret");
    await writeFile(join(sibling, "secret.txt"), "secret");
    await writeFile(join(root, "ok.txt"), "ok");

    let linked = true;
    try {
        await symlink(join(parent, "secret.txt"), join(root, "link.txt"));
    } catch {
        // Windows may deny symlink creation without extra privileges
        linked = false;
    }

    const app = new App();
    app.use(serveStaticFiles(root));
    const base = await startApp(t, app);

    const ok = await fetch(`${base}/ok.txt`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");

    const traversal = await fetch(`${base}/..%2fsecret.txt`);
    assert.equal(traversal.status, 404);

    const siblingTry = await fetch(`${base}/..%2fpublic-evil%2fsecret.txt`);
    assert.equal(siblingTry.status, 404);

    if (linked) {
        const symlinkTry = await fetch(`${base}/link.txt`);
        assert.equal(symlinkTry.status, 404);
    }
});
