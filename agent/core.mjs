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

export function parseJsonConfig(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

export function resolveControlConsent(current, config, now, timeoutMs) {
  if (config.enable !== true) return { enabled: false, expiresAt: 0, expired: false };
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

// H4権限分離。未指定（旧ページ）は mouse+keyboard、systemは明示時のみ。
export function parseGrantScopes(list) {
  if (!Array.isArray(list) || list.length === 0) return { mouse: true, keyboard: true, system: false };
  const g = { mouse: false, keyboard: false, system: false };
  for (const name of list) {
    if (name === "mouse") g.mouse = true;
    else if (name === "keyboard") g.keyboard = true;
    else if (name === "system") { g.system = true; g.keyboard = true; }
  }
  return g;
}

export function isSystemKey(code, activeKeys) {
  if (["MetaLeft", "MetaRight", "ContextMenu"].includes(code)) return true;
  const alt = activeKeys.has("AltLeft") || activeKeys.has("AltRight");
  if (alt && ["Tab", "F4", "Escape"].includes(code)) return true;
  const ctrl = activeKeys.has("ControlLeft") || activeKeys.has("ControlRight");
  return ctrl && alt && code === "Delete";
}

// 解放系（up / key up）は権限外でも通し、押下残留を防ぐ。
export function inputAllowedByScopes(grant, message, activeKeys) {
  if (!grant || !message) return false;
  if (message.t === "up" || (message.t === "key" && !message.down)
    || (message.t === "keysync" && message.codes.length === 0)) return true;
  if (message.t === "keysync") {
    return grant.keyboard === true
      && message.codes.every((code) => !isSystemKey(code, new Set(message.codes)) || grant.system === true);
  }
  if (["move", "down", "wheel"].includes(message.t)) return grant.mouse === true;
  if (message.t === "text") return grant.keyboard === true;
  if (message.t === "key") {
    return grant.keyboard === true && (!isSystemKey(message.code, activeKeys) || grant.system === true);
  }
  return false;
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
