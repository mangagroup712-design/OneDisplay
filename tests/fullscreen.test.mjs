import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const joinJs = readFileSync(new URL("../js/join.js", import.meta.url), "utf8");
const joinHtml = readFileSync(new URL("../join.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../css/main.css", import.meta.url), "utf8");
const sw = readFileSync(new URL("../sw.js", import.meta.url), "utf8");

test("fullscreen is view-only: sendInput blocks new input, release passes", () => {
  assert.match(joinJs, /if \(fullscreenActive && !releaseOnly\) return;/);
  // keysync heartbeat stops in fullscreen; empty-keysync release goes via releaseAllInputs.
  assert.match(joinJs, /if \(!controlGranted \|\| fullscreenActive\) return;\s*\n\s*sendInput\(\{ t: "keysync"/);
  assert.match(joinJs, /function queueWheel\(dx, dy, point\) \{\s*\n\s*if \(!controlGranted \|\| !point \|\| fullscreenActive\) return;/);
});

test("every input handler is guarded in fullscreen", () => {
  const guards = joinJs.match(/fullscreenActive/g) || [];
  // pointerdown/move/wheel (pad+screen), keydown, paste, keyboard-input,
  // composition, special keys, zoom, toolbar buttons, play overlay.
  assert.ok(guards.length >= 20, `fullscreen guards: ${guards.length}`);
  assert.match(joinJs, /document\.addEventListener\("paste"[\s\S]{0,120}fullscreenActive/);
  assert.match(joinJs, /compositionend[\s\S]{0,200}!fullscreenActive/);
});

test("entering fullscreen releases held keys and buttons", () => {
  assert.match(joinJs, /function setFullscreenActive\(active\) \{[\s\S]{0,600}releaseAllInputs\(\);/);
  assert.match(joinJs, /setFullscreenActive\(true\);[\s\S]{0,400}requestFullscreen/);
  assert.match(joinJs, /addEventListener\("fullscreenchange", updateFullscreenUi\)/);
});

test("Esc is not locked and iOS video fullscreen is supported", () => {
  assert.doesNotMatch(joinJs, /keyboard\.lock/);
  assert.match(joinJs, /video\.webkitEnterFullscreen\(\)/);
  assert.match(joinJs, /webkitbeginfullscreen/);
  assert.match(joinJs, /webkitendfullscreen/);
  assert.match(joinJs, /webkitExitFullscreen/);
});

test("exit hint is on the normal screen only; cursor button is gone", () => {
  assert.match(joinHtml, /id="fs-hint"[^>]*>[^<]*Esc/);
  assert.doesNotMatch(joinHtml, /cursor-btn/);
  assert.doesNotMatch(joinJs, /cursor-btn/);
  // Hint and all UI are hidden in fullscreen regardless of control state
  // (ungranted / requesting / granted / denied / blackout / audio on-off):
  // the hide selectors must not be conditioned on those state classes.
  const block = css.slice(css.indexOf("全画面は完全無UI"));
  for (const sel of [".viewer-status", "#special-keybar", "#touchpad", ".viewer-toolbar",
    "#keyboard-input", ".play-overlay", ".blackout", "#fs-hint", "#control-status"]) {
    assert.ok(block.includes(sel), `fullscreen hides ${sel}`);
  }
  assert.doesNotMatch(block, /control-granted|blackout-active|unmuted/);
  assert.match(block, /object-fit: contain/);
  assert.match(block, /background: #000/);
  assert.match(block, /cursor: none !important/);
});

test("fonts are Georgia headings and system sans body, no webfonts", () => {
  assert.match(css, /font-family: Georgia, "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif/);
  assert.match(css, /font-family: system-ui, "Hiragino Sans", "Yu Gothic", "Noto Sans JP", sans-serif/);
  assert.doesNotMatch(css, /Fraunces|Outfit|@import|fonts\.googleapis/);
});

test("service worker version bumped for the new shell", () => {
  assert.match(sw, /const VERSION = "v39";/);
});
