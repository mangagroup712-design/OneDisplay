import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import {
  consentNonceIsFresh, parseControlConfig, resolveControlConsent,
} from "../agent/core.mjs";
import { handleSignal, isAllowedHostHeader, isCrossSiteRequest, normalizeIpKey } from "../signal.mjs";
import worker from "../worker.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// V45-C1 / V46-C01: latched consent must not revive from a stale enable:true,
// and a transient control-file read failure must not look like "OFF observed".
test("reaudit C01: control parse sentinel and consent latch", () => {
  const off = { enabled: false, expiresAt: 0 };
  assert.deepEqual(resolveControlConsent(off, { enable: true }, 1000, 60000, true), {
    enabled: false, expiresAt: 0, expired: false,
  });
  assert.equal(resolveControlConsent(off, { enable: true }, 1000, 60000, false).enabled, true);
  // Read/parse failure and non-objects are null, never {}.
  assert.equal(parseControlConfig("garbage"), null);
  assert.equal(parseControlConfig("[1,2]"), null);
  assert.equal(parseControlConfig('"enable"'), null);
  assert.equal(parseControlConfig(null), null);
  assert.deepEqual(parseControlConfig('﻿{"enable":true,"nonce":7}'), { enable: true, nonce: 7 });
  assert.deepEqual(parseControlConfig('{"enable":false}'), { enable: false });
  // Fresh nonce = new explicit allow; stale nonce stays latched.
  assert.equal(consentNonceIsFresh({ enable: true, nonce: 8 }, 7), true);
  assert.equal(consentNonceIsFresh({ enable: true, nonce: 7 }, 7), false);
  assert.equal(consentNonceIsFresh({ enable: true }, 7), false);
});

// B2-03: DNS-name Host headers are rejected (DNS rebinding), literals pass.
test("reaudit B2-03: Host header limited to localhost and IP literals", () => {
  for (const ok of ["localhost", "localhost:8080", "127.0.0.1:8080", "192.168.1.5", "[::1]:8080", "[fe80::1]"]) {
    assert.equal(isAllowedHostHeader(ok), true, ok);
  }
  for (const ng of ["evil.example.com", "evil.example.com:8080", "my-pc.local", "", undefined, "[fe80::1%eth0]"]) {
    assert.equal(isAllowedHostHeader(ng), false, String(ng));
  }
});

// V46-B02: cross-site GET detection (Origin mismatch / Sec-Fetch-Site).
test("reaudit B02: cross-site request detection", () => {
  assert.equal(isCrossSiteRequest({ "sec-fetch-site": "cross-site" }, "1display.max7.work"), true);
  assert.equal(isCrossSiteRequest({ origin: "https://evil.example" }, "1display.max7.work"), true);
  assert.equal(isCrossSiteRequest({ origin: "https://1display.max7.work" }, "1display.max7.work"), false);
  assert.equal(isCrossSiteRequest({ "sec-fetch-site": "same-origin" }, "1display.max7.work"), false);
  assert.equal(isCrossSiteRequest({}, "1display.max7.work"), false);
});

// V46-B07: IPv6 /64 aggregation for Node rate keys.
test("reaudit B07: IPv6 keys aggregate to /64", () => {
  assert.equal(normalizeIpKey("2001:db8:1:2:3:4:5:6"), normalizeIpKey("2001:db8:1:2:ffff::1"));
  assert.notEqual(normalizeIpKey("2001:db8:1:2::1"), normalizeIpKey("2001:db8:1:3::1"));
  assert.equal(normalizeIpKey("::ffff:192.168.1.5"), "192.168.1.5");
  assert.equal(normalizeIpKey("192.168.1.5"), "192.168.1.5");
});

function startSignalServer(t) {
  const server = http.createServer((req, res) => {
    handleSignal(req, res).then((handled) => {
      if (!handled && !res.headersSent) { res.writeHead(404); res.end(); }
    }).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
  });
  return new Promise((resolve) => {
    server.listen(0, () => {
      t.after(() => server.close());
      resolve(server.address().port);
    });
  });
}

// V46-B02 (Node): cross-site /api/room must not burn the victim's fail budget.
test("reaudit B02 node: cross-site room checks do not count as failures", async (t) => {
  const port = await startSignalServer(t);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 10; i++) {
    const res = await fetch(`${base}/api/room?room=000000`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    assert.equal(res.status, 403);
    await res.text();
  }
  // Legit checks still have the full budget: 5 nonexistent, then 429.
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`${base}/api/room?room=000000`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { exists: false });
  }
  const blocked = await fetch(`${base}/api/room?room=000000`);
  assert.equal(blocked.status, 429);
  await blocked.text();
});

// V46-B01 (Node): concurrent joins with delayed bodies cannot bypass 5/min.
test("reaudit B01 node: concurrent join cannot bypass fail limit", async (t) => {
  const port = await startSignalServer(t);
  const statuses = await new Promise((resolve, reject) => {
    const results = [];
    const requests = [];
    let done = 0;
    for (let i = 0; i < 30; i++) {
      const body = JSON.stringify({ room: "000000" });
      const req = http.request({
        host: "::1", port, path: "/api/join", method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        res.on("end", () => {
          results.push(res.statusCode);
          if (++done === 30) resolve(results);
        });
      });
      req.on("error", reject);
      // Hold bodies back so every request passes the entry check first.
      requests.push(() => req.end(body));
    }
    setTimeout(() => requests.forEach((send) => send()), 100);
  });
  const notFound = statuses.filter((status) => status === 404).length;
  const limited = statuses.filter((status) => status === 429).length;
  assert.ok(notFound <= 5, `404 count ${notFound} exceeds fail budget`);
  assert.equal(notFound + limited, 30);
});

// V46-B02 (Worker): cross-site /api/room is 403 before any rate limiting.
test("reaudit B02 worker: cross-site room rejected before limiter", async () => {
  let limiterCalls = 0;
  const env = {
    LIMITERS: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async () => { limiterCalls++; return Response.json({ ok: true }); },
      }),
    },
    ROOMS: {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => Response.json({ exists: false }) }),
    },
    ASSETS: { fetch: async () => new Response("asset") },
  };
  const cross = await worker.fetch(new Request(
    "https://1display.max7.work/api/room?room=000000",
    { headers: { "sec-fetch-site": "cross-site" } },
  ), env);
  assert.equal(cross.status, 403);
  assert.equal(limiterCalls, 0);
  const legit = await worker.fetch(new Request(
    "https://1display.max7.work/api/room?room=000000",
  ), env);
  assert.equal(legit.status, 200);
  assert.ok(limiterCalls > 0);
});

// D-5 (Worker): static code assets get Cache-Control: no-cache, images don't.
test("reaudit D-5 worker: no-cache headers on code assets only", async () => {
  const env = {
    ASSETS: {
      fetch: async (request) => new Response("asset", {
        headers: {
          "content-type": new URL(request.url).pathname.endsWith(".svg")
            ? "image/svg+xml" : "text/javascript",
        },
      }),
    },
  };
  const js = await worker.fetch(new Request("https://1display.max7.work/js/join.js"), env);
  assert.equal(js.headers.get("cache-control"), "no-cache");
  const icon = await worker.fetch(new Request("https://1display.max7.work/icon.svg"), env);
  assert.notEqual(icon.headers.get("cache-control"), "no-cache");
});

// D-1: docs must not claim LAN-only / no STUN.
test("reaudit D-1: README and ROADMAP match STUN-enabled reality", () => {
  for (const doc of ["README.md", "docs/ROADMAP.md"]) {
    const text = read(doc);
    assert.doesNotMatch(text, /LAN専用/, doc);
    assert.doesNotMatch(text, /STUN\/TURNには接続しません|STUN\/TURNは対象外/, doc);
  }
});

// D-7/D-9: SW falls back to cache on error status; cache key drops query.
// Runs sw.js in a vm harness with fake caches/fetch instead of regex checks.
test("reaudit D-7/D-9: SW error fallback and normalized cache key", async () => {
  const listeners = {};
  const store = new Map();
  const cache = {
    match: async (key) => store.get(key),
    put: async (key, res) => { store.set(key, res); },
  };
  const sandbox = {
    console, URL, Response, Promise, Map, Set,
    location: { origin: "https://1display.max7.work" },
    caches: {
      open: async () => cache,
      keys: async () => [],
      delete: async () => true,
    },
    fetch: async () => new Response("server error", { status: 500 }),
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
  };
  sandbox.self = sandbox;
  sandbox.addEventListener = (type, fn) => { listeners[type] = fn; };
  vm.createContext(sandbox);
  vm.runInContext(read("sw.js"), sandbox);
  assert.equal(typeof listeners.fetch, "function");

  store.set("https://1display.max7.work/js/join.js",
    new Response("cached join", { status: 200 }));
  let responded;
  listeners.fetch({
    request: {
      method: "GET", mode: "cors",
      url: "https://1display.max7.work/js/join.js?room=123456",
      headers: { has: () => false },
    },
    respondWith: (promise) => { responded = promise; },
  });
  const res = await responded;
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "cached join");
});
