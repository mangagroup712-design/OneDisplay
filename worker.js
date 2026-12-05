const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:17655 ws://127.0.0.1:17656 ws://127.0.0.1:17657 ws://127.0.0.1:17658 ws://127.0.0.1:17659 ws://localhost:17655 ws://localhost:17656 ws://localhost:17657 ws://localhost:17658 ws://localhost:17659; font-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "Permissions-Policy": "camera=(), microphone=(), display-capture=(self)",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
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

async function equalSecret(a, b) {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

function validSignal(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (typeof data.sdp === "object" && data.sdp !== null) {
    return ["offer", "answer"].includes(data.sdp.type)
      && typeof data.sdp.sdp === "string"
      && data.sdp.sdp.length <= 100_000
      && !("candidate" in data);
  }
  if (typeof data.candidate === "object" && data.candidate !== null) {
    return typeof data.candidate.candidate === "string"
      && data.candidate.candidate.length <= 4096
      && !("sdp" in data);
  }
  return false;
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
    this.ready = state.blockConcurrencyWhile(async () => {
      this.room = await state.storage.get("room") || null;
    });
  }

  async fetch(request) {
    await this.ready;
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
    const code = String(body.room || "");
    const pin = String(body.pin || "");
    if (!roomPattern.test(code)) return json(400, { error: "invalid room" });
    if (pin && !/^\d{6,8}$/.test(pin)) return json(400, { error: "PINは6〜8桁の数字にしてください" });
    if (await this.getRoom()) return json(409, { error: "room already exists" });

    const token = randomHex(16);
    const pinSalt = pin ? randomHex(16) : "";
    const room = {
      hostToken: token,
      pinSalt,
      pinHash: pin ? await digest(`${pinSalt}:${pin}`) : "",
      hostQueue: [],
      hostExpiresAt: Date.now() + 30_000,
      viewers: [],
      pinFailures: {},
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
    const ipKey = await digest(ip);
    const now = Date.now();
    for (const [key, failure] of Object.entries(room.pinFailures)) {
      if (failure.until <= now) delete room.pinFailures[key];
    }
    const failure = room.pinFailures[ipKey];
    if (failure && failure.until > now && failure.count >= 5) {
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    }
    if (room.pinHash && !(await equalSecret(room.pinHash, await digest(`${room.pinSalt}:${String(body.pin || "")}`)))) {
      const current = room.pinFailures[ipKey];
      if (!current || current.until <= now) room.pinFailures[ipKey] = { count: 1, until: now + 60_000 };
      else current.count++;
      await this.saveRoom(room);
      return json(403, { error: "PINが違います" });
    }

    delete room.pinFailures[ipKey];
    if (room.viewers.length >= 4) return json(409, { error: "同時視聴は4台までです" });
    const viewer = { id: randomHex(6), token: randomHex(16), queue: [], disconnectedAt: null };
    room.viewers.push(viewer);
    await this.saveRoom(room);
    await this.send(room, "host", { type: "viewer", id: viewer.id });
    return json(200, { id: viewer.id, token: viewer.token });
  }

  async events(request, url) {
    const room = await this.getRoom();
    const id = url.searchParams.get("id") || "";
    const token = url.searchParams.get("token") || "";
    const isHost = id === "host";
    const viewer = isHost ? null : room?.viewers.find((entry) => entry.id === id);
    const peerToken = isHost ? room?.hostToken : viewer?.token;
    if (!room || !peerToken || !(await equalSecret(peerToken, token))) {
      return json(404, { error: "invalid" });
    }

    if (isHost) room.hostExpiresAt = null;
    else viewer.disconnectedAt = null;
    await this.saveRoom(room);
    await this.scheduleAlarm(room);

    const key = isHost ? "host" : id;
    const connectionId = randomHex(8);
    const initialQueue = isHost ? room.hostQueue.splice(0) : viewer.queue.splice(0);
    await this.saveRoom(room);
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
        for (const message of initialQueue) controller.enqueue(eventFrame(message));
        void this.flushQueued(key, connectionId).catch((error) => {
          console.error("Could not flush queued signaling messages:", error);
        });
        connection.heartbeat = setInterval(() => {
          if (this.connections.get(key)?.id === connectionId) {
            try { controller.enqueue(encoder.encode(": ka\n\n")); } catch {}
          }
        }, 15_000);
        return streamFinished;
      },
      cancel: () => {
        finishStream();
        void this.disconnect(key, connectionId).catch((error) => {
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
    const messages = queue.splice(0);
    await this.saveRoom(room);
    const connection = this.connections.get(key);
    if (connection?.id !== connectionId) return;
    for (const message of messages) connection.controller.enqueue(eventFrame(message));
  }

  async scheduleAlarm(room) {
    const deadlines = [room.hostExpiresAt, ...room.viewers.map((viewer) => viewer.disconnectedAt)]
      .filter((deadline) => Number.isFinite(deadline));
    if (deadlines.length) await this.state.storage.setAlarm(Math.min(...deadlines));
    else await this.state.storage.deleteAlarm();
  }

  async alarm() {
    await this.ready;
    const room = await this.getRoom();
    if (!room) return;
    const now = Date.now();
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
        await this.send(room, "host", { type: "leave", id: viewer.id });
      }
      await this.saveRoom(room);
    }
    await this.scheduleAlarm(room);
  }

  async send(room, key, message) {
    const connection = this.connections.get(key);
    if (connection) {
      try {
        connection.controller.enqueue(eventFrame(message));
        return;
      } catch {
        clearInterval(connection.heartbeat);
        this.connections.delete(key);
      }
    }
    if (key === "host") {
      if (room.hostQueue.length >= 256) throw apiError(429, "too many queued messages");
      room.hostQueue.push(message);
    } else {
      const viewer = room.viewers.find((entry) => entry.id === key);
      if (!viewer) return;
      if (viewer.queue.length >= 256) throw apiError(429, "too many queued messages");
      viewer.queue.push(message);
    }
    await this.saveRoom(room);
  }

  async signal(request) {
    const body = await readJson(request);
    const room = await this.getRoom();
    if (!room) return json(404, { error: "no room" });
    const isHost = body.id === "host";
    const viewer = isHost ? null : room.viewers.find((entry) => entry.id === body.id);
    const token = isHost ? room.hostToken : viewer?.token;
    if (!token || !(await equalSecret(token, String(body.token || "")))) {
      return json(403, { error: "forbidden" });
    }
    if (!validSignal(body.data)) return json(400, { error: "invalid signal" });
    if (isHost) {
      if (typeof body.to === "string") await this.send(room, body.to, { type: "signal", data: body.data });
    } else {
      await this.send(room, "host", { type: "signal", from: body.id, data: body.data });
    }
    return json(200, { ok: true });
  }

  async close(request) {
    const body = await readJson(request);
    const room = await this.getRoom();
    if (!room) return json(200, { ok: true });
    if (body.id === "host" && await equalSecret(room.hostToken, String(body.token || ""))) {
      await this.endRoom();
    } else {
      const viewer = room.viewers.find((entry) => entry.id === body.id);
      if (viewer && await equalSecret(viewer.token, String(body.token || ""))) {
        room.viewers = room.viewers.filter((entry) => entry.id !== body.id);
        await this.saveRoom(room);
        await this.send(room, "host", { type: "leave", id: body.id });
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
  }

  async fetch(request) {
    const now = Date.now();
    const rates = await this.state.storage.get("hostRates") || {};
    for (const [key, entry] of Object.entries(rates)) {
      if (entry.until <= now) delete rates[key];
    }

    const ipKey = await digest(request.headers.get("x-client-ip") || "unknown");
    const current = rates[ipKey];
    if (current && current.until > now && current.count >= 10) {
      await this.state.storage.put("hostRates", rates);
      return json(429, { error: "部屋の作成回数が多すぎます。しばらくしてからやり直してください" });
    }
    if (!current || current.until <= now) rates[ipKey] = { count: 1, until: now + 60_000 };
    else current.count++;

    const keys = Object.keys(rates);
    if (keys.length > 512) {
      keys.sort((a, b) => rates[a].until - rates[b].until);
      for (const key of keys.slice(0, keys.length - 512)) delete rates[key];
    }
    await this.state.storage.put("hostRates", rates);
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

async function routeApi(request, url, env) {
  if (url.pathname === "/api/info" && request.method === "GET") return json(200, { ips: [] });
  if (url.pathname === "/api/host" && request.method === "POST") {
    const limiter = env.LIMITERS.get(env.LIMITERS.idFromName("host-creation"));
    const allowed = await limiter.fetch("https://rate-limit.internal/host", {
      method: "POST",
      headers: { "x-client-ip": request.headers.get("CF-Connecting-IP") || "unknown" },
    });
    if (!allowed.ok) return allowed;
    const body = await readJson(request);
    const pin = String(body.pin || "");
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
    : String(body?.room || "");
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
