import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./helpers/servers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFile(path.join(root, file), "utf8");

test("CSP is consistent and allows only the configured localhost WebSocket ports", async () => {
  const [nodeSource, workerSource] = await Promise.all([read("serve.mjs"), read("worker.js")]);
  const extract = (source) => source.match(/Content-Security-Policy": "([^"]+)"/)?.[1];
  const nodePolicy = extract(nodeSource);
  const workerPolicy = extract(workerSource);
  assert.ok(nodePolicy);
  assert.equal(workerPolicy, nodePolicy);

  const directives = Object.fromEntries(nodePolicy.split("; ").map((directive) => {
    const [name, ...values] = directive.split(" ");
    return [name, values];
  }));
  const allowedSockets = [
    ...[17655, 17656, 17657, 17658, 17659].map((port) => `ws://127.0.0.1:${port}`),
    ...[17655, 17656, 17657, 17658, 17659].map((port) => `ws://localhost:${port}`),
  ];
  assert.deepEqual(directives["connect-src"], ["'self'", ...allowedSockets]);
  assert.deepEqual(directives, {
    "default-src": ["'self'"],
    "script-src": ["'self'"],
    "style-src": ["'self'"],
    "img-src": ["'self'", "data:"],
    "media-src": ["'self'", "blob:"],
    "connect-src": ["'self'", ...allowedSockets],
    "font-src": ["'self'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
    "object-src": ["'none'"],
  });
});

test("Node static server serves only the public allowlist", async (t) => {
  const server = await startServer("node");
  t.after(() => server.close());
  const paths = [
    ["/", 200],
    ["/client.html", 200],
    ["/join.html", 200],
    ["/faq.html", 200],
    ["/js/client.js", 200],
    ["/js/join.js", 200],
    ["/css/main.css", 200],
    ["/manifest.json", 200],
    ["/favicon.ico", 200],
    ["/icon.svg", 200],
    ["/404.png", 200],
    ["/sw.js", 200],
    ["/signal.mjs", 404],
    ["/package.json", 404],
    ["/agent/x", 404],
    ["/.git/config", 404],
    ["/README.md", 404],
    ["/wrangler.jsonc", 404],
  ];
  for (const [pathname, status] of paths) {
    assert.equal((await fetch(`${server.baseUrl}${pathname}`)).status, status, pathname);
  }
});

test("Cloudflare static assets respect the private-directory ignore list", async (t) => {
  const server = await startServer("worker");
  t.after(() => server.close());
  for (const pathname of [
    "/serve.mjs", "/signal.mjs", "/worker.js", "/wrangler.jsonc", "/README.md",
    "/docs/ASSUMPTIONS.md", "/tests/contract.test.mjs", "/agent/x",
  ]) {
    assert.equal((await fetch(`${server.baseUrl}${pathname}`)).status, 404, pathname);
  }
  for (const pathname of ["/", "/client.html", "/join.html", "/faq.html", "/js/client.js", "/css/main.css"]) {
    assert.equal((await fetch(`${server.baseUrl}${pathname}`)).status, 200, pathname);
  }
});

test("service worker shell includes every JavaScript file and uses a new cache version", async () => {
  const [source, files] = await Promise.all([read("sw.js"), readdir(path.join(root, "js"))]);
  const shell = source.match(/const SHELL = \[([\s\S]*?)\];/)?.[1];
  const version = source.match(/const VERSION = "(v\d+)"/)?.[1];
  assert.ok(shell);
  assert.ok(Number(version.slice(1)) > 9);
  for (const file of files.filter((name) => name.endsWith(".js"))) {
    assert.match(shell, new RegExp(`["']/js/${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`));
  }
});
