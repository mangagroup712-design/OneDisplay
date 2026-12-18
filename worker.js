const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:17655 ws://127.0.0.1:17656 ws://127.0.0.1:17657 ws://127.0.0.1:17658 ws://127.0.0.1:17659 ws://localhost:17655 ws://localhost:17656 ws://localhost:17657 ws://localhost:17658 ws://localhost:17659; font-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "Permissions-Policy": "camera=(), microphone=(), display-capture=(self)",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};
const encoder = new TextEncoder();
const roomPattern = /^\d{6}$/;
const bodyLimit = 200_000;

function json(status, data, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

function apiError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(request) {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > bodyLimit) {
    throw apiError(413, "request body too large");
  }
  if (!request.body) return {};

  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > bodyLimit) {
      await reader.cancel();
      throw apiError(413, "request body too large");
    }
    chunks.push(value);
  }
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder().decode(bytes);
    const body = JSON.parse(text || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw apiError(400, "invalid JSON body");
    }
    return body;
  } catch (error) {
    throw error.status ? error : apiError(400, "invalid JSON body");
  }
}

function randomHex(size) {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomRoomCode() {
  const bytes = crypto.getRandomValues(new Uint32Array(1));
  return String(bytes[0] % 1_000_000).padStart(6, "0");
}

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// 許可フィールドだけを抽出して返す（余分なフィールドを持ち込ませない）。
function sanitizeSignal(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (typeof data.sdp === "object" && data.sdp !== null) {
    if (!["offer", "answer"].includes(data.sdp.type)
      || typeof data.sdp.sdp !== "string"
      || data.sdp.sdp.length > 65_536
      || "candidate" in data) return null;
    return { sdp: { type: data.sdp.type, sdp: data.sdp.sdp } };
  }
  if (typeof data.candidate === "object" && data.candidate !== null) {
    const c = data.candidate;
    if (typeof c.candidate !== "string" || c.candidate.length > 4096 || "sdp" in data) return null;
    const clean = { candidate: c.candidate };
    if (typeof c.sdpMid === "string" && c.sdpMid.length <= 64) clean.sdpMid = c.sdpMid;
    if (Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex < 64) {
      clean.sdpMLineIndex = c.sdpMLineIndex;
    }
    if (typeof c.usernameFragment === "string" && c.usernameFragment.length <= 256) {
      clean.usernameFragment = c.usernameFragment;
    }
    return { candidate: clean };
  }
  return null;
}

async function pinDigest(salt, pin) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(String(pin)), "PBKDF2", false, ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100_000 },
    key, 256,
  );
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("");
}

function secretEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function sseHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  };
}

function eventFrame(message) {
  return encoder.encode(`data: ${JSON.stringify(message)}\n\n`);
}

export class Room {
  constructor(state) {
    this.state = state;
    this.connections = new Map();
    this.signalRates = new Map();
    this.opQueue = Promise.resolve();
    this.opQueueLength = 0;
    this.ready = state.blockConcurrencyWhile(async () => {
      this.room = await state.storage.get("room") || null;
    });
  }

  // 部屋オブジェクト全体の読み書きが並行して競合しないよう直列化する。
  runExclusive(fn) {
    this.opQueueLength++;
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.then(
      () => { this.opQueueLength--; },
      () => { this.opQueueLength--; },
    );
    return run;
  }

  async fetch(request) {
    await this.ready;
    // 未知パス等の大量送信で正規signal/eventsが直列キューの後ろに
    // 滞留しないよう、キュー長に上限を設ける。
    if (this.opQueueLength >= 256) return json(503, { ok: false, error: "busy" });
    return this.runExclusive(() => this.dispatch(request));
  }

  async dispatch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/host" && request.method === "POST") {
        return await this.createRoom(request);
      }
      if (url.pathname === "/api/room" && request.method === "GET") {
        const code = url.searchParams.get("room") || "";
        const room = roomPattern.test(code) ? await this.getRoom() : null;
        return json(200, room ? { exists: true, pinRequired: Boolean(room.pinHash) } : { exists: false });
      }
      if (url.pathname === "/api/join" && request.method === "POST") {
        return await this.join(request);
      }
      if (url.pathname === "/api/events" && request.method === "GET") {
        return await this.events(request, url);
      }
      if (url.pathname === "/api/signal" && request.method === "POST") {
        return await this.signal(request);
      }
      if (url.pathname === "/api/close" && request.method === "POST") {
        return await this.close(request);
      }
      return json(404, { ok: false, error: "not found" });
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) console.error("Durable Object request failed:", error);
      return json(status, { ok: false, error: status >= 500 ? "internal server error" : error.message });
    }
  }

  async getRoom() {
    this.room = await this.state.storage.get("room") || null;
    return this.room;
  }

  async saveRoom(room) {
    this.room = room;
    await this.state.storage.put("room", room);
  }

  async createRoom(request) {
    const body = await readJson(request);
    const code = typeof body.room === "string" ? body.room : "";
    const pin = typeof body.pin === "string" ? body.pin : body.pin == null ? "" : null;
    if (pin === null) return json(400, { error: "PINは6〜8桁の数字にしてください" });
    if (!roomPattern.test(code)) return json(400, { error: "invalid room" });
    if (pin && !/^\d{6,8}$/.test(pin)) return json(400, { error: "PINは6〜8桁の数字にしてください" });
    if (await this.getRoom()) return json(409, { error: "room already exists" });

    const token = randomHex(16);
    const pinSalt = pin ? randomHex(16) : "";
    const now = Date.now();
    const room = {
      code,
      hostTokenHash: await digest(token),
      pinSalt,
      pinHash: pin ? await pinDigest(pinSalt, pin) : "",
      hostQueue: [],
      hostExpiresAt: now + 30_000,
      expiresAt: now + 24 * 60 * 60 * 1000,
      viewers: [],
      pinFailures: {},
      pinFailureTotal: { count: 0, until: 0 },
    };
    await this.saveRoom(room);
    await this.scheduleAlarm(room);
    return json(200, { room: code, token });
  }

  async join(request) {
    const body = await readJson(request);
    const room = await this.getRoom();
    if (!room) return json(404, { error: "部屋が見つかりません" });

    const ip = request.headers.get("x-client-ip") || "unknown";
    const ipKey = await digest(`${room.code || ""}:${ip}`);
    const now = Date.now();
    room.pinFailures ??= {};
    room.pinFailureTotal ??= { count: 0, until: 0 };
    for (const [key, failure] of Object.entries(room.pinFailures)) {
      if (failure.until <= now) delete room.pinFailures[key];
    }
    const failure = room.pinFailures[ipKey];
    if ((failure && failure.until > now && failure.count >= 5)
      || (room.pinFailureTotal.until > now && room.pinFailureTotal.count >= 30)) {
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    }
    const pin = typeof body.pin === "string" ? body.pin : "";
    if (room.pinHash && !secretEqual(room.pinHash, await pinDigest(room.pinSalt, pin))) {
      const current = room.pinFailures[ipKey];
      if (!current || current.until <= now) room.pinFailures[ipKey] = { count: 1, until: now + 60_000 };
      else current.count++;
      if (room.pinFailureTotal.until <= now) room.pinFailureTotal = { count: 1, until: now + 600_000 };
      else room.pinFailureTotal.count++;
      const keys = Object.keys(room.pinFailures);
      if (keys.length > 128) {
        keys.sort((a, b) => room.pinFailures[a].until - room.pinFailures[b].until);
        for (const key of keys.slice(0, keys.length - 128)) delete room.pinFailures[key];
      }
      await this.saveRoom(room);
      return json(403, { error: "PINが違います" });
    }

    delete room.pinFailures[ipKey];
    if (room.viewers.length >= 4) return json(409, { error: "同時視聴は4台までです" });
    const viewerToken = randomHex(16);
    // SSEへ接続しないまま枠を占有し続けないよう、接続期限を最初から付ける。
    const viewer = {
      id: randomHex(6), tokenHash: await digest(viewerToken), queue: [],
      disconnectedAt: now + 30_000,
    };
    room.viewers.push(viewer);
    await this.saveRoom(room);
    await this.scheduleAlarm(room);
    try { await this.send(room, "host", { type: "viewer", id: viewer.id }); } catch {}
    return json(200, { id: viewer.id, token: viewerToken });
  }

  async events(request, url) {
    const room = await this.getRoom();
    const id = url.searchParams.get("id") || "";
    const token = url.searchParams.get("token") || "";
    const isHost = id === "host";
    const viewer = isHost ? null : room?.viewers.find((entry) => entry.id === id);
    const peerTokenHash = isHost ? room?.hostTokenHash : viewer?.tokenHash;
    if (!room || !peerTokenHash || !secretEqual(peerTokenHash, await digest(token))) {
      return json(404, { error: "invalid" });
    }

    if (isHost) room.hostExpiresAt = null;
    else viewer.disconnectedAt = null;
    await this.saveRoom(room);
    await this.scheduleAlarm(room);

    const key = isHost ? "host" : id;
    const connectionId = randomHex(8);
    let finishStream;
    const streamFinished = new Promise((resolve) => {
      finishStream = resolve;
    });
    const stream = new ReadableStream({
      start: (controller) => {
        const previous = this.connections.get(key);
        if (previous) {
          clearInterval(previous.heartbeat);
          previous.finish();
          try { previous.controller.close(); } catch {}
        }
        const connection = { id: connectionId, controller, heartbeat: null, finish: finishStream };
        this.connections.set(key, connection);
        controller.enqueue(encoder.encode("retry: 1000\n\n"));
        void this.runExclusive(() => this.flushQueued(key, connectionId)).catch((error) => {
          console.error("Could not flush queued signaling messages:", error);
        });
        connection.heartbeat = setInterval(() => {
          if (this.connections.get(key)?.id === connectionId) {
            try { controller.enqueue(encoder.encode(": ka\n\n")); } catch {}
          }
        }, 15_000);
        return streamFinished;
      },
      pull: () => {
        void this.runExclusive(() => this.flushQueued(key, connectionId)).catch(() => {});
      },
      cancel: () => {
        finishStream();
        void this.runExclusive(() => this.disconnect(key, connectionId)).catch((error) => {
          console.error("Could not record a disconnected signaling peer:", error);
        });
      },
    });
    return new Response(stream, { status: 200, headers: sseHeaders() });
  }

  async disconnect(key, connectionId) {
    if (this.connections.get(key)?.id !== connectionId) return;
    const connection = this.connections.get(key);
    clearInterval(connection.heartbeat);
    this.connections.delete(key);
    const room = await this.getRoom();
    if (!room) return;
    const now = Date.now();
    if (key === "host") room.hostExpiresAt = now + 15_000;
    else {
      const viewer = room.viewers.find((entry) => entry.id === key);
      if (viewer) viewer.disconnectedAt = now + 10_000;
    }
    await this.saveRoom(room);
    await this.scheduleAlarm(room);
  }

  async flushQueued(key, connectionId) {
    if (this.connections.get(key)?.id !== connectionId) return;
    const room = await this.getRoom();
    if (!room) return;
    const viewer = key === "host" ? null : room.viewers.find((entry) => entry.id === key);
    const queue = key === "host" ? room.hostQueue : viewer?.queue;
    if (!queue?.length) return;
    const connection = this.connections.get(key);
    if (connection?.id !== connectionId) return;
    // enqueue成功を確認してから消す。接続が差し替わっていたら残りは保持する。
    while (queue.length) {
      if (this.connections.get(key)?.id !== connectionId) break;
      if (connection.controller.desiredSize !== null
        && connection.controller.desiredSize <= 0) break;
      try {
        connection.controller.enqueue(eventFrame(queue[0]));
      } catch {
        break;
      }
      queue.shift();
    }
    await this.saveRoom(room);
  }

  async scheduleAlarm(room) {
    const deadlines = [room.hostExpiresAt, room.expiresAt, ...room.viewers.map((viewer) => viewer.disconnectedAt)]
      .filter((deadline) => Number.isFinite(deadline));
    if (deadlines.length) await this.state.storage.setAlarm(Math.min(...deadlines));
    else await this.state.storage.deleteAlarm();
  }

  async alarm() {
    await this.ready;
    return this.runExclusive(() => this.handleAlarm());
  }

  async handleAlarm() {
    const room = await this.getRoom();
    if (!room) return;
    const now = Date.now();
    if (room.expiresAt && room.expiresAt <= now) {
      await this.endRoom();
      return;
    }
    if (room.hostExpiresAt && room.hostExpiresAt <= now && !this.connections.has("host")) {
      await this.endRoom();
      return;
    }
    const expired = room.viewers.filter((viewer) =>
      viewer.disconnectedAt && viewer.disconnectedAt <= now && !this.connections.has(viewer.id),
    );
    if (expired.length) {
      const expiredIds = new Set(expired.map((viewer) => viewer.id));
      room.viewers = room.viewers.filter((viewer) => !expiredIds.has(viewer.id));
      for (const viewer of expired) {
        try { await this.send(room, "host", { type: "leave", id: viewer.id }); } catch {}
      }
      await this.saveRoom(room);
    }
    await this.scheduleAlarm(room);
  }

  async send(room, key, message) {
    const connection = this.connections.get(key);
    if (connection) {
      // 読み手が滞留している接続へ無制限に積まない。desiredSizeが
      // 大きく負なら切断し、キュー経由（上限付き）に切り替える。
      if (connection.controller.desiredSize !== null
        && connection.controller.desiredSize < -64) {
        clearInterval(connection.heartbeat);
        this.connections.delete(key);
        try { connection.controller.close(); } catch {}
      } else try {
        connection.controller.enqueue(eventFrame(message));
        return;
      } catch {
        clearInterval(connection.heartbeat);
        this.connections.delete(key);
      }
    }
    const queue = key === "host"
      ? room.hostQueue
      : room.viewers.find((entry) => entry.id === key)?.queue;
    if (!queue) throw apiError(404, "宛先が見つかりません");
    const bytes = queue.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    if (queue.length >= 128 || bytes > 512_000) {
      throw apiError(429, "too many queued messages");
    }
    queue.push(message);
    await this.saveRoom(room);
  }

  async signal(request) {
    const body = await readJson(request);
    const room = await this.getRoom();
    if (!room) return json(404, { error: "no room" });
    const isHost = body.id === "host";
    const viewer = isHost ? null : room.viewers.find((entry) => entry.id === body.id);
    const tokenHash = isHost ? room.hostTokenHash : viewer?.tokenHash;
    const provided = typeof body.token === "string" ? body.token : "";
    if (!tokenHash || !secretEqual(tokenHash, await digest(provided))) {
      return json(403, { error: "forbidden" });
    }
    const data = sanitizeSignal(body.data);
    if (!data) return json(400, { error: "invalid signal" });
    // offerは共有側、answerは閲覧側のみ（glare・重複answer対策）。
    if (data.sdp && data.sdp.type !== (isHost ? "offer" : "answer")) {
      return json(400, { error: "invalid signal direction" });
    }
    const rateKey = isHost ? "host" : body.id;
    const now = Date.now();
    const rate = this.signalRates.get(rateKey);
    if (!rate || rate.until <= now) this.signalRates.set(rateKey, { count: 1, until: now + 60_000 });
    else if (++rate.count > 600) return json(429, { error: "送信回数が多すぎます" });
    if (isHost) {
      if (typeof body.to !== "string" || !room.viewers.some((entry) => entry.id === body.to)) {
        return json(404, { error: "宛先が見つかりません" });
      }
      await this.send(room, body.to, { type: "signal", data });
    } else {
      await this.send(room, "host", { type: "signal", from: body.id, data });
    }
    return json(200, { ok: true });
  }

  async close(request) {
    const body = await readJson(request);
    const room = await this.getRoom();
    if (!room) return json(200, { ok: true });
    const provided = typeof body.token === "string" ? body.token : "";
    if (body.id === "host" && room.hostTokenHash && secretEqual(room.hostTokenHash, await digest(provided))) {
      await this.endRoom();
    } else {
      const viewer = room.viewers.find((entry) => entry.id === body.id);
      if (viewer?.tokenHash && secretEqual(viewer.tokenHash, await digest(provided))) {
        room.viewers = room.viewers.filter((entry) => entry.id !== body.id);
        await this.saveRoom(room);
        try { await this.send(room, "host", { type: "leave", id: body.id }); } catch {}
        const connection = this.connections.get(body.id);
        if (connection) {
          clearInterval(connection.heartbeat);
          connection.finish();
          this.connections.delete(body.id);
          try { connection.controller.close(); } catch {}
        }
        await this.scheduleAlarm(room);
      }
    }
    return json(200, { ok: true });
  }

  async endRoom() {
    const room = await this.getRoom();
    if (!room) return;
    for (const [key, connection] of this.connections) {
      clearInterval(connection.heartbeat);
      connection.finish();
      try {
        if (key !== "host") connection.controller.enqueue(eventFrame({ type: "ended" }));
        connection.controller.close();
      } catch {}
    }
    this.connections.clear();
    await this.state.storage.deleteAll();
    await this.state.storage.deleteAlarm();
    this.room = null;
  }
}

export class RateLimiter {
  constructor(state) {
    this.state = state;
    this.opQueue = Promise.resolve();
  }

  // 読み書きが並行すると同じ rates を読んだ各リクエストが +1 して
  // 書き戻し、最後以外が失われて制限を迂回できる。直列化する。
  async fetch(request) {
    const bucket = (request.headers.get("x-limit-bucket") || "host").slice(0, 32);
    const limit = Math.min(5000, Math.max(1, Number(request.headers.get("x-limit-count")) || 10));
    const ipKey = await digest(`${bucket}:${request.headers.get("x-client-ip") || "unknown"}`);
    const run = this.opQueue.then(() => this.check(bucket, limit, ipKey));
    this.opQueue = run.then(() => {}, () => {});
    return run;
  }

  async check(bucket, limit, ipKey) {
    const now = Date.now();
    const storageKey = `rates:${bucket}`;
    const rates = await this.state.storage.get(storageKey) || {};
    for (const [key, entry] of Object.entries(rates)) {
      if (entry.until <= now) delete rates[key];
    }
    const current = rates[ipKey];
    if (current && current.until > now && current.count >= limit) {
      await this.state.storage.put(storageKey, rates);
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    }
    if (!current && Object.keys(rates).length >= 2048) {
      // 有効な記録を押し流して制限を回避させない。
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    }
    if (!current || current.until <= now) rates[ipKey] = { count: 1, until: now + 60_000 };
    else current.count++;
    await this.state.storage.put(storageKey, rates);
    return json(200, { ok: true });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        const response = await routeApi(request, url, env);
        return addSecurityHeaders(response);
      } catch (error) {
        const status = Number.isInteger(error.status) ? error.status : 500;
        if (status >= 500) console.error("Worker API request failed:", error);
        return addSecurityHeaders(json(status, {
          ok: false,
          error: status >= 500 ? "internal server error" : error.message,
        }));
      }
    }
    return addSecurityHeaders(await env.ASSETS.fetch(request));
  },
};

async function checkRateLimit(env, request, bucket, count) {
  const limiter = env.LIMITERS.get(env.LIMITERS.idFromName("rate-limits"));
  return limiter.fetch("https://rate-limit.internal/check", {
    method: "POST",
    headers: {
      "x-client-ip": request.headers.get("CF-Connecting-IP") || "unknown",
      "x-limit-bucket": bucket,
      "x-limit-count": String(count),
    },
  });
}

async function routeApi(request, url, env) {
  // 既知パス×メソッド以外はDOへ渡さず即404（直列キュー滞留対策）。
  const known = {
    "/api/info": "GET", "/api/host": "POST", "/api/room": "GET",
    "/api/join": "POST", "/api/events": "GET", "/api/signal": "POST",
    "/api/close": "POST",
  };
  if (known[url.pathname] !== request.method) {
    return json(404, { error: "not found" });
  }
  if (url.pathname === "/api/info") return json(200, { ips: [] });
  const rateRules = {
    "/api/room": ["room", 60],
    "/api/join": ["join", 30],
    "/api/events": ["events", 120],
    "/api/signal": ["signal", 1200],
    "/api/close": ["close", 120],
  };
  const rule = rateRules[url.pathname];
  if (rule) {
    const allowed = await checkRateLimit(env, request, rule[0], rule[1]);
    if (!allowed.ok) return allowed;
  }
  if (url.pathname === "/api/host" && request.method === "POST") {
    const allowed = await checkRateLimit(env, request, "host", 10);
    if (!allowed.ok) return allowed;
    const body = await readJson(request);
    const pin = typeof body.pin === "string" ? body.pin : body.pin == null ? "" : null;
    if (pin === null) return json(400, { error: "PINは6〜8桁の数字にしてください" });
    if (pin && !/^\d{6,8}$/.test(pin)) return json(400, { error: "PINは6〜8桁の数字にしてください" });
    for (let attempt = 0; attempt < 8; attempt++) {
      const room = randomRoomCode();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
      const response = await stub.fetch("https://room.internal/api/host", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-client-ip": request.headers.get("CF-Connecting-IP") || "unknown",
        },
        body: JSON.stringify({ room, pin }),
      });
      if (response.status !== 409) return response;
    }
    return json(503, { error: "部屋を作成できませんでした。もう一度お試しください" });
  }

  let body = null;
  if (request.method !== "GET" && request.method !== "HEAD") body = await readJson(request);
  const room = request.method === "GET"
    ? url.searchParams.get("room") || ""
    : typeof body?.room === "string" ? body.room : "";
  if (!roomPattern.test(room)) {
    if (url.pathname === "/api/room") return json(200, { exists: false });
    return json(404, { error: "部屋が見つかりません" });
  }
  const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("host");
  headers.set("x-client-ip", request.headers.get("CF-Connecting-IP") || "unknown");
  const target = new URL(url.pathname + url.search, "https://room.internal");
  const options = { method: request.method, headers };
  if (body !== null) options.body = JSON.stringify(body);
  return stub.fetch(target.toString(), options);
}

function addSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
