import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import {
  consentNonceIsFresh, createConsentLatch, latchConsentState, observeConsentLatch,
  parseControlConfig, resolveControlConsent,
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

// D-1: docs must not claim LAN-only / no STUN. This one is intentionally a
// document static check (the claim itself is about document wording); the
// other reaudit tests are behavioral.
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

// --- ラウンド4 (sw v48) ---

// V47-A01 / V47-D01: A系挙動テスト回復。ペースト滞留中の短押下は
// 相殺されず直列化され、送信済みdownの解放だけが追い越す。
test("reaudit4 A01: queued short press is serialized, sent release overtakes", async () => {
  const { releaseQueueAction } = await import("../js/control.js");
  const queue = [{ t: "text", s: "x" }, { t: "key", code: "Enter", down: true }];
  // downがキュー内: upは相殺せず直列化（貼り付けてすぐEnterが届く）。
  assert.equal(releaseQueueAction(queue, { t: "key", code: "Enter", down: false },
    new Set(), new Set()), "serialize");
  // down送信済み: 追い越して即解放（押下残留防止）。
  assert.equal(releaseQueueAction(queue, { t: "key", code: "Enter", down: false },
    new Set(["Enter"]), new Set()), "overtake");
  // ボタンも同様。
  assert.equal(releaseQueueAction([{ t: "down", btn: 0 }], { t: "up", btn: 0 },
    new Set(), new Set()), "serialize");
  assert.equal(releaseQueueAction([], { t: "up", btn: 0 },
    new Set(), new Set([0])), "overtake");
  // keysync空はキュー内downを消さず直列化、送信済み押下があれば追い越し。
  assert.equal(releaseQueueAction(queue, { t: "keysync", codes: [] },
    new Set(), new Set()), "serialize");
  assert.equal(releaseQueueAction(queue, { t: "keysync", codes: [] },
    new Set(["Enter"]), new Set()), "overtake");
  // 解放系以外は直列化。
  assert.equal(releaseQueueAction(queue, { t: "key", code: "Enter", down: true },
    new Set(["Enter"]), new Set()), "serialize");
});

// V47-B03b: CLOSED時のみ手動再生成、バックオフは上限30秒。
test("reaudit4 B03b: EventSource recreate only when CLOSED, capped backoff", async () => {
  const { shouldRecreateEventSource, eventSourceReconnectDelay } = await import("../js/control.js");
  assert.equal(shouldRecreateEventSource(2), true); // CLOSED
  assert.equal(shouldRecreateEventSource(0), false); // CONNECTING
  assert.equal(shouldRecreateEventSource(1), false); // OPEN
  assert.equal(eventSourceReconnectDelay(0), 1000);
  assert.equal(eventSourceReconnectDelay(1), 2000);
  assert.equal(eventSourceReconnectDelay(4), 16000);
  assert.equal(eventSourceReconnectDelay(10), 30000);
});

// V47-C01: ラッチnonce不明時は旧nonceをfreshと判定しない。
test("reaudit4 C01: unknown latched nonce is never fresh", () => {
  assert.equal(consentNonceIsFresh({ enable: true, nonce: 7 }, null), false);
  assert.equal(consentNonceIsFresh({ enable: true, nonce: 7 }, undefined), false);
  assert.equal(consentNonceIsFresh({ enable: true, nonce: 7 }, NaN), false);
  assert.equal(consentNonceIsFresh({ enable: true, nonce: 8 }, 7), true);
});

// 収束条件 V47-C01残存穴: 保持nonceが古いサイクルのものだと、2回目の
// 期限切れ＋読み取り失敗＋書き戻し失敗で残った新しいnonceのenable:trueが
// freshと誤認され同意が復活した。読み取り失敗でラッチしたらnonce不明とし、
// OFF観測までfresh判定を無効化する。
test("convergence C01: stale held nonce cannot revive consent after read failure", () => {
  let latch = createConsentLatch();
  // 1回目: nonce=1で許可→期限切れラッチ（読める）→トレイ再クリックnonce=2で解除
  latch = latchConsentState(latch, { enable: true, nonce: 1 });
  latch = observeConsentLatch(latch, { enable: true, nonce: 2 });
  assert.equal(latch.latched, false);
  // 2回目: 期限切れ時に読み取り失敗でラッチ、書き戻しも失敗し
  // enable:true（nonce=2）が残存。読めるようになっても復活しない
  latch = latchConsentState(latch, null);
  assert.equal(latch.nonceUnknown, true);
  latch = observeConsentLatch(latch, { enable: true, nonce: 2 });
  assert.equal(latch.latched, true);
  // OFF観測で解除され、不明フラグも消える
  latch = observeConsentLatch(latch, { enable: false });
  assert.equal(latch.latched, false);
  assert.equal(latch.nonceUnknown, false);
  // 通常経路: 読める状態でラッチすれば新しいnonceで解除できる
  latch = latchConsentState(latch, { enable: true, nonce: 3 });
  latch = observeConsentLatch(latch, { enable: true, nonce: 4 });
  assert.equal(latch.latched, false);
});

// V47-B02: same-siteも遮断（Node判定＋Worker経路）。
test("reaudit4 B02: same-site room checks are rejected", async () => {
  assert.equal(isCrossSiteRequest({ "sec-fetch-site": "same-site" }, "192.168.1.5:8080"), true);
  assert.equal(isCrossSiteRequest({ "sec-fetch-site": "same-origin" }, "192.168.1.5:8080"), false);
  let limiterCalls = 0;
  const env = {
    LIMITERS: {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => { limiterCalls++; return Response.json({ ok: true }); } }),
    },
    ROOMS: {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => Response.json({ exists: false }) }),
    },
    ASSETS: { fetch: async () => new Response("asset") },
  };
  const res = await worker.fetch(new Request(
    "https://1display.max7.work/api/room?room=000000",
    { headers: { "sec-fetch-site": "same-site" } },
  ), env);
  assert.equal(res.status, 403);
  assert.equal(limiterCalls, 0);
});

// V47-B06: x-count-failはjoin側PIN混雑503に付き、host側には付かない。
test("reaudit4 B06: count-fail mark is on join busy, not host busy", async () => {
  const { Room } = await import("../worker.js");
  const store = new Map();
  const state = {
    storage: {
      get: async (key) => store.get(key),
      put: async (key, value) => { store.set(key, value); },
      delete: async (key) => { store.delete(key); },
      setAlarm: async () => {},
    },
    blockConcurrencyWhile: (fn) => fn(),
  };
  const room = new Room(state);
  await room.ready;
  room.pinWorkInFlight = 8; // maxPinWork到達状態
  // host: 部屋なし＋PINありで混雑503。印は付かない。
  const hostRes = await room.fetch(new Request("https://room.internal/api/host", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room: "123456", pin: "123456" }),
  }));
  assert.equal(hostRes.status, 503);
  assert.equal(hostRes.headers.get("x-count-fail"), null);
  // join: PIN付き部屋が存在する状態で混雑503。印が付く。
  store.set("room", {
    code: "123456", hostTokenHash: "x", pinSalt: "s", pinHash: "h",
    hostQueue: [], viewers: [], pinFailures: {}, pinFailureTotal: { count: 0, until: 0 },
    hostExpiresAt: Date.now() + 30000, expiresAt: Date.now() + 86400000,
  });
  const joinRes = await room.fetch(new Request("https://room.internal/api/join", {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-ip": "203.0.113.1" },
    body: JSON.stringify({ room: "123456", pin: "123456" }),
  }));
  assert.equal(joinRes.status, 503);
  assert.equal(joinRes.headers.get("x-count-fail"), "1");
});

// V47-B01: Node /api/roomはjoin仮予約中（pending）も失敗予算に数える。
test("reaudit4 B01 node: room check counts pending joins", async (t) => {
  const port = await startSignalServer(t);
  const localAddress = "127.0.0.2";
  const senders = [];
  const joins = [];
  for (let i = 0; i < 5; i++) {
    const body = JSON.stringify({ room: "000000" });
    joins.push(new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, path: "/api/join", method: "POST", localAddress,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", reject);
      req.flushHeaders(); // 本文なしで仮予約だけ先に立てる
      senders.push(() => req.end(body));
    }));
  }
  // 本文を送らない間、5本とも仮予約中。この状態の存在確認は429。
  await new Promise((resolve) => setTimeout(resolve, 100));
  const roomStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: "/api/room?room=000000", method: "GET", localAddress,
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(roomStatus, 429);
  senders.forEach((send) => send());
  assert.deepEqual((await Promise.all(joins)).sort(), [404, 404, 404, 404, 404]);
});
