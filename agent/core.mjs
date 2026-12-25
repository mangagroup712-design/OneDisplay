export function validateInputMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)
    || typeof message.t !== "string" || JSON.stringify(message).length > 1024) return false;

  if (message.t === "move") {
    return Object.keys(message).length === 4
      && Number.isFinite(message.x) && message.x >= 0 && message.x <= 1
      && Number.isFinite(message.y) && message.y >= 0 && message.y <= 1
      && Number.isSafeInteger(message.seq) && message.seq >= 0;
  }
  if (message.t === "down" || message.t === "up") {
    return Object.keys(message).length === 4
      && [0, 1, 2].includes(message.btn)
      && Number.isFinite(message.x) && message.x >= 0 && message.x <= 1
      && Number.isFinite(message.y) && message.y >= 0 && message.y <= 1;
  }
  if (message.t === "key") {
    return Object.keys(message).length === 3
      && typeof message.code === "string" && message.code.length <= 32
      && typeof message.down === "boolean";
  }
  if (message.t === "wheel") {
    return Object.keys(message).length === 5
      && Number.isFinite(message.dx) && Math.abs(message.dx) <= 12000
      && Number.isFinite(message.dy) && Math.abs(message.dy) <= 12000
      && Number.isFinite(message.x) && message.x >= 0 && message.x <= 1
      && Number.isFinite(message.y) && message.y >= 0 && message.y <= 1;
  }
  if (message.t === "keysync") {
    return Object.keys(message).length === 2
      && Array.isArray(message.codes) && message.codes.length <= 32
      && message.codes.every((code) => typeof code === "string" && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(code))
      && new Set(message.codes).size === message.codes.length;
  }
  if (message.t === "text") {
    return Object.keys(message).length === 2
      && typeof message.s === "string" && message.s.length <= 200;
  }
  return false;
}

export function validateRate(state, kind, now = Date.now()) {
  const limit = kind === "move" ? 250 : 200;
  const window = state[kind] ?? (state[kind] = []);
  while (window.length && window[0] <= now - 1000) window.shift();
  if (window.length >= limit) return false;
  window.push(now);
  return true;
}

// 制御ファイル用: 読み取り/パース失敗・非オブジェクトはnull（センチネル）。
// {}と区別しないと、一時的な読み取り失敗を「OFF観測」と誤認して同意
// ラッチを解除し、古いenable:trueで同意が復活する。
export function parseControlConfig(raw) {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// トレイの「許可」クリックごとに変わるnonce。ラッチ時点で観測していた
// nonceと違うenable:trueは、OFF観測を経ていない新しい明示操作として
// ラッチを解除してよい（古いenable:trueの残存では解除しない）。
export function consentNonceIsFresh(config, latchedNonce) {
  // ラッチnonceが不明（null等）のときはfreshと判定しない。読み取り失敗で
  // nonceが分からなくなった状態で古いenable:trueを読むと、任意の旧nonceが
  // 「新しい許可」と誤認され同意が復活するため（fail-closed）。
  return Boolean(config && config.enable === true
    && typeof config.nonce === "number" && Number.isFinite(config.nonce)
    && typeof latchedNonce === "number" && Number.isFinite(latchedNonce)
    && config.nonce !== latchedNonce);
}

// 同意ラッチの状態遷移（純粋関数）。nonceUnknown: ラッチ時点で制御ファイルを
// 読めず、残存し得るenable:trueのnonceが分からない状態。この間はfresh判定を
// 無効化し、OFF観測まで解除しない。保持nonceが古いサイクルのものだと、
// 2回目の期限切れ＋読み取り失敗＋書き戻し失敗で残った新しいnonceの
// enable:trueがfreshと誤認され、再操作なしに同意が復活するため。
export function createConsentLatch() {
  return { latched: true, nonce: null, nonceUnknown: true };
}

export function latchConsentState(state, config) {
  if (config && typeof config.nonce === "number" && Number.isFinite(config.nonce)) {
    return { latched: true, nonce: config.nonce, nonceUnknown: false };
  }
  return { latched: true, nonce: state?.nonce ?? null, nonceUnknown: true };
}

export function observeConsentLatch(state, config) {
  if (!config || typeof config !== "object") return state;
  if (config.enable !== true) return { ...state, latched: false, nonceUnknown: false };
  if (state.latched && !state.nonceUnknown && consentNonceIsFresh(config, state.nonce)) {
    return { ...state, latched: false };
  }
  return state;
}

export function parseJsonConfig(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

// latched: panic/期限切れ後にファイルへ enable:false を書けなかった等で、
// 古い enable:true が残っている疑いがある状態。ファイル側で一度
// enable!=true を観測する（false→true の遷移を新たに見る）まで再有効化
// しない。そうしないと書き込み失敗のたびに同意が復活してしまう。
export function resolveControlConsent(current, config, now, timeoutMs, latched = false) {
  if (!config || typeof config !== "object" || config.enable !== true) return { enabled: false, expiresAt: 0, expired: false };
  if (latched) return { enabled: false, expiresAt: 0, expired: false };
  if (current.enabled) {
    if (current.expiresAt > now) return { ...current, expired: false };
    return { enabled: false, expiresAt: 0, expired: true };
  }
  return { enabled: true, expiresAt: now + timeoutMs, expired: false };
}

export function mapNormalizedPoint(point, virtualDesktop, target) {
  if (!point || !target || !virtualDesktop) return null;
  const left = virtualDesktop.left;
  const top = virtualDesktop.top;
  const width = virtualDesktop.width;
  const height = virtualDesktop.height;
  const targetWidth = target.width ?? target.w;
  const targetHeight = target.height ?? target.h;
  const x = target.x + point.x * targetWidth;
  const y = target.y + point.y * targetHeight;
  if (!(Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0)) return null;
  return {
    x65535: Math.max(0, Math.min(65535, Math.round((x - left) * 65535 / Math.max(1, width)))),
    y65535: Math.max(0, Math.min(65535, Math.round((y - top) * 65535 / Math.max(1, height)))),
  };
}

// 共有ページとして認めるOrigin。本番ドメインと、ローカル開発用の
// localhost / 127.0.0.1（http/https・任意ポート）だけを許可する。
// 以前は https://localhost しか認めず、http://localhost や
// http://127.0.0.1 で開いた共有ページが無言で弾かれていた。
export function originAllowed(origin) {
  if (!origin || origin === "null") return false;
  try {
    const url = new URL(origin);
    if (url.protocol === "https:" && url.host === "1display.max7.work") return true;
    if ((url.protocol === "https:" || url.protocol === "http:")
      && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")) return true;
  } catch {}
  return false;
}

export function monitorAspectMatches(videoWidth, videoHeight, monitor, tolerance = 0.01) {
  const width = monitor?.width ?? monitor?.w;
  const height = monitor?.height ?? monitor?.h;
  if (!videoWidth || !videoHeight || !width || !height) return false;
  const videoAspect = videoWidth / videoHeight;
  const monitorAspect = width / height;
  return Math.abs(videoAspect - monitorAspect) / monitorAspect <= tolerance;
}

// H4権限分離。未指定（undefined、旧ページ）のみ mouse+keyboard。
// 空配列・非配列・未知scopeのみは fail-closed（全て無効）。
// systemは明示時のみで、キーボード権限を内包する。
export function parseGrantScopes(list) {
  if (list === undefined) return { mouse: true, keyboard: true, system: false };
  const g = { mouse: false, keyboard: false, system: false };
  if (!Array.isArray(list)) return g;
  for (const name of list) {
    if (name === "mouse") g.mouse = true;
    else if (name === "keyboard") g.keyboard = true;
    else if (name === "system") { g.system = true; g.keyboard = true; }
  }
  return g;
}

// 再grantでscopeが縮小したとき解放すべき保持入力。mouse喪失→ボタン、
// keyboard/system喪失→キー（Meta等の残留と他閲覧者のchord遮断を防ぐ）。
export function scopeLossRelease(oldGrant, nextGrant) {
  return {
    buttons: Boolean(oldGrant?.mouse && !nextGrant?.mouse),
    keys: Boolean((oldGrant?.keyboard && !nextGrant?.keyboard)
      || (oldGrant?.system && !nextGrant?.system)),
  };
}

// 押下集合全体に対するシステムショートカット判定。
// 「入ってきたキー＋既押下修飾キー」だけを見ると、Tab→Alt のように
// トリガーを後に押す順序で Alt+Tab が成立してしまうため、押下後の
// 集合（全閲覧者の保持キーの和集合）で評価する。
export function isSystemChord(keys) {
  const has = (...codes) => codes.some((code) => keys.has(code));
  if (has("MetaLeft", "MetaRight", "ContextMenu")) return true;
  const alt = has("AltLeft", "AltRight");
  const ctrl = has("ControlLeft", "ControlRight");
  const shift = has("ShiftLeft", "ShiftRight");
  if (alt && has("Tab", "F4", "Escape", "Space")) return true;
  if (ctrl && has("Escape")) return true; // Ctrl+Esc / Ctrl+Shift+Esc
  if (shift && has("F10")) return true;
  if (ctrl && alt && has("Delete")) return true;
  return false;
}

export function isSystemKey(code, activeKeys) {
  return isSystemChord(new Set([...activeKeys, code]));
}

// トグルキーはdownリピートを再注入すると押下のたびに状態が反転する
// ため、最初のdownだけ注入しリピートは捨てる。
export function isToggleKey(code) {
  return code === "CapsLock" || code === "NumLock" || code === "ScrollLock";
}

// text注入は修飾キー保持中だと Alt+F / Win+文字 等のショートカットに
// 化け得る。system権限がない限り、Alt/Ctrl/Meta保持中のtextは通さない
// （Shiftは大文字化のみでchordにならないため対象外）。
export function hasChordModifier(keys) {
  return ["AltLeft", "AltRight", "ControlLeft", "ControlRight", "MetaLeft", "MetaRight"]
    .some((code) => keys.has(code));
}

// 解放系（up / key up）は権限外でも通し、押下残留を防ぐ。
export function inputAllowedByScopes(grant, message, activeKeys) {
  if (!grant || !message) return false;
  if (message.t === "up" || (message.t === "key" && !message.down)
    || (message.t === "keysync" && message.codes.length === 0)) return true;
  if (message.t === "keysync") {
    // 他閲覧者の保持キーとの合成でもchordが成立しないよう和集合で見る。
    return grant.keyboard === true
      && (!isSystemChord(new Set([...activeKeys, ...message.codes])) || grant.system === true);
  }
  if (["move", "down", "wheel"].includes(message.t)) return grant.mouse === true;
  if (message.t === "text") {
    return grant.keyboard === true && (!hasChordModifier(activeKeys) || grant.system === true);
  }
  if (message.t === "key") {
    return grant.keyboard === true && (!isSystemKey(message.code, activeKeys) || grant.system === true);
  }
  return false;
}

export const GRANT_TTL_MS = 30 * 60 * 1000;

// grantの失効時刻。ホストが残りTTL（ttlMs）を渡す場合はそれを上限30分で
// 採用し、再接続・再送で許可が延長されないようにする。未指定（旧ページ）
// は30分。0以下・非数は失効済みとして null（記録しない）。
export function resolveGrantExpiry(ttlMs, now = Date.now()) {
  if (ttlMs === undefined || ttlMs === null) return now + GRANT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  return now + Math.min(ttlMs, GRANT_TTL_MS);
}

// wheel の端数を保持して整数単位へ変換する。細かい delta を毎回
// 切り捨て/丸めると、ゆっくりしたスクロールが消えたり跳ねたりする。
// 100px相当 = 120単位（1ノッチ）。
export function createWheelAccumulator() {
  let remainderX = 0;
  let remainderY = 0;
  const convert = (value, remainder) => {
    const total = remainder + value * 1.2 + Math.sign(value) * 1e-9;
    const units = Math.trunc(total);
    return [Math.max(-3600, Math.min(3600, units)), total - units];
  };
  return {
    push(dx, dy) {
      const [horizontal, rx] = convert(dx, remainderX);
      const [vertical, ry] = convert(-dy, remainderY);
      remainderX = rx;
      remainderY = ry;
      return { horizontal, vertical };
    },
    reset() { remainderX = 0; remainderY = 0; },
  };
}
