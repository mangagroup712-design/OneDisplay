import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { WebSocketServer, WebSocket } from "ws";
import { inputAllowedByScopes, mapNormalizedPoint, originAllowed, parseGrantScopes, parseJsonConfig, resolveControlConsent, validateInputMessage, validateRate } from "./core.mjs";
import { scanCodeForCode } from "./input-map.mjs";

// Single instance only, on a fixed port. Silently taking the next port when
// another agent (exe or Node) is already running splits pairing: the page
// talks to the first agent while the user types the second agent's code.
const port = 17655;
// 同意ファイルはユーザー専用ディレクトリに置く（TEMP直下の予測可能パスを避ける）。
const stateDir = process.platform === "win32" && process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "OneDisplay")
  : path.join(os.tmpdir(), "onedisplay-agent");
fs.mkdirSync(stateDir, { recursive: true });
const stateFile = path.join(stateDir, "onedisplay-agent-state.json");
const controlFile = path.join(stateDir, "onedisplay-agent-control.json");
let controlEnabled = false;
let controlExpiresAt = 0;
let controlTimeoutMinutes = Number(process.env.ONEDISPLAY_CONTROL_MINUTES || 60);
if (!Number.isFinite(controlTimeoutMinutes) || controlTimeoutMinutes < 1 || controlTimeoutMinutes > 240) {
  controlTimeoutMinutes = 60;
}
let pairingCode = "";
let pairExpiresAt = 0;
let pairFailures = 0;
let pairLockUntil = 0;
let pairLockStep = 0;
let lastDialogAt = 0;
let pairedToken = "";
let pairedOrigin = "";
let tokenExpiresAt = 0;
function rotatePairingCode() {
  pairingCode = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  pairExpiresAt = Date.now() + 10 * 60 * 1000;
}
rotatePairingCode();
let targetDisplay = null;
let activeKeys = new Set();
let activeButtons = new Set();
const grantedViewers = new Map(); // viewer -> {mouse,keyboard,system,expiresAt}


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
  const now = Date.now();
  if (now - lastDialogAt < 60_000 && lastDialogAt !== 0) return;
  lastDialogAt = now;
  const dialog = path.join(path.dirname(fileURLToPath(import.meta.url)), "pair-dialog.ps1");
  // コードはコマンドライン引数に載せず標準入力で渡す。
  const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-File", dialog], {
    windowsHide: true,
  });
  child.stdin.end(code);
}

function hostAllowed(request) {
  const host = request.headers.host || "";
  return /^127\.0\.0\.1:\d+$/.test(host) || /^localhost:\d+$/.test(host);
}

function send(ws, message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 64 * 1024) { ws.close(); return; }
  ws.send(JSON.stringify(message));
}

function releaseInputs() {
  for (const key of activeKeys) {
    const scan = scanCodeForCode(key);
    if (windows && scan) windows.sendKey(scan, false);
  }
  for (const button of activeButtons) {
    if (windows) windows.mouseButton(button, false);
  }
  activeKeys.clear();
  activeButtons.clear();
}

function releaseAll() {
  releaseInputs();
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
let pendingClients = 0;
function startServer() {
  wss = new WebSocketServer({
    host: "127.0.0.1",
    port,
    maxPayload: 4096,
    verifyClient: ({ req }, done) => {
      if (wss && wss.clients.size + pendingClients >= 8) return done(false, 503, "too many connections");
      pendingClients++;
      req._odPending = true;
      req.on("close", () => {
        if (req._odPending) { req._odPending = false; pendingClients = Math.max(0, pendingClients - 1); }
      });
      if (!hostAllowed(req)) return done(false, 403, "host rejected");
      if (!originAllowed(req.headers.origin)) return done(false, 403, "origin rejected");
      done(true);
    },
  });
  wss.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(
        "既にOneDisplayエージェントが起動しています。\n" +
        "古いエージェント（exe版を含む）を終了してから、もう一度起動してください。\n" +
        "2つ起動すると、共有ページは古い方に接続し、このコードではペアリングできません。",
      );
      process.exit(1);
    }
    console.error(error);
  });
  wss.on("connection", (ws, request) => {
    if (request._odPending) { request._odPending = false; pendingClients = Math.max(0, pendingClients - 1); }
    const origin = request.headers.origin;
    let authenticated = false;
    const rate = { move: [], input: [] };
    const seqByViewer = new Map();
    send(ws, { t: "hello", kind: "node" });
    ws.on("message", (raw) => {
      try {
      if (raw.length > 4096) return;
      let message;
      try { message = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.t === "pair") {
        const now = Date.now();
        const codeOk = typeof message.code === "string"
          && message.code.length === pairingCode.length
          && crypto.timingSafeEqual(Buffer.from(message.code), Buffer.from(pairingCode));
        if (now < pairLockUntil || now > pairExpiresAt || !codeOk) {
          if (now > pairExpiresAt) {
            rotatePairingCode();
            showPairDialog(pairingCode);
            send(ws, { t: "pair-failed", reason: "locked" });
            return;
          }
          if (now >= pairLockUntil) {
            pairFailures++;
            if (pairFailures >= 5) {
              pairFailures = 0;
              pairLockStep++;
              pairLockUntil = now + 30_000 * 2 ** Math.min(pairLockStep - 1, 4);
              rotatePairingCode();
              showPairDialog(pairingCode);
              send(ws, { t: "pair-failed", reason: "locked" });
              return;
            }
          }
          send(ws, { t: "pair-failed", reason: "mismatch" });
          return;
        }
        pairFailures = 0;
        pairLockStep = 0;
        authenticated = true;
        ws.isPaired = true;
        ws.pairedTokenValue = null; // 下で新しいtokenを入れる
        pairedOrigin = origin;
        pairedToken = crypto.randomBytes(32).toString("hex");
        ws.pairedTokenValue = pairedToken;
        tokenExpiresAt = now + 12 * 60 * 60 * 1000;
        // 世代切替の瞬間に押下中キー/ボタンを解放する（残留対策）。
        releaseInputs();
        grantedViewers.clear();
        targetDisplay = null;
        rotatePairingCode(); // 単回使用
        for (const client of wss.clients) {
          if (client !== ws && client.isPaired) client.close();
        }
        send(ws, { t: "paired", token: pairedToken });
        send(ws, {
          t: "status",
          state: !windows ? "error" : controlEnabled ? "connected" : "control-disabled",
          detail: !windows ? "Windows APIを利用できません"
            : controlEnabled ? "エージェント接続済み・操作許可中" : "エージェント側の操作許可がOFFです",
        });
        return;
      }
      if (!authenticated || !pairedToken || Date.now() > tokenExpiresAt
        || typeof message.token !== "string"
        || message.token.length !== pairedToken.length
        || !crypto.timingSafeEqual(Buffer.from(message.token), Buffer.from(pairedToken))
        || origin !== pairedOrigin) return;
      // 入力以外のメッセージにも頻度制限を付ける。
      if (message.t !== "input" && !validateRate(rate, "input", Date.now())) return;
      if (message.t === "grant") {
        // 同意OFF中は記録しない（ONで旧grantが復活しない）。結果は必ず応答する。
        let ok = false;
        let reason = "";
        if (typeof message.viewer !== "string" || message.viewer === "") reason = "invalid-viewer";
        else if (!controlEnabled) reason = "control-disabled";
        else if (grantedViewers.has(message.viewer) || grantedViewers.size < 4) {
          grantedViewers.set(message.viewer, { ...parseGrantScopes(message.scopes), expiresAt: Date.now() + 30 * 60 * 1000 });
          seqByViewer.delete(message.viewer);
          ok = true;
        } else reason = "limit";
        send(ws, { t: "grant-result", viewer: message.viewer, ok, reason });
        if (!controlEnabled) {
          send(ws, { t: "status", state: "control-disabled", detail: "エージェント側の操作許可がOFFです" });
        }
      } else if (message.t === "revoke") {
        if (typeof message.viewer === "string" && grantedViewers.delete(message.viewer)) releaseInputs();
        if (typeof message.viewer === "string") seqByViewer.delete(message.viewer);
      } else if (message.t === "input") {
        const grant = grantedViewers.get(message.viewer);
        if (!controlEnabled || !grant) return;
        if (grant.expiresAt && Date.now() > grant.expiresAt) { grantedViewers.delete(message.viewer); return; }
        if (!validateInputMessage(message.m)) return;
        if (!inputAllowedByScopes(grant, message.m, activeKeys)) return;
        const kind = message.m.t === "move" ? "move" : "input";
        // 解放系はレート制限で落とさない（キー残留防止）。
        const releaseOnly = message.m.t === "up" || (message.m.t === "key" && !message.m.down)
          || (message.m.t === "keysync" && message.m.codes.length === 0);
        if (!releaseOnly && !validateRate(rate, kind, Date.now())) return;
        const monitor = targetDisplay || windows?.primaryDisplay?.() || null;
        const desktop = windows?.virtualDesktopBounds();
        if (message.m.t === "move") {
          const previous = seqByViewer.get(message.viewer) ?? -1;
          if (!Number.isSafeInteger(message.m.seq) || message.m.seq <= previous) return;
          seqByViewer.set(message.viewer, message.m.seq);
          const point = mapNormalizedPoint(message.m, desktop, monitor);
          if (point) windows?.moveMouse(point);
        } else if (message.m.t === "down" || message.m.t === "up") {
          if (!Number.isInteger(message.m.btn)) return;
          const point = mapNormalizedPoint(message.m, desktop, monitor);
          if (point && windows?.mouseButtonAt) {
            if (message.m.t === "down") {
              activeButtons.add(message.m.btn);
              windows.mouseButtonAt(point, message.m.btn, true);
            } else if (activeButtons.delete(message.m.btn)) {
              // 自分が押したボタンだけ解放（ホスト本人の物理ドラッグ保護）。
              windows.mouseButtonAt(point, message.m.btn, false);
            }
          } else if (message.m.t === "up" && activeButtons.delete(message.m.btn)) {
            windows?.mouseButton(message.m.btn, false);
          }
        } else if (message.m.t === "wheel") {
          const point = mapNormalizedPoint(message.m, desktop, monitor);
          if (point) {
            windows?.moveMouse(point);
            windows?.mouseWheel(message.m.dx, message.m.dy);
          }
        } else if (message.m.t === "key") {
          const scan = scanCodeForCode(message.m.code);
          if (!scan) return;
          if (message.m.down) {
            activeKeys.add(message.m.code);
            windows?.sendKey(scan, true);
          } else if (activeKeys.delete(message.m.code)) {
            windows?.sendKey(scan, false);
          }
        } else if (message.m.t === "keysync") {
          // 閲覧側の押下集合を正として照合する。keyupを取りこぼしても
          // 次の同期で残留キーが解放される。
          const desired = new Set(message.m.codes.filter((code) => scanCodeForCode(code)));
          for (const code of [...activeKeys]) {
            if (!desired.has(code)) {
              activeKeys.delete(code);
              windows?.sendKey(scanCodeForCode(code), false);
            }
          }
          for (const code of desired) {
            if (!activeKeys.has(code)) {
              activeKeys.add(code);
              windows?.sendKey(scanCodeForCode(code), true);
            }
          }
        } else if (message.m.t === "text") {
          windows?.sendUnicode(message.m.s);
        }
      } else if (message.t === "list-displays") {
        send(ws, { t: "displays", list: windows?.listDisplays() || [] });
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
    const unauthTimer = setTimeout(() => { if (!authenticated) ws.close(); }, 30_000);
    // 認証後も無通信接続を残さない。ping/pongで生存確認する。
    let alive = true;
    ws.on("pong", () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      try { ws.ping(); } catch {}
    }, 30_000);
    ws.on("close", () => {
      clearTimeout(unauthTimer);
      clearInterval(heartbeat);
      // 自分の世代が現行の場合のみ失効させる（再ペアリング直後の
      // 旧接続切断が新しいtoken/grantを消さない）。
      if (authenticated && ws.pairedTokenValue && pairedToken === ws.pairedTokenValue) {
        releaseAll();
        pairedToken = "";
        pairedOrigin = "";
        targetDisplay = null;
      }
      sendStateToAll();
    });
  });
  wss.on("listening", () => {
    // Only touch the shared control/state files and spawn the tray once we
    // know this process owns the port. A duplicate start must not flip the
    // running agent's consent or leave a second tray icon behind.
    initializeControlAndTray();
    console.log(`OneDisplayエージェント待受: 127.0.0.1:${port}`);
    console.log("共有ページでダイアログのコードを入力し、通知領域のOneDisplayから「リモート操作を許可」を選んでください。");
    showPairDialog(pairingCode);
  });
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

function initializeControlAndTray() {
  const startAllowed = process.argv.includes("--allow-control")
    || process.env.ONEDISPLAY_ALLOW_CONTROL === "1";
  fs.writeFileSync(controlFile, JSON.stringify({ enable: startAllowed }), "utf8");
  if (startAllowed) console.log("起動時オプションによりリモート操作を許可状態で開始します。");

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
}

startServer();
