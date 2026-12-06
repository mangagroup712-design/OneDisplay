// OneDisplay シグナリングサーバー（SSE + POST）。映像・音声はWebRTCでP2P転送され、ここは接続情報のみ中継します。
import crypto from "node:crypto";
import os from "node:os";

const rooms = new Map();
const fails = new Map();
const hostRequests = new Map();
const rid = (n) => crypto.randomBytes(n).toString("hex");
const code = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");
const eq = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function bodyError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 200000) {
        rejected = true;
        reject(bodyError(413, "request body too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!body || typeof body !== "object" || Array.isArray(body)) throw bodyError(400, "invalid JSON body");
        resolve(body);
      } catch (error) {
        reject(error.statusCode ? error : bodyError(400, "invalid JSON body"));
      }
    });
    req.on("error", (error) => {
      if (!rejected) reject(error);
    });
  });
}
function validSignal(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (typeof data.sdp === "object" && data.sdp !== null) {
    return ["offer", "answer"].includes(data.sdp.type)
      && typeof data.sdp.sdp === "string"
      && data.sdp.sdp.length <= 100000
      && !("candidate" in data);
  }
  if (typeof data.candidate === "object" && data.candidate !== null) {
    return typeof data.candidate.candidate === "string"
      && data.candidate.candidate.length <= 4096
      && !("sdp" in data);
  }
  return false;
}
function push(peer, msg) {
  if (peer.res) peer.res.write(`data: ${JSON.stringify(msg)}\n\n`);
  else peer.queue.push(msg);
}
function closeRoom(code_) {
  const room = rooms.get(code_);
  if (!room) return;
  rooms.delete(code_);
  for (const v of room.viewers.values()) {
    push(v, { type: "ended" });
    v.res?.end();
  }
}
function limited(ip) {
  const f = fails.get(ip);
  return f && f.until > Date.now() && f.n >= 5;
}
function fail(ip) {
  const f = fails.get(ip);
  if (!f || f.until < Date.now()) fails.set(ip, { n: 1, until: Date.now() + 60000 });
  else f.n++;
}
setInterval(() => {
  for (const [ip, entry] of fails) if (entry.until <= Date.now()) fails.delete(ip);
  for (const [ip, entry] of hostRequests) if (entry.until <= Date.now()) hostRequests.delete(ip);
}, 60000).unref();
function allowHost(ip) {
  const now = Date.now();
  const entry = hostRequests.get(ip);
  if (!entry || entry.until <= now) {
    hostRequests.set(ip, { n: 1, until: now + 60000 });
    return true;
  }
  if (entry.n >= 10) return false;
  entry.n++;
  return true;
}
function lanIps() {
  const addresses = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    (list || [])
      .filter((info) => info.family === "IPv4" && !info.internal && !info.address.startsWith("169.254."))
      .map((info) => ({ address: info.address, isWifi: /wi[\s-]?fi|wlan|wireless/i.test(name) })),
  );
  addresses.sort((a, b) => Number(b.isWifi) - Number(a.isWifi));
  return [...new Set(addresses.map((entry) => entry.address))];
}

export async function handleSignal(req, res) {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  const ip = req.socket.remoteAddress || "";

  if (p === "/api/info") return json(res, 200, { ips: lanIps() }), true;

  if (p === "/api/room" && req.method === "GET") {
    const code = url.searchParams.get("room") || "";
    if (!/^\d{6}$/.test(code)) return json(res, 200, { exists: false }), true;
    const room = rooms.get(code);
    return json(res, 200, room ? { exists: true, pinRequired: !!room.pin } : { exists: false }), true;
  }

  if (p === "/api/host" && req.method === "POST") {
    if (!allowHost(ip)) return json(res, 429, { error: "部屋の作成回数が多すぎます。しばらくしてからやり直してください" }), true;
    if (rooms.size >= 1000) return json(res, 503, { error: "利用中の部屋が上限です。しばらくしてからやり直してください" }), true;
    const b = await readBody(req);
    const pin = String(b.pin || "");
    if (pin && !/^\d{6,8}$/.test(pin)) return json(res, 400, { error: "PINは6〜8桁の数字にしてください" }), true;
    let c;
    do c = code(); while (rooms.has(c));
    const room = { pin, hostToken: rid(16), host: { queue: [], res: null }, viewers: new Map(), timer: null };
    rooms.set(c, room);
    // 誰も接続しなかった部屋を掃除
    room.timer = setTimeout(() => { if (!room.host.res) closeRoom(c); }, 30000);
    return json(res, 200, { room: c, token: room.hostToken }), true;
  }

  if (p === "/api/join" && req.method === "POST") {
    const b = await readBody(req);
    if (limited(ip)) return json(res, 429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" }), true;
    const roomCode = String(b.room || "");
    if (!/^\d{6}$/.test(roomCode)) { fail(ip); return json(res, 404, { error: "部屋が見つかりません" }), true; }
    const room = rooms.get(roomCode);
    if (!room) { fail(ip); return json(res, 404, { error: "部屋が見つかりません" }), true; }
    if (room.pin && !eq(room.pin, b.pin || "")) { fail(ip); return json(res, 403, { error: "PINが違います" }), true; }
    fails.delete(ip);
    if (room.viewers.size >= 4) return json(res, 409, { error: "同時視聴は4台までです" }), true;
    const id = rid(6), token = rid(16);
    room.viewers.set(id, { token, queue: [], res: null });
    push(room.host, { type: "viewer", id });
    return json(res, 200, { id, token }), true;
  }

  if (p === "/api/events" && req.method === "GET") {
    const c = url.searchParams.get("room"), id = url.searchParams.get("id"), token = url.searchParams.get("token");
    const room = rooms.get(c);
    const peer = room && (id === "host" ? (eq(room.hostToken, token || "") ? room.host : null)
      : room.viewers.get(id) && eq(room.viewers.get(id).token, token || "") ? room.viewers.get(id) : null);
    if (!peer) return json(res, 404, { error: "invalid" }), true;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write("retry: 1000\n\n");
    peer.res?.end();
    peer.res = res;
    if (id === "host") clearTimeout(room.timer);
    for (const m of peer.queue.splice(0)) push(peer, m);
    const ka = setInterval(() => res.write(": ka\n\n"), 15000);
    req.on("close", () => {
      clearInterval(ka);
      if (peer.res !== res) return;
      peer.res = null;
      if (id === "host") {
        room.timer = setTimeout(() => closeRoom(c), 15000);
      } else {
        setTimeout(() => {
          if (!peer.res && room.viewers.get(id) === peer) {
            room.viewers.delete(id);
            push(room.host, { type: "leave", id });
          }
        }, 10000);
      }
    });
    return true;
  }

  if (p === "/api/signal" && req.method === "POST") {
    const b = await readBody(req);
    const room = rooms.get(b.room);
    if (!room) return json(res, 404, { error: "no room" }), true;
    const isHost = b.id === "host";
    const me = isHost ? room.host : room.viewers.get(b.id);
    const tok = isHost ? room.hostToken : me?.token;
    if (!me || !eq(tok, b.token || "")) return json(res, 403, { error: "forbidden" }), true;
    if (!validSignal(b.data)) return json(res, 400, { error: "invalid signal" }), true;
    if (isHost) {
      const to = room.viewers.get(b.to);
      if (to) push(to, { type: "signal", data: b.data });
    } else push(room.host, { type: "signal", from: b.id, data: b.data });
    return json(res, 200, { ok: true }), true;
  }

  if (p === "/api/close" && req.method === "POST") {
    const b = await readBody(req);
    const room = rooms.get(b.room);
    if (room && b.id === "host" && eq(room.hostToken, b.token || "")) closeRoom(b.room);
    else if (room && room.viewers.get(b.id) && eq(room.viewers.get(b.id).token, b.token || "")) {
      room.viewers.delete(b.id);
      push(room.host, { type: "leave", id: b.id });
    }
    return json(res, 200, { ok: true }), true;
  }
  return false;
}
