import test from "node:test";
import assert from "node:assert/strict";
import {
  inputAllowedByScopes,
  isSystemKey,
  mapNormalizedPoint,
  parseGrantScopes,
  monitorAspectMatches,
  originAllowed,
  parseJsonConfig,
  resolveControlConsent,
  createWheelAccumulator,
  validateInputMessage,
  validateRate,
} from "../agent/core.mjs";
import { scanCodeForCode } from "../agent/input-map.mjs";

test("agent validates only supported input messages", () => {
  assert.equal(validateInputMessage({ t: "move", x: 0.5, y: 0.25, seq: 1 }), true);
  assert.equal(validateInputMessage({ t: "move", x: 2, y: 0.25, seq: 1 }), false);
  assert.equal(validateInputMessage({ t: "down", btn: 0, x: 0.5, y: 0.5 }), true);
  assert.equal(validateInputMessage({ t: "key", code: "KeyA", down: true }), true);
  assert.equal(validateInputMessage({ t: "text", s: "日本語", extra: true }), false);
  assert.equal(validateInputMessage({ t: "exec", command: "calc" }), false);
});

test("agent applies pointer coordinates to negative monitor layouts", () => {
  const desktop = { left: -1920, top: -500, width: 3840, height: 1580 };
  const target = { x: 0, y: 0, w: 1920, h: 1080 };
  assert.deepEqual(mapNormalizedPoint({ x: 0.5, y: 0.5 }, desktop, target), {
    x65535: 49151,
    y65535: 43137,
  });
});

test("agent rate limiting is independent per input channel", () => {
  const state = {};
  for (let i = 0; i < 250; i++) assert.equal(validateRate(state, "move", 1000), true);
  assert.equal(validateRate(state, "move", 1000), false);
  assert.equal(validateRate(state, "input", 1000), true);
  assert.equal(validateRate(state, "move", 2001), true);
});

test("monitor and video aspect mismatch uses 1 percent tolerance", () => {
  assert.equal(monitorAspectMatches(1920, 1080, { width: 1920, height: 1080 }), true);
  assert.equal(monitorAspectMatches(1920, 1080, { w: 1920, h: 1080 }), true);
  assert.equal(monitorAspectMatches(1920, 1080, { width: 1920, height: 1200 }), false);
  assert.equal(monitorAspectMatches(1920, 1080, { width: 1920, height: 1088 }), true);
});

test("agent consent transitions notify when enabled and stay disabled after expiry", () => {
  const enabled = resolveControlConsent({ enabled: false, expiresAt: 0 }, { enable: true }, 1000, 60000);
  assert.deepEqual(enabled, { enabled: true, expiresAt: 61000, expired: false });
  const expired = resolveControlConsent(enabled, { enable: true }, 61000, 60000);
  assert.deepEqual(expired, { enabled: false, expiresAt: 0, expired: true });
  assert.deepEqual(resolveControlConsent(expired, { enable: false }, 62000, 60000), {
    enabled: false, expiresAt: 0, expired: false,
  });
});

test("agent reads PowerShell UTF-8 files with a byte-order mark", () => {
  assert.deepEqual(parseJsonConfig('\uFEFF{"enable":true}\r\n', {}), { enable: true });
  assert.deepEqual(parseJsonConfig("{invalid", { enable: false }), { enable: false });
});

test("key code mapping covers common special and function keys", () => {
  assert.equal(scanCodeForCode("KeyA"), 0x1E);
  assert.equal(scanCodeForCode("Digit0"), 0x0B);
  assert.equal(scanCodeForCode("ArrowLeft"), 0x14B);
  assert.equal(scanCodeForCode("F12"), 0x58);
  assert.equal(scanCodeForCode("ControlRight"), 0x11D);
  assert.equal(scanCodeForCode("MetaLeft"), 0x15B);
});

test("agent accepts the production origin and local dev origins only", () => {
  assert.equal(originAllowed("https://1display.max7.work"), true);
  assert.equal(originAllowed("http://localhost:8080"), true);
  assert.equal(originAllowed("https://localhost:8443"), true);
  assert.equal(originAllowed("http://127.0.0.1:8080"), true);
  assert.equal(originAllowed("https://evil.example"), false);
  assert.equal(originAllowed("http://1display.max7.work"), false);
  assert.equal(originAllowed("null"), false);
  assert.equal(originAllowed(undefined), false);
});

test("grant scopes separate mouse, keyboard and system keys (H4)", () => {
  assert.deepEqual(parseGrantScopes(undefined), { mouse: true, keyboard: true, system: false });
  assert.deepEqual(parseGrantScopes(["mouse"]), { mouse: true, keyboard: false, system: false });
  assert.deepEqual(parseGrantScopes(["system"]), { mouse: false, keyboard: true, system: true });
  assert.deepEqual(parseGrantScopes(["bogus"]), { mouse: false, keyboard: false, system: false });
  const mouseOnly = parseGrantScopes(["mouse"]);
  const none = new Set();
  assert.equal(inputAllowedByScopes(mouseOnly, { t: "down", btn: 0, x: 0, y: 0 }, none), true);
  assert.equal(inputAllowedByScopes(mouseOnly, { t: "key", code: "KeyA", down: true }, none), false);
  assert.equal(inputAllowedByScopes(mouseOnly, { t: "text", s: "a" }, none), false);
  // 解放系は権限外でも通す
  assert.equal(inputAllowedByScopes(mouseOnly, { t: "up", btn: 0, x: 0, y: 0 }, none), true);
  assert.equal(inputAllowedByScopes(mouseOnly, { t: "key", code: "KeyA", down: false }, none), true);
  const keyboard = parseGrantScopes(["keyboard"]);
  assert.equal(inputAllowedByScopes(keyboard, { t: "key", code: "KeyA", down: true }, none), true);
  assert.equal(inputAllowedByScopes(keyboard, { t: "key", code: "MetaLeft", down: true }, none), false);
  assert.equal(inputAllowedByScopes(keyboard, { t: "key", code: "Tab", down: true }, new Set(["AltLeft"])), false);
  const system = parseGrantScopes(["system"]);
  assert.equal(inputAllowedByScopes(system, { t: "key", code: "MetaLeft", down: true }, none), true);
  assert.equal(isSystemKey("F4", new Set(["AltRight"])), true);
  assert.equal(isSystemKey("F4", none), false);
});

test("wheel accumulator carries fractional units instead of dropping them", () => {
  const acc = createWheelAccumulator();
  // 2pxずつ10回 = 20px相当 = 24単位。切り捨て方式では大半が消える。
  let total = 0;
  for (let i = 0; i < 10; i++) total += acc.push(0, 2).vertical;
  assert.equal(total, -24);
  // 1ノッチ100pxは120単位、符号はWindows側で反転する。
  assert.equal(acc.push(0, 100).vertical, -120);
  assert.equal(acc.push(100, 0).horizontal, 120);
  acc.reset();
  assert.equal(acc.push(0, 1).vertical, -1);
});

test("keysync validation and scope gating", () => {
  assert.equal(validateInputMessage({ t: "keysync", codes: ["KeyA"] }), true);
  assert.equal(validateInputMessage({ t: "keysync", codes: [] }), true);
  assert.equal(validateInputMessage({ t: "keysync", codes: ["KeyA", "KeyA"] }), false);
  const grant = { mouse: true, keyboard: true, system: false };
  assert.equal(inputAllowedByScopes(grant, { t: "keysync", codes: [] }, new Set()), true);
  assert.equal(inputAllowedByScopes(grant, { t: "keysync", codes: ["KeyA"] }, new Set()), true);
  assert.equal(inputAllowedByScopes(grant, { t: "keysync", codes: ["MetaLeft"] }, new Set()), false);
  assert.equal(inputAllowedByScopes({ mouse: true, keyboard: false, system: false },
    { t: "keysync", codes: ["KeyA"] }, new Set()), false);
});
