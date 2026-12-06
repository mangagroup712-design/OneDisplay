import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { WebSocketServer, WebSocket } from "ws";
import { mapNormalizedPoint, parseJsonConfig, resolveControlConsent, validateInputMessage, validateRate } from "./core.mjs";
import { scanCodeForCode } from "./input-map.mjs";

const ports = [17655, 17656, 17657, 17658, 17659];
const stateFile = path.join(os.tmpdir(), "onedisplay-agent-state.json");
const controlFile = path.join(os.tmpdir(), "onedisplay-agent-control.json");
let controlEnabled = false;
let controlExpiresAt = 0;
let controlTimeoutMinutes = Number(process.env.ONEDISPLAY_CONTROL_MINUTES || 60);
let pairingCode = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
let pairFailures = 0;
let pairedToken = "";
let pairedOrigin = "";
let targetDisplay = null;
let activeKeys = new Set();
let activeButtons = new Set();
const grantedViewers = new Map();

let windows;
try {
  windows = await import("./windows.mjs");
} catch (error) {
  console.error("Windows APIを読み込めませんでした:", error.message);
  windows = null;
}

function readJson(file, fallback) {
  try { return parseJsonConfig(fs.readFileSync(file, "utf8"), fallback); } catch { return fallback; }
}

function writeState() {
  fs.writeFileSync(stateFile, JSON.stringify({
    state: controlEnabled ? "connected" : "control-disabled",
    detail: controlEnabled ? "操作を許可中" : "エージェント側の操作許可がOFFです",
    controlEnabled,
    expiresAt: controlExpiresAt,
  }), "utf8");
}

function syncTrayControl() {
  const config = readJson(controlFile, {});
  const wasEnabled = controlEnabled;
  const consent = resolveControlConsent(
    { enabled: controlEnabled, expiresAt: controlExpiresAt },
    config,
    Date.now(),
    controlTimeoutMinutes * 60000,
  );
  controlEnabled = consent.enabled;
  controlExpiresAt = consent.expiresAt;
  if (consent.expired) fs.writeFileSync(controlFile, JSON.stringify({ enable: false }), "utf8");
  if (wasEnabled && !controlEnabled) releaseAll();
  writeState();
  if (wasEnabled !== controlEnabled) sendStateToAll();
}

function showPairDialog(code) {
  if (process.platform !== "win32") return;
  const dialog = path.join(path.dirname(fileURLToPath(import.meta.url)), "pair-dialog.ps1");
  spawn("powershell.exe", ["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-File", dialog, code], {
    windowsHide: true,
  });
}

function originAllowed(origin) {
  if (!origin || origin === "null") return false;
  try {
    const url = new URL(origin);
    if (url.protocol === "https:" && url.host === "1display.max7.work") return true;
    if (url.protocol === "https:" && url.hostname === "localhost") return true;
    if (url.protocol === "http:" && url.hostname === "localhost" && process.env.ONEDISPLAY_ALLOW_HTTP_LOCALHOST === "1") return true;
  } catch {}
  return false;
}

function hostAllowed(request) {
  const host = request.headers.host || "";
  return /^127\.0\.0\.1:\d+$/.test(host) || /^localhost:\d+$/.test(host);
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function releaseAll() {
  for (const key of activeKeys) {
    const scan = scanCodeForCode(key);
    if (windows && scan) windows.sendKey(scan, false);
  }
  for (const button of activeButtons) {
    if (windows) windows.mouseButton(button, false);
  }
  activeKeys.clear();
  activeButtons.clear();
  grantedViewers.clear();
}

function panic() {
  releaseAll();
  controlEnabled = false;
  controlExpiresAt = 0;
  fs.writeFileSync(controlFile, JSON.stringify({ enable: false }), "utf8");
  writeState();
  for (const client of wss?.clients || []) send(client, { t: "panic" });
}

let wss;
function startServer(port) {
  wss = new WebSocketServer({
    host: "127.0.0.1",
    port,
    maxPayload: 1024,
    verifyClient: ({ req }, done) => {
      if (!hostAllowed(req)) return done(false, 403, "host rejected");
      if (!originAllowed(req.headers.origin)) return done(false, 403, "origin rejected");
      done(true);
    },
  });
  wss.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      wss.close();
      const next = ports[ports.indexOf(port) + 1];
      if (next) startServer(next);
      else console.error("17655〜17659の待受ポートを使用できません。");
    } else {
      console.error(error);
    }
  });
  wss.on("connection", (ws, request) => {
    const origin = request.headers.origin;
    let authenticated = false;
    const rate = { move: [], input: [] };
    const seqByViewer = new Map();
    ws.on("message", (raw) => {
      try {
      if (raw.length > 1024) return;
      let message;
      try { message = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.t === "pair") {
        if (pairFailures >= 5) return;
        if (typeof message.code !== "string" || message.code !== pairingCode) {
          pairFailures++;
          return;
        }
        pairFailures = 0;
        authenticated = true;
        ws.isPaired = true;
        pairedOrigin = origin;
        pairedToken = crypto.randomBytes(32).toString("hex");
        send(ws, { t: "paired", token: pairedToken });
        send(ws, {
          t: "status",
          state: !windows ? "error" : controlEnabled ? "connected" : "control-disabled",
          detail: !windows ? "Windows APIを利用できません"
            : controlEnabled ? "エージェント接続済み・操作許可中" : "エージェント側の操作許可がOFFです",
        });
        return;
      }
      if (!authenticated || message.token !== pairedToken || origin !== pairedOrigin) return;
      if (message.t === "grant") {
        if (!controlEnabled) {
          send(ws, { t: "status", state: "control-disabled", detail: "エージェント側の操作許可がOFFです" });
          return;
        }
        if (typeof message.viewer === "string") grantedViewers.set(message.viewer, true);
      } else if (message.t === "revoke") {
        if (typeof message.viewer === "string" && grantedViewers.delete(message.viewer)) releaseAll();
      } else if (message.t === "input") {
        if (!controlEnabled || !grantedViewers.has(message.viewer)) return;
        if (!validateInputMessage(message.m)) return;
        const kind = message.m.t === "move" ? "move" : "input";
        if (!validateRate(rate, kind, Date.now())) return;
        const monitor = targetDisplay || windows?.listDisplays().find((display) => display.primary) || null;
        const desktop = windows?.virtualDesktopBounds();
        if (message.m.t === "move") {
          const previous = seqByViewer.get(message.viewer) ?? -1;
          if (!Number.isSafeInteger(message.m.seq) || message.m.seq <= previous) return;
          seqByViewer.set(message.viewer, message.m.seq);
          const point = mapNormalizedPoint(message.m, desktop, monitor);
          if (point) windows?.moveMouse(point);
        } else if (message.m.t === "down" || message.m.t === "up") {
          if (!Number.isInteger(message.m.btn)) return;
          if (message.m.t === "down") activeButtons.add(message.m.btn);
          else activeButtons.delete(message.m.btn);
          const point = mapNormalizedPoint(message.m, desktop, monitor);
          if (point) windows?.moveMouse(point);
          windows?.mouseButton(message.m.btn, message.m.t === "down");
        } else if (message.m.t === "wheel") {
          const point = mapNormalizedPoint(message.m, desktop, monitor);
          if (point) windows?.moveMouse(point);
          windows?.mouseWheel(message.m.dx, message.m.dy);
        } else if (message.m.t === "key") {
          const scan = scanCodeForCode(message.m.code);
          if (!scan) return;
          if (message.m.down) activeKeys.add(message.m.code);
          else activeKeys.delete(message.m.code);
          windows?.sendKey(scan, message.m.down);
        } else if (message.m.t === "text") {
          windows?.sendUnicode(message.m.s);
        }
      } else if (message.t === "list-displays") {
        send(ws, { t: "displays", list: windows?.listDisplays({ fresh: true }) || [] });
      } else if (message.t === "set-target") {
        const displays = windows?.listDisplays() || [];
        targetDisplay = displays.find((display) => display.id === message.id) || null;
        if (targetDisplay) send(ws, {
          t: "status",
          state: controlEnabled ? "connected" : "control-disabled",
          detail: `操作対象: ${targetDisplay.name}${controlEnabled ? "" : "（エージェント側の操作許可がOFFです）"}`,
        });
      } else if (message.t === "resize") {
        targetDisplay = (windows?.listDisplays() || []).find((display) => display.id === message.id) || targetDisplay;
        const result = targetDisplay && windows?.resizeDisplay
          ? windows.resizeDisplay(targetDisplay.id, message.w, message.h)
          : { exact: false, w: message.w, h: message.h };
        send(ws, { t: "resized", w: result.w, h: result.h, exact: result.exact });
      } else if (message.t === "panic") {
        panic();
      }
      } catch (error) {
        // 1件の失敗でエージェント全体が落ちないようにする
        console.error("メッセージの処理に失敗しました:", error?.message ?? error);
      }
    });
    ws.on("close", () => {
      releaseAll();
      sendStateToAll();
    });
  });
  wss.on("listening", () => {
    console.log(`OneDisplayエージェント待受: 127.0.0.1:${port}`);
    console.log(`ペアリングコード: ${pairingCode}`);
    showPairDialog(pairingCode);
  });
  writeState();
}

function sendStateToAll() {
  if (!wss) return;
  for (const client of wss.clients) {
    if (client.isPaired) send(client, {
      t: "status",
      state: !windows ? "error" : controlEnabled ? "connected" : "control-disabled",
      detail: !windows ? "Windows APIを利用できません"
        : controlEnabled ? "エージェント側の操作許可が有効です" : "エージェント側の操作許可がOFFです",
    });
  }
}

fs.writeFileSync(controlFile, JSON.stringify({ enable: false }), "utf8");

syncTrayControl();
if (process.platform === "win32") {
  const tray = path.join(path.dirname(fileURLToPath(import.meta.url)), "tray.ps1");
  spawn("powershell.exe", ["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-File", tray], {
    windowsHide: true,
  });
}
setInterval(syncTrayControl, 1000);
setInterval(() => {
  if (process.platform !== "win32") return;
  const control = readJson(controlFile, {});
  if (control.panic === true) panic();
}, 100).unref();

startServer(ports[0]);
