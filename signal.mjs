// OneDisplay シグナリングサーバー（SSE + POST）。映像・音声はWebRTCでP2P転送され、ここは接続情報のみ中継します。
import crypto from "node:crypto";
import os from "node:os";

const rooms = new Map();
const fails = new Map();
const hostRequests = new Map();
const rid = (n) => crypto.randomBytes(n).toString("hex");
const hash = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
const attempts = new Map();
function allowAttempt(bucket, ip, limit) {
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.until <= now) {
    if (attempts.size > 4096) return false;
    attempts.set(key, { n: 1, until: now + 60000 });
    return true;
  }
  if (entry.n >= limit) return false;
  entry.n++;
  return true;
}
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
function sanitizeSignal(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (typeof data.sdp === "object" && data.sdp !== null) {
    if (!["offer", "answer"].includes(data.sdp.type)
      || typeof data.sdp.sdp !== "string" || data.sdp.sdp.length > 65536
      || "candidate" in data) return null;
    return { sdp: { type: data.sdp.type, sdp: data.sdp.sdp } };
  }
  if (typeof data.candidate === "object" && data.candidate !== null) {
    const c = data.candidate;
    if (typeof c.candidate !== "string" || c.candidate.length > 4096 || "sdp" in data) return null;
    const clean = { candidate: c.candidate };
    if (typeof c.sdpMid === "string" && c.sdpMid.length <= 64) clean.sdpMid = c.sdpMid;
    if (Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex < 64) clean.sdpMLineIndex = c.sdpMLineIndex;
    if (typeof c.usernameFragment === "string" && c.usernameFragment.length <= 256) clean.usernameFragment = c.usernameFragment;
    return { candidate: clean };
  }
  return null;
}
function push(peer, msg) {
  if (peer.res) {
    if (peer.res.writableLength > 1_000_000) { peer.res.destroy(); return false; }
    peer.res.write(`data: ${JSON.stringify(msg)}\n\n`);
    return true;
  }
  const bytes = peer.queue.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
  if (peer.queue.length >= 128 || bytes > 512000) return false;
  peer.queue.push(msg);
  return true;
}
function closePeer(peer) {
  if (peer.ka) clearInterval(peer.ka);
  peer.ka = null;
  if (peer.timer) clearTimeout(peer.timer);
  peer.timer = null;
  peer.res?.end();
  peer.res = null;
}
function closeRoom(code_) {
  const room = rooms.get(code_);
  if (!room) return;
  rooms.delete(code_);
  clearTimeout(room.timer);
  clearTimeout(room.ttlTimer);
  for (const v of room.viewers.values()) {
    push(v, { type: "ended" });
    closePeer(v);
  }
  closePeer(room.host);
}
// 同期PBKDF2はイベントループを止め全ルームのheartbeatを遅らせるため非同期化。
// 並行数にも上限を付け、未認証の連打でCPUを飽和させない。
let pinWorkActive = 0;
async function pinHash(pin, salt) {
  if (pinWorkActive >= 8) return null;
  pinWorkActive++;
  try {
    return await new Promise((resolve, reject) => {
      crypto.pbkdf2(pin, salt, 100000, 32, "sha256", (err, key) =>
        err ? reject(err) : resolve(key.toString("hex")));
    });
  } finally { pinWorkActive--; }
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
  for (const [key, entry] of attempts) if (entry.until <= Date.now()) attempts.delete(key);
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
  // 別オリジンからの状態変更（CSRF）とDNSリバインディング対策。
  if (req.method === "POST") {
    const type = String(req.headers["content-type"] || "").split(";")[0].trim();
    if (type !== "application/json") return json(res, 415, { error: "application/json required" }), true;
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return json(res, 403, { error: "origin rejected" }), true;
      } catch { return json(res, 403, { error: "origin rejected" }), true; }
    }
  }
  if (p === "/api/info") {
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip);
    return json(res, 200, { ips: loopback ? lanIps() : [] }), true;
  }

  if (p === "/api/room" && req.method === "GET") {
    if (!allowAttempt("room", ip, 60)) return json(res, 429, { error: "試行回数が多すぎます" }), true;
    const code = url.searchParams.get("room") || "";
    if (!/^\d{6}$/.test(code)) return json(res, 200, { exists: false }), true;
    const room = rooms.get(code);
    return json(res, 200, room ? { exists: true, pinRequired: !!room.pinHash } : { exists: false }), true;
  }

  if (p === "/api/host" && req.method === "POST") {
    if (!allowHost(ip)) return json(res, 429, { error: "部屋の作成回数が多すぎます。しばらくしてからやり直してください" }), true;
    if (rooms.size >= 1000) return json(res, 503, { error: "利用中の部屋が上限です。しばらくしてからやり直してください" }), true;
    const b = await readBody(req);
    const pin = typeof b.pin === "string" ? b.pin : b.pin == null ? "" : null;
    if (pin === null || (pin && !/^\d{6,8}$/.test(pin))) return json(res, 400, { error: "PINは6〜8桁の数字にしてください" }), true;
    let c;
    do c = code(); while (rooms.has(c));
    const hostToken = rid(16);
    const pinSalt = pin ? rid(16) : "";
    const pinDigest = pin ? await pinHash(pin, pinSalt) : "";
    if (pin && pinDigest === null) return json(res, 503, { error: "混雑しています。しばらくしてからやり直してください" }), true;
    const room = {
      pinSalt,
      pinHash: pinDigest,
      hostTokenHash: hash(hostToken),
      host: { queue: [], res: null, ka: null, timer: null, signalRate: null },
      viewers: new Map(), timer: null, ttlTimer: null, pinFailTotal: { n: 0, until: 0 },
    };
    rooms.set(c, room);
    // 誰も接続しなかった部屋を掃除。部屋自体にも絶対寿命を付ける。
    room.timer = setTimeout(() => { if (!room.host.res) closeRoom(c); }, 30000);
    room.ttlTimer = setTimeout(() => closeRoom(c), 24 * 60 * 60 * 1000);
    room.ttlTimer.unref?.();
    return json(res, 200, { room: c, token: hostToken }), true;
  }

  if (p === "/api/join" && req.method === "POST") {
    if (!allowAttempt("join", ip, 30) || limited(ip)) return json(res, 429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" }), true;
    const b = await readBody(req);
    const roomCode = typeof b.room === "string" ? b.room : "";
    if (!/^\d{6}$/.test(roomCode)) { fail(ip); return json(res, 404, { error: "部屋が見つかりません" }), true; }
    const room = rooms.get(roomCode);
    if (!room) { fail(ip); return json(res, 404, { error: "部屋が見つかりません" }), true; }
    if (room.pinFailTotal.until > Date.now() && room.pinFailTotal.n >= 30) {
      return json(res, 429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" }), true;
    }
    const pin = typeof b.pin === "string" ? b.pin : "";
    const pinDigest = room.pinHash ? await pinHash(pin, room.pinSalt) : "";
    if (room.pinHash && pinDigest === null) return json(res, 503, { error: "混雑しています。しばらくしてからやり直してください" }), true;
    if (room.pinHash && !eq(room.pinHash, pinDigest)) {
      fail(ip);
      if (room.pinFailTotal.until <= Date.now()) room.pinFailTotal = { n: 1, until: Date.now() + 600000 };
      else room.pinFailTotal.n++;
      return json(res, 403, { error: "PINが違います" }), true;
    }
    fails.delete(ip);
    if (room.viewers.size >= 4) return json(res, 409, { error: "同時視聴は4台までです" }), true;
    const id = rid(6), token = rid(16);
    const viewer = { tokenHash: hash(token), queue: [], res: null, ka: null, timer: null, signalRate: null };
    room.viewers.set(id, viewer);
    // SSEへ接続しないまま枠を占有し続けないよう接続期限を付ける。
    viewer.timer = setTimeout(() => {
      if (!viewer.res && room.viewers.get(id) === viewer) {
        room.viewers.delete(id);
        push(room.host, { type: "leave", id });
      }
    }, 30000);
    push(room.host, { type: "viewer", id });
    return json(res, 200, { id, token }), true;
  }

  if (p === "/api/events" && req.method === "GET") {
    if (!allowAttempt("events", ip, 120)) return json(res, 429, { error: "試行回数が多すぎます" }), true;
    const c = url.searchParams.get("room"), id = url.searchParams.get("id"), token = url.searchParams.get("token");
    const room = rooms.get(c);
    const peer = room && (id === "host" ? (eq(room.hostTokenHash, hash(token || "")) ? room.host : null)
      : room.viewers.get(id) && eq(room.viewers.get(id).tokenHash, hash(token || "")) ? room.viewers.get(id) : null);
    if (!peer) return json(res, 404, { error: "invalid" }), true;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write("retry: 1000\n\n");
    if (peer.ka) clearInterval(peer.ka);
    peer.res?.end();
    peer.res = res;
    if (peer.timer) { clearTimeout(peer.timer); peer.timer = null; }
    if (id === "host") clearTimeout(room.timer);
    for (const m of peer.queue.splice(0)) push(peer, m);
    let stallCount = 0;
    peer.ka = setInterval(() => {
      if (res.writableLength < 1_000_000) { stallCount = 0; res.write(": ka\n\n"); }
      // 受信が止まった滞留接続はゾンビ化させず切断する（close処理で枠解放）。
      else if (++stallCount >= 4) res.destroy();
    }, 15000);
    req.on("close", () => {
      if (peer.res !== res) return;
      if (peer.ka) clearInterval(peer.ka);
      peer.ka = null;
      peer.res = null;
      if (id === "host") {
        room.timer = setTimeout(() => closeRoom(c), 15000);
      } else {
        peer.timer = setTimeout(() => {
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
    if (!allowAttempt("signal", ip, 600)) return json(res, 429, { error: "送信回数が多すぎます" }), true;
    const b = await readBody(req);
    const room = rooms.get(b.room);
    if (!room) return json(res, 404, { error: "no room" }), true;
    const isHost = b.id === "host";
    const me = isHost ? room.host : room.viewers.get(b.id);
    const tokHash = isHost ? room.hostTokenHash : me?.tokenHash;
    if (!me || !eq(tokHash, hash(typeof b.token === "string" ? b.token : ""))) return json(res, 403, { error: "forbidden" }), true;
    const data = sanitizeSignal(b.data);
    if (!data) return json(res, 400, { error: "invalid signal" }), true;
    if (data.sdp && data.sdp.type !== (isHost ? "offer" : "answer")) {
      return json(res, 400, { error: "invalid signal direction" }), true;
    }
    const now = Date.now();
    if (!me.signalRate || me.signalRate.until <= now) me.signalRate = { n: 1, until: now + 60000 };
    else if (++me.signalRate.n > 600) return json(res, 429, { error: "送信回数が多すぎます" }), true;
    if (isHost) {
      const to = typeof b.to === "string" ? room.viewers.get(b.to) : null;
      if (!to) return json(res, 404, { error: "宛先が見つかりません" }), true;
      if (!push(to, { type: "signal", data })) return json(res, 429, { error: "too many queued messages" }), true;
    } else if (!push(room.host, { type: "signal", from: b.id, data })) {
      return json(res, 429, { error: "too many queued messages" }), true;
    }
    return json(res, 200, { ok: true }), true;
  }

  if (p === "/api/close" && req.method === "POST") {
    if (!allowAttempt("close", ip, 60)) return json(res, 429, { error: "試行回数が多すぎます" }), true;
    const b = await readBody(req);
    const room = rooms.get(b.room);
    const provided = hash(typeof b.token === "string" ? b.token : "");
    if (room && b.id === "host" && eq(room.hostTokenHash, provided)) closeRoom(b.room);
    else if (room && room.viewers.get(b.id) && eq(room.viewers.get(b.id).tokenHash, provided)) {
      const viewer = room.viewers.get(b.id);
      room.viewers.delete(b.id);
      closePeer(viewer);
      push(room.host, { type: "leave", id: b.id });
    }
    return json(res, 200, { ok: true }), true;
  }
  return false;
}
