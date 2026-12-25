import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { WebSocketServer, WebSocket } from "ws";
import { inputAllowedByScopes, isSystemChord, isToggleKey, mapNormalizedPoint, originAllowed, parseControlConfig, createConsentLatch, latchConsentState, observeConsentLatch, parseGrantScopes, parseJsonConfig, resolveControlConsent, resolveGrantExpiry, scopeLossRelease, validateInputMessage, validateRate } from "./core.mjs";

const version = "1.4.1";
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
// トレイ「終了」は別ファイルでも通知する。制御ファイルへのpanic等の
// 上書きと競合しても exit が消えないようにするため。
const exitFile = path.join(stateDir, "onedisplay-agent-exit.json");
let controlEnabled = false;
// panic/期限切れ後に enable:false をファイルへ書けなかった場合、古い
// enable:true で同意が復活しないよう、ファイル側で enable!=true を
// 観測するまで再有効化を止めるラッチ。起動直後は前回分の残存を疑い
// ONで始め、初期化で明示許可（--allow-control）の場合だけ外す。
// {latched, nonce, nonceUnknown}。遷移はcore.mjsの純粋関数で行う。
let consentLatch = createConsentLatch();
// トレイ「終了」の exit:true を読み取ったら保持する。panic等の
// 上書きで exit が消えても終了を取りこぼさない。
let exitLatched = false;
// 初期化で制御ファイルを上書き済みか。初期化前に残っていた exit:true は
// 前回プロセス分なので保持対象にしない。
let controlInitialized = false;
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
// キー/ボタンごとの保持閲覧者集合。最後の保持者のupでのみ物理解放し、
// 他閲覧者のupや権限なし閲覧者のupで解放・移動しない。
let activeKeys = new Map(); // code -> Set<viewer>
let activeButtons = new Map(); // btn -> Set<viewer>
const grantedViewers = new Map(); // viewer -> {mouse,keyboard,system,expiresAt}

function heldKeyUnion(exceptViewer = null) {
  const union = new Set();
  for (const [code, holders] of activeKeys) {
    if ([...holders].some((viewer) => viewer !== exceptViewer)) union.add(code);
  }
  return union;
}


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
// 制御ファイル専用。読み取り/パース失敗・非オブジェクトはnullを返し、
// 「OFFを観測した」と誤認しない（一時失敗でラッチ解除→同意復活防止）。
function readControl() {
  try { return parseControlConfig(fs.readFileSync(controlFile, "utf8")); } catch { return null; }
}
function latchConsent() {
  // 読み取れない場合はnonce不明としてfresh判定を止める（保持nonceが古い
  // サイクルのものだと残存enable:trueを新許可と誤認するため）。
  consentLatch = latchConsentState(consentLatch, readControl());
}

function safeWrite(file, text) {
  try { fs.writeFileSync(file, text, "utf8"); return true; } catch (error) {
    console.error("状態ファイルへ書き込めませんでした:", error.message);
    return false;
  }
}

// 制御ファイルへの書き込み。トレイ「終了」の exit:true が既に書かれて
// いたら上書きで消さず保持し、終了ラッチも立てる。
function writeControlFile(config) {
  if (controlInitialized && readControl()?.exit === true) {
    exitLatched = true;
    config = { ...config, exit: true };
  }
  return safeWrite(controlFile, JSON.stringify(config));
}

// 文字数一致・バイト数不一致（マルチバイト文字）で timingSafeEqual が
// 例外を投げないよう、Buffer化してバイト長で比較する。
function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function writeState() {
  safeWrite(stateFile, JSON.stringify({
    state: controlEnabled ? "connected" : "control-disabled",
    detail: controlEnabled ? "操作を許可中" : "エージェント側の操作許可がOFFです",
    controlEnabled,
    expiresAt: controlExpiresAt,
  }));
}

function syncTrayControl() {
  const config = readControl();
  if (config === null) {
    // 一時的な読み取り失敗。ラッチも同意状態も変えない（OFF観測と
    // 誤認してラッチを解除しない）。期限切れだけは時刻で判定する。
    if (controlEnabled && controlExpiresAt <= Date.now()) {
      latchConsent();
      controlEnabled = false;
      controlExpiresAt = 0;
      releaseAll();
      for (const client of wss?.clients || []) {
        if (client.isPaired) send(client, { t: "consent-off" });
      }
      // 通常経路と同様にenable:falseの書き戻しを試みる。古い
      // enable:trueが残ったまま読めるようになると同意が復活し得る。
      writeControlFile({ enable: false });
      writeState();
      sendStateToAll();
    }
    // 読み取り失敗が続いてもstate鮮度を保つ（トレイが終了して
    // 緊急停止が使えなくなるのを防ぐ）。
    writeState();
    return;
  }
  if (controlInitialized && config.exit === true) exitLatched = true;
  // ファイル側でOFFを観測したらラッチ解除（次のfalse→trueで再有効化可）。
  // OFF観測を経なくても、nonceが変わったenable:trueは新しい明示許可
  // として解除する（期限切れ直後の再ONが1回握り潰されない）。
  consentLatch = observeConsentLatch(consentLatch, config);
  const wasEnabled = controlEnabled;
  const consent = resolveControlConsent(
    { enabled: controlEnabled, expiresAt: controlExpiresAt },
    config,
    Date.now(),
    controlTimeoutMinutes * 60000,
    consentLatch.latched,
  );
  controlEnabled = consent.enabled;
  controlExpiresAt = consent.expiresAt;
  if (consent.expired) {
    latchConsent();
    writeControlFile({ enable: false });
  } else if (consentLatch.latched && config.enable === true) {
    // 書けなかった古い enable:true が残っている。OFFへ書き戻して
    // 自己修復する（この間にトレイで許可を押しても、OFF観測後の
    // 再クリックが必要になる。fail-closed側に倒す）。
    writeControlFile({ enable: false });
  }
  if (wasEnabled && !controlEnabled) {
    releaseAll();
    // 同意OFF遷移を明示通知し、ページ側grantも全取消させる
    // （再ONで再承認なしに復活させない）。
    for (const client of wss?.clients || []) {
      if (client.isPaired) send(client, { t: "consent-off" });
    }
  }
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
  child.on("error", (error) => console.error("ペアリングダイアログを起動できませんでした:", error.message));
  child.stdin.on("error", () => {});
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
  const keys = [...activeKeys.keys()];
  const buttons = [...activeButtons.keys()];
  activeKeys.clear();
  activeButtons.clear();
  for (const key of keys) {
    try {
      const scan = scanCodeForCode(key);
      if (windows && scan) windows.sendKey(scan, false);
    } catch {}
  }
  for (const button of buttons) {
    try { if (windows) windows.mouseButton(button, false); } catch {}
  }
}

// 指定閲覧者が保持するキーだけ解放する（他閲覧者の保持は残す）。
function releaseViewerKeys(viewer) {
  for (const [code, holders] of [...activeKeys]) {
    if (!holders.delete(viewer)) continue;
    if (holders.size === 0) {
      activeKeys.delete(code);
      try {
        const scan = scanCodeForCode(code);
        if (windows && scan) windows.sendKey(scan, false);
      } catch {}
    }
  }
}

// 指定閲覧者が保持するボタンだけ解放する。
function releaseViewerButtons(viewer) {
  for (const [button, holders] of [...activeButtons]) {
    if (!holders.delete(viewer)) continue;
    if (holders.size === 0) {
      activeButtons.delete(button);
      try { if (windows) windows.mouseButton(button, false); } catch {}
    }
  }
}

// 指定閲覧者が保持する分だけ解放する（他閲覧者の保持は残す）。
function releaseViewerInputs(viewer) {
  releaseViewerKeys(viewer);
  releaseViewerButtons(viewer);
}

// grant失効を定期スイープし、入力が来なくても失効時点で押下を解放する。
function sweepExpiredGrants(now = Date.now()) {
  for (const [viewer, grant] of [...grantedViewers]) {
    if (grant.expiresAt && now > grant.expiresAt) {
      grantedViewers.delete(viewer);
      releaseViewerInputs(viewer);
    }
  }
}

function releaseAll() {
  releaseInputs();
  grantedViewers.clear();
}

function panic() {
  releaseAll();
  controlEnabled = false;
  controlExpiresAt = 0;
  // 書き込みに失敗しても古い enable:true で同意が復活しないよう
  // 先にラッチを立て、書き込みは1回リトライする。失敗が続いても
  // syncTrayControl がOFFへの書き戻しを繰り返す。
  latchConsent();
  if (!writeControlFile({ enable: false })) writeControlFile({ enable: false });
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
      const reject = (status, reason) => {
        if (req._odPending) { req._odPending = false; pendingClients = Math.max(0, pendingClients - 1); }
        return done(false, status, reason);
      };
      if (!hostAllowed(req)) return reject(403, "host rejected");
      if (!originAllowed(req.headers.origin)) return reject(403, "origin rejected");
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
    send(ws, { t: "hello", kind: "node", version, caps: { scopes: true, grantTtl: true } });
    ws.on("message", (raw) => {
      try {
      if (raw.length > 4096) return;
      let message;
      try { message = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.t === "pair") {
        const now = Date.now();
        const codeOk = timingSafeEqualString(message.code, pairingCode);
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
        || !timingSafeEqualString(message.token, pairedToken)
        || origin !== pairedOrigin) return;
      // 入力以外のメッセージにも頻度制限を付ける。
      // panic/revokeは入力洪水の直後でも必ず通す。
      if (message.t !== "input" && message.t !== "panic" && message.t !== "revoke"
        && !validateRate(rate, "input", Date.now())) return;
      if (message.t === "grant") {
        // 同意OFF中は記録しない（ONで旧grantが復活しない）。結果は必ず応答する。
        // ttlMsはホスト承認からの残り時間。再送で30分へ延長しない。
        sweepExpiredGrants();
        let ok = false;
        let reason = "";
        const scopes = parseGrantScopes(message.scopes);
        const expiresAt = resolveGrantExpiry(message.ttlMs);
        if (typeof message.viewer !== "string" || message.viewer === "") reason = "invalid-viewer";
        else if (!scopes.mouse && !scopes.keyboard && !scopes.system) reason = "no-scope";
        else if (expiresAt === null) reason = "expired";
        else if (!controlEnabled) reason = "control-disabled";
        else if (grantedViewers.has(message.viewer) || grantedViewers.size < 4) {
          // scope縮小時は失われる権限の保持入力を解放する
          // （Meta/ボタン保持中の縮小で物理押下が残留しないように）。
          const loss = scopeLossRelease(grantedViewers.get(message.viewer), scopes);
          if (loss.keys) releaseViewerKeys(message.viewer);
          if (loss.buttons) releaseViewerButtons(message.viewer);
          grantedViewers.set(message.viewer, { ...scopes, expiresAt });
          seqByViewer.delete(message.viewer);
          ok = true;
        } else reason = "limit";
        send(ws, { t: "grant-result", viewer: message.viewer, ok, reason, gen: message.gen ?? null });
        if (!controlEnabled) {
          send(ws, { t: "status", state: "control-disabled", detail: "エージェント側の操作許可がOFFです" });
        }
      } else if (message.t === "revoke") {
        if (typeof message.viewer === "string") {
          grantedViewers.delete(message.viewer);
          releaseViewerInputs(message.viewer);
          seqByViewer.delete(message.viewer);
        }
      } else if (message.t === "input") {
        if (!validateInputMessage(message.m)) return;
        const viewer = message.viewer;
        // 解放系はgrant失効・取消後も通す（保持者本人の分だけ解放される
        // ため悪用できず、押下残留を防げる）。レート制限でも落とさない。
        const releaseOnly = message.m.t === "up" || (message.m.t === "key" && !message.m.down)
          || (message.m.t === "keysync" && message.m.codes.length === 0);
        let grant = grantedViewers.get(viewer);
        if (grant?.expiresAt && Date.now() > grant.expiresAt) {
          grantedViewers.delete(viewer);
          releaseViewerInputs(viewer);
          grant = undefined;
        }
        if (!releaseOnly) {
          if (!controlEnabled || !grant) return;
          if (message.m.t === "keysync") {
            // keysyncは解放を先に処理するため、ここではkeyboard権限だけ
            // 見て、chord評価は解放後の和集合で本体側が行う。
            if (!grant.keyboard) return;
          } else if (!inputAllowedByScopes(grant, message.m, heldKeyUnion())) return;
          const kind = message.m.t === "move" ? "move" : "input";
          if (!validateRate(rate, kind, Date.now())) return;
        }
        const monitor = targetDisplay || windows?.primaryDisplay?.() || null;
        const desktop = windows?.virtualDesktopBounds();
        if (message.m.t === "move") {
          const previous = seqByViewer.get(viewer) ?? -1;
          if (!Number.isSafeInteger(message.m.seq) || message.m.seq <= previous) return;
          seqByViewer.set(viewer, message.m.seq);
          const point = mapNormalizedPoint(message.m, desktop, monitor);
          if (point) windows?.moveMouse(point);
        } else if (message.m.t === "down" || message.m.t === "up") {
          if (!Number.isInteger(message.m.btn)) return;
          const holders = activeButtons.get(message.m.btn) ?? new Set();
          if (message.m.t === "down") {
            const point = mapNormalizedPoint(message.m, desktop, monitor);
            if (!point || !windows?.mouseButtonAt) return;
            const first = holders.size === 0;
            holders.add(viewer);
            activeButtons.set(message.m.btn, holders);
            // 既に他閲覧者が保持中なら物理downは重ねない。
            if (first) windows.mouseButtonAt(point, message.m.btn, true);
            else windows?.moveMouse(point);
          } else if (holders.delete(viewer)) {
            // 自分が保持していた分だけ解放。最後の保持者のupでのみ
            // 物理解放し、保持していない閲覧者のupでは移動もしない。
            if (holders.size === 0) {
              activeButtons.delete(message.m.btn);
              const point = mapNormalizedPoint(message.m, desktop, monitor);
              if (point && windows?.mouseButtonAt) windows.mouseButtonAt(point, message.m.btn, false);
              else windows?.mouseButton(message.m.btn, false);
            }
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
          const holders = activeKeys.get(message.m.code) ?? new Set();
          if (message.m.down) {
            const repeat = holders.has(viewer);
            const first = holders.size === 0;
            holders.add(viewer);
            activeKeys.set(message.m.code, holders);
            // 本人のリピートは通し、他閲覧者の保持への相乗りでは重ねない。
            // ただしトグルキーのリピート再注入は状態を反転させるため捨てる。
            if (first || (repeat && !isToggleKey(message.m.code))) windows?.sendKey(scan, true);
          } else if (holders.delete(viewer) && holders.size === 0) {
            activeKeys.delete(message.m.code);
            windows?.sendKey(scan, false);
          }
        } else if (message.m.t === "keysync") {
          // 当該閲覧者の押下集合を正として照合する（他閲覧者の保持は
          // 触らない）。keyupを取りこぼしても次の同期で解放される。
          const desired = new Set(message.m.codes.filter((code) => scanCodeForCode(code)));
          for (const [code, holders] of [...activeKeys]) {
            if (desired.has(code) || !holders.delete(viewer)) continue;
            if (holders.size === 0) {
              activeKeys.delete(code);
              windows?.sendKey(scanCodeForCode(code), false);
            }
          }
          // 追加分は解放後の和集合でchord再評価する。成立する場合は
          // 追加だけ見送る（解放は済んでいる）。
          if (desired.size && grant && !grant.system
            && isSystemChord(new Set([...heldKeyUnion(), ...desired]))) return;
          for (const code of desired) {
            const holders = activeKeys.get(code) ?? new Set();
            const first = holders.size === 0;
            holders.add(viewer);
            activeKeys.set(code, holders);
            if (first) windows?.sendKey(scanCodeForCode(code), true);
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
  // 前回プロセス分の enable/exit が残っていても引き継がないよう上書きする。
  // 書けないまま起動すると古い同意・終了指示と区別できないため、リトライ
  // しても失敗したら起動を中止する（fail-closed）。
  // 前回分のexit通知が残っていたら消す（今回の終了指示と区別する）。
  try { fs.unlinkSync(exitFile); } catch {}
  // 一時的なロック（AV走査等）で即中止しないよう、間隔を空けて
  // リトライする。制御ファイルだけでなく状態ファイルも書けない場合は
  // トレイ表示・同意状態が保証できないため中止する（fail-closed）。
  const writeInitial = () => safeWrite(controlFile, JSON.stringify({ enable: startAllowed }))
    && safeWrite(stateFile, JSON.stringify({
      state: startAllowed ? "connected" : "control-disabled",
      detail: startAllowed ? "操作を許可中" : "エージェント側の操作許可がOFFです",
      controlEnabled: startAllowed,
      expiresAt: 0,
    }));
  let initialOk = writeInitial();
  for (let attempt = 0; !initialOk && attempt < 4; attempt++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250 * (attempt + 1));
    initialOk = writeInitial();
  }
  if (!initialOk) {
    console.error("制御ファイルへ書き込めないため起動を中止します。");
    process.exit(1);
  }
  controlInitialized = true;
  if (startAllowed) {
    consentLatch = { ...consentLatch, latched: false, nonceUnknown: false };
    console.log("起動時オプションによりリモート操作を許可状態で開始します。");
  }

  syncTrayControl();
  if (process.platform === "win32") {
    const tray = path.join(path.dirname(fileURLToPath(import.meta.url)), "tray.ps1");
    const trayChild = spawn("powershell.exe", ["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-File", tray], {
      windowsHide: true,
    });
    trayChild.on("error", (error) => console.error("トレイを起動できませんでした:", error.message));
  }
  setInterval(syncTrayControl, 1000);
  setInterval(sweepExpiredGrants, 1000);
  setInterval(() => {
    if (process.platform !== "win32") return;
    const control = readControl();
    if (exitLatched || control?.exit === true || fs.existsSync(exitFile)) {
      // トレイ「終了」: 解放してプロセス自体を終える（待受を残さない）。
      panic();
      process.exit(0);
    }
    if (control?.panic === true) panic();
  }, 100).unref();
}

// 異常終了時に押下キー/ボタンを残さない。
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try { releaseAll(); } catch {}
    process.exit(0);
  });
}
process.on("uncaughtException", (error) => {
  console.error("予期しないエラー:", error);
  try { releaseAll(); } catch {}
  process.exit(1);
});

startServer();
