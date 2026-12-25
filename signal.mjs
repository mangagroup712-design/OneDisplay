// OneDisplay シグナリングサーバー（SSE + POST）。映像・音声はWebRTCでP2P転送され、ここは接続情報のみ中継します。
import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";

const rooms = new Map();
const fails = new Map();
const hostRequests = new Map();
const rid = (n) => crypto.randomBytes(n).toString("hex");
const hash = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
const attempts = new Map();
// レート記録の件数上限。満杯時に新規IPを一律拒否せず、最古（最も長く
// 更新されていない）記録を追い出して空ける（記録は60秒で失効する）。
const maxRateEntries = 4096;
function setCapped(map, key, value) {
  if (!map.has(key)) {
    while (map.size >= maxRateEntries) map.delete(map.keys().next().value);
  } else {
    map.delete(key); // 更新順を最新へ移し、追い出し対象を最古に保つ
  }
  map.set(key, value);
}
function allowAttempt(bucket, ip, limit) {
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.until <= now) {
    setCapped(attempts, key, { n: 1, until: now + 60000 });
    return true;
  }
  if (entry.n >= limit) return false;
  entry.n++;
  setCapped(attempts, key, entry);
  return true;
}
// DNSリバインディング対策: HostはlocalhostかIPリテラルだけを許可する。
// 攻撃者のDNS名がLANアドレスへ解決されても、その名前のHostは弾く
// （LAN利用はIPアドレス直打ちが前提。mDNS名等は使えない）。
export function isAllowedHostHeader(hostHeader) {
  if (typeof hostHeader !== "string") return false;
  const host = hostHeader.trim();
  if (!host || /[\s/@\\%]/.test(host)) return false;
  let name;
  let port = null;
  if (host.startsWith("[")) {
    const close = host.indexOf("]");
    if (close < 0) return false;
    name = host.slice(1, close);
    const rest = host.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(":")) return false;
      port = rest.slice(1);
    }
    if (net.isIP(name) !== 6) return false;
  } else {
    const parts = host.split(":");
    if (parts.length > 2) return false; // 素のIPv6（角括弧なし）は不正
    [name, port = null] = parts;
    if (name.toLowerCase() !== "localhost" && net.isIP(name) !== 4) return false;
  }
  if (port !== null && (!/^\d{1,5}$/.test(port) || Number(port) > 65535)) return false;
  return true;
}
// クロスサイトGET判定。Origin不一致、またはSec-Fetch-Site: cross-site
// のリクエストは、失敗予算を消費させず403で弾く（攻撃者サイトが被害者
// ブラウザに /api/room を読み込ませて正規joinを429にする回帰対策）。
// Origin/Sec-Fetch-Siteの無い非ブラウザクライアントは従来どおり通す。
export function isCrossSiteRequest(headers, host) {
  const site = String(headers?.["sec-fetch-site"] || "").toLowerCase();
  // same-site（同一ホスト別ポート・サブドメイン）も遮断する。Originなし
  // のimg読み込み等で失敗予算を焼けるため。正規ページはsame-origin。
  if (site === "cross-site" || site === "same-site") return true;
  const origin = headers?.origin;
  if (origin) {
    try { return new URL(origin).host !== host; } catch { return true; }
  }
  return false;
}
// IPv6は/64で集約しアドレス回転による制限回避を防ぐ（Worker版と同方針）。
// IPv4-mappedは素のIPv4へ寄せる。
export function normalizeIpKey(ip) {
  const text0 = String(ip || "").toLowerCase().split("%")[0];
  if (!text0.includes(":")) return text0;
  let text = text0;
  if (text.includes(".")) {
    const cut = text.lastIndexOf(":");
    const octets = text.slice(cut + 1).split(".").map(Number);
    if (cut < 0 || octets.length !== 4
      || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return text0;
    text = `${text.slice(0, cut)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return text0;
  const parse = (part) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) return text0;
  if (head.length + tail.length > 8) return text0;
  const groups = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
    .map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (groups.some((g) => Number.isNaN(g))) return text0;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16).padStart(4, "0")).join(":")}::/64`;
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
// SSE書き込みを未flush時間で追跡する。読み手が止まってもカーネルの
// 送信バッファが小さいheartbeatを吸収し続け、writableLengthだけでは
// ゾンビ接続を検出できないため、writeコールバック（flush完了）までの
// 経過時間でも判定する（heartbeat側で60秒超を切断）。
function writeSse(peer, chunk) {
  const res = peer.res;
  if (!res) return false;
  if (res.writableLength > 1_000_000) { res.destroy(); return false; }
  // 未flush書き込みの時刻キュー。最古の未flush時刻で滞留を判定する
  // （連続送信でもflushが進んでいれば最古時刻は更新される）。
  peer.ssePendingQueue ??= [];
  peer.ssePendingQueue.push(Date.now());
  peer.ssePendingSince = peer.ssePendingQueue[0];
  try {
    res.write(chunk, () => {
      if (peer.res !== res) return;
      peer.ssePendingQueue.shift();
      peer.ssePendingSince = peer.ssePendingQueue[0] ?? null;
    });
  } catch {
    peer.ssePendingQueue.pop();
    peer.ssePendingSince = peer.ssePendingQueue[0] ?? null;
    return false;
  }
  return true;
}
function push(peer, msg) {
  if (peer.res) return writeSse(peer, `data: ${JSON.stringify(msg)}\n\n`);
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
  peer.ssePendingQueue = [];
  peer.ssePendingSince = null;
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
// join処理中の仮予約。判定と記録の間にawait（本文読み・PBKDF2）が
// あるため、並行リクエストが全て判定を通過して上限を超えられないよう、
// 入口で同期的に数える（成功する並行joinでも6本目は429になる
// トレードオフはWorker版と共通。失敗予算の走査対策を優先する）。
const pendingJoins = new Map();
function reserveJoinFail(ip) {
  const f = fails.get(ip);
  const failed = f && f.until > Date.now() ? f.n : 0;
  const pending = pendingJoins.get(ip) || 0;
  if (failed + pending >= 5) return null;
  pendingJoins.set(ip, pending + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (pendingJoins.get(ip) || 1) - 1;
    if (n <= 0) pendingJoins.delete(ip); else pendingJoins.set(ip, n);
  };
}
function limited(ip) {
  const f = fails.get(ip);
  return f && f.until > Date.now() && f.n >= 5;
}
function fail(ip) {
  const f = fails.get(ip);
  if (!f || f.until < Date.now()) setCapped(fails, ip, { n: 1, until: Date.now() + 60000 });
  else { f.n++; setCapped(fails, ip, f); }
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
    setCapped(hostRequests, ip, { n: 1, until: now + 60000 });
    return true;
  }
  if (entry.n >= 10) return false;
  entry.n++;
  setCapped(hostRequests, ip, entry);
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
  const rawIp = req.socket.remoteAddress || "";
  const ip = normalizeIpKey(rawIp);
  // DNSリバインディング対策（/api/info含む全API）。serve.mjs側でも
  // 静的配信含め同じ検証を行うが、ここでも単体で守る。
  if (!isAllowedHostHeader(req.headers.host)) {
    return json(res, 403, { error: "host rejected" }), true;
  }
  // 別オリジンからの状態変更（CSRF）対策。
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
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(rawIp);
    return json(res, 200, { ips: loopback ? lanIps() : [] }), true;
  }

  if (p === "/api/room" && req.method === "GET") {
    // クロスサイトGETは失敗予算・回数制限のどちらも消費させない。
    if (isCrossSiteRequest(req.headers, req.headers.host)) {
      return json(res, 403, { error: "cross-site rejected" }), true;
    }
    if (!allowAttempt("room", ip, 60)) return json(res, 429, { error: "試行回数が多すぎます" }), true;
    // 存在確認も部屋走査に使えるため、join失敗と同じ制限（5回/分）を
    // 適用する。判定から記録までawaitが無く、並行リクエストでも割れない。
    const code = url.searchParams.get("room") || "";
    // 形式不正は存在情報を返さないため失敗に数えない。
    if (!/^\d{6}$/.test(code)) return json(res, 200, { exists: false }), true;
    // join処理中の仮予約（pendingJoins）も数える。数えないと並行join中は
    // 存在判定が実質10回/分まで通ってしまう。
    if (limited(ip) || (fails.get(ip)?.until > Date.now() ? fails.get(ip).n : 0)
      + (pendingJoins.get(ip) || 0) >= 5) {
      return json(res, 429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" }), true;
    }
    const room = rooms.get(code);
    if (!room) {
      fail(ip);
      return json(res, 200, { exists: false }), true;
    }
    // 存在した成功で失敗カウンタは消さない（走査の合間に既知の部屋を
    // 確認して制限をリセットさせない）。
    return json(res, 200, { exists: true, pinRequired: !!room.pinHash }), true;
  }

  if (p === "/api/host" && req.method === "POST") {
    if (!allowHost(ip)) return json(res, 429, { error: "部屋の作成回数が多すぎます。しばらくしてからやり直してください" }), true;
    if (rooms.size >= 1000) return json(res, 503, { error: "利用中の部屋が上限です。しばらくしてからやり直してください" }), true;
    const b = await readBody(req);
    const pin = typeof b.pin === "string" ? b.pin : b.pin == null ? "" : null;
    if (pin === null || (pin && !/^\d{6,8}$/.test(pin))) return json(res, 400, { error: "PINは6〜8桁の数字にしてください" }), true;
    const hostToken = rid(16);
    const pinSalt = pin ? rid(16) : "";
    const pinDigest = pin ? await pinHash(pin, pinSalt) : "";
    if (pin && pinDigest === null) return json(res, 503, { error: "混雑しています。しばらくしてからやり直してください" }), true;
    // 部屋コードの重複確認から登録まではawaitを挟まない。PBKDF2の
    // await中に同コードの部屋が作られても上書きしない。容量も再確認。
    if (rooms.size >= 1000) return json(res, 503, { error: "利用中の部屋が上限です。しばらくしてからやり直してください" }), true;
    let c;
    do c = code(); while (rooms.has(c));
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
    if (!allowAttempt("join", ip, 30)) return json(res, 429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" }), true;
    // await前に同期仮予約する。解放は全経路でfinally相当に行うため、
    // 本体をinner関数へ寄せず、return箇所すべてでreleaseを呼ぶ代わりに
    // 応答終了（finish/close）で解放する。
    const releaseJoin = reserveJoinFail(ip);
    if (!releaseJoin) return json(res, 429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" }), true;
    res.once("finish", releaseJoin);
    res.once("close", releaseJoin);
    const b = await readBody(req);
    const roomCode = typeof b.room === "string" ? b.room : "";
    if (!/^\d{6}$/.test(roomCode)) { fail(ip); return json(res, 404, { error: "部屋が見つかりません" }), true; }
    const room = rooms.get(roomCode);
    if (!room) { fail(ip); return json(res, 404, { error: "部屋が見つかりません" }), true; }
    if (room.pinFailTotal.until > Date.now() && room.pinFailTotal.n >= 30) {
      fail(ip);
      return json(res, 429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" }), true;
    }
    const pin = typeof b.pin === "string" ? b.pin : "";
    const pinDigest = room.pinHash ? await pinHash(pin, room.pinSalt) : "";
    if (room.pinHash && pinDigest === null) {
      // 部屋の存在が確定した後の混雑503は存在オラクルになるため失敗に数える。
      fail(ip);
      return json(res, 503, { error: "混雑しています。しばらくしてからやり直してください" }), true;
    }
    if (room.pinHash && !eq(room.pinHash, pinDigest)) {
      fail(ip);
      if (room.pinFailTotal.until <= Date.now()) room.pinFailTotal = { n: 1, until: Date.now() + 600000 };
      else room.pinFailTotal.n++;
      return json(res, 403, { error: "PINが違います" }), true;
    }
    // PIN成功でも失敗カウンタは消さない（既知PINの部屋への成功joinで
    // 走査制限をリセットさせない）。満員409も失敗として数える。
    if (room.viewers.size >= 4) { fail(ip); return json(res, 409, { error: "同時視聴は4台までです" }), true; }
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
    // 無信号のまま死んだピア（電源断・回線断）をOSのTCP keepaliveでも
    // 検出する。プロセス停止等でACKだけ返る場合は下の未flush判定が担う。
    try { req.socket.setKeepAlive(true, 15000); } catch {}
    if (peer.ka) clearInterval(peer.ka);
    peer.res?.end();
    peer.res = res;
    peer.ssePendingQueue = [];
    peer.ssePendingSince = null;
    writeSse(peer, "retry: 1000\n\n");
    if (peer.timer) { clearTimeout(peer.timer); peer.timer = null; }
    if (id === "host") clearTimeout(room.timer);
    for (const m of peer.queue.splice(0)) push(peer, m);
    let stallCount = 0;
    const connectedAt = Date.now();
    peer.ka = setInterval(() => {
      if (peer.res !== res) return;
      // 定期ローテーション（5分）で占有に上限を付ける。読み手が止まって
      // カーネルバッファがheartbeatを吸収し続ける接続でも、視聴枠の
      // 占有は最大約5分＋切断猶予で終わる。正常なクライアントは
      // EventSourceの自動再接続で即座に戻る（猶予内に再接続すれば枠維持）。
      if (Date.now() - connectedAt >= 5 * 60 * 1000) {
        // end()だけだとFINにACKが返らない相手（電源断・回線断）でcloseが
        // 発火せず、枠解放・猶予開始がTCPタイムアウト任せになる。
        // 猶予処理（closeハンドラ）を確実に走らせるためdestroyする。
        // 正常クライアントは再接続で猶予内に枠を維持できる。
        res.destroy();
        return;
      }
      // 未flushの書き込みが60秒以上残る接続は読み手停止とみなし切断する
      // （close処理で枠解放）。heartbeat自体も追跡対象なので、信号が
      // 無い接続でも滞留を検出できる。
      if (peer.ssePendingSince && Date.now() - peer.ssePendingSince >= 60000) {
        res.destroy();
        return;
      }
      if (res.writableLength < 1_000_000) { stallCount = 0; writeSse(peer, ": ka\n\n"); }
      else if (++stallCount >= 4) res.destroy();
    }, 15000);
    req.on("close", () => {
      if (peer.res !== res) return;
      if (peer.ka) clearInterval(peer.ka);
      peer.ka = null;
      peer.res = null;
      peer.ssePendingQueue = [];
      peer.ssePendingSince = null;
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
