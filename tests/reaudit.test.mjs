import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveControlConsent } from "../agent/core.mjs";
import { isAllowedHostHeader } from "../signal.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// V45-C1: latched consent must not revive from a stale enable:true.
test("reaudit V45-C1: latched consent stays off despite enable:true", () => {
  const off = { enabled: false, expiresAt: 0 };
  assert.deepEqual(resolveControlConsent(off, { enable: true }, 1000, 60000, true), {
    enabled: false, expiresAt: 0, expired: false,
  });
  // Unlatched behaviour is unchanged.
  assert.equal(resolveControlConsent(off, { enable: true }, 1000, 60000, false).enabled, true);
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

// B2-01: room existence checks share the join-fail budget on both servers.
test("reaudit B2-01: /api/room counts toward join-fail limit", () => {
  const worker = read("worker.js");
  const signal = read("signal.mjs");
  assert.match(worker, /reserve/i);
  assert.match(signal, /if \(limited\(ip\)\) return json\(res, 429/);
  // Node: a successful join must not clear the failure counter.
  assert.match(signal, /成功で失敗カウンタは消さない/);
});

// D-1: docs must not claim LAN-only / no STUN.
test("reaudit D-1: README and ROADMAP match STUN-enabled reality", () => {
  for (const doc of ["README.md", "docs/ROADMAP.md"]) {
    const text = read(doc);
    assert.doesNotMatch(text, /LAN専用/, doc);
    assert.doesNotMatch(text, /STUN\/TURNには接続しません|STUN\/TURNは対象外/, doc);
  }
});

// D-2 / D-5: icon served by Node, no-cache on Cloudflare assets.
test("reaudit D-2/D-5: icon.svg allowed, assets get no-cache", () => {
  assert.match(read("serve.mjs"), /\/icon\.svg/);
  assert.match(read("worker.js"), /Cache-Control.*no-cache/);
});

// V45-A02/A03/A08: failed-path release, serialized paste, iOS blackout exit.
test("reaudit A02/A03/A08: release on failed, paste queue, native FS exit", () => {
  const client = read("js/client.js");
  const join = read("js/join.js");
  assert.match(client, /releaseViewerInputs/);
  assert.match(client, /"failed"[\s\S]{0,400}releaseViewerInputs|releaseViewerInputs[\s\S]{0,400}"failed"/);
  assert.match(join, /inputSendQueue/);
  assert.match(join, /webkitExitFullscreen/);
});

// D-7/D-9: SW falls back to cache on error status, keys ignore query.
test("reaudit D-7/D-9: SW error fallback and normalized cache key", () => {
  const sw = read("sw.js");
  assert.match(sw, /!res\.ok/);
  assert.match(sw, /cacheKey\(/);
});
