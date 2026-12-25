import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  KEYBOARD_LOCK_KEYS,
  fullscreenInputBlocked,
  fullscreenToggleAction,
  iosFullscreenWatchAction,
  isFullscreenExitKey,
  isReleaseOnlyInput,
  shouldSendInputWhileBlocked,
} from "../js/control.js";

const joinJs = readFileSync(new URL("../js/join.js", import.meta.url), "utf8");
const joinHtml = readFileSync(new URL("../join.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../css/main.css", import.meta.url), "utf8");
const sw = readFileSync(new URL("../sw.js", import.meta.url), "utf8");

test("fullscreen control only on PC with grant; otherwise view-only", () => {
  assert.match(joinJs, /shouldSendInputWhileBlocked\(fullscreenBlocksInput\(\), message\)/);
  assert.match(joinJs, /shouldSendInputWhileBlocked\(blackoutActive, message\)/);
  assert.match(joinJs, /matchMedia\?\.\("\(hover: hover\) and \(pointer: fine\)"\)/);
  // keysync heartbeat and wheel follow the same blocked decision.
  assert.match(joinJs, /if \(!controlGranted \|\| blackoutActive \|\| fullscreenBlocksInput\(\)\) return;\s*\n\s*sendInput\(\{ t: "keysync"/);
  assert.match(joinJs, /function queueWheel\(dx, dy, point\) \{\s*\n\s*if \(!controlGranted \|\| !point \|\| fullscreenBlocksInput\(\)\) return;/);
  // Touch stays view-only even in PC fullscreen control mode.
  assert.match(joinJs, /fullscreenActive && event\.pointerType === "touch"/);
});

test("every input handler follows the fullscreen blocked decision", () => {
  const guards = joinJs.match(/fullscreenBlocksInput\(\)/g) || [];
  // sendInput, keysync, wheel, keydown, paste, keyboard-input, composition,
  // screen pointerdown/move/finish/enter/wheel.
  assert.ok(guards.length >= 12, `fullscreen guards: ${guards.length}`);
  assert.match(joinJs, /document\.addEventListener\("paste"[\s\S]{0,160}fullscreenBlocksInput/);
  assert.match(joinJs, /compositionend[\s\S]{0,200}!fullscreenBlocksInput\(\)/);
  // Hidden-UI handlers (pad, zoom, special keys, toolbar) stay inert in fullscreen.
  assert.match(joinJs, /pad\.addEventListener\("pointerdown"[\s\S]{0,120}fullscreenActive/);
});

test("entering fullscreen releases held keys and buttons", () => {
  assert.match(joinJs, /function setFullscreenActive\(active\) \{[\s\S]{0,600}releaseAllInputs\(\);/);
  assert.match(joinJs, /setFullscreenActive\(true\);[\s\S]{0,400}requestFullscreen/);
  assert.match(joinJs, /addEventListener\("fullscreenchange", updateFullscreenUi\)/);
});

test("keyboard lock captures Esc/Meta but never F11; iOS fullscreen supported", () => {
  assert.match(joinJs, /navigator\.keyboard/);
  assert.match(joinJs, /keyboard\.lock\(KEYBOARD_LOCK_KEYS\)/);
  assert.match(joinJs, /keyboard\.unlock\(\)/);
  assert.ok(KEYBOARD_LOCK_KEYS.includes("Escape"));
  assert.ok(KEYBOARD_LOCK_KEYS.includes("MetaLeft") && KEYBOARD_LOCK_KEYS.includes("MetaRight"));
  assert.ok(KEYBOARD_LOCK_KEYS.includes("Tab") && KEYBOARD_LOCK_KEYS.includes("AltLeft"));
  assert.ok(!KEYBOARD_LOCK_KEYS.includes("F11"), "F11 must stay the exit");
  assert.equal(isFullscreenExitKey("F11"), true);
  assert.equal(isFullscreenExitKey("Escape"), false);
  // F11 exits locally and is never sent; lock syncs on grant/exit/revoke paths.
  assert.match(joinJs, /isFullscreenExitKey\(event\.code\) && fullscreenActive[\s\S]{0,300}exitFullscreen/);
  assert.match(joinJs, /function syncKeyboardLock\(\)/);
  assert.match(joinJs, /fullscreenControlActive\(\) && controlScopes\.has\("keyboard"\)/);
  assert.match(joinJs, /video\.webkitEnterFullscreen\(\)/);
  assert.match(joinJs, /webkitbeginfullscreen/);
  assert.match(joinJs, /webkitendfullscreen/);
  assert.match(joinJs, /webkitExitFullscreen/);
});

test("exit hint is on the normal screen only; cursor button is gone", () => {
  assert.match(joinHtml, /id="fs-hint"[^>]*>[^<]*F11/);
  assert.match(joinJs, /全画面中は閲覧専用です[\s\S]{0,200}hasFinePointer/);
  assert.doesNotMatch(joinHtml, /cursor-btn/);
  assert.doesNotMatch(joinJs, /cursor-btn/);
  // Hint and all UI are hidden in fullscreen regardless of control state
  // (ungranted / requesting / granted / denied / blackout / audio on-off):
  // the hide selectors must not be conditioned on those state classes.
  const block = css.slice(css.indexOf("全画面は完全無UI"));
  for (const sel of [".viewer-status", "#special-keybar", "#touchpad", ".viewer-toolbar",
    "#keyboard-input", ".play-overlay", "#fs-hint", "#control-status"]) {
    assert.ok(block.includes(sel), `fullscreen hides ${sel}`);
  }
  assert.doesNotMatch(block, /control-granted|unmuted/);
  // Blackout still hides the video in fullscreen, without any text.
  assert.match(block, /\.blackout:not\(\.hidden\) \{[^}]*color: transparent/);
  assert.match(block, /blackout-active \.screen-view \{ visibility: hidden; \}/);
  assert.doesNotMatch(block, /\.blackout \{ display: none/);
  assert.match(block, /object-fit: contain/);
  assert.match(block, /background: #000/);
  assert.match(block, /cursor: none !important/);
  // PC fullscreen control mode shows the cursor (still no UI).
  assert.match(block, /\.fullscreen-control #viewer-panel[\s\S]{0,160}cursor: crosshair !important/);
});

test("fonts are Georgia headings and system sans body, no webfonts", () => {
  assert.match(css, /--font-serif: Georgia, "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif;/);
  assert.match(css, /--font-sans: system-ui, "Hiragino Sans", "Yu Gothic", "Noto Sans JP", sans-serif;/);
  assert.doesNotMatch(css, /Fraunces|Outfit|@import|fonts\.googleapis/);
});

test("service worker version bumped for the new shell", () => {
  assert.match(sw, /const VERSION = "v45";/);
});

// --- Behavioural tests for the pure fullscreen decisions (not regex-only) ---

test("blocked input: only release messages pass in fullscreen/blackout", () => {
  const blocked = [
    { t: "down", btn: 0, x: 0.5, y: 0.5 },
    { t: "move", x: 0.5, y: 0.5, seq: 1 },
    { t: "wheel", dx: 0, dy: 100, x: 0.5, y: 0.5 },
    { t: "key", code: "KeyA", down: true },
    { t: "text", s: "a" },
    { t: "keysync", codes: ["KeyA"] },
  ];
  const release = [
    { t: "up", btn: 0, x: 0.5, y: 0.5 },
    { t: "key", code: "KeyA", down: false },
    { t: "keysync", codes: [] },
  ];
  for (const message of blocked) {
    assert.equal(isReleaseOnlyInput(message), false, JSON.stringify(message));
    assert.equal(shouldSendInputWhileBlocked(true, message), false);
    assert.equal(shouldSendInputWhileBlocked(false, message), true);
  }
  for (const message of release) {
    assert.equal(isReleaseOnlyInput(message), true, JSON.stringify(message));
    assert.equal(shouldSendInputWhileBlocked(true, message), true);
  }
  assert.equal(isReleaseOnlyInput(null), false);
  assert.equal(shouldSendInputWhileBlocked(true, null), false);
});

test("fullscreen input blocked matrix: PC+grant only", () => {
  // Not fullscreen: never blocked by fullscreen rule.
  assert.equal(fullscreenInputBlocked({ fullscreen: false, granted: false, finePointer: false }), false);
  assert.equal(fullscreenInputBlocked({ fullscreen: false, granted: true, finePointer: true }), false);
  // Fullscreen + PC + grant: control allowed.
  assert.equal(fullscreenInputBlocked({ fullscreen: true, granted: true, finePointer: true }), false);
  // Fullscreen without grant: view-only.
  assert.equal(fullscreenInputBlocked({ fullscreen: true, granted: false, finePointer: true }), true);
  // Fullscreen on mobile/touch even with grant: view-only.
  assert.equal(fullscreenInputBlocked({ fullscreen: true, granted: true, finePointer: false }), true);
  assert.equal(fullscreenInputBlocked({ fullscreen: true, granted: false, finePointer: false }), true);
  // Release-only messages still pass while blocked (exit/revoke cleanup).
  assert.equal(shouldSendInputWhileBlocked(true, { t: "key", code: "Escape", down: false }), true);
  assert.equal(shouldSendInputWhileBlocked(true, { t: "keysync", codes: [] }), true);
});

test("fullscreen toggle recovers from guard-only stuck state", () => {
  assert.equal(fullscreenToggleAction({ active: false, actual: false }), "enter");
  assert.equal(fullscreenToggleAction({ active: true, actual: true }), "exit");
  assert.equal(fullscreenToggleAction({ active: false, actual: true }), "exit");
  // Guard set but transition never completed: fs-btn must reset, not no-op.
  assert.equal(fullscreenToggleAction({ active: true, actual: false }), "reset");
  assert.match(joinJs, /fullscreenToggleAction\(\{ active: fullscreenActive, actual \}\)/);
  assert.match(joinJs, /action === "reset"[\s\S]{0,300}setFullscreenActive\(false\)/);
});

test("iOS fullscreen watch keeps guard while start is pending", () => {
  assert.equal(iosFullscreenWatchAction({ displaying: true, elapsedMs: 6000 }), "entered");
  assert.equal(iosFullscreenWatchAction({ displaying: false, elapsedMs: 1000 }), "wait");
  assert.equal(iosFullscreenWatchAction({ displaying: false, elapsedMs: 4999 }), "wait");
  assert.equal(iosFullscreenWatchAction({ displaying: false, elapsedMs: 5000 }), "give-up");
  assert.doesNotMatch(joinJs, /setTimeout\(\(\) => \{\s*if \(!video\.webkitDisplayingFullscreen/);
});

test("blackout hides video in fullscreen and leave resets fs label", () => {
  assert.match(joinJs, /viewerPanel\.classList\.toggle\("blackout-active", blackoutActive\)/);
  assert.match(joinJs, /viewerPanel\.classList\.remove\("blackout-active"\)/);
  // leave() goes through setFullscreenActive(false), which resets the label.
  const leaveBody = joinJs.slice(joinJs.indexOf("function leave("), joinJs.indexOf("function leave(") + 900);
  assert.match(leaveBody, /setFullscreenActive\(false\)/);
  assert.doesNotMatch(leaveBody, /fullscreenActive = false;/);
});

test("paused playback does not enter fullscreen; focus and hint handled", () => {
  assert.match(joinJs, /video\.paused && !\$\("play-overlay"\)\.classList\.contains\("hidden"\)/);
  assert.match(joinJs, /restoreKeyboardFocus = keyboardInputFocused/);
  assert.match(joinJs, /restoreKeyboardFocus && controlGranted[\s\S]{0,120}keyboard-input.*focus/);
  assert.match(joinJs, /iPhone\|iPad\|iPod/);
  assert.match(css, /\.section-title \{[^}]*font-family: var\(--font-serif\)/);
});

test("banner sits above the viewer panel and stays out of fullscreen", () => {
  // Normal view: banner is before (above) the viewer panel, visible without
  // scrolling past the touchpad/toolbar. Fullscreen: no toast by design
  // (owner spec: fullscreen is video only, no status toast).
  assert.ok(joinHtml.indexOf('id="banner"') < joinHtml.indexOf('id="viewer-panel"'));
  const block = css.slice(css.indexOf("全画面は完全無UI"));
  assert.match(block, /\.fullscreen-active #banner \{ display: none !important; \}/);
});

test("font tokens are used and no undefined classes remain", () => {
  assert.match(css, /body \{[^}]*font-family: var\(--font-sans\)/);
  assert.ok((css.match(/font-family: var\(--font-serif\)/g) || []).length >= 4);
  assert.doesNotMatch(css, /--text-l:/);
  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const clientHtml = readFileSync(new URL("../client.html", import.meta.url), "utf8");
  assert.doesNotMatch(indexHtml, /home-hero/);
  assert.doesNotMatch(clientHtml, /room-link/);
});

test("manifest declares 192/512 icons that exist", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const sizes = manifest.icons.map((icon) => icon.sizes);
  assert.ok(sizes.includes("192x192") && sizes.includes("512x512"));
  // Icon is the existing favicon artwork vectorized to SVG (scalable to
  // 192/512); the ICO itself is 256x256 and declared as such.
  const svg = readFileSync(new URL("../icon.svg", import.meta.url), "utf8");
  assert.match(svg, /viewBox="0 0 256 256"/);
  assert.ok(manifest.icons.some((i) => i.src === "/favicon.ico" && i.sizes === "256x256"));
});

test("index-only layout overrides are scoped and home-actions is index-only", () => {
  const block = css.slice(css.indexOf("index.html だけの配置"));
  assert.ok(block.length > 0);
  // Every selector in the appended block must be scoped to the index page.
  for (const line of block.split("\n")) {
    const t = line.trim();
    if (t.endsWith("{") && !t.startsWith("@media")) {
      assert.ok(t.startsWith(".page:has(.home-actions)"), `unscoped selector: ${t}`);
    }
  }
  for (const page of ["client.html", "join.html", "faq.html"]) {
    const html = readFileSync(new URL(`../${page}`, import.meta.url), "utf8");
    assert.doesNotMatch(html, /home-actions/, `${page} must not carry home-actions`);
  }
  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(indexHtml, /home-actions/);
});

test("self-audit 2026-12-25: multi-button, aux buttons, blackout, lock keys", () => {
  // H-1: buttons held in a Set, released individually.
  assert.match(joinJs, /const mouseButtons = new Set\(\)/);
  assert.match(joinJs, /mouseButtons\.delete\(event\.button\)/);
  assert.match(joinJs, /existing\.buttons\.add\(event\.button\)/);
  // H-2: back/forward buttons never become left click.
  assert.match(joinJs, /if \(event\.button > 2\) return;/);
  assert.match(joinJs, /addEventListener\("auxclick"/);
  // M-3: keys pressed during blackout are not registered.
  assert.match(joinJs, /if \(blackoutActive\) return;\s*\n\s*\/\/ key repeat/);
  // M-1: lock list covers Win+V etc. but never F11.
  for (const code of ["KeyV", "KeyX", "Space", "Enter", "KeyA", "Period"]) {
    assert.ok(KEYBOARD_LOCK_KEYS.includes(code), code);
  }
  assert.ok(!KEYBOARD_LOCK_KEYS.includes("F11"));
  // M-5: text is chunked with pacing, not truncated.
  assert.match(joinJs, /function sendTextChunked\(text\)/);
  assert.doesNotMatch(joinJs, /slice\(0, 200\)/);
});
