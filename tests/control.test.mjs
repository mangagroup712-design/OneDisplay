import test from "node:test";
import assert from "node:assert/strict";
import {
  acceptMessageRate,
  acceptSequence,
  getVideoContentRect,
  normalizedVideoPoint,
  parseControlMessage,
} from "../js/control.js";

test("video content rectangle excludes letterbox bars", () => {
  const video = {
    videoWidth: 1920,
    videoHeight: 1080,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 400 }),
  };
  assert.deepEqual(getVideoContentRect(video), { left: 10, top: 107.5, width: 400, height: 225 });
  assert.deepEqual(normalizedVideoPoint(video, 210, 220), { x: 0.5, y: 0.5 });
  assert.equal(normalizedVideoPoint(video, 210, 50), null);
});

test("video content rectangle fits without bars and handles missing video dimensions", () => {
  const video = {
    videoWidth: 800,
    videoHeight: 1200,
    getBoundingClientRect: () => ({ left: 5, top: 7, width: 600, height: 400 }),
  };
  assert.deepEqual(getVideoContentRect(video), { left: 171.66666666666669, top: 7, width: 266.66666666666663, height: 400 });
  assert.equal(getVideoContentRect({ ...video, videoWidth: 0 }), null);
});

test("protocol validation rejects malformed, oversized, and out-of-range messages", () => {
  assert.deepEqual(parseControlMessage("ctrl", JSON.stringify({
    t: "hello", v: 1, viewport: { w: 800, h: 600, dpr: 2 }, caps: { touch: true, ime: true },
  })).t, "hello");
  assert.equal(parseControlMessage("input-fast", JSON.stringify({ t: "move", x: 1.1, y: 0, seq: 1 })), null);
  assert.equal(parseControlMessage("input-reliable", JSON.stringify({ t: "key", code: "KeyA", down: true, extra: 1 })), null);
  assert.equal(parseControlMessage("ctrl", "x".repeat(1025)), null);
  assert.equal(parseControlMessage("input-reliable", JSON.stringify({ t: "text", s: "あ".repeat(201) })), null);
});

test("input rate limits use a rolling one-second window", () => {
  const state = {};
  for (let count = 0; count < 200; count++) assert.equal(acceptMessageRate(state, "input-reliable", 1000), true);
  assert.equal(acceptMessageRate(state, "input-reliable", 1000), false);
  assert.equal(acceptMessageRate(state, "input-reliable", 2001), true);
  for (let count = 0; count < 250; count++) assert.equal(acceptMessageRate(state, "input-fast", 3000), true);
  assert.equal(acceptMessageRate(state, "input-fast", 3000), false);
});

test("fast pointer input discards duplicate and out-of-order sequence numbers", () => {
  const state = {};
  assert.equal(acceptSequence(state, 1), true);
  assert.equal(acceptSequence(state, 1), false);
  assert.equal(acceptSequence(state, 0), false);
  assert.equal(acceptSequence(state, 2), true);
});
