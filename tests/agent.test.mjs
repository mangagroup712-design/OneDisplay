import test from "node:test";
import assert from "node:assert/strict";
import {
  mapNormalizedPoint,
  monitorAspectMatches,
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
  const target = { x: 0, y: 0, width: 1920, height: 1080 };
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
  assert.equal(monitorAspectMatches(1920, 1080, { width: 1920, height: 1200 }), false);
  assert.equal(monitorAspectMatches(1920, 1080, { width: 1920, height: 1088 }), true);
});

test("key code mapping covers common special and function keys", () => {
  assert.equal(scanCodeForCode("KeyA"), 0x1E);
  assert.equal(scanCodeForCode("Digit0"), 0x0B);
  assert.equal(scanCodeForCode("ArrowLeft"), 0x4B);
  assert.equal(scanCodeForCode("F12"), 0x58);
  assert.equal(scanCodeForCode("ControlRight"), 0x11D);
  assert.equal(scanCodeForCode("MetaLeft"), 0x15B);
});
