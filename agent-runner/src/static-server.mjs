/**
 * static-server.mjs — a tiny, dependency-free static file server.
 *
 * The dev-server manager (app-server.ts) spawns this to "run" a project that is
 * just static files (an HTML/JS game or site with an index.html and no dev
 * script). Usage: `node static-server.mjs <dir> [port]`. With no port it binds a
 * free one; it prints `… http://localhost:<port>` so the port is discoverable.
 * Serves files from <dir> only (path-traversal is refused).
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, extname, normalize, resolve, sep } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const wantPort = Number(process.argv[3]);
const port = Number.isInteger(wantPort) && wantPort > 0 ? wantPort : 0; // 0 = free port

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

const server = createServer(async (req, res) => {
  try {
    let path = decodeURIComponent((req.url ?? "/").split("?")[0]);
    if (path.endsWith("/")) path += "index.html";
    const full = normalize(join(root, path));
    // Refuse anything that escapes the served directory.
    if (full !== root && !full.startsWith(root + sep)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    let s = await stat(full).catch(() => null);
    let file = full;
    if (s && s.isDirectory()) {
      file = join(full, "index.html");
      s = await stat(file).catch(() => null);
    }
    if (!s || !s.isFile()) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    const data = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(500).end("error");
  }
});

server.listen(port, () => {
  const addr = server.address();
  const bound = typeof addr === "object" && addr !== null ? addr.port : port;
  console.log(`Serving ${root} on http://localhost:${bound}`);
});
