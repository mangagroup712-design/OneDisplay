const CONTROL_MESSAGES = {
  ctrl: new Set(["hello", "viewport", "control-request", "ping", "pong"]),
  "input-reliable": new Set(["down", "up", "key", "wheel", "text"]),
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
  const limit = channel === "input-fast" ? 250 : channel === "ctrl" ? 60 : 200;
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
