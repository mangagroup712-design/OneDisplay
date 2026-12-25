import { RTC_CONFIG, tuneSdp, api } from "./rtc.js";
import { KEYBOARD_LOCK_KEYS, createWheelCoalescer, eventSourceReconnectDelay, fullscreenInputBlocked, fullscreenToggleAction, iosFullscreenWatchAction, isFullscreenExitKey, isReleaseOnlyInput, normalizeWheelDelta, normalizedVideoPoint, releaseQueueAction, shouldRecreateEventSource, shouldSendInputWhileBlocked } from "./control.js";

const $ = (id) => document.getElementById(id);
const banner = $("banner");
const video = $("screen");
const viewerPanel = $("viewer-panel");
const params = new URLSearchParams(location.search);

let connection = null;
let remoteStream = null;
let statsTimer = 0;
let lastStats = null;
let wakeLock = null;
let viewportTimer = 0;
let resizeObserver = null;
let controlGranted = false;
let controlScopes = new Set(); // H4: mouse / keyboard / system
let joining = false;
let blackoutActive = false;
// 全画面仕様（2026-12-20）: PC（マウス＋物理キーボード）で操作許可が
// ある場合だけ全画面中も操作できる。許可なし・モバイルは閲覧専用。
let fullscreenActive = false;
let keyboardLockHeld = false;
let keyboardLockGeneration = 0;
function hasFinePointer() {
  return window.matchMedia?.("(hover: hover) and (pointer: fine)").matches ?? false;
}
// PC＋操作許可の全画面操作モードか。
function fullscreenControlActive() {
  return fullscreenActive && controlGranted && hasFinePointer();
}
// 全画面が入力を止める状態か（閲覧専用全画面）。
function fullscreenBlocksInput() {
  return fullscreenInputBlocked({
    fullscreen: fullscreenActive, granted: controlGranted, finePointer: hasFinePointer(),
  });
}
function actualFullscreen() {
  return document.fullscreenElement === viewerPanel || Boolean(video.webkitDisplayingFullscreen);
}
// 全画面案内の既定文言（join.htmlの初期表示）。Keyboard Lock取得失敗の
// 案内を、後で取得成功したらここへ戻すために保持する。
const defaultFsHintText = $("fs-hint")?.textContent ?? "";
// 端末・対応状況に合わせた既定の終了案内へ戻す。lockだけでなくunlockも
// 無ければKeyboard Lockは使えない（syncKeyboardLockが早期returnする）ため、
// 対応判定は両方そろっている場合だけにする。
function setDefaultFsHint() {
  const hint = $("fs-hint");
  if (!hint) return;
  if (/iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
    hint.textContent = "全画面中は閲覧専用です（操作は全画面を出てから）。終了はシステムジェスチャ、または標準コントロールで行ってください。";
  } else if (!hasFinePointer()) {
    hint.textContent = "全画面中は閲覧専用です（操作は全画面を出てから）。終了はEscキー、またはOS／ブラウザーのシステムジェスチャで行ってください。";
  } else if (!navigator.keyboard?.lock || !navigator.keyboard?.unlock) {
    hint.textContent = "PCで操作許可中は全画面でも操作できます。ただしこのブラウザはKeyboard Lock非対応のため、Esc・Windowsキーは共有側へ送られずローカルで効きます。全画面の終了はF11キーです。操作許可がない場合の全画面は閲覧専用です。";
  } else {
    hint.textContent = defaultFsHintText;
  }
}
function showKeyboardLockFailureHint() {
  // 無言で諦めない。Esc/Windowsキーが共有側へ行かないことを案内する。
  const hint = $("fs-hint");
  if (hint) hint.textContent = "このブラウザではKeyboard Lockを取得できませんでした。全画面中も操作はできますが、Esc・Windowsキーは共有側へ送られずローカルで効きます。全画面の終了はF11キーです。";
}
// Keyboard Lock: 操作ON＋PC＋全画面の間だけEsc・Windowsキー等を奪い、
// 共有側へ全振りする。F11はロック対象外で全画面解除の出口にする。
// 非対応ブラウザ・取得失敗時はロックなしで操作だけ続ける。
function syncKeyboardLock() {
  const want = fullscreenControlActive() && controlScopes.has("keyboard")
    && document.fullscreenElement === viewerPanel;
  const keyboard = navigator.keyboard;
  if (!keyboard?.lock || !keyboard?.unlock) {
    if (want) setDefaultFsHint();
    return;
  }
  if (want && !keyboardLockHeld) {
    keyboardLockHeld = true;
    const generation = ++keyboardLockGeneration;
    let lockPromise;
    try {
      lockPromise = keyboard.lock(KEYBOARD_LOCK_KEYS);
    } catch {
      // 同期throwでも無言にしない（Promise rejectと同じ案内を出す）。
      keyboardLockHeld = false;
      showKeyboardLockFailureHint();
      return;
    }
    Promise.resolve(lockPromise).then(() => {
      if (generation !== keyboardLockGeneration) return; // 古い取得結果は捨てる
      // 取得できたので、過去の失敗案内が残っていれば既定へ戻す。
      setDefaultFsHint();
      // 取得完了時点で条件が崩れていたら即解除する。
      if (!fullscreenControlActive() || !controlScopes.has("keyboard")
        || document.fullscreenElement !== viewerPanel) {
        keyboardLockHeld = false;
        try { keyboard.unlock(); } catch {}
      }
    }).catch(() => {
      if (generation !== keyboardLockGeneration) return;
      keyboardLockHeld = false;
      showKeyboardLockFailureHint();
    });
  } else if (!want && keyboardLockHeld) {
    keyboardLockGeneration++;
    keyboardLockHeld = false;
    try { keyboard.unlock(); } catch {}
  }
}
// 全画面操作モードの見た目（カーソル表示）を状態に合わせる。
function syncFullscreenControlUi() {
  document.querySelector(".page")?.classList.toggle("fullscreen-control", fullscreenControlActive());
  syncKeyboardLock();
}
let iosFullscreenWatchTimer = 0;
let keyboardInputFocused = false;
let restoreKeyboardFocus = false;
const pressedPhysicalKeys = new Set();
// 解放世代。releaseAllInputs のたびに進め、古い長押しタイマーの
// down送信を無効化する。
let inputGeneration = 0;
const pendingInputTimers = new Set();
function setInputTimer(fn, ms) {
  const generation = inputGeneration;
  const id = window.setTimeout(() => {
    pendingInputTimers.delete(id);
    if (generation === inputGeneration) fn();
  }, ms);
  pendingInputTimers.add(id);
  return id;
}

function setControlGranted(granted) {
  controlGranted = granted;
  if (granted) startKeySyncHeartbeat(); else stopKeySyncHeartbeat();
  if (!granted) controlScopes = new Set();
  document.getElementById("viewer-panel")?.classList.toggle("control-granted", granted);
  // 許可の付与・失効で全画面操作モードとキーボードロックを追従させる。
  // 失効時は呼び出し側が先にreleaseAllInputs済み（押下残留なし）。
  if (typeof syncFullscreenControlUi === "function") syncFullscreenControlUi();
}
let agentReady = false;
// 拒否・取消など直近の操作結果。周期的なagent-statusで上書きしない。
// 次に操作リクエストを送るか退出するまで保持する。
let stickyControlStatus = "";
function setStickyControlStatus(text) {
  stickyControlStatus = text;
  $("control-status").textContent = text;
}
let userUnmuted = false;
let controlRequestTimer = 0;
let moveSequence = 0;
let compositionActive = false;
let ignoreComposedInput = false;
let zoomScale = 1;
const latchedSpecialKeys = new Set();
const activePointers = new Map();

// 押下中キーの正は「物理キー ∪ ラッチ特殊キー」。同じコードを両方で
// 押しても、片方の解放で誤って up を送らないよう実効集合の変化だけ送る。
function effectivePressedKeys() {
  return new Set([...pressedPhysicalKeys, ...latchedSpecialKeys]);
}
let keySyncTimer = 0;
function sendKeySync() {
  // 閲覧専用全画面ではkeysyncハートビートも止める（空集合の解放はreleaseAllInputsが直接送る）。
  if (!controlGranted || blackoutActive || fullscreenBlocksInput()) return;
  sendInput({ t: "keysync", codes: [...effectivePressedKeys()] });
}
function updateKeySource(source, code, down) {
  const before = effectivePressedKeys().has(code);
  if (down) source.add(code); else source.delete(code);
  const after = effectivePressedKeys().has(code);
  if (before !== after) sendInput({ t: "key", code, down: after });
  // keyup 取りこぼし時の自己回復用に、変化のたび状態も同期する。
  sendKeySync();
}
function startKeySyncHeartbeat() {
  window.clearInterval(keySyncTimer);
  // 押下集合を1秒ごとに再送し、エージェント側で残留キーを照合解放する。
  keySyncTimer = window.setInterval(sendKeySync, 1000);
}
function stopKeySyncHeartbeat() {
  window.clearInterval(keySyncTimer);
  keySyncTimer = 0;
}

function releaseLatchedSpecialKeys() {
  if (!controlGranted) return;
  for (const code of [...latchedSpecialKeys]) updateKeySource(latchedSpecialKeys, code, false);
  for (const button of document.querySelectorAll(".special-key")) button.classList.remove("active");
  setZoom(1);
}

// tagはバナーの出所管理用。再接続バナーの消去で無関係なバナーを
// 消したり、逆に古いtagが残って誤消去したりしないよう、表示のたびに
// tagを付け替え、tag指定の消去は一致した場合だけ行う。
function showBanner(message, kind = "error", tag = "") {
  banner.textContent = message;
  banner.className = `banner ${kind}`;
  banner.dataset.tag = tag;
}

function clearBanner(tag = "") {
  if (tag && banner.dataset.tag !== tag) return;
  banner.classList.add("hidden");
  banner.dataset.tag = "";
}

function setStatus(message) {
  $("status").textContent = message;
}

// 文字入力は最大200コード単位のチャンクで、受信側レート制限（200件/秒）に
// 当たらないよう間隔を空けて送る。大量ペーストの中抜け防止。
// チャンクが滞留している間は、後続のキー・クリック・wheel等も同じ
// キューへ直列化する。追い越すと、貼り付け完了前にEnter確定や
// フォーカス移動が先行して入力先がずれるため。moveだけはカーソル
// 位置のみで順序が結果を変えず、滞留させると大きく遅れるので対象外。
// 送信待ちテキストには総量上限を設け、超過分は黙って捨てず明示する。
const MAX_QUEUED_TEXT_UNITS = 100_000;
const inputSendQueue = [];
let inputSendTimer = 0;
let queuedTextUnits = 0;
// 画面側ポインタ状態（mouseButtons/touches）のクリア口。実体は
// installScreenControls のクロージャにあるため、ここへ公開してもらう。
// 解放時に消さないと、次回の同じボタンのdownが抑止されたり、
// タッチ数がずれたまま残る。
let clearScreenPointerState = () => {};

function pumpInputQueue() {
  if (inputSendTimer) return;
  const message = inputSendQueue.shift();
  if (!message) return;
  if (message.t === "text") {
    queuedTextUnits = Math.max(0, queuedTextUnits - message.s.length);
  }
  dispatchInput(message);
  if (inputSendQueue.length) {
    inputSendTimer = window.setTimeout(() => {
      inputSendTimer = 0;
      pumpInputQueue();
    }, 8);
  }
}

function sendTextChunked(text) {
  let chunk = "";
  let acceptedUnits = 0;
  let droppedChars = 0;
  // コードポイント境界で分割する。UTF-16単位で切るとサロゲートペア
  // （絵文字等）がチャンク境界で分断され、文字化けする。
  for (const char of text) {
    if (droppedChars > 0
      || queuedTextUnits + acceptedUnits + char.length > MAX_QUEUED_TEXT_UNITS) {
      droppedChars++;
      continue;
    }
    if (chunk.length + char.length > 200) {
      inputSendQueue.push({ t: "text", s: chunk });
      chunk = "";
    }
    chunk += char;
    acceptedUnits += char.length;
  }
  if (chunk) inputSendQueue.push({ t: "text", s: chunk });
  queuedTextUnits += acceptedUnits;
  if (droppedChars > 0) {
    showBanner(`貼り付けが長すぎるため、送信待ち上限を超えた${droppedChars.toLocaleString()}文字は送信しませんでした。残りは分けて貼り付けてください。`);
  }
  pumpInputQueue();
}

function sendOnChannel(name, message) {
  const channel = connection?.channels.get(name);
  if (channel?.readyState === "open") {
    channel.send(JSON.stringify(message));
    return true;
  }
  return false;
}

let heldButtons = 0;
// 送信済みの押下集合。ペースト滞留中でも、対応するdownが送信済みの
// 解放系はキューを追い越して即送る（最大約4秒の押下残留防止）。
const sentDownKeys = new Set();
const sentDownButtons = new Set();

function inputGateAllows(message) {
  if (!controlGranted) return false;
  // H4権限分離（最終判定はエージェント側。ここは無駄送信の抑止）。
  const releaseOnly = isReleaseOnlyInput(message);
  if (!releaseOnly) {
    if (["move", "down", "wheel"].includes(message.t) && !controlScopes.has("mouse")) return false;
    if ((message.t === "key" || message.t === "text" || message.t === "keysync") && !controlScopes.has("keyboard")) return false;
  }
  // ブラックアウト中は新規入力を止める（解放系だけ通す）。
  if (!shouldSendInputWhileBlocked(blackoutActive, message)) return false;
  // 閲覧専用全画面（許可なし・モバイル）では新規入力を送らず解放系だけ通す。
  // PC＋許可の全画面操作モードでは通常通り送る。
  if (!shouldSendInputWhileBlocked(fullscreenBlocksInput(), message)) return false;
  return true;
}

function dispatchInput(message, channel = "reliable") {
  // キュー滞留中に許可・ブラックアウト・全画面状態が変わっていたら、
  // 送信直前の判定で落とす。
  if (!inputGateAllows(message)) return;
  if (message.t === "down" || message.t === "up") flushPendingMove();
  if (message.t === "down") heldButtons++;
  else if (message.t === "up") heldButtons = Math.max(0, heldButtons - 1);
  const sent = sendOnChannel(channel, message);
  if (sent) {
    if (message.t === "key") {
      if (message.down) sentDownKeys.add(message.code); else sentDownKeys.delete(message.code);
    } else if (message.t === "down") sentDownButtons.add(message.btn);
    else if (message.t === "up") sentDownButtons.delete(message.btn);
    else if (message.t === "keysync") {
      sentDownKeys.clear();
      for (const code of message.codes) sentDownKeys.add(code);
    }
  }
}

function sendInput(message, channel = "reliable") {
  if (!inputGateAllows(message)) return;
  if (message.t !== "move" && (inputSendQueue.length || inputSendTimer)) {
    // 解放系の追い越しはdown送信済みの場合のみ。downがまだキュー内
    // （未送信）なら相殺せず解放も直列化する。相殺するとペースト滞留中
    // の短押下（貼り付けてすぐEnter等）が無言で消失する。
    if (isReleaseOnlyInput(message)
      && releaseQueueAction(inputSendQueue, message, sentDownKeys, sentDownButtons) === "overtake") {
      // 追い越す解放より後に古いkeysyncが届いて押下を復活させないよう、
      // キュー内のkeysyncから解放済みコードを外す（down自体は消さない）。
      if (message.t === "key") {
        for (const queued of inputSendQueue) {
          if (queued.t === "keysync") {
            queued.codes = queued.codes.filter((code) => code !== message.code);
          }
        }
      } else if (message.t === "keysync") {
        for (let i = inputSendQueue.length - 1; i >= 0; i--) {
          if (inputSendQueue[i].t === "keysync") inputSendQueue.splice(i, 1);
        }
      }
      dispatchInput(message, channel);
      return;
    }
    // wheelはキュー内で最新位置へ合体し、滞留で解放を延ばさない。
    if (message.t === "wheel") {
      const queuedWheel = inputSendQueue.find((queued) => queued.t === "wheel");
      if (queuedWheel) {
        queuedWheel.dx += message.dx;
        queuedWheel.dy += message.dy;
        queuedWheel.x = message.x;
        queuedWheel.y = message.y;
        return;
      }
    }
    inputSendQueue.push(message);
    pumpInputQueue();
    return;
  }
  dispatchInput(message, channel);
}

// wheel は合体して約60回/秒に抑える。細かい delta の取りこぼしと
// レート制限による keyup 圧迫を防ぐ。
const wheelCoalescer = createWheelCoalescer(
  (message) => sendInput({ t: "wheel", ...message }),
  (fn) => window.setTimeout(fn, 16),
);
function queueWheel(dx, dy, point) {
  if (!controlGranted || !point || fullscreenBlocksInput()) return;
  // ブラックアウト中は入口で捨てる。合体キューに蓄積すると、終了直後に
  // まとめてスクロールが飛ぶ。
  if (blackoutActive) return;
  wheelCoalescer.push(dx, dy, point);
}
function queueWheelEvent(event, point) {
  queueWheel(
    normalizeWheelDelta(event.deltaX, event.deltaMode, window.innerWidth),
    normalizeWheelDelta(event.deltaY, event.deltaMode, window.innerHeight),
    point,
  );
}

// 許可を落とす前に、押下中のキーとボタンをすべて解放する。
function releaseAllInputs() {
  inputGeneration++;
  for (const id of pendingInputTimers) window.clearTimeout(id);
  pendingInputTimers.clear();
  for (const pointer of activePointers.values()) window.clearTimeout(pointer.timer);
  activePointers.clear();
  wheelCoalescer.clear();
  pendingMovePoint = null;
  if (moveFrameTimer) { cancelAnimationFrame(moveFrameTimer); moveFrameTimer = 0; }
  const discardedTextUnits = queuedTextUnits;
  inputSendQueue.length = 0;
  queuedTextUnits = 0;
  if (discardedTextUnits > 0) {
    // 破棄を無言にしない。部分入力だけ残ったことを明示する。
    showBanner(`送信待ちの貼り付け約${discardedTextUnits.toLocaleString()}文字分を破棄しました。必要な場合は分けて貼り付け直してください。`);
  }
  window.clearTimeout(inputSendTimer);
  inputSendTimer = 0;
  // 画面側の押下中ボタン・タッチも消す（解放送信は下で全ボタン分行う）。
  clearScreenPointerState();
  heldButtons = 0;
  sentDownKeys.clear();
  sentDownButtons.clear();
  if (!controlGranted) {
    latchedSpecialKeys.clear();
    pressedPhysicalKeys.clear();
    return;
  }
  for (const code of effectivePressedKeys()) sendInput({ t: "key", code, down: false });
  latchedSpecialKeys.clear();
  pressedPhysicalKeys.clear();
  sendInput({ t: "keysync", codes: [] });
  for (const button of [0, 1, 2]) sendInput({ t: "up", btn: button, ...cursorPoint });
  heldButtons = 0;
  for (const button of document.querySelectorAll(".special-key")) {
    button.classList.remove("active");
    button.setAttribute("aria-pressed", "false");
  }
}

function viewport() {
  return {
    w: Math.max(1, Math.round(window.innerWidth)),
    h: Math.max(1, Math.round(window.innerHeight)),
    dpr: Math.max(0.1, Math.min(10, window.devicePixelRatio || 1)),
  };
}

function sendViewport() {
  window.clearTimeout(viewportTimer);
  viewportTimer = window.setTimeout(() => {
    if (!connection) return;
    const size = viewport();
    if (connection.channels.get("ctrl")?.readyState === "open") {
      if (!connection.helloSent) {
        sendOnChannel("ctrl", {
          t: "hello",
          v: 1,
          viewport: size,
          caps: { touch: "ontouchstart" in window, ime: "oncompositionend" in $("keyboard-input") },
        });
        connection.helloSent = true;
      } else {
        sendOnChannel("ctrl", { t: "viewport", ...size });
      }
    }
  }, 300);
}

function requestWakeLock() {
  if (!connection || wakeLock || !navigator.wakeLock?.request || document.visibilityState !== "visible") return;
  navigator.wakeLock.request("screen").then((lock) => {
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    }, { once: true });
  }).catch((error) => console.warn("画面のスリープを抑止できませんでした。", error));
}

const DENY_REASONS = {
  disabled: "共有側の「リモート操作を許可する」スイッチがOFFです",
  "no-pin": "共有側がPINを設定していないため操作できません（PIN付きで共有し直してもらってください）",
  "not-monitor": "共有側がモニター全体ではなくウィンドウ／タブを共有しています",
  "user-denied": "共有側が拒否しました",
  limit: "すでに別の端末が操作中です",
  "agent-outdated": "共有側のエージェントが古いバージョンのため操作できません（最新版への更新が必要です）",
};

function updateControlStatusText() {
  if (!controlGranted) return;
  const scopeText = [...controlScopes].map((scope) => ({ mouse: "マウス", keyboard: "キーボード", system: "システムショートカット" }[scope] || scope)).join("・");
  $("control-status").textContent = agentReady
    ? `操作できます（許可: ${scopeText}）。映像を直接タップ／クリックするか、下のパッドで操作してください。`
    : `共有側が承認しました（許可: ${scopeText}）。エージェントの準備（ペアリング／トレイ許可）が済むと操作が始まります。`;
}

function clearControlRequestTimer() {
  window.clearTimeout(controlRequestTimer);
  controlRequestTimer = 0;
  controlRequestPending = false;
  refreshRequestButton();
}

const CONTROL_ICONS = {
  request: '<rect x="7" y="3" width="10" height="18" rx="5"/><path d="M12 7v3"/>',
  granted: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
};
let controlRequestPending = false;
function refreshRequestButton() {
  // リクエスト可否と実操作可否を分離する。エージェント未準備でも
  // 要求は送れる（承認後に準備が済めば操作が始まる）。
  $("control-request-btn").disabled = controlGranted || controlRequestPending
    || connection?.channels.get("ctrl")?.readyState !== "open";
}
function setControlButton(granted) {
  const btn = $("control-request-btn");
  btn.classList.toggle("granted", granted);
  btn.querySelector("svg").innerHTML = granted ? CONTROL_ICONS.granted : CONTROL_ICONS.request;
  btn.querySelector("span").textContent = granted ? "操作中" : "操作リクエスト";
}
function resetControlUi(statusText) {
  releaseAllInputs();
  setControlGranted(false);
  clearControlRequestTimer();
  if (statusText) setStickyControlStatus(statusText);
  $("keyboard-btn").classList.add("hidden");
  $("special-keybar").classList.add("hidden");
  $("touchpad").classList.add("hidden");
  $("control-request-btn").classList.remove("hidden");
  setControlButton(false);
  refreshRequestButton();
}
function receiveControlMessage(raw) {
  if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > 1024) return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== "object" || typeof message.t !== "string") return;
  if (message.t === "control-grant") {
    // scopes未指定（旧ホスト）のみ既定。空配列・未知のみは拒否扱いにし、
    // 空許可のまま固まらないようにする。systemはkeyboardを内包する。
    const scopes = message.scopes === undefined
      ? ["mouse", "keyboard"]
      : Array.isArray(message.scopes)
        ? message.scopes.filter((scope) => ["mouse", "keyboard", "system"].includes(scope))
        : [];
    if (scopes.includes("system") && !scopes.includes("keyboard")) scopes.push("keyboard");
    if (!scopes.length) {
      resetControlUi("共有側から有効な操作許可が届きませんでした。もう一度リクエストしてください。");
      return;
    }
    controlScopes = new Set(scopes);
    stickyControlStatus = "";
    setControlGranted(true);
    clearControlRequestTimer();
    updateControlStatusText();
    $("keyboard-btn").classList.toggle("hidden", !controlScopes.has("keyboard"));
    $("special-keybar").classList.toggle("hidden", !controlScopes.has("keyboard"));
    $("touchpad").classList.toggle("hidden", !controlScopes.has("mouse"));
    $("control-request-btn").classList.remove("hidden");
    $("control-request-btn").disabled = true;
    setControlButton(true);
  } else if (message.t === "control-deny") {
    releaseAllInputs();
    setControlGranted(false);
    for (const pointer of activePointers.values()) window.clearTimeout(pointer.timer);
    activePointers.clear();
    clearControlRequestTimer();
    setStickyControlStatus(`操作要求は拒否されました: ${DENY_REASONS[message.reason] || message.reason || "不明"}`);
    $("keyboard-btn").classList.add("hidden");
    $("special-keybar").classList.add("hidden");
    $("touchpad").classList.add("hidden");
    $("control-request-btn").classList.remove("hidden");
    setControlButton(false);
    refreshRequestButton();
  } else if (message.t === "control-revoke") {
    releaseAllInputs();
    setControlGranted(false);
    for (const pointer of activePointers.values()) window.clearTimeout(pointer.timer);
    activePointers.clear();
    clearControlRequestTimer();
    setStickyControlStatus(message.reason === "expired"
      ? "操作許可が30分の期限切れで失効しました。必要なら再度リクエストしてください。"
      : "共有側が操作許可を停止しました。");
    $("keyboard-btn").classList.add("hidden");
    $("special-keybar").classList.add("hidden");
    $("touchpad").classList.add("hidden");
    $("control-request-btn").classList.remove("hidden");
    setControlButton(false);
    refreshRequestButton();
  } else if (message.t === "agent-status") {
    agentReady = message.state === "connected";
    refreshRequestButton();
    updateControlStatusText();
    // 未起動・未ペアリング・トレイ許可OFFを区別する（旧形式の
    // agent-off/detailだけのメッセージもフォールバックで読む）。
    const agentState = message.agentState
      || (message.state === "connected" ? "ready"
        : message.state === "none" || message.reason === "agent-none" ? "none"
          : message.reason === "agent-unpaired" ? "unpaired"
            : message.reason === "agent-off"
              || message.detail === "エージェント側の操作許可がOFFです"
              || message.detail === "共有側のエージェント許可がOFFです" ? "tray-off"
              : null);
    const agentText = agentState === "none"
      ? "共有側に操作用エージェントがありません。操作入力は送信されません。"
      : agentState === "unpaired"
        ? "共有側のエージェントは起動していますが、未ペアリングです。操作入力は送信されません。"
        : agentState === "tray-off"
          ? "共有側のエージェントはペアリング済みですが、「リモート操作を許可する」がOFFです。操作入力は送信されません。"
          : agentState === "ready" || message.state === "connected"
            ? "共有側の操作用エージェントに接続しています。"
            : `操作用エージェントの状態: ${message.detail || message.state}`;
    $("agent-status").textContent = agentText;
    // 拒否・取消などの直近結果はagent-statusで上書きしない。
    if (!controlGranted && !controlRequestPending && !stickyControlStatus) {
      const blockers = [];
      if (message.reason === "control-off") {
        blockers.push("共有側の「リモート操作を許可する」スイッチがOFFです。");
      }
      if (agentState === "none") {
        blockers.push("共有側で操作用エージェント（OneDisplayAgent.exe）を起動してください。");
      } else if (agentState === "unpaired") {
        blockers.push("共有側でエージェントのペアリングを完了してください。");
      } else if (agentState === "tray-off") {
        blockers.push("共有側でエージェントの「リモート操作を許可する」にチェックを入れてください。");
      }
      $("control-status").textContent = agentReady
        ? "操作リクエストを送れます。"
        : `操作リクエストは送れます。ただし操作開始には共有側の準備が必要です。${blockers.join("") || "共有側のエージェント準備（ペアリング／トレイ許可）が済むまで操作は始まりません。"}`;
    }
  } else if (message.t === "blackout") {
    blackoutActive = Boolean(message.on);
    if (blackoutActive) releaseAllInputs();
    $("blackout").classList.toggle("hidden", !message.on);
    // 全画面でも映像自体を隠す（文言は出さない）。オーバーレイと二重化。
    viewerPanel.classList.toggle("blackout-active", blackoutActive);
    if (blackoutActive && video.webkitDisplayingFullscreen) {
      // iOSのvideoネイティブ全画面にはDOMオーバーレイが乗らず、黒トラック
      // への差し替えが届くまで旧映像が見え続ける。先にオーバーレイを
      // 出した上でネイティブ全画面を抜け、黒画面側へ戻す。
      try { (video.webkitExitFullscreen || video.webkitExitFullScreen)?.call(video); } catch {}
    }
  } else if (message.t === "ping") {
    sendOnChannel("ctrl", { t: "pong", ts: message.ts });
  }
}

function setFullscreenActive(active) {
  const changed = fullscreenActive !== active;
  fullscreenActive = active;
  document.querySelector(".page")?.classList.toggle("fullscreen-active", active);
  syncFullscreenControlUi();
  $("fs-btn").querySelector("span").textContent = active ? "全画面を終了" : "全画面";
  if (changed) {
    // 入る時点（および出る時点）で押下中のキー・ボタンをすべて解放する。
    // 解放系はsendInputの全画面ガードを通過する。
    releaseAllInputs();
    if (active) {
      restoreKeyboardFocus = keyboardInputFocused;
      $("keyboard-input")?.blur();
      document.activeElement?.blur?.();
      // 実全画面確定後（fullscreenchange）にもsyncKeyboardLockが走る。
      syncKeyboardLock();
    } else if (restoreKeyboardFocus && controlGranted) {
      restoreKeyboardFocus = false;
      $("keyboard-input")?.focus();
    } else {
      restoreKeyboardFocus = false;
    }
  }
}

function updateFullscreenUi() {
  // iOSのvideo全画面はdocument.fullscreenElementに出ないため両方見る。
  const isFullscreen = document.fullscreenElement === viewerPanel
    || Boolean(video.webkitDisplayingFullscreen);
  if (isFullscreen) {
    window.clearTimeout(iosFullscreenWatchTimer);
    iosFullscreenWatchTimer = 0;
  }
  setFullscreenActive(isFullscreen);
  syncKeyboardLock();
}

function pointerPoint(event) {
  return normalizedVideoPoint(video, event.clientX, event.clientY);
}

// Estimated remote cursor position. Touch input is relative (laptop
// touchpad style): dragging moves the cursor by the finger delta from
// wherever it currently is, never jumps to the touched spot.
let cursorPoint = { x: 0.5, y: 0.5 };

// moveはアニメーションフレーム単位で最新値だけ送る。高リフレッシュ
// 環境でreliableチャネルとレート制限を圧迫しないため。
let pendingMovePoint = null;
let moveFrameTimer = 0;
function flushPendingMove() {
  if (moveFrameTimer) { cancelAnimationFrame(moveFrameTimer); moveFrameTimer = 0; }
  if (!pendingMovePoint) return;
  const point = pendingMovePoint;
  pendingMovePoint = null;
  if (heldButtons > 0) sendInput({ t: "move", ...point, seq: moveSequence++ });
  else sendInput({ t: "move", ...point, seq: moveSequence++ }, "fast");
}
function sendMove(point) {
  if (!point) return;
  // ブラックアウト中は入口で捨て、推定カーソル位置も進めない。進めると
  // 終了後の相対移動・解放座標が、見えていない間の動き分ずれる。
  if (blackoutActive) return;
  cursorPoint = { x: point.x, y: point.y };
  pendingMovePoint = { x: point.x, y: point.y };
  if (!moveFrameTimer) moveFrameTimer = requestAnimationFrame(flushPendingMove);
}

function sendRelativeMove(dxPx, dyPx, referenceWidthPx) {
  if (!referenceWidthPx) return;
  const gain = 1.4 / referenceWidthPx;
  sendMove({
    x: Math.max(0, Math.min(1, cursorPoint.x + dxPx * gain)),
    y: Math.max(0, Math.min(1, cursorPoint.y + dyPx * gain * (16 / 9))),
  });
}

// Tap clicks used to send down+up in the same millisecond; some apps miss
// such a short press entirely. Hold the button briefly like a real finger.
function sendClick(button, point) {
  sendInput({ t: "down", btn: button, ...point });
  // 世代管理タイマー: releaseAllInputs後の古いupが新しい押下を
  // 早期解放しないようにする。
  setInputTimer(() => sendInput({ t: "up", btn: button, ...point }), 60);
}

function releasePointer(pointer) {
  if (pointer.timer) window.clearTimeout(pointer.timer);
  if (pointer.multiTouch) return;
  if (pointer.buttons.size && pointer.point) {
    for (const button of pointer.buttons) sendInput({ t: "up", btn: button, ...pointer.point });
    pointer.buttons.clear();
  } else if (!pointer.moved && pointer.point) {
    sendClick(0, pointer.point);
  }
}

// 右クリック・中クリックを共有側へ送っている間だけ、ローカルの
// コンテキストメニュー／auxclickを抑止する。未許可・mouse scopeなし・
// 閲覧専用全画面では素通しし、ブラウザ本来のメニューを奪わない。
function shouldSuppressContextMenu() {
  return controlGranted && controlScopes.has("mouse") && !fullscreenBlocksInput() && !blackoutActive;
}

function installPointerControls() {
  const pad = $("touchpad");
  if (!pad) return;
  let twoFingerTap = null;
  const touchpadPoint = (event) => {
    const rect = pad.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
  };
  pad.addEventListener("pointerdown", (event) => {
    if (fullscreenActive || !controlGranted || !controlScopes.has("mouse") || !connection) return;
    const point = event.pointerType === "touch" ? { ...cursorPoint } : touchpadPoint(event);
    if (!point) return;
    event.preventDefault();
    pad.setPointerCapture?.(event.pointerId);
    // 同一ポインタで複数ボタン同時押し: 既存ポインタにボタンを足す。
    // 上書きすると先のボタンのupが送られず共有側に残留する。
    const existing = activePointers.get(event.pointerId);
    if (existing && event.pointerType !== "touch") {
      if (event.button > 2) return;
      event.preventDefault();
      if (!existing.buttons.has(event.button)) {
        existing.buttons.add(event.button);
        existing.point = point;
        sendInput({ t: "down", btn: event.button, ...point });
      }
      return;
    }
    if (event.pointerType !== "touch" && event.button > 2) return;
    const pointer = {
      x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY,
      point, moved: false, multiTouch: false, buttons: new Set(), timer: 0,
    };
    activePointers.set(event.pointerId, pointer);
    if (event.pointerType === "touch") {
      if (activePointers.size === 1) {
        // 長押しで初めてボタンを押す（ドラッグ開始）。ただのドラッグ移動では
        // ボタンを押さないので、カーソル移動中に誤ってドラッグにならない。
        pointer.timer = setInputTimer(() => {
          if (!activePointers.has(event.pointerId) || pointer.moved) return;
          pointer.buttons.add(0);
          sendInput({ t: "down", btn: 0, ...pointer.point });
          if (navigator.vibrate) navigator.vibrate(30);
        }, 450);
      } else {
        twoFingerTap = { at: performance.now(), scrolled: false };
        for (const active of activePointers.values()) {
          window.clearTimeout(active.timer);
          active.timer = 0;
          active.multiTouch = true;
          if (active.buttons.size && active.point) {
            for (const button of active.buttons) sendInput({ t: "up", btn: button, ...active.point });
            active.buttons.clear();
          }
        }
      }
    } else {
      pointer.buttons.add(event.button);
      sendInput({ t: "down", btn: event.button, ...point });
    }
  });
  pad.addEventListener("pointermove", (event) => {
    if (fullscreenActive || !controlGranted) return;
    const pointer = activePointers.get(event.pointerId);
    const point = touchpadPoint(event);
    if (!pointer) {
      if (event.pointerType !== "touch") sendMove(point);
      return;
    }
    event.preventDefault();
    if (pointer.multiTouch) {
      const previous = [...activePointers.values()].reduce((sum, item) => ({ x: sum.x + item.x, y: sum.y + item.y }), { x: 0, y: 0 });
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      const current = [...activePointers.values()].reduce((sum, item) => ({ x: sum.x + item.x, y: sum.y + item.y }), { x: 0, y: 0 });
      const center = { x: (current.x - previous.x) / activePointers.size, y: (current.y - previous.y) / activePointers.size };
      const location = { ...cursorPoint };
      // 指の動きと逆向きに、内容が動く(ナチュラルスクロール)ので符号を反転して送る
      if (activePointers.size >= 2) {
        if (twoFingerTap && (Math.abs(center.x) > 2 || Math.abs(center.y) > 2)) twoFingerTap.scrolled = true;
        queueWheel(-center.x * 2, -center.y * 2, location);
      }
      return;
    }
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    if (Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) > 5) {
      pointer.moved = true;
      window.clearTimeout(pointer.timer);
      pointer.timer = 0;
    }
    if (event.pointerType === "touch") {
      sendRelativeMove(dx, dy, pad.getBoundingClientRect().width);
      pointer.point = { ...cursorPoint };
    } else if (point) {
      pointer.point = point;
      sendMove(pointer.point);
    }
  });
  const finish = (event) => {
    const pointer = activePointers.get(event.pointerId);
    if (!pointer) return;
    if (fullscreenActive) {
      window.clearTimeout(pointer.timer);
      activePointers.delete(event.pointerId);
      return;
    }
    event.preventDefault();
    if (event.pointerType !== "touch" && event.type === "pointerup" && pointer.buttons.size > 1) {
      // 複数ボタン同時押し中は離したボタンだけ解放し、残りは保持する。
      if (pointer.buttons.delete(event.button) && pointer.point) {
        sendInput({ t: "up", btn: event.button, ...pointer.point });
      }
      return;
    }
    if (pointer.multiTouch && twoFingerTap && !twoFingerTap.scrolled
      && performance.now() - twoFingerTap.at < 300 && pointer.point) {
      sendClick(2, pointer.point);
      twoFingerTap = null;
    }
    releasePointer(pointer);
    activePointers.delete(event.pointerId);
    if (activePointers.size === 0) twoFingerTap = null;
  };
  pad.addEventListener("pointerup", finish);
  pad.addEventListener("pointercancel", finish);
  pad.addEventListener("contextmenu", (event) => { if (shouldSuppressContextMenu()) event.preventDefault(); });
  pad.addEventListener("auxclick", (event) => { if (shouldSuppressContextMenu()) event.preventDefault(); });
  pad.addEventListener("wheel", (event) => {
    if (fullscreenActive || !controlGranted || !controlScopes.has("mouse")) return;
    const point = touchpadPoint(event);
    if (!point) return;
    event.preventDefault();
    queueWheelEvent(event, point);
  }, { passive: false });
}

function setupDocumentKeyboard() {
  const isFormTarget = (target) => target instanceof HTMLElement
    && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
  document.addEventListener("keydown", (event) => {
    // F11は全画面の出口。共有側へ送らず、ローカルの全画面解除に使う。
    // ブラウザが先に処理する環境ではfullscreenchangeで抜ける。
    if (isFullscreenExitKey(event.code) && fullscreenActive) {
      event.preventDefault();
      releaseAllInputs();
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen?.();
      else setFullscreenActive(false);
      return;
    }
    // ガードだけ残った状態のEscは復旧専用（共有側へ送らない）。
    if (event.code === "Escape" && fullscreenActive && !actualFullscreen()) return;
    // 閲覧専用全画面（許可なし・モバイル）では送らない。preventDefaultも
    // しないのでEsc/ジェスチャで確実に抜けられる。
    if (fullscreenBlocksInput() || !controlGranted || !connection || event.isComposing) return;
    // 全画面操作モードではフォーム/ボタン例外も外し、共有側へ全振りする。
    if (!fullscreenControlActive() && isFormTarget(event.target)) return;
    if (!fullscreenControlActive() && event.metaKey && event.code === "KeyR") return;
    // ツールバーのボタンにフォーカスがある間はTab/Enter/SpaceをローカルUIに残す。
    if (!fullscreenControlActive() && event.target instanceof HTMLElement && event.target.tagName === "BUTTON"
      && ["Tab", "Enter", "Space"].includes(event.code)) return;
    // keyboard scopeが無ければローカルに残す（Esc等を握り潰さない）。
    if (!controlScopes.has("keyboard")) return;
    event.preventDefault();
    // ブラックアウト中の押下は登録しない（終了後keysyncで復活させない）。
    if (blackoutActive) return;
    // key repeat は再送しない（状態同期が押下維持を保証する）。
    if (!event.repeat) updateKeySource(pressedPhysicalKeys, event.code, true);
  });
  document.addEventListener("keyup", (event) => {
    if (isFullscreenExitKey(event.code) && fullscreenActive) {
      event.preventDefault();
      return;
    }
    // 押下を送ったキーの解放は、フォーカス先やIME状態が変わっていても
    // 必ず送る。ここで弾くと共有PC側にキーが残留する。
    if (!pressedPhysicalKeys.has(event.code)) return;
    event.preventDefault();
    updateKeySource(pressedPhysicalKeys, event.code, false);
  });
  document.addEventListener("paste", (event) => {
    if (fullscreenBlocksInput() || !controlGranted || !connection || (!fullscreenControlActive() && isFormTarget(event.target))) return;
    const text = event.clipboardData?.getData("text");
    if (!text) return;
    if (!controlScopes.has("keyboard")) return;
    event.preventDefault();
    if (!blackoutActive) sendTextChunked(text);
  });
}

function setupKeyboardInput() {
  const input = $("keyboard-input");
  input.addEventListener("keydown", (event) => {
    if (fullscreenBlocksInput() || event.isComposing || compositionActive || !controlGranted) return;
    if (!controlScopes.has("keyboard")) return;
    event.preventDefault();
    if (blackoutActive) return;
    if (!event.repeat) updateKeySource(pressedPhysicalKeys, event.code, true);
  });
  input.addEventListener("keyup", (event) => {
    if (!pressedPhysicalKeys.has(event.code)) return;
    event.preventDefault();
    updateKeySource(pressedPhysicalKeys, event.code, false);
  });
  input.addEventListener("compositionstart", () => { compositionActive = true; });
  input.addEventListener("compositionend", (event) => {
    compositionActive = false;
    if (!fullscreenBlocksInput() && !blackoutActive && controlGranted && controlScopes.has("keyboard") && event.data) sendTextChunked(event.data);
    ignoreComposedInput = true;
    window.setTimeout(() => { ignoreComposedInput = false; }, 100);
    input.value = "";
  });
  input.addEventListener("input", () => {
    if (fullscreenBlocksInput() || blackoutActive || !controlGranted || !controlScopes.has("keyboard") || compositionActive || ignoreComposedInput || !input.value) { input.value = ""; return; }
    sendTextChunked(input.value);
    input.value = "";
  });
}

function setZoom(nextScale) {
  zoomScale = Math.max(1, Math.min(4, nextScale));
  video.style.transform = `scale(${zoomScale})`;
  $("zoom-in").querySelector("span").textContent = zoomScale === 1 ? "拡大" : `${zoomScale.toFixed(1)}×`;
}

// 映像そのものを直接操作できるようにする。
// 以前は映像へのタップ／クリックが何も送らず、画面下のパッドだけが入力経路だったため、
// 「映像を触っても操作できない」状態だった。未許可時はピンチズーム、許可時は
// 1本指=ポインター、2本指=スクロール、マウス=移動/クリック/ホイールとして送る。
function installScreenControls() {
  const viewport = $("screen-stage").querySelector(".screen-viewport");
  const touches = new Map();
  let startDistance = 0;
  let startScale = 1;
  let lastCenter = null;
  const mouseButtons = new Set();
  let twoFingerTap = null;
  // releaseAllInputsから押下状態を消せるよう公開する。解放送信自体は
  // releaseAllInputsが全ボタン分行うので、ここでは状態だけ捨てる。
  clearScreenPointerState = () => {
    mouseButtons.clear();
    for (const touch of touches.values()) window.clearTimeout(touch.timer);
    touches.clear();
    twoFingerTap = null;
    startDistance = 0;
    lastCenter = null;
  };

  const distance = () => {
    const items = [...touches.values()];
    if (items.length < 2) return 0;
    return Math.hypot(items[0].x - items[1].x, items[0].y - items[1].y);
  };
  const center = () => {
    const items = [...touches.values()];
    return {
      x: items.reduce((sum, item) => sum + item.x, 0) / items.length,
      y: items.reduce((sum, item) => sum + item.y, 0) / items.length,
    };
  };

  viewport.addEventListener("pointerdown", (event) => {
    // 閲覧専用全画面ではpreventDefaultもせずシステムジェスチャに委ねる。
    // PC＋許可の全画面操作モードではマウスだけ受け、タッチは受けない。
    if (fullscreenBlocksInput()) return;
    if (fullscreenActive && event.pointerType === "touch") return;
    if (event.pointerType === "touch") {
      event.preventDefault();
      try { viewport.setPointerCapture?.(event.pointerId); } catch {}
      const touch = {
        x: event.clientX, y: event.clientY,
        startX: event.clientX, startY: event.clientY,
        point: { ...cursorPoint }, moved: false, buttons: new Set(), timer: 0,
      };
      touches.set(event.pointerId, touch);
      if (touches.size === 2) {
        startDistance = distance();
        startScale = zoomScale;
        lastCenter = center();
        twoFingerTap = { at: performance.now(), scrolled: false };
        for (const item of touches.values()) {
          window.clearTimeout(item.timer);
          item.timer = 0;
          if (item.buttons.size && item.point) {
            for (const button of item.buttons) sendInput({ t: "up", btn: button, ...item.point });
            item.buttons.clear();
          }
          item.moved = true;
        }
      } else if (controlGranted && touch.point) {
        touch.timer = setInputTimer(() => {
          if (!touches.has(event.pointerId) || touch.moved || touches.size !== 1) return;
          touch.buttons.add(0);
          sendInput({ t: "down", btn: 0, ...touch.point });
          if (navigator.vibrate) navigator.vibrate(30);
        }, 450);
      }
      return;
    }
    if (!controlGranted || !controlScopes.has("mouse")) return;
    // 戻る/進むボタン等（button 3以上）は左クリックに化けさせない。
    // 操作中はブラウザの戻る/進む遷移も起こさないよう抑止する
    // （パッド側はpointerdown冒頭のpreventDefaultで抑止済み）。
    if (event.button > 2) { event.preventDefault(); return; }
    const point = pointerPoint(event);
    if (!point) return;
    event.preventDefault();
    try { viewport.setPointerCapture?.(event.pointerId); } catch {}
    if (!mouseButtons.has(event.button)) {
      mouseButtons.add(event.button);
      sendInput({ t: "down", btn: event.button, ...point });
    }
  });

  viewport.addEventListener("pointermove", (event) => {
    if (fullscreenBlocksInput()) return;
    if (fullscreenActive && event.pointerType === "touch") return;
    if (event.pointerType !== "touch") {
      if (controlGranted) sendMove(pointerPoint(event));
      return;
    }
    const touch = touches.get(event.pointerId);
    if (!touch) return;
    event.preventDefault();
    const dx = event.clientX - touch.x;
    const dy = event.clientY - touch.y;
    touch.x = event.clientX;
    touch.y = event.clientY;
    touch.point = { ...cursorPoint };
    if (touches.size === 2) {
      if (controlGranted) {
        const current = center();
        if (lastCenter && touch.point) {
          const dx = current.x - lastCenter.x;
          const dy = current.y - lastCenter.y;
          if (twoFingerTap && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) twoFingerTap.scrolled = true;
          queueWheel(-dx * 2, -dy * 2, touch.point);
        }
        lastCenter = current;
      } else if (startDistance > 0) {
        setZoom(startScale * (distance() / startDistance));
      }
      return;
    }
    if (!controlGranted || touches.size !== 1) return;
    if (Math.hypot(event.clientX - touch.startX, event.clientY - touch.startY) > 5) {
      touch.moved = true;
      window.clearTimeout(touch.timer);
      touch.timer = 0;
    }
    sendRelativeMove(dx, dy, viewport.getBoundingClientRect().width);
    touch.point = { ...cursorPoint };
  });

  const finish = (event) => {
    if (fullscreenBlocksInput() || (fullscreenActive && event.pointerType === "touch")) {
      // 閲覧専用全画面では突入時点で解放済み。クリック化せず後始末だけする。
      mouseButtons.clear();
      const touch = touches.get(event.pointerId);
      if (touch) window.clearTimeout(touch.timer);
      touches.delete(event.pointerId);
      return;
    }
    if (event.pointerType !== "touch") {
      // 離したボタンだけ解放する（同時押しの残りは保持）。
      // pointercancel時は全ボタン解放。黒帯で離したら現在位置で解放。
      const point = pointerPoint(event) || { ...cursorPoint };
      if (event.type === "pointercancel") {
        if (controlGranted) for (const button of mouseButtons) sendInput({ t: "up", btn: button, ...point });
        mouseButtons.clear();
      } else if (mouseButtons.delete(event.button) && controlGranted) {
        sendInput({ t: "up", btn: event.button, ...point });
      }
      return;
    }
    const touch = touches.get(event.pointerId);
    if (!touch) return;
    window.clearTimeout(touch.timer);
    if (controlGranted && touches.size === 2 && twoFingerTap && !twoFingerTap.scrolled
      && performance.now() - twoFingerTap.at < 300 && touch.point) {
      sendClick(2, touch.point);
      twoFingerTap = null;
    }
    if (controlGranted && touches.size === 1 && touch.point) {
      if (touch.buttons.size) {
        for (const button of touch.buttons) sendInput({ t: "up", btn: button, ...touch.point });
        touch.buttons.clear();
      } else if (!touch.moved) {
        sendClick(0, touch.point);
      }
    }
    touches.delete(event.pointerId);
    if (touches.size < 2) {
      startDistance = 0;
      lastCenter = null;
      if (touches.size === 0) twoFingerTap = null;
    }
  };
  viewport.addEventListener("pointerup", finish);
  viewport.addEventListener("pointercancel", finish);
  viewport.addEventListener("pointerenter", (event) => {
    if (fullscreenBlocksInput() || event.pointerType === "touch" || !controlGranted) return;
    sendMove(pointerPoint(event));
  });
  viewport.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "touch") return;
    if (controlGranted && mouseButtons.size) {
      const point = pointerPoint(event) || { ...cursorPoint };
      for (const button of mouseButtons) sendInput({ t: "up", btn: button, ...point });
    }
    mouseButtons.clear();
  });
  viewport.addEventListener("wheel", (event) => {
    if (fullscreenBlocksInput() || !controlGranted || !controlScopes.has("mouse")) return;
    const point = pointerPoint(event);
    if (!point) return;
    event.preventDefault();
    queueWheelEvent(event, point);
  }, { passive: false });
  viewport.addEventListener("contextmenu", (event) => { if (shouldSuppressContextMenu()) event.preventDefault(); });
  viewport.addEventListener("auxclick", (event) => { if (shouldSuppressContextMenu()) event.preventDefault(); });
}

function setupViewerControls() {
  $("zoom-in").addEventListener("click", () => { if (!fullscreenActive) setZoom(zoomScale >= 2 ? 1 : zoomScale + 0.5); });

  for (const button of document.querySelectorAll(".special-key")) {
    button.addEventListener("click", () => {
      if (fullscreenActive || blackoutActive || !controlGranted || !controlScopes.has("keyboard")) return;
      const code = button.dataset.code;
      if (button.dataset.mode === "tap") {
        if (!effectivePressedKeys().has(code)) {
          sendInput({ t: "key", code, down: true });
          sendInput({ t: "key", code, down: false });
          sendKeySync();
        }
        return;
      }
      if (latchedSpecialKeys.has(code)) {
        button.classList.remove("active");
        button.setAttribute("aria-pressed", "false");
        updateKeySource(latchedSpecialKeys, code, false);
      } else {
        button.classList.add("active");
        button.setAttribute("aria-pressed", "true");
        updateKeySource(latchedSpecialKeys, code, true);
      }
    });
  }
  installScreenControls();
}

let checkRoomSeq = 0;
async function checkRoom() {
  const seq = ++checkRoomSeq;
  const room = $("room-input").value.replace(/\D/g, "").slice(0, 6);
  $("room-input").value = room;
  $("pin-field").classList.add("hidden");
  if (room.length !== 6) return;
  try {
    const result = await api(`/api/room?room=${encodeURIComponent(room)}`);
    if (seq !== checkRoomSeq) return;
    if (!result.exists) {
      showBanner("部屋が見つかりません。共有側で新しい部屋を作成してください。");
      return;
    }
    $("pin-field").classList.toggle("hidden", !result.pinRequired);
    if (!result.pinRequired) $("pin-input").value = "";
    clearBanner();
  } catch (error) {
    if (seq === checkRoomSeq) showBanner(error.message || "部屋を確認できませんでした。");
  }
}

function send(data) {
  const current = connection;
  if (!current) return;
  // 送信時点の接続世代に束縛し、実行時・再試行時に照合する。
  // 退出→再参加後に旧answer/候補が新接続へ混入しない。
  current.sendQueue = (current.sendQueue ?? Promise.resolve()).then(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (connection !== current) return;
      try {
        await api("/api/signal", {
          room: current.room, id: current.id, token: current.token, data,
        });
        return;
      } catch (error) {
        if (attempt === 2 || connection !== current) {
          if (connection === current) {
            console.warn("接続情報を送信できませんでした。", error);
            showBanner("接続情報を送信できませんでした。接続し直してください。");
          }
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      }
    }
  }).catch(() => {});
}

async function receiveSignal(peer, data) {
  const current = connection;
  if (!current || current.peer !== peer) return;
  const isCurrent = () => connection === current && current.peer === peer;
  try {
    if (data.sdp) {
      if (data.sdp.type !== "offer") return;
      await peer.setRemoteDescription(data.sdp);
      if (!isCurrent()) return;
      const pending = current.pendingCandidates.splice(0);
      for (const candidate of pending) {
        if (!isCurrent()) return;
        try { await peer.addIceCandidate(candidate); } catch {}
      }
      // createAnswer以降も各await後に現行世代か照合する。
      if (!isCurrent()) return;
      const answer = await peer.createAnswer();
      if (!isCurrent()) return;
      answer.sdp = tuneSdp(answer.sdp);
      await peer.setLocalDescription(answer);
      if (!isCurrent()) return;
      send({ sdp: peer.localDescription });
    } else if (data.candidate) {
      if (peer.remoteDescription) await peer.addIceCandidate(data.candidate);
      else if (current.pendingCandidates.length < 100) current.pendingCandidates.push(data.candidate);
    }
  } catch (error) {
    if (!isCurrent()) return;
    console.error("WebRTC接続情報を処理できませんでした。", error);
    showBanner("共有側との接続に失敗しました。部屋番号とPINを確認して再接続してください。");
    setStatus("接続に失敗しました");
  }
}

function updateStats() {
  const peer = connection?.peer;
  if (!peer || peer.connectionState !== "connected") return;
  peer.getStats().then((report) => {
    let bytes = 0;
    let framesPerSecond = 0;
    for (const stat of report.values()) {
      if (stat.type === "inbound-rtp" && stat.kind === "video" && !stat.isRemote) {
        bytes += stat.bytesReceived ?? 0;
        framesPerSecond = stat.framesPerSecond ?? framesPerSecond;
      }
    }
    const now = performance.now();
    if (lastStats) {
      const kbps = Math.max(0, ((bytes - lastStats.bytes) * 8) / (now - lastStats.time));
      $("stats").textContent = `${kbps.toFixed(0)} kbps · ${framesPerSecond.toFixed(0)} fps`;
    }
    lastStats = { bytes, time: now };
  }).catch((error) => {
    console.warn("受信統計を取得できませんでした。", error);
  });
}

// 自動再生対策。
// 以前は映像・音声トラックが届くたびに srcObject を再設定して play() していたため、
// 2つ目のトラックで1つ目の play() が AbortError で中断され、実際は再生できていても
// 「再生がブロックされました」と誤表示していた。また音声オン状態のまま再接続すると
// 音付き自動再生が本当にブロックされる。ミュートで確実に再生開始し、
// 本当に止まっている場合だけタップ再生ボタンを出す。
function attemptPlay() {
  if (!userUnmuted) video.muted = true;
  const promise = video.play();
  if (!promise) return Promise.resolve(!video.paused);
  return promise.then(() => {
    $("play-overlay").classList.add("hidden");
    clearBanner();
    return true;
  }).catch((error) => {
    if (error?.name === "AbortError") return !video.paused;
    if (!video.paused) return true;
    $("play-overlay").classList.remove("hidden");
    return false;
  });
}

async function join() {
  if (joining || connection) return;
  joining = true;
  try {
    await joinInner();
  } finally {
    joining = false;
  }
}

async function joinInner() {
  clearBanner();
  if (!window.isSecureContext) {
    showBanner("閲覧には信頼済みHTTPS接続が必要です。HTTPSのURLで開き直してください（localhostを除く）。");
    return;
  }
  if (typeof RTCPeerConnection !== "function") {
    showBanner("このブラウザーはWebRTCに対応していません。最新のデスクトップブラウザーをお試しください。");
    return;
  }
  const room = $("room-input").value.replace(/\D/g, "").slice(0, 6);
  const pin = $("pin-input").value.trim();
  if (room.length !== 6) {
    showBanner("部屋番号を6桁で入力してください。");
    return;
  }

  const button = $("join-btn");
  button.disabled = true;
  window.clearTimeout(checkRoomTimer);
  checkRoomSeq++;
  try {
    const result = await api("/api/join", { room, pin });
    connection = {
      room,
      id: result.id,
      token: result.token,
      peer: new RTCPeerConnection(RTC_CONFIG),
      events: null,
      pendingCandidates: [],
      channels: new Map(),
      helloSent: false,
    };
    const currentConnection = connection;
    const peer = currentConnection.peer;
    const isCurrentPeer = () => connection === currentConnection && currentConnection.peer === peer;
    peer.onicecandidate = (event) => {
      if (event.candidate && isCurrentPeer()) send({ candidate: event.candidate });
    };
    peer.ontrack = (event) => {
      if (!isCurrentPeer()) return;
      // jitterBufferTarget=0 は環境によって映像フレームが一切出なくなる
      // ことがあるため設定しない（既定のジッターバッファに任せる）。
      // ストリームは自前で1本に統一し、届いたトラックを必ず足す。
      // event.streams 任せだと、音声が先に届いた場合などに映像トラックが
      // video 要素側へ反映されず黒画面のままになる経路があった。
      remoteStream ??= new MediaStream();
      if (!remoteStream.getTracks().includes(event.track)) {
        remoteStream.addTrack(event.track);
      }
      if (video.srcObject !== remoteStream) video.srcObject = remoteStream;
      event.track.addEventListener("unmute", () => { if (isCurrentPeer()) attemptPlay(); });
      if (event.track.kind === "audio" && !userUnmuted) $("unmute-btn").classList.remove("hidden");
      setStatus("映像を受信しています");
      attemptPlay();
      requestWakeLock();
    };
    peer.ondatachannel = (event) => {
      if (!isCurrentPeer()) { event.channel.close(); return; }
      const channel = event.channel;
      if (!["ctrl", "input-reliable", "input-fast"].includes(channel.label)) {
        channel.close();
        return;
      }
      const key = channel.label === "input-reliable" ? "reliable"
        : channel.label === "input-fast" ? "fast" : "ctrl";
      currentConnection.channels.set(key, channel);
      if (key === "ctrl") {
        channel.onmessage = (message) => { if (isCurrentPeer()) receiveControlMessage(message.data); };
        channel.onopen = () => { if (isCurrentPeer()) { sendViewport(); refreshRequestButton(); } };
      }
      channel.onclose = () => {
        if (connection?.channels.get(key) === channel) connection.channels.delete(key);
      };
    };
    peer.onconnectionstatechange = () => {
      if (!connection || connection.peer !== peer) return;
      if (peer.connectionState === "connected") {
        setStatus("接続しました");
        clearBanner();
        $("control-request-btn").classList.remove("hidden");
        setControlButton(false);
        refreshRequestButton();
        window.clearInterval(statsTimer);
        statsTimer = window.setInterval(updateStats, 1500);
      } else if (peer.connectionState === "disconnected") {
        setStatus("接続が不安定です。再接続しています…");
      } else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        setStatus("接続できませんでした");
        resetControlUi("接続が切れました。退出して入り直してください。");
        showBanner("端末間の接続に失敗しました。TURNサーバーを使わないため、対称NATや端末隔離のあるネットワークでは接続できない場合があります。同じWi-Fiか確認し、退出して再参加してください。");
      }
    };

    const eventsUrl = `/api/events?room=${encodeURIComponent(room)}&id=${encodeURIComponent(result.id)}&token=${encodeURIComponent(result.token)}`;
    const isCurrentEvents = () => connection === currentConnection && currentConnection.events === events;
    let events = null;
    let eventsErrorTimer = 0;
    let eventsReconnectTimer = 0;
    let eventsReconnectAttempt = 0;
    const connectEvents = () => {
      events = new EventSource(eventsUrl);
      currentConnection.events = events;
      events.onopen = () => {
        window.clearTimeout(eventsErrorTimer);
        eventsErrorTimer = 0;
        eventsReconnectAttempt = 0;
        if (isCurrentEvents()) clearBanner("reconnect");
      };
      events.onmessage = handleEventsMessage;
      events.onerror = handleEventsError;
    };
    const handleEventsMessage = (event) => {
      // 旧EventSourceのended/signalで新接続を落とさない。
      if (!isCurrentEvents()) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === "signal") {
        currentConnection.signalQueue = (currentConnection.signalQueue ?? Promise.resolve())
          .then(() => {
            if (isCurrentEvents()) return receiveSignal(peer, message.data);
          }).catch(() => {});
      }
      else if (message.type === "ended") {
        setStatus("共有が終了しました");
        leave(false);
      }
    };
    const handleEventsError = () => {
      if (!isCurrentEvents()) return;
      // HTTPエラー（429/503等）ではEventSourceは自動再接続せず恒久停止
      // する。CLOSEDを検出したらバックオフ付きで再生成する。
      if (shouldRecreateEventSource(events.readyState) && !eventsReconnectTimer) {
        const delay = eventSourceReconnectDelay(eventsReconnectAttempt++);
        eventsReconnectTimer = window.setTimeout(() => {
          eventsReconnectTimer = 0;
          if (connection === currentConnection) connectEvents();
        }, delay);
      }
      // SSE定期ローテーション（5分）の自動再接続で一瞬切れるだけの
      // 場合はバナーを出さない。初回エラー基準で2.5秒待ち、再武装で
      // 実障害でも出なくならないようにする。無関係バナーは上書きしない。
      if (!eventsErrorTimer) {
        eventsErrorTimer = window.setTimeout(() => {
          eventsErrorTimer = 0;
          if (isCurrentEvents()
            && (banner.classList.contains("hidden") || banner.dataset.tag === "reconnect")) {
            showBanner("接続サーバーとの通信を復旧しています…", "ok", "reconnect");
          }
        }, 2500);
      }
    };
    connectEvents();

    $("join-card").classList.add("hidden");
    $("viewer-panel").classList.remove("hidden");
    document.querySelector(".page")?.classList.add("viewer-active");
    setStatus("共有側からの映像を待っています…");
    window.setTimeout(() => {
      if (connection?.peer === peer && video.videoWidth === 0) {
        showBanner("映像が届いていません。同じWi-Fiか確認し、Vivaldiの場合は設定のプライバシーでWebRTCのIP処理が「Disable Non-Proxied UDP」になっていないか確認してください。Chromeやスマホのブラウザーでも試せます。");
      }
    }, 12000);
    if (window.ResizeObserver) {
      resizeObserver = new ResizeObserver(sendViewport);
      resizeObserver.observe(video);
    }
    sendViewport();
  } catch (error) {
    // 接続オブジェクト作成後の例外でセッションを残さない。
    if (connection) leave(false);
    if (/PIN/.test(error.message || "")) $("pin-field").classList.remove("hidden");
    showBanner(error.message || "部屋に接続できませんでした。再試行できます。");
  } finally {
    button.disabled = false;
  }
}

function leave(notify = true) {
  if (document.fullscreenElement === viewerPanel) {
    document.exitFullscreen().catch((error) => console.warn("全画面表示を終了できませんでした。", error));
  } else if (video.webkitDisplayingFullscreen) {
    video.webkitExitFullscreen?.();
  }
  window.clearTimeout(iosFullscreenWatchTimer);
  iosFullscreenWatchTimer = 0;
  restoreKeyboardFocus = false;
  setFullscreenActive(false);
  window.clearInterval(statsTimer);
  statsTimer = 0;
  releaseAllInputs();
  const current = connection;
  connection = null;
  setControlGranted(false);
  blackoutActive = false;
  $("blackout").classList.add("hidden");
  viewerPanel.classList.remove("blackout-active");
  setZoom(1);
  setControlButton(false);
  $("pin-input").value = "";
  $("unmute-btn").classList.replace("primary", "secondary");
  $("unmute-btn").querySelector("span").textContent = "音声OFF";
  agentReady = false;
  clearControlRequestTimer();
  for (const pointer of activePointers.values()) window.clearTimeout(pointer.timer);
  activePointers.clear();
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (wakeLock) {
    wakeLock.release().catch((error) => console.warn("画面スリープ抑止を解除できませんでした。", error));
    wakeLock = null;
  }
  $("control-request-btn").classList.add("hidden");
  $("keyboard-btn").classList.add("hidden");
  $("special-keybar").classList.add("hidden");
  $("touchpad").classList.add("hidden");
  latchedSpecialKeys.clear();
  for (const button of document.querySelectorAll(".special-key")) button.classList.remove("active");
  stickyControlStatus = "";
  $("control-status").textContent = "";
  $("agent-status").textContent = "操作用エージェントの状態を確認しています。";
  current?.events?.close();
  current?.peer.close();
  if (notify && current) {
    api("/api/close", {
      room: current.room,
      id: current.id,
      token: current.token,
    }).catch((error) => console.warn("退出を通知できませんでした。", error));
  }
  video.pause();
  video.srcObject = null;
  video.muted = true;
  userUnmuted = false;
  $("play-overlay").classList.add("hidden");
  remoteStream = null;
  $("unmute-btn").classList.add("hidden");
  $("viewer-panel").classList.add("hidden");
  $("join-card").classList.remove("hidden");
  document.querySelector(".page")?.classList.remove("viewer-active");
  $("stats").textContent = "";
  lastStats = null;
  if (notify) clearBanner();
}

let checkRoomTimer = 0;
$("room-input").addEventListener("input", () => {
  checkRoomSeq++; // 入力変更で古い部屋確認応答を無効化する
  $("room-input").value = $("room-input").value.replace(/\D/g, "").slice(0, 6);
  $("pin-input").value = "";
  $("pin-field").classList.add("hidden");
  window.clearTimeout(checkRoomTimer);
  if ($("room-input").value.length === 6) {
    checkRoomTimer = window.setTimeout(checkRoom, 400);
  }
});
$("room-input").addEventListener("blur", checkRoom);
$("join-card").addEventListener("submit", (event) => { event.preventDefault(); join(); });
for (const id of ["room-input", "pin-input"]) {
  $(id).addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); join(); }
  });
}
$("leave-btn").addEventListener("click", () => { if (!fullscreenActive) leave(); });
$("control-request-btn").addEventListener("click", () => {
  if (fullscreenActive) return;
  if (connection?.channels.get("ctrl")?.readyState !== "open") {
    $("control-status").textContent = "接続がまだ完了していません。数秒待ってからもう一度押してください。";
    return;
  }
  stickyControlStatus = "";
  sendOnChannel("ctrl", { t: "control-request" });
  controlRequestPending = true;
  refreshRequestButton();
  $("control-status").textContent = "共有側の承認を待っています。共有側画面のダイアログで許可してもらってください。";
  window.clearTimeout(controlRequestTimer);
  controlRequestTimer = window.setTimeout(() => {
    controlRequestTimer = 0;
    controlRequestPending = false;
    refreshRequestButton();
    if (!controlGranted) {
      setStickyControlStatus("共有側から応答がありません。共有側で「リモート操作を許可する」がONか確認して、もう一度リクエストしてください。");
    }
  }, 20000);
});
$("keyboard-btn").addEventListener("click", () => { if (!fullscreenActive) $("keyboard-input").focus(); });
$("unmute-btn").addEventListener("click", async () => {
  if (fullscreenActive) return;
  const btn = $("unmute-btn");
  if (userUnmuted) {
    userUnmuted = false;
    video.muted = true;
    btn.classList.replace("primary", "secondary");
    btn.querySelector("span").textContent = "音声OFF";
    return;
  }
  userUnmuted = true;
  video.muted = false;
  try {
    await video.play();
    btn.classList.replace("secondary", "primary");
    btn.querySelector("span").textContent = "音声ON";
  } catch (error) {
    userUnmuted = false;
    video.muted = true;
    showBanner(`音声を再生できませんでした: ${error.message}`);
  }
});
$("play-overlay").addEventListener("click", () => {
  if (fullscreenActive) return;
  // ユーザーのタップ自体が再生許可になる。音声はミュートのまま開始し、
  // 音が欲しい場合は「音声をオンにする」で明示的に切り替える。
  video.muted = true;
  userUnmuted = false;
  attemptPlay();
});
video.addEventListener("loadedmetadata", attemptPlay);
video.addEventListener("stalled", () => { if (connection && video.paused) attemptPlay(); });
video.addEventListener("waiting", () => { if (connection && video.paused) attemptPlay(); });
// 再生が止まったまま黒画面で固まる状態を検知して復旧する見張り。
// 接続中なのに映像が一時停止していたら再生を再試行する。
window.setInterval(() => {
  if (!connection || !remoteStream) return;
  if (video.srcObject !== remoteStream) video.srcObject = remoteStream;
  const hasLiveVideo = remoteStream.getVideoTracks().some((t) => t.readyState === "live");
  if (hasLiveVideo && video.paused) attemptPlay();
}, 1000);
video.addEventListener("canplay", () => {
  if (video.paused && connection) attemptPlay();
});
video.addEventListener("playing", () => $("play-overlay").classList.add("hidden"));

// 終了案内の文言を端末に合わせる。PCはF11が出口（操作許可中は全画面でも
// 操作でき、Esc・Windowsキー等は共有側へ送られる）。モバイルは閲覧専用。
setDefaultFsHint();
$("keyboard-input").addEventListener("focus", () => { keyboardInputFocused = true; });
$("keyboard-input").addEventListener("blur", (event) => {
  // 全画面ボタンへフォーカスが移っただけなら、終了時の復帰対象として残す。
  if (event.relatedTarget?.id !== "fs-btn") keyboardInputFocused = false;
});

function watchFullscreenEntry(startedAt = Date.now()) {
  window.clearTimeout(iosFullscreenWatchTimer);
  iosFullscreenWatchTimer = window.setTimeout(() => {
    const action = iosFullscreenWatchAction({
      displaying: Boolean(video.webkitDisplayingFullscreen || document.fullscreenElement),
      elapsedMs: Date.now() - startedAt,
    });
    if (action === "entered") {
      iosFullscreenWatchTimer = 0;
      setFullscreenActive(true);
    } else if (action === "give-up") {
      iosFullscreenWatchTimer = 0;
      setFullscreenActive(false);
    } else {
      // 開始待ちの間はガードと無UI表示を維持したまま再確認する。
      watchFullscreenEntry(startedAt);
    }
  }, 250);
}

$("fs-btn").addEventListener("click", async () => {
  try {
    const actual = document.fullscreenElement === viewerPanel
      || Boolean(video.webkitDisplayingFullscreen);
    const action = fullscreenToggleAction({ active: fullscreenActive, actual });
    if (action === "exit") {
      releaseAllInputs();
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen?.();
      return;
    }
    if (action === "reset") {
      // ガードだけ残った状態からの復旧。再読み込みなしで戻せる。
      window.clearTimeout(iosFullscreenWatchTimer);
      iosFullscreenWatchTimer = 0;
      setFullscreenActive(false);
      return;
    }
    // 再生がブロックされたまま全画面に入ると黒画面のみになるため、
    // 先に再生を試み、失敗したら全画面へ入らない。
    if (connection && video.paused && !$("play-overlay").classList.contains("hidden")) {
      const playing = await attemptPlay();
      if (!playing || video.paused) {
        showBanner("再生がブロックされています。画面をタップして再生してから全画面にしてください。");
        return;
      }
    }
    if (blackoutActive && !viewerPanel.requestFullscreen
      && (video.webkitEnterFullscreen || video.webkitEnterFullScreen)) {
      // ブラックアウト中はiOSネイティブ全画面へ入れない。DOMオーバーレイが
      // 乗らず、切り替え中の映像が見えてしまうため。要素全画面が使える
      // 環境ではオーバーレイごと全画面になるので許可する。
      showBanner("配信を切り替え中です。切り替えが終わってから全画面にしてください。");
      return;
    }
    // 入る前に押下中を解放する。PC＋許可なら全画面操作モードになり、
    // 実全画面確定後にKeyboard LockでEsc・Windowsキー等を奪う（F11は出口）。
    setFullscreenActive(true);
    try {
      if (viewerPanel.requestFullscreen) {
        // 遷移が保留・失敗したままガードだけ残らないよう見張る。
        watchFullscreenEntry();
        await viewerPanel.requestFullscreen();
      } else if (video.webkitEnterFullscreen) {
        // iPhone Safariは要素の全画面に非対応。videoのネイティブ全画面を使う。
        // この場合だけOS標準コントロールが一時表示される（消せない）。
        video.webkitEnterFullscreen();
        watchFullscreenEntry();
      } else if (video.webkitEnterFullScreen) {
        video.webkitEnterFullScreen();
        watchFullscreenEntry();
      } else {
        throw new Error("このブラウザーは全画面表示に対応していません。");
      }
    } catch (error) {
      window.clearTimeout(iosFullscreenWatchTimer);
      iosFullscreenWatchTimer = 0;
      setFullscreenActive(false);
      throw error;
    }
  } catch (error) {
    showBanner(`全画面表示にできませんでした: ${error.message}`);
  }
});
document.addEventListener("fullscreenchange", updateFullscreenUi);
// ガードだけ残った状態（実全画面でない）ではEscでも復旧できるようにする。
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !fullscreenActive) return;
  if (document.fullscreenElement === viewerPanel || video.webkitDisplayingFullscreen) return;
  window.clearTimeout(iosFullscreenWatchTimer);
  iosFullscreenWatchTimer = 0;
  setFullscreenActive(false);
});
document.addEventListener("fullscreenerror", () => setFullscreenActive(false));
// iOS video全画面の開始・終了（終了はシステムジェスチャ／標準コントロール）。
video.addEventListener("webkitbeginfullscreen", () => {
  window.clearTimeout(iosFullscreenWatchTimer);
  iosFullscreenWatchTimer = 0;
  if (blackoutActive) {
    // 入場遷移中にブラックアウトが始まっていたら、旧映像を見せず
    // 即座にネイティブ全画面を抜けて黒画面側へ戻す。
    try { (video.webkitExitFullscreen || video.webkitExitFullScreen)?.call(video); } catch {}
    return;
  }
  setFullscreenActive(true);
});
video.addEventListener("webkitendfullscreen", () => {
  window.clearTimeout(iosFullscreenWatchTimer);
  iosFullscreenWatchTimer = 0;
  setFullscreenActive(false);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") requestWakeLock();
  else {
    releaseAllInputs();
    if (wakeLock) {
      wakeLock.release().catch((error) => console.warn("画面スリープ抑止を解除できませんでした。", error));
      wakeLock = null;
    }
  }
});
window.addEventListener("resize", sendViewport);
window.addEventListener("blur", () => releaseAllInputs());
installPointerControls();
setupKeyboardInput();
setupDocumentKeyboard();
setupViewerControls();
window.addEventListener("pagehide", () => leave());

if (params.get("room")) {
  $("room-input").value = params.get("room").replace(/\D/g, "").slice(0, 6);
  checkRoom();
}
