import { App } from "./app.ts";
import { listen } from "./uWebSocket.ts";

const app = new App();

// home page
app.get("/", (req, res) => {
    const body = "Welcome to Tigre.js Web Server Minimalist Framework!";
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
});

// post by user: /users/42/post/hello-world -> id = "42", slug = "hello-world"
app.get("/users/:id/post/:slug", (req, res, params) => {
    const body = JSON.stringify({ id: params.id, slug: params.slug });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
});

// start the server on port 3000 over the uWebSockets.js transport
listen(app, 3000, () => {
    console.log("Server is running on port 3000");
});
