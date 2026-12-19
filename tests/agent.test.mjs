import test from "node:test";
import assert from "node:assert/strict";
import {
  inputAllowedByScopes,
  isSystemChord,
  isSystemKey,
  resolveGrantExpiry,
  scopeLossRelease,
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

test("system chord is order-independent and covers listed shortcuts (v5)", () => {
  const keyboard = parseGrantScopes(["keyboard"]);
  // トリガーを後に押す順序でも成立させない
  for (const [held, code] of [
    [["Tab"], "AltLeft"], [["F4"], "AltLeft"], [["Escape"], "AltRight"],
    [["Delete", "ControlLeft"], "AltLeft"], [["Delete", "AltLeft"], "ControlLeft"],
    [["KeyR"], "MetaLeft"], [["Escape"], "ControlLeft"],
    [["Escape", "ControlLeft"], "ShiftLeft"], [["F10"], "ShiftLeft"],
    [["Space"], "AltLeft"], [["AltLeft"], "Space"],
  ]) {
    assert.equal(
      inputAllowedByScopes(keyboard, { t: "key", code, down: true }, new Set(held)),
      false, `${held}+${code}`);
  }
  // 跨閲覧者: 他閲覧者がTab保持中に自分がAltを押しても遮断
  assert.equal(inputAllowedByScopes(keyboard,
    { t: "key", code: "AltLeft", down: true }, new Set(["Tab"])), false);
  // 通常の修飾キー併用は通す
  assert.equal(inputAllowedByScopes(keyboard,
    { t: "key", code: "KeyC", down: true }, new Set(["ControlLeft"])), true);
  assert.equal(inputAllowedByScopes(keyboard,
    { t: "key", code: "AltLeft", down: true }, new Set()), true);
  assert.equal(isSystemChord(new Set(["ShiftLeft", "F10"])), true);
  assert.equal(isSystemChord(new Set(["F10"])), false);
  // 解放系はchord成立中でも常時許可
  assert.equal(inputAllowedByScopes(keyboard,
    { t: "key", code: "AltLeft", down: false }, new Set(["Tab", "AltLeft"])), true);
  // system許可時は通る
  const system = parseGrantScopes(["system"]);
  assert.equal(inputAllowedByScopes(system,
    { t: "key", code: "AltLeft", down: true }, new Set(["Tab"])), true);
});

test("grant scopes fail closed on empty or malformed lists (v5)", () => {
  assert.deepEqual(parseGrantScopes([]), { mouse: false, keyboard: false, system: false });
  assert.deepEqual(parseGrantScopes("mouse"), { mouse: false, keyboard: false, system: false });
  assert.deepEqual(parseGrantScopes(null), { mouse: false, keyboard: false, system: false });
  assert.deepEqual(parseGrantScopes(undefined), { mouse: true, keyboard: true, system: false });
});

test("grant expiry uses remaining TTL without extension (v5)", () => {
  const now = 1_000_000;
  assert.equal(resolveGrantExpiry(undefined, now), now + 30 * 60 * 1000);
  assert.equal(resolveGrantExpiry(60_000, now), now + 60_000);
  assert.equal(resolveGrantExpiry(999 * 60 * 1000, now), now + 30 * 60 * 1000);
  assert.equal(resolveGrantExpiry(0, now), null);
  assert.equal(resolveGrantExpiry(-5, now), null);
  assert.equal(resolveGrantExpiry("x", now), null);
});

test("keysync chord check includes other viewers' held keys (v5)", () => {
  const keyboard = parseGrantScopes(["keyboard"]);
  // 自分はTabだけ同期するが、他閲覧者がAlt保持中なら遮断
  assert.equal(inputAllowedByScopes(keyboard,
    { t: "keysync", codes: ["Tab"] }, new Set(["AltLeft"])), false);
  assert.equal(inputAllowedByScopes(keyboard,
    { t: "keysync", codes: ["KeyA"] }, new Set(["AltLeft"])), true);
});

test("scope shrink releases lost-scope held inputs only (medium-2)", () => {
  const full = { mouse: true, keyboard: true, system: true };
  assert.deepEqual(scopeLossRelease(full, { mouse: true, keyboard: true, system: false }),
    { keys: true, buttons: false }); // Meta保持中のsystem縮小でキー解放
  assert.deepEqual(scopeLossRelease(full, { mouse: false, keyboard: true, system: true }),
    { keys: false, buttons: true });
  assert.deepEqual(scopeLossRelease(full, full), { keys: false, buttons: false });
  assert.deepEqual(scopeLossRelease(undefined, full), { keys: false, buttons: false });
  assert.deepEqual(scopeLossRelease(full, { mouse: false, keyboard: false, system: false }),
    { keys: true, buttons: true });
});
