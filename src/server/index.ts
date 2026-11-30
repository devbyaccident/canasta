// HTTP + WebSocket entry point.
//
//   GET  /                 → join / create page
//   GET  /game.html        → game board
//   GET  /api/health       → liveness probe
//   GET  /api/config       → public push key and other client config
//   WS   /ws               → realtime protocol (see shared/protocol.ts)
//
// Static files are served from <root>/web with long-lived caching for assets
// and no-store for HTML, so deploys are picked up immediately.

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Hub } from "./hub.ts";
import { Store } from "./persistence.ts";
import { initPush, publicKey } from "./push.ts";
import { buildWeb } from "../build/web.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const projectRoot = resolve(here, "../..");
const webRoot = resolve(process.env.WEB_ROOT ?? join(projectRoot, "web"));
const dataDir = resolve(process.env.DATA_DIR ?? join(projectRoot, "data"));
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";
const publicUrl = process.env.PUBLIC_URL ?? `http://localhost:${port}`;
const pushSubject = process.env.PUSH_SUBJECT ?? `mailto:canasta@${new URL(publicUrl).hostname}`;

// The browser loads the engine from web/shared, which `npm run build` generates
// from src/shared. It is gitignored, so an image built without a build step
// (the Dockerfile copies web/ as-is) would ship without it and every module
// would 404 — the browser then reports an empty MIME type. Build it at startup
// when it is missing, so a deploy can never serve a broken client.
if (!existsSync(join(webRoot, "shared", "rules", "engine.js"))) {
  console.log("web/shared is missing: building it from src/shared");
  await buildWeb();
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string): void {
  const relative = normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, "");
  let file = join(webRoot, relative);
  if (!file.startsWith(webRoot)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) {
    // SPA-ish fallback: unknown paths go to the lobby. Anything that looks like
    // an asset (has an extension) is a real 404: an empty body would be read by
    // the browser as a module with no MIME type, which is a confusing error.
    if (!extname(urlPath)) {
      file = join(webRoot, "index.html");
    } else {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      }).end(`Not found: ${urlPath}`);
      return;
    }
  }
  const type = MIME[extname(file)] ?? "application/octet-stream";
  const isHtml = type.startsWith("text/html");
  res.writeHead(200, {
    "content-type": type,
    "cache-control": isHtml ? "no-store" : "public, max-age=3600",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

const store = new Store(join(dataDir, "rooms"));
await store.init();
await initPush(dataDir, pushSubject);
const hub = new Hub(store);
await hub.load();

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", publicUrl);
  const path = url.pathname;

  if (path === "/api/health") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (path === "/api/config") {
    sendJson(res, 200, {
      pushPublicKey: publicKey(),
      publicUrl,
      vapidConfigured: publicKey().length > 0,
    });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end("Method not allowed");
    return;
  }
  serveStatic(req, res, path === "/" ? "/index.html" : path);
});

const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (socket) => {
  hub.attach(socket);
});

setInterval(() => hub.reap(), 30_000).unref();

server.listen(port, host, () => {
  console.log(`canasta listening on http://${host}:${port} (public ${publicUrl})`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);