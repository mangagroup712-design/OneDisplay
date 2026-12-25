const CONTROL_MESSAGES = {
  ctrl: new Set(["hello", "viewport", "control-request", "ping", "pong"]),
  "input-reliable": new Set(["down", "up", "key", "wheel", "text", "keysync"]),
  "input-fast": new Set(["move"]),
};

function hasKeys(value, keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function isUnit(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function validViewport(value) {
  return value && typeof value === "object"
    && hasKeys(value, ["w", "h", "dpr"])
    && Number.isFinite(value.w) && value.w >= 1 && value.w <= 32768
    && Number.isFinite(value.h) && value.h >= 1 && value.h <= 32768
    && Number.isFinite(value.dpr) && value.dpr >= 0.1 && value.dpr <= 10;
}

export function parseControlMessage(channel, raw) {
  if (!CONTROL_MESSAGES[channel] || typeof raw !== "string" || raw.length > 1024) return null;
  if (new TextEncoder().encode(raw).byteLength > 1024) return null;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!message || typeof message !== "object" || Array.isArray(message)
    || typeof message.t !== "string" || !CONTROL_MESSAGES[channel].has(message.t)) return null;

  if (channel === "ctrl") {
    if (message.t === "hello") {
      return hasKeys(message, ["t", "v", "viewport", "caps"])
        && message.v === 1 && validViewport(message.viewport)
        && message.caps && typeof message.caps === "object"
        && !Array.isArray(message.caps)
        && hasKeys(message.caps, ["touch", "ime"])
        && typeof message.caps.touch === "boolean" && typeof message.caps.ime === "boolean"
        ? message : null;
    }
    if (message.t === "viewport") {
      return hasKeys(message, ["t", "w", "h", "dpr"])
        && validViewport({ w: message.w, h: message.h, dpr: message.dpr })
        ? message : null;
    }
    if (message.t === "control-request") return hasKeys(message, ["t"]) ? message : null;
    return hasKeys(message, ["t", "ts"]) && Number.isFinite(message.ts) && message.ts >= 0 ? message : null;
  }

  if (channel === "input-fast") {
    return message.t === "move" && hasKeys(message, ["t", "x", "y", "seq"])
      && isUnit(message.x) && isUnit(message.y)
      && Number.isSafeInteger(message.seq) && message.seq >= 0
      ? message : null;
  }
  if (message.t === "down" || message.t === "up") {
    return hasKeys(message, ["t", "btn", "x", "y"])
      && [0, 1, 2].includes(message.btn) && isUnit(message.x) && isUnit(message.y)
      ? message : null;
  }
  if (message.t === "key") {
    return hasKeys(message, ["t", "code", "down"])
      && typeof message.code === "string" && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(message.code)
      && typeof message.down === "boolean" ? message : null;
  }
  if (message.t === "keysync") {
    return hasKeys(message, ["t", "codes"])
      && Array.isArray(message.codes) && message.codes.length <= 32
      && message.codes.every((code) => typeof code === "string" && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(code))
      && new Set(message.codes).size === message.codes.length ? message : null;
  }
  if (message.t === "wheel") {
    return hasKeys(message, ["t", "dx", "dy", "x", "y"])
      && Number.isFinite(message.dx) && Math.abs(message.dx) <= 12000
      && Number.isFinite(message.dy) && Math.abs(message.dy) <= 12000
      && isUnit(message.x) && isUnit(message.y) ? message : null;
  }
  return hasKeys(message, ["t", "s"]) && typeof message.s === "string" && message.s.length <= 200
    ? message : null;
}

export function acceptMessageRate(state, channel, now = Date.now()) {
  const limit = channel === "input-fast" ? 250 : channel === "ctrl" ? 60 : channel === "release" ? 1000 : 200;
  const recent = state[channel] ?? (state[channel] = []);
  while (recent.length && recent[0] <= now - 1000) recent.shift();
  if (recent.length >= limit) return false;
  recent.push(now);
  return true;
}

export function acceptSequence(state, sequence) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence <= (state.lastSequence ?? -1)) return false;
  state.lastSequence = sequence;
  return true;
}

export function getVideoContentRect(video) {
  const bounds = video.getBoundingClientRect();
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!(bounds.width > 0 && bounds.height > 0 && width > 0 && height > 0)) return null;
  const scale = Math.min(bounds.width / width, bounds.height / height);
  const contentWidth = width * scale;
  const contentHeight = height * scale;
  return {
    left: bounds.left + (bounds.width - contentWidth) / 2,
    top: bounds.top + (bounds.height - contentHeight) / 2,
    width: contentWidth,
    height: contentHeight,
  };
}

export function normalizedVideoPoint(video, clientX, clientY) {
  const rect = getVideoContentRect(video);
  if (!rect || clientX < rect.left || clientY < rect.top
    || clientX > rect.left + rect.width || clientY > rect.top + rect.height) return null;
  return {
    x: (clientX - rect.left) / rect.width,
    y: (clientY - rect.top) / rect.height,
  };
}

// wheel delta の単位を「ピクセル相当」へ正規化する。マウス1ノッチは
// pixel モードで約100、line モード（Firefox等）で3行、page モードで1ページ。
// 正規化しないとブラウザ間でスクロール量が桁違いになる。
export function normalizeWheelDelta(value, deltaMode, pageSize = 800) {
  if (!Number.isFinite(value)) return 0;
  if (deltaMode === 1) return value * (100 / 3);
  if (deltaMode === 2) return value * Math.max(100, pageSize || 800);
  return value;
}

// 細かい wheel delta を合体してから送る。タッチパッドは1秒に100回超の
// 小さい delta を出すため、そのまま送るとレート制限で取りこぼし、
// エージェント側の整数化でも端数が消えて不安定になる。
export function createWheelCoalescer(flush, schedule) {
  let pending = null;
  let scheduled = false;
  return {
    push(dx, dy, point) {
      if (!pending) pending = { dx: 0, dy: 0, x: point.x, y: point.y };
      pending.dx += dx;
      pending.dy += dy;
      pending.x = point.x;
      pending.y = point.y;
      if (!scheduled) {
        scheduled = true;
        schedule(() => {
          scheduled = false;
          const message = pending;
          pending = null;
          if (message && (message.dx !== 0 || message.dy !== 0)) flush(message);
        });
      }
    },
    clear() { pending = null; },
  };
}

// 全画面入力の可否。PC（hover+fine pointer）で操作許可がある場合だけ
// 全画面中も操作でき、それ以外（許可なし・モバイル/タッチ）は閲覧専用。
export function fullscreenInputBlocked({ fullscreen, granted, finePointer }) {
  return Boolean(fullscreen) && !(granted && finePointer);
}

// Keyboard Lock APIで奪うキー。Esc・Windowsキー（Meta）・Alt+Tab・
// Ctrl系ブラウザショートカット等をページで受けて共有側へ送る。
// F11は意図的に含めない（全画面解除の出口として保証する）。
// Ctrl+Alt+Del等OSが予約する組み合わせはここに書いても奪えない。
// 収録範囲は下に列挙したコードだけ（英字・数字・主要記号・修飾キー・
// F1〜F10/F12・ナビゲーション・テンキー主要キー等）。Win+V、Win+X、
// Alt+Space等は第二キーも列挙済みなので対象になるが、F11やリスト外の
// コード（メディアキー、F13以降、Fn等）を含む組み合わせは奪えず
// ローカルに漏れる。「F11以外すべて」ではない点に注意。
// 無効なコードが1つ混ざるとlock()全体がrejectされるので、
// UIEventsのcode値として標準のものだけを列挙する。
export const KEYBOARD_LOCK_KEYS = [
  "Escape", "Tab", "ContextMenu", "Space", "Enter", "Backspace",
  "MetaLeft", "MetaRight", "AltLeft", "AltRight",
  "ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight",
  "CapsLock", "NumLock", "ScrollLock", "Pause", "PrintScreen",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F12",
  "KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF", "KeyG", "KeyH",
  "KeyI", "KeyJ", "KeyK", "KeyL", "KeyM", "KeyN", "KeyO", "KeyP",
  "KeyQ", "KeyR", "KeyS", "KeyT", "KeyU", "KeyV", "KeyW", "KeyX",
  "KeyY", "KeyZ",
  "Digit1", "Digit2", "Digit3", "Digit4", "Digit5",
  "Digit6", "Digit7", "Digit8", "Digit9", "Digit0",
  "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash",
  "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash",
  "IntlBackslash", "IntlRo", "IntlYen", "Convert", "NonConvert",
  "KanaMode", "Lang1", "Lang2",
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "Home", "End", "PageUp", "PageDown", "Delete", "Insert",
  "Numpad0", "Numpad1", "Numpad2", "Numpad3", "Numpad4",
  "Numpad5", "Numpad6", "Numpad7", "Numpad8", "Numpad9",
  "NumpadDecimal", "NumpadAdd", "NumpadSubtract", "NumpadMultiply",
  "NumpadDivide", "NumpadEnter", "NumpadEqual", "NumpadComma",
];

// 全画面の出口キー。共有側へは送らず、ローカルの全画面解除に使う。
export function isFullscreenExitKey(code) {
  return code === "F11";
}

// ブラックアウトと閲覧専用全画面で通すのは解放系だけ。
// 押下・移動・文字などの新規入力は送らない。
export function isReleaseOnlyInput(message) {
  if (!message || typeof message !== "object") return false;
  return message.t === "up"
    || (message.t === "key" && !message.down)
    || (message.t === "keysync" && Array.isArray(message.codes) && message.codes.length === 0);
}

export function shouldSendInputWhileBlocked(blocked, message) {
  return !blocked || isReleaseOnlyInput(message);
}

// ペースト滞留中の解放系の扱い。downが送信済みならキューを追い越して
// 即送る（押下残留防止）。downがまだキュー内（未送信）なら相殺せず、
// 解放も直列化する。相殺すると「貼り付けてすぐEnter」のような短押下が
// 無言で消失する。keysync空も同様に、キュー内のdownを消さず後ろに並ぶ。
export function releaseQueueAction(queue, message, sentDownKeys, sentDownButtons) {
  if (!isReleaseOnlyInput(message)) return "serialize";
  if (message.t === "key") {
    return sentDownKeys.has(message.code) ? "overtake" : "serialize";
  }
  if (message.t === "up") {
    return sentDownButtons.has(message.btn) ? "overtake" : "serialize";
  }
  // keysync空: 送信済み押下がある場合だけ追い越す。
  return sentDownKeys.size > 0 ? "overtake" : "serialize";
}

// EventSourceはHTTPエラー（429/503等）では自動再接続せずCLOSEDになる。
// その場合だけ手動で再生成する（CONNECTING中の通常エラーは任せる）。
export function shouldRecreateEventSource(readyState) {
  return readyState === 2; // EventSource.CLOSED
}

// 手動再生成のバックオフ（1秒→2→4→…上限30秒）。回数制限（120/分）に
// 当たり続けない間隔にする。
export function eventSourceReconnectDelay(attempt) {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(1000 * 2 ** n, 30000);
}

// 全画面ボタンの遷移判定。ガードだけ立って実全画面でない状態
// （遷移失敗・保留）からは reset で必ず復旧できるようにする。
export function fullscreenToggleAction({ active, actual }) {
  if (actual) return "exit";
  return active ? "reset" : "enter";
}

// iOS video全画面の開始待ち判定。開始が遅れても遷移中にガードを
// 外さず、表示が始まるか上限時間まで待つ。
export function iosFullscreenWatchAction({ displaying, elapsedMs, timeoutMs = 5000 }) {
  if (displaying) return "entered";
  return elapsedMs >= timeoutMs ? "give-up" : "wait";
}
