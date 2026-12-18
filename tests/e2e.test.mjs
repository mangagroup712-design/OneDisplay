import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startServer } from "./helpers/servers.mjs";

const fakeDisplay = () => {
  const mediaDevices = navigator.mediaDevices;
  Object.defineProperty(window, "__displaySurface", { value: "monitor", writable: true });
  Object.defineProperty(mediaDevices, "getDisplayMedia", {
    configurable: true,
    value: async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const context = canvas.getContext("2d");
      context.fillStyle = "#3973a8";
      context.fillRect(0, 0, canvas.width, canvas.height);
      const stream = canvas.captureStream(15);
      const track = stream.getVideoTracks()[0];
      const original = track.getSettings.bind(track);
      track.getSettings = () => ({ ...original(), displaySurface: window.__displaySurface });
      return stream;
    },
  });
  window.__createdChannels = [];
  window.__incomingDataChannels = [];
  const peerPrototype = RTCPeerConnection.prototype;
  const createDataChannel = peerPrototype.createDataChannel;
  peerPrototype.createDataChannel = function (label, ...args) {
    const channel = createDataChannel.call(this, label, ...args);
    window.__createdChannels.push(label);
    return channel;
  };
  const descriptor = Object.getOwnPropertyDescriptor(peerPrototype, "ondatachannel");
  if (descriptor?.get && descriptor?.set) {
    Object.defineProperty(peerPrototype, "ondatachannel", {
      configurable: true,
      get() { return descriptor.get.call(this); },
      set(handler) {
        descriptor.set.call(this, (event) => {
          window.__incomingDataChannels.push(event.channel);
          handler?.call(this, event);
        });
      },
    });
  }
};

async function startHost(page, baseUrl, pin = "123456") {
  await page.addInitScript(fakeDisplay);
  await page.goto(`${baseUrl}/client.html`);
  if (pin) await page.locator("#pin-input").fill(pin);
  await page.locator("#start-btn").click();
  await page.locator("#room-code").waitFor({ state: "visible", timeout: 15_000 });
  const room = (await page.locator("#room-code").textContent()).replace(/\s/g, "");
  return room;
}

async function connectViewer(page, baseUrl, room, pin = "123456") {
  await page.addInitScript(fakeDisplay);
  await page.goto(`${baseUrl}/join.html?room=${room}`);
  await page.locator("#room-input").fill(room);
  await page.locator("#room-input").blur();
  if (pin) {
    await page.locator("#pin-field").waitFor({ state: "visible" });
    await page.locator("#pin-input").fill(pin);
  }
  await page.locator("#join-btn").click();
  await page.getByText("接続しました").waitFor({ timeout: 20_000 });
}

test("portrait join screen keeps the title and centered desktop-style form", async (t) => {
  const server = await startServer("node");
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await server.close();
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`${server.baseUrl.replace("127.0.0.1", "localhost")}/join.html`);

  await page.getByRole("heading", { name: "共有された画面に接続" }).waitFor({ state: "visible" });
  const layout = await page.evaluate(() => {
    const box = (selector) => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      brand: box(".site-header"),
      title: box(".transfer-header"),
      description: box(".reader-shell > .lede"),
      form: box("#join-card"),
      roomInput: box("#room-input"),
      joinButton: box("#join-btn"),
      footer: box(".site-footer"),
    };
  });
  assert.ok(layout.brand.height > 0);
  assert.ok(layout.footer.height > 0);
  assert.ok(layout.title.width <= 390 && layout.form.width <= 390);
  assert.ok(Math.abs(layout.title.x - layout.form.x) <= 1);
  assert.ok(layout.description.height > 0);
  assert.ok(Math.abs(layout.description.x - layout.form.x) <= 1);
  assert.ok(Math.abs(layout.roomInput.height - 44) < 1);
  assert.ok(Math.abs(layout.joinButton.height - 44) < 1);
});

test("Chromium connects, negotiates three DataChannels, and enforces host approval", async (t) => {
  const server = await startServer("node");
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await server.close();
  });
  const baseUrl = server.baseUrl.replace("127.0.0.1", "localhost");
  const host = await browser.newPage();
  const viewer = await browser.newPage();
  const pageErrors = [];
  host.on("pageerror", (error) => pageErrors.push(`共有側: ${error.message}`));
  viewer.on("pageerror", (error) => pageErrors.push(`閲覧側: ${error.message}`));

  const room = await startHost(host, baseUrl);
  await connectViewer(viewer, baseUrl, room);
  await host.waitForFunction(() => document.querySelector("#viewer-resolutions").textContent.includes("推奨"));
  const labels = await host.evaluate(() => window.__createdChannels);
  assert.deepEqual(labels, ["ctrl", "input-reliable", "input-fast"]);
  await viewer.getByText("共有側に操作用エージェントがありません。操作入力は送信されません。").waitFor();
  await viewer.setViewportSize({ width: 390, height: 844 });
  await viewer.waitForFunction(() => getComputedStyle(document.querySelector("#zoom-in")).display !== "none");
  assert.equal(await viewer.evaluate(() => document.querySelector(".page").classList.contains("fullscreen-active")), false);
  await viewer.evaluate(() => {
    const viewport = document.querySelector(".screen-viewport");
    viewport.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 200, bubbles: true }));
    viewport.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 180, clientY: 200, bubbles: true }));
    viewport.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, pointerType: "touch", clientX: 260, clientY: 200, bubbles: true }));
  });
  const pinchScale = await viewer.locator("#screen").evaluate((video) => video.style.transform);
  assert.match(pinchScale, /scale\(/);
  await viewer.setViewportSize({ width: 1000, height: 700 });
  await host.waitForFunction(() => document.querySelector("#viewer-resolutions").textContent.includes("1000×700 CSS px"));

  const inputChannel = await viewer.waitForFunction(() =>
    window.__incomingDataChannels.find((channel) => channel.label === "input-fast" && channel.readyState === "open"),
  );
  await inputChannel.evaluate((channel) => {
    channel.send(JSON.stringify({ t: "unknown" }));
    channel.send("x".repeat(1025));
    channel.send(JSON.stringify({ t: "move", x: 2, y: 0, seq: 1 }));
  });
  await host.locator("#viewer-count").waitFor({ state: "visible" });

  await viewer.locator("#control-request-btn").click();
  await viewer.getByText(/操作要求は拒否されました: 共有側の「リモート操作を許可する」スイッチがOFFです/).waitFor();

  await host.locator("#control-switch").check();
  // agent-statusの再送で拒否理由が上書きされないこと。
  await viewer.waitForTimeout(500);
  assert.match(await viewer.locator("#control-status").textContent(), /操作要求は拒否されました/);
  await viewer.locator("#control-request-btn").click();
  await host.locator("#control-dialog").waitFor({ state: "visible" });
  await host.locator("#control-deny").click();
  await viewer.getByText(/操作要求は拒否されました/).waitFor();
  // 拒否後10秒クールダウンがあるため、明けてから再要求する。
  await viewer.waitForTimeout(10_500);
  await viewer.locator("#control-request-btn").click();
  await host.locator("#control-dialog").waitFor({ state: "visible" });
  await host.locator("#control-approve").click();
  await viewer.getByText(/共有側が承認しました/).waitFor();
  await viewer.getByText("共有側に操作用エージェントがありません。操作入力は送信されません。").waitFor();
  await viewer.setViewportSize({ width: 390, height: 844 });
  await viewer.locator("#fs-btn").click();
  await viewer.waitForFunction(() => document.fullscreenElement?.id === "viewer-panel");
  const portraitLayout = await viewer.evaluate(() => {
    const box = (selector) => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      background: getComputedStyle(document.querySelector(".page")).backgroundColor,
      screen: box(".screen-stage"),
      keys: box("#special-keybar"),
      touchpad: box("#touchpad"),
      keyboard: box("#keyboard-btn"),
      touchpadBackground: getComputedStyle(document.querySelector("#touchpad")).backgroundColor,
      keysDisplay: getComputedStyle(document.querySelector("#special-keybar")).display,
      touchpadDisplay: getComputedStyle(document.querySelector("#touchpad")).display,
      keyboardDisplay: getComputedStyle(document.querySelector("#keyboard-btn")).display,
    };
  });
  assert.equal(portraitLayout.background, "rgb(0, 0, 0)");
  assert.ok(portraitLayout.screen.width <= 390 * 0.85);
  if (portraitLayout.keysDisplay !== "none" && portraitLayout.touchpadDisplay !== "none") {
    assert.ok(portraitLayout.screen.y + portraitLayout.screen.height < portraitLayout.keys.y);
    assert.ok(portraitLayout.keys.y + portraitLayout.keys.height <= portraitLayout.touchpad.y);
    assert.equal(portraitLayout.touchpadBackground, "rgba(0, 0, 0, 0)");
  }
  if (portraitLayout.keyboardDisplay !== "none" && portraitLayout.touchpadDisplay !== "none") {
    assert.ok(portraitLayout.keyboard.y > portraitLayout.touchpad.y);
  }
  await viewer.evaluate(() => document.exitFullscreen());
  await viewer.waitForFunction(() => !document.querySelector(".page").classList.contains("fullscreen-active"));
  await viewer.setViewportSize({ width: 1000, height: 700 });
  const reliableChannel = await viewer.waitForFunction(() =>
    window.__incomingDataChannels.find((channel) => channel.label === "input-reliable" && channel.readyState === "open"),
  );
  await reliableChannel.evaluate((channel) => {
    channel.send(JSON.stringify({ t: "down", btn: 0, x: 0.5, y: 0.5 }));
    channel.send(JSON.stringify({ t: "up", btn: 0, x: 0.5, y: 0.5 }));
  });
  await host.locator(".viewer-resolutions button", { hasText: "操作を停止" }).click();
  await viewer.getByText("共有側が操作許可を停止しました。").waitFor();

  await host.locator("#control-switch").uncheck();
  await viewer.locator("#control-request-btn").click();
  await viewer.getByText(/操作要求は拒否されました: 共有側の「リモート操作を許可する」スイッチがOFFです/).waitFor();

  await host.evaluate(() => { window.__displaySurface = "window"; });
  await host.locator("#control-switch").check();
  await viewer.locator("#control-request-btn").click();
  await viewer.getByText(/操作要求は拒否されました: 共有側がモニター全体ではなくウィンドウ／タブを共有しています/).waitFor();

  const otherViewers = [];
  for (let index = 0; index < 3; index++) {
    const page = await browser.newPage();
    page.on("pageerror", (error) => pageErrors.push(`閲覧側: ${error.message}`));
    otherViewers.push(page);
    await connectViewer(page, baseUrl, room);
  }
  await host.waitForFunction(() => document.querySelector("#viewer-count").textContent.includes("4人"));
  const capacity = await viewer.evaluate(async (roomCode) => {
    const response = await fetch("/api/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: roomCode, pin: "123456" }),
    });
    return response.status;
  }, room);
  assert.equal(capacity, 409);

  await viewer.locator("#leave-btn").click();
  await host.waitForFunction(() => document.querySelector("#viewer-count").textContent.includes("3人"));
  await viewer.locator("#room-input").blur();
  await viewer.locator("#pin-field").waitFor({ state: "visible" });
  await viewer.locator("#pin-input").fill("123456");
  await viewer.locator("#join-btn").click();
  await viewer.getByText("接続しました").waitFor({ timeout: 20_000 });
  await host.waitForFunction(() => document.querySelector("#viewer-count").textContent.includes("4人"));
  const allLabels = await host.evaluate(() => window.__createdChannels);
  assert.equal(allLabels.length, 15);

  await host.locator("#switch-btn").click();
  await host.waitForFunction(() => !document.querySelector("#switch-btn").disabled);
  await viewer.waitForFunction(() => document.querySelector("#blackout").classList.contains("hidden"));
  await viewer.getByText("接続しました").waitFor();
  assert.deepEqual(pageErrors, []);

  await host.locator("#stop-btn").click();
  await Promise.all(otherViewers.map((page) => page.close()));
});

test("PIN-less rooms cannot turn on remote control", async (t) => {
  const server = await startServer("node");
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await server.close();
  });
  const baseUrl = server.baseUrl.replace("127.0.0.1", "localhost");
  const host = await browser.newPage();
  const viewer = await browser.newPage();
  const room = await startHost(host, baseUrl, "");
  await connectViewer(viewer, baseUrl, room, "");

  assert.equal(await host.locator("#control-switch").isDisabled(), true);
  await viewer.locator("#control-request-btn").click();
  await viewer.getByText(/操作要求は拒否されました: 共有側がPINを設定していないため操作できません/).waitFor();
  assert.equal(await host.locator("#control-dialog").evaluate((dialog) => dialog.open), false);
  await host.locator("#stop-btn").click();
});
