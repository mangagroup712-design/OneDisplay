import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleSignal } from "./signal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = __dirname;
const rootPrefix = `${root}${path.sep}`;
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || "0.0.0.0";
const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "Permissions-Policy": "camera=(), microphone=(), display-capture=(self)",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

function send(res, status, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(status, {
    "Content-Type": types[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(filePath).pipe(res);
}

async function handleRequest(req, res) {
  for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
  if ((req.url || "").split("?")[0].startsWith("/api/")) {
    try {
      if (await handleSignal(req, res)) return;
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
    } catch (error) {
      const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (status >= 500) console.error("API request failed:", error);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: status >= 500 ? "internal server error" : error.message }));
    }
    return;
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url || "/", "http://localhost").pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad request");
    return;
  }
  const filePath = path.resolve(root, `.${urlPath}`);
  if (filePath !== root && !filePath.startsWith(rootPrefix)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  const safe = path.relative(root, filePath);

  if (urlPath.endsWith("/") || !path.extname(safe)) {
    const asIndex = path.join(filePath, "index.html");
    if (fs.existsSync(asIndex)) {
      send(res, 200, asIndex);
      return;
    }
    if (!path.extname(safe) && fs.existsSync(`${filePath}.html`)) {
      send(res, 200, `${filePath}.html`);
      return;
    }
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    send(res, 200, filePath);
    return;
  }

  const fallback = path.join(root, "404.html");
  send(res, 404, fallback);
}

const certPath = process.env.TLS_CERT_PATH;
const keyPath = process.env.TLS_KEY_PATH;
if (Boolean(certPath) !== Boolean(keyPath)) {
  throw new Error("TLS_CERT_PATH and TLS_KEY_PATH must be set together.");
}
const tlsOptions = certPath && keyPath
  ? { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }
  : null;
const server = tlsOptions
  ? https.createServer(tlsOptions, handleRequest)
  : http.createServer(handleRequest);

server.listen(port, host, () => {
  const protocol = tlsOptions ? "https" : "http";
  console.log(`OneDisplay local server: ${protocol}://localhost:${port}`);
  console.log(`LAN access: ${protocol}://<your-ip>:${port}`);
  if (!tlsOptions) {
    console.warn("LAN screen sharing requires trusted HTTPS. Set TLS_CERT_PATH and TLS_KEY_PATH for TLS.");
  }
});
