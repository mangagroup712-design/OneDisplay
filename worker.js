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
// Room直列キューの上限。未認証パス（host/room/join）は低い上限にし、
// 認証系（events/signal/close）が使える予約枠を残す。
const maxOpQueue = 256;
const maxUnauthOpQueue = 64;
// キュー投入前の前処理（本文解析・トークン照合・storage読み）の並行上限。
// 未認証パスは低い上限、認証系は全体上限で止める。
const maxPreWork = 128;
const maxUnauthPreWork = 64;
// PBKDF2は直列キューの外で並行実行するため、同時実行数にも上限を設ける。
const maxPinWork = 8;
// SSEの内部バッファ上限（チャンク数）。大きいと無信号ゾンビでも
// heartbeatが何分も積み上がってからでないと背圧判定に入らないため、
// 小さくして未消化チャンクを早く検出する（残りは部屋キューに保持し、
// pullのたびに補充する）。
const sseHighWaterMark = 4;
// 未消化チャンク（enqueue後にpullが来ていない）がこの時間残ったら
// 読み手停止とみなして切断する。
const sseStallMs = 60_000;
// RateLimiter（バケット別DO）の直列キュー上限。超過は429でfail-closed。
const maxRateQueue = 256;

function busy() {
  return json(503, { ok: false, error: "busy" });
}

function errorJson(error) {
  const status = Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) console.error("Durable Object request failed:", error);
  return json(status, { ok: false, error: status >= 500 ? "internal server error" : error.message });
}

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
    this.unauthQueueLength = 0;
    this.preWorkInFlight = 0;
    this.unauthPreWorkInFlight = 0;
    this.pinWorkInFlight = 0;
    this.flushPending = new Map();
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

  // キュー上限付きで直列キューへ入れる。上限超過はnull（呼び出し側で503）。
  // 未認証パスは低い上限で止め、認証系の予約枠を残す。内部処理
  // （flush/disconnect/alarm）はrunExclusive直接で上限を迂回するが、
  // flushはscheduleFlushで合流させて滞留を防ぐ。
  enqueueOp(fn, { unauth = false } = {}) {
    if (this.opQueueLength >= maxOpQueue) return null;
    if (unauth && this.unauthQueueLength >= maxUnauthOpQueue) return null;
    if (unauth) this.unauthQueueLength++;
    return this.runExclusive(async () => {
      try {
        return await fn();
      } finally {
        if (unauth) this.unauthQueueLength--;
      }
    });
  }

  // 同じ接続へのflush要求を合流させる（pull連打でキューを埋めない）。
  scheduleFlush(key, connectionId) {
    if (this.flushPending.get(key) === connectionId) return;
    this.flushPending.set(key, connectionId);
    void this.runExclusive(async () => {
      try {
        await this.flushQueued(key, connectionId);
      } finally {
        if (this.flushPending.get(key) === connectionId) this.flushPending.delete(key);
      }
    }).catch((error) => {
      console.error("Could not flush queued signaling messages:", error);
    });
  }

  // SSEへenqueueし、未消化時間の追跡を始める。pullで消化が進んだら
  // pull側でpendingSinceを消す。enqueue失敗は例外として呼び出し側へ。
  enqueueChunk(connection, chunk) {
    connection.controller.enqueue(chunk);
    if (!connection.pendingSince) connection.pendingSince = Date.now();
  }

  async guard(fn) {
    try {
      return await fn();
    } catch (error) {
      return errorJson(error);
    }
  }

  // 前処理スロットを同期的に確保する。確保できなければ503。
  // 未認証パスは unauth=true で低い上限も併せて見る。
  acquirePreWork(unauth) {
    if (this.preWorkInFlight >= maxPreWork) return false;
    if (unauth && this.unauthPreWorkInFlight >= maxUnauthPreWork) return false;
    this.preWorkInFlight++;
    if (unauth) this.unauthPreWorkInFlight++;
    return true;
  }

  releasePreWork(unauth) {
    this.preWorkInFlight = Math.max(0, this.preWorkInFlight - 1);
    if (unauth) this.unauthPreWorkInFlight = Math.max(0, this.unauthPreWorkInFlight - 1);
  }

  // スナップショットに対してトークンを照合する（キュー投入前の分類用。
  // 反映時の再照合はdispatch側で従来どおり行う）。
  async tokenMatchesSnapshot(id, token) {
    const room = await this.state.storage.get("room") || null;
    if (!room) return { room: null, ok: false };
    const viewer = id === "host" ? null : room.viewers.find((entry) => entry.id === id);
    const hash = id === "host" ? room.hostTokenHash : viewer?.tokenHash;
    const ok = Boolean(hash) && secretEqual(hash, await digest(token || ""));
    return { room, ok };
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const known = {
      "/api/host": "POST", "/api/room": "GET", "/api/join": "POST",
      "/api/events": "GET", "/api/signal": "POST", "/api/close": "POST",
    };
    // 未知パスはキューに入れず即404。
    if (known[url.pathname] !== request.method) {
      return json(404, { ok: false, error: "not found" });
    }
    const unauthPath = ["/api/host", "/api/join", "/api/room"].includes(url.pathname);
    // 前処理（本文解析等）の並行数を、読み始める前に上限化する。
    if (!this.acquirePreWork(unauthPath)) return busy();
    try {
      // host/joinはPBKDF2をキュー外で行う専用フローへ。
      if (url.pathname === "/api/host") return await this.hostFlow(request);
      if (url.pathname === "/api/join") return await this.joinFlow(request);
      let body = null;
      if (request.method === "POST") {
        if (this.opQueueLength >= maxOpQueue) return busy();
        body = await readJson(request);
      }
      if (url.pathname === "/api/room") {
        const admitted = this.enqueueOp(() => this.dispatch(request, url, body), { unauth: true });
        return admitted ?? busy();
      }
      // events/signal/close は投入前にトークン照合し、未認証確定分が
      // 認証系の予約枠を占有しないよう、ここで弾く（反映時再照合は残す）。
      const id = url.pathname === "/api/events"
        ? url.searchParams.get("id") || ""
        : typeof body?.id === "string" ? body.id : "";
      const token = url.pathname === "/api/events"
        ? url.searchParams.get("token") || ""
        : typeof body?.token === "string" ? body.token : "";
      const { room: snapshot, ok } = await this.tokenMatchesSnapshot(id, token);
      if (!ok) {
        if (url.pathname === "/api/signal") {
          return snapshot ? json(403, { error: "forbidden" }) : json(404, { error: "no room" });
        }
        if (url.pathname === "/api/events") return json(404, { error: "invalid" });
        // closeは従来どおり冪等に200（存在を漏らさない）。
        return json(200, { ok: true });
      }
      const admitted = this.enqueueOp(() => this.dispatch(request, url, body));
      return admitted ?? busy();
    } catch (error) {
      return errorJson(error);
    } finally {
      this.releasePreWork(unauthPath);
    }
  }

  async dispatch(request, url, body) {
    return this.guard(async () => {
      if (url.pathname === "/api/room" && request.method === "GET") {
        const code = url.searchParams.get("room") || "";
        const room = roomPattern.test(code) ? await this.getRoom() : null;
        return json(200, room ? { exists: true, pinRequired: Boolean(room.pinHash) } : { exists: false });
      }
      if (url.pathname === "/api/events" && request.method === "GET") {
        return await this.events(request, url);
      }
      if (url.pathname === "/api/signal" && request.method === "POST") {
        return await this.signal(request, body);
      }
      if (url.pathname === "/api/close" && request.method === "POST") {
        return await this.close(request, body);
      }
      return json(404, { ok: false, error: "not found" });
    });
  }

  async getRoom() {
    this.room = await this.state.storage.get("room") || null;
    return this.room;
  }

  async saveRoom(room) {
    this.room = room;
    await this.state.storage.put("room", room);
  }

  // PINのPBKDF2は直列キューの外で計算し、部屋の作成（結果反映）だけを
  // 直列化する。既存部屋がある場合はPBKDF2自体を省略する。
  async hostFlow(request) {
    const body = await readJson(request);
    const code = typeof body.room === "string" ? body.room : "";
    const pin = typeof body.pin === "string" ? body.pin : body.pin == null ? "" : null;
    if (pin === null) return json(400, { error: "PINは6〜8桁の数字にしてください" });
    if (!roomPattern.test(code)) return json(400, { error: "invalid room" });
    if (pin && !/^\d{6,8}$/.test(pin)) return json(400, { error: "PINは6〜8桁の数字にしてください" });
    if (this.opQueueLength >= maxOpQueue || this.unauthQueueLength >= maxUnauthOpQueue) {
      return busy();
    }
    if (await this.state.storage.get("room")) {
      return json(409, { error: "room already exists" });
    }
    let pinSalt = "";
    let pinHash = "";
    if (pin) {
      if (this.pinWorkInFlight >= maxPinWork) {
        return busy();
      }
      this.pinWorkInFlight++;
      try {
        pinSalt = randomHex(16);
        pinHash = await pinDigest(pinSalt, pin);
      } finally {
        this.pinWorkInFlight--;
      }
    }
    const admitted = this.enqueueOp(
      () => this.guard(() => this.createRoom({ code, pinSalt, pinHash })),
      { unauth: true },
    );
    return admitted ?? busy();
  }

  async createRoom({ code, pinSalt, pinHash }) {
    if (await this.getRoom()) return json(409, { error: "room already exists" });

    const token = randomHex(16);
    const now = Date.now();
    const room = {
      code,
      hostTokenHash: await digest(token),
      pinSalt,
      pinHash,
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

  pinLocked(room, ipKey, now) {
    const failure = room.pinFailures?.[ipKey];
    const total = room.pinFailureTotal;
    return Boolean(
      (failure && failure.until > now && failure.count >= 5)
      || (total && total.until > now && total.count >= 30),
    );
  }

  // PIN照合（PBKDF2）は直列キューの外で行い、失敗カウンタ・視聴枠への
  // 反映だけを直列化する。照合中に部屋が消滅・再作成された場合は、
  // 反映時に部屋の同一性（hostTokenHash/pinSalt/pinHash）を確認して弾く。
  // ロックアウトは照合前（無駄なPBKDF2回避）と反映時（並行失敗の取りこぼし
  // 防止）の両方で確認する。
  async joinFlow(request) {
    const body = await readJson(request);
    if (this.opQueueLength >= maxOpQueue || this.unauthQueueLength >= maxUnauthOpQueue) {
      return busy();
    }
    const snapshot = await this.state.storage.get("room") || null;
    if (!snapshot) return json(404, { error: "部屋が見つかりません" });
    const ip = request.headers.get("x-client-ip") || "unknown";
    const ipKey = await digest(`${snapshot.code || ""}:${ip}`);
    if (this.pinLocked(snapshot, ipKey, Date.now())) {
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    }
    let pinOk = true;
    if (snapshot.pinHash) {
      if (this.pinWorkInFlight >= maxPinWork) {
        // 部屋の存在が確定した後の混雑503は存在オラクルになるため、
        // join-failへ確定させる印を付ける（routeApi側でヘッダーは剥がす）。
        return json(503, { ok: false, error: "busy" }, { "x-count-fail": "1" });
      }
      this.pinWorkInFlight++;
      try {
        const pin = typeof body.pin === "string" ? body.pin : "";
        pinOk = secretEqual(snapshot.pinHash, await pinDigest(snapshot.pinSalt, pin));
      } finally {
        this.pinWorkInFlight--;
      }
    }
    const identity = {
      hostTokenHash: snapshot.hostTokenHash,
      pinSalt: snapshot.pinSalt,
      pinHash: snapshot.pinHash,
    };
    const admitted = this.enqueueOp(
      () => this.guard(() => this.join({ ipKey, pinOk, identity })),
      { unauth: true },
    );
    return admitted ?? busy();
  }

  async join({ ipKey, pinOk, identity }) {
    const room = await this.getRoom();
    if (!room) return json(404, { error: "部屋が見つかりません" });
    if (room.hostTokenHash !== identity.hostTokenHash
      || room.pinSalt !== identity.pinSalt
      || room.pinHash !== identity.pinHash) {
      return json(409, { error: "部屋の状態が変わりました。もう一度お試しください" });
    }
    const now = Date.now();
    room.pinFailures ??= {};
    room.pinFailureTotal ??= { count: 0, until: 0 };
    let cleaned = false;
    for (const [key, failure] of Object.entries(room.pinFailures)) {
      if (failure.until <= now) { delete room.pinFailures[key]; cleaned = true; }
    }
    if (this.pinLocked(room, ipKey, now)) {
      // 掃除結果を永続化してから返す（409/429経路で残さない）。
      if (cleaned) await this.saveRoom(room);
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    }
    if (!pinOk) {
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

    if (room.pinFailures[ipKey]) { delete room.pinFailures[ipKey]; cleaned = true; }
    if (room.viewers.length >= 4) {
      if (cleaned) await this.saveRoom(room);
      return json(409, { error: "同時視聴は4台までです" });
    }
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
        const connection = {
          id: connectionId, controller, heartbeat: null, finish: finishStream, startedAt: Date.now(),
          stallCount: 0, pendingSince: null,
        };
        this.connections.set(key, connection);
        this.enqueueChunk(connection, encoder.encode("retry: 1000\n\n"));
        this.scheduleFlush(key, connectionId);
        connection.heartbeat = setInterval(() => {
          if (this.connections.get(key)?.id !== connectionId) return;
          const queueDisconnect = () => {
            // 同じ接続の切断後始末を何度もキューへ積まない。
            if (connection.disconnectQueued) return;
            connection.disconnectQueued = true;
            void this.runExclusive(
              () => this.disconnect(key, connectionId, { mode: "error" }),
            ).catch(() => {});
          };
          // 定期ローテーション（5分）で占有に上限を付ける。下流バッファが
          // heartbeatを吸収し続ける読み手停止でも視聴枠占有は最大約5分
          // ＋切断猶予で終わる。正常なクライアントはEventSourceの自動
          // 再接続で猶予内に戻り枠を維持する。
          if (Date.now() - connection.startedAt >= 5 * 60 * 1000) {
            queueDisconnect();
            return;
          }
          const desiredSize = controller.desiredSize;
          if (desiredSize === null) {
            // ストリームが閉じているのに接続が残っている場合は後始末する。
            queueDisconnect();
            return;
          }
          // 未消化チャンクが長く残る接続は読み手停止とみなして切断する。
          // 信号が無くてもheartbeat自体が追跡対象になるため、無信号
          // ゾンビでも検出できる。
          if (connection.pendingSince && Date.now() - connection.pendingSince >= sseStallMs) {
            queueDisconnect();
            return;
          }
          // 背圧中はheartbeatを積まない（キュー済みsignalを追い越さない）。
          // ただし背圧が続く滞留接続はゾンビ化させず切断する（約60秒）。
          if (desiredSize <= 0) {
            if (++connection.stallCount >= 4) queueDisconnect();
            return;
          }
          connection.stallCount = 0;
          try {
            this.enqueueChunk(connection, encoder.encode(": ka\n\n"));
          } catch {
            queueDisconnect();
          }
        }, 15_000);
        // startから未解決Promiseを返してはいけない。解決するまでpullが
        // 呼ばれず、キュー済みメッセージが接続直後に流れなくなる。
      },
      pull: () => {
        const current = this.connections.get(key);
        if (current?.id === connectionId) {
          current.stallCount = 0;
          current.pendingSince = null;
        }
        this.scheduleFlush(key, connectionId);
      },
      cancel: () => {
        finishStream();
        void this.runExclusive(
          () => this.disconnect(key, connectionId, { mode: "none" }),
        ).catch((error) => {
          console.error("Could not record a disconnected signaling peer:", error);
        });
      },
    }, { highWaterMark: sseHighWaterMark });
    return new Response(stream, { status: 200, headers: sseHeaders() });
  }

  // 切断の後始末を共通化する: heartbeat停止・finish・ストリーム終了・
  // 切断期限の設定・alarm再設定までを必ず行う（視聴枠や部屋が
  // ゾンビ化しないように）。mode: "close"通常終了 / "error"滞留チャンクを
  // 破棄して切断 / "none"cancel済みでストリーム操作不要。
  // roomを渡された場合はそのオブジェクトへ期限を反映して保存する
  // （呼び出し側が保持中の部屋を古い保存内容で上書きしないため）。
  async disconnect(key, connectionId, { room: providedRoom = null, mode = "close" } = {}) {
    const connection = this.connections.get(key);
    if (connection?.id !== connectionId) return;
    clearInterval(connection.heartbeat);
    this.connections.delete(key);
    connection.finish();
    try {
      if (mode === "error") connection.controller.error(new Error("signaling stream closed"));
      else if (mode === "close") connection.controller.close();
    } catch {}
    const room = providedRoom ?? await this.getRoom();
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
    let shifted = 0;
    while (queue.length) {
      if (this.connections.get(key)?.id !== connectionId) break;
      const desiredSize = connection.controller.desiredSize;
      if (desiredSize === null) {
        // 閉じたストリームへの接続が残っていたら後始末する
        // （disconnect内の保存でshift済み分も永続化される）。
        await this.disconnect(key, connectionId, { room, mode: "error" });
        return;
      }
      if (desiredSize <= 0) break;
      try {
        this.enqueueChunk(connection, eventFrame(queue[0]));
      } catch {
        await this.disconnect(key, connectionId, { room, mode: "error" });
        return;
      }
      queue.shift();
      shifted++;
    }
    // 1件も送れていない場合は保存しない。
    if (shifted > 0) await this.saveRoom(room);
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
      for (const viewer of expired) this.signalRates.delete(viewer.id);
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
    const queue = key === "host"
      ? room.hostQueue
      : room.viewers.find((entry) => entry.id === key)?.queue;
    if (!queue) throw apiError(404, "宛先が見つかりません");
    const connection = this.connections.get(key);
    if (connection) {
      const desiredSize = connection.controller.desiredSize;
      if (desiredSize === null || desiredSize < -64) {
        // 読み手が滞留している接続へ無制限に積まない。滞留チャンクを
        // 破棄して切断し（期限・alarm含め後始末）、キュー経由に切り替える。
        await this.disconnect(key, connection.id, { room, mode: "error" });
      } else if (queue.length === 0 && desiredSize > 0) {
        try {
          this.enqueueChunk(connection, eventFrame(message));
          return;
        } catch {
          await this.disconnect(key, connection.id, { room, mode: "error" });
        }
      }
      // キューに残件がある間、または背圧中（desiredSize<=0）は直接
      // enqueueせずキュー経由にする（古いメッセージを追い越さない）。
    }
    const bytes = queue.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    if (queue.length >= 128 || bytes > 512_000) {
      throw apiError(429, "too many queued messages");
    }
    queue.push(message);
    await this.saveRoom(room);
    // 接続が生きていて受け付け可能ならflushを促す。背圧中はpullが促す。
    const current = this.connections.get(key);
    if (current && current.controller.desiredSize > 0) {
      this.scheduleFlush(key, current.id);
    }
  }

  async signal(request, body) {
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
    if (this.signalRates.size > 64) {
      for (const [key, entry] of this.signalRates) {
        if (entry.until <= now) this.signalRates.delete(key);
      }
    }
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

  async close(request, body) {
    const room = await this.getRoom();
    if (!room) return json(200, { ok: true });
    const provided = typeof body.token === "string" ? body.token : "";
    if (body.id === "host" && room.hostTokenHash && secretEqual(room.hostTokenHash, await digest(provided))) {
      await this.endRoom();
    } else {
      const viewer = room.viewers.find((entry) => entry.id === body.id);
      if (viewer?.tokenHash && secretEqual(viewer.tokenHash, await digest(provided))) {
        this.signalRates.delete(body.id);
        room.viewers = room.viewers.filter((entry) => entry.id !== body.id);
        await this.saveRoom(room);
        try { await this.send(room, "host", { type: "leave", id: body.id }); } catch {}
        const connection = this.connections.get(body.id);
        if (connection) {
          await this.disconnect(body.id, connection.id, { room });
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
    // 部屋終了でレート記録も消し、再作成した部屋へ引き継がない。
    this.signalRates.clear();
    await this.state.storage.deleteAll();
    await this.state.storage.deleteAlarm();
    this.room = null;
  }
}

export class RateLimiter {
  constructor(state) {
    this.state = state;
    this.opQueue = Promise.resolve();
    this.opQueueLength = 0;
  }

  // 読み書きが並行すると同じ rates を読んだ各リクエストが +1 して
  // 書き戻し、最後以外が失われて制限を迂回できる。直列化する。
  // バケットごとにDOを分け（checkRateLimit参照）、キューにも上限を
  // 設けて超過は429でfail-closedにする（signal大量送信がhost/join判定を
  // 後ろに並ばせない）。
  async fetch(request) {
    const bucket = (request.headers.get("x-limit-bucket") || "host").slice(0, 32);
    const limit = Math.min(5000, Math.max(1, Number(request.headers.get("x-limit-count")) || 10));
    const ipKey = await digest(`${bucket}:${request.headers.get("x-client-ip") || "unknown"}`);
    // mode: record=即時記録 / peek=確認のみ / reserve=仮予約（結果が
    // 失敗ならcommitで確定、成功ならreleaseで解放）。仮予約は処理中の
    // 並行リクエストにも上限を効かせるためのもの（部屋走査対策）。
    const mode = request.headers.get("x-limit-mode")
      || (request.headers.get("x-limit-peek") === "1" ? "peek" : "record");
    const reservationId = request.headers.get("x-limit-reservation") || "";
    if (!["record", "peek", "reserve", "commit", "release"].includes(mode)
      || (["reserve", "commit", "release"].includes(mode) && !/^[0-9a-f]{16,64}$/.test(reservationId))) {
      return json(400, { ok: false, error: "invalid rate limit request" });
    }
    if (this.opQueueLength >= maxRateQueue) {
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    }
    this.opQueueLength++;
    const run = this.opQueue.then(() => this.check(bucket, limit, ipKey, mode, reservationId));
    this.opQueue = run.then(
      () => { this.opQueueLength--; },
      () => { this.opQueueLength--; },
    );
    return run;
  }

  async check(bucket, limit, ipKey, mode = "record", reservationId = "") {
    const now = Date.now();
    const storageKey = `rates:${bucket}`;
    const rates = await this.state.storage.get(storageKey) || {};
    let dirty = false;
    for (const [key, entry] of Object.entries(rates)) {
      if (entry.until <= now) {
        delete rates[key];
        dirty = true;
        continue;
      }
      if (Array.isArray(entry.pending) && entry.pending.length) {
        const alive = entry.pending.filter((pending) => pending.expires > now);
        if (alive.length !== entry.pending.length) {
          entry.pending = alive;
          dirty = true;
        }
      }
      // 仮予約だけの記録が解放・失効したら容量を占有させない。
      if (!entry.count && !(entry.pending?.length)) {
        delete rates[key];
        dirty = true;
      }
    }
    const save = async () => { if (dirty) await this.state.storage.put(storageKey, rates); };
    const tooMany = async () => {
      await save();
      return json(429, { error: "試行回数が多すぎます。しばらくしてからやり直してください" });
    };
    // 新規記録で容量上限に達したら、新規IPを一律拒否せず最古の記録を
    // 追い出す（仮予約中の記録は後回しにする）。
    const ensureCapacity = () => {
      if (rates[ipKey]) return;
      while (Object.keys(rates).length >= 2048) {
        let oldestKey = null;
        let oldestUntil = Infinity;
        let oldestPendingKey = null;
        let oldestPendingUntil = Infinity;
        for (const [key, entry] of Object.entries(rates)) {
          if (entry.pending?.length) {
            if (entry.until < oldestPendingUntil) {
              oldestPendingUntil = entry.until;
              oldestPendingKey = key;
            }
          } else if (entry.until < oldestUntil) {
            oldestUntil = entry.until;
            oldestKey = key;
          }
        }
        const evictKey = oldestKey ?? oldestPendingKey;
        if (!evictKey) break;
        delete rates[evictKey];
        dirty = true;
      }
    };
    let current = rates[ipKey];

    if (mode === "commit" || mode === "release") {
      if (current?.pending?.length) {
        const before = current.pending.length;
        current.pending = current.pending.filter((pending) => pending.id !== reservationId);
        if (current.pending.length !== before) dirty = true;
      }
      if (mode === "release") {
        if (current && !current.count && !current.pending?.length) {
          delete rates[ipKey];
          dirty = true;
        }
        await save();
        return json(200, { ok: true });
      }
      // commit: 仮予約が失効・追い出し済みでも失敗として記録する。
      ensureCapacity();
      current = rates[ipKey];
      if (!current) {
        rates[ipKey] = { count: 1, until: now + 60_000, pending: [] };
      } else {
        current.count = (current.count || 0) + 1;
      }
      dirty = true;
      await save();
      return json(200, { ok: true });
    }

    const used = current ? (current.count || 0) + (current.pending?.length || 0) : 0;
    if (used >= limit) return tooMany();
    if (mode === "peek") {
      await save();
      return json(200, { ok: true });
    }
    ensureCapacity();
    current = rates[ipKey];
    if (!current) {
      current = { count: 0, until: now + 60_000, pending: [] };
      rates[ipKey] = current;
    }
    if (mode === "reserve") {
      current.pending ??= [];
      current.pending.push({ id: reservationId, expires: now + 60_000 });
      // 失敗記録が無い間は仮予約の寿命に合わせてウィンドウを延ばす。
      if (!current.count) current.until = Math.max(current.until, now + 60_000);
    } else {
      current.count = (current.count || 0) + 1;
    }
    dirty = true;
    await save();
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
    const assetResponse = await env.ASSETS.fetch(request);
    return addSecurityHeaders(assetResponse, {
      cacheControl: needsNoCache(url, assetResponse) ? "no-cache" : null,
    });
  },
};

// HTML/JS/CSS/sw.js/manifestは更新を即時反映させるため、静的アセット
// 側の既定に頼らずCache-Control: no-cacheをコードで保証する。
// 拡張子なしのページ（html_handlingのリダイレクト先等）はContent-Type
// でも判定する。画像・アイコン等は対象外で従来どおりキャッシュ可。
function needsNoCache(url, response) {
  if (url.pathname === "/" || url.pathname === "/manifest.json") return true;
  if (/\.(?:html|js|css)$/i.test(url.pathname)) return true;
  const type = String(response.headers.get("content-type") || "").toLowerCase();
  return type.startsWith("text/html")
    || type.startsWith("text/css")
    || type.startsWith("text/javascript")
    || type.startsWith("application/javascript")
    || type.startsWith("application/manifest+json");
}

function clientIpKey(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!ip.includes(":")) return ip;
  // IPv6は/64単位で集約し、アドレス回転で制限を回避させない。
  // ゼロ圧縮（::）の位置でキーが割れないよう8グループへ展開してから
  // 先頭4グループでキーを作る。IPv4-mapped（::ffff:a.b.c.d）は
  // 素のIPv4と同じキーに寄せる。
  let text = ip.toLowerCase().split("%")[0];
  if (text.includes(".")) {
    const cut = text.lastIndexOf(":");
    const octets = text.slice(cut + 1).split(".").map(Number);
    if (cut < 0 || octets.length !== 4
      || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return ip;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, cut)}:${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return ip;
  const parseGroups = (part) => (part === "" ? [] : part.split(":"));
  const head = parseGroups(halves[0]);
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) return ip;
  if (head.length + tail.length > 8) return ip;
  const groups = [
    ...head,
    ...Array(8 - head.length - tail.length).fill("0"),
    ...tail,
  ].map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  if (groups.some((group) => Number.isNaN(group))) return ip;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  }
  const prefix = groups.slice(0, 4).map((group) => group.toString(16).padStart(4, "0"));
  return `${prefix.join(":")}::/64`;
}

async function checkRateLimit(env, request, bucket, count, { mode = "record", reservationId = "" } = {}) {
  // バケットごとにDOを分割し、signalの滞留がhost/join等の判定を塞がない
  // ようにする。旧単一DOの記録は60秒ウィンドウのため移行不要で失効する。
  const limiter = env.LIMITERS.get(env.LIMITERS.idFromName(`rate-limits:${bucket}`));
  return limiter.fetch("https://rate-limit.internal/check", {
    method: "POST",
    headers: {
      "x-client-ip": clientIpKey(request),
      "x-limit-bucket": bucket,
      "x-limit-count": String(count),
      "x-limit-mode": mode,
      ...(reservationId ? { "x-limit-reservation": reservationId } : {}),
    },
  });
}

// クロスサイトGET判定。Origin不一致、またはSec-Fetch-Site: cross-site
// は失敗予算を消費させず403で弾く（攻撃者サイトが被害者ブラウザに
// /api/room を読み込ませて正規joinを429にする回帰対策）。
function isCrossSiteRequest(request, url) {
  const site = (request.headers.get("sec-fetch-site") || "").toLowerCase();
  // same-site（サブドメイン等）も遮断する。Originなし読み込みで失敗予算を
  // 焼けるため。正規ページはsame-origin。
  if (site === "cross-site" || site === "same-site") return true;
  const origin = request.headers.get("origin");
  if (origin) {
    try { return new URL(origin).host !== url.host; } catch { return true; }
  }
  return false;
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
  if (request.method === "POST") {
    const type = String(request.headers.get("content-type") || "").split(";")[0].trim();
    if (type !== "application/json") return json(415, { error: "application/json required" });
    const origin = request.headers.get("origin");
    if (origin) {
      try {
        if (new URL(origin).host !== url.host) return json(403, { error: "origin rejected" });
      } catch { return json(403, { error: "origin rejected" }); }
    }
  }
  if (url.pathname === "/api/room" && isCrossSiteRequest(request, url)) {
    return json(403, { error: "cross-site rejected" });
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
  // 失敗だけを数えるバケットを、処理前に仮予約する。存在確認
  // （/api/room）も部屋走査に使えるため同じ対象にする。仮予約中は
  // 並行リクエストも上限に数え、結果が失敗（不存在・403/404/409/429）
  // ならcommitで確定、成功ならreleaseで解放する。peek後に記録する
  // 方式だと並行走査で上限を超えられるため仮予約化した。
  let failReservation = null;
  const settleFailReservation = async (commit) => {
    if (!failReservation) return;
    const reservationId = failReservation;
    failReservation = null;
    // settle失敗で仮予約が最大60秒残ると正規joinを締め出すため、
    // 短い間隔でリトライする（応答がokでない場合も失敗として扱う）。
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const settled = await checkRateLimit(env, request, "join-fail", 5, {
          mode: commit ? "commit" : "release",
          reservationId,
        });
        if (settled.ok) return;
      } catch (error) {
        if (attempt === 2) console.error("Could not settle a join-fail reservation:", error);
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  };
  if (url.pathname === "/api/join" || url.pathname === "/api/room") {
    failReservation = randomHex(16);
    const reserved = await checkRateLimit(env, request, "join-fail", 5, {
      mode: "reserve",
      reservationId: failReservation,
    });
    if (!reserved.ok) return reserved;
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
          "x-client-ip": clientIpKey(request),
        },
        body: JSON.stringify({ room, pin }),
      });
      if (response.status !== 409) return response;
    }
    return json(503, { error: "部屋を作成できませんでした。もう一度お試しください" });
  }

  try {
    let body = null;
    if (request.method !== "GET" && request.method !== "HEAD") body = await readJson(request);
    const room = request.method === "GET"
      ? url.searchParams.get("room") || ""
      : typeof body?.room === "string" ? body.room : "";
    if (!roomPattern.test(room)) {
      if (url.pathname === "/api/room") {
        // 形式不正は存在情報を返さないため失敗に数えない。
        await settleFailReservation(false);
        return json(200, { exists: false });
      }
      await settleFailReservation(true);
      return json(404, { error: "部屋が見つかりません" });
    }
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.delete("host");
    headers.set("x-client-ip", clientIpKey(request));
    const target = new URL(url.pathname + url.search, "https://room.internal");
    const options = { method: request.method, headers };
    if (body !== null) options.body = JSON.stringify(body);
    const response = await stub.fetch(target.toString(), options);
    if (url.pathname === "/api/join") {
      // 満員・状態変化（409）とロックアウト（429）も失敗として確定する。
      // 存在確定後のPIN混雑503（x-count-fail）も同様。印は外へ出さない。
      const countFail = response.headers.get("x-count-fail") === "1";
      await settleFailReservation(
        [403, 404, 409, 429].includes(response.status) || countFail,
      );
      if (countFail) {
        const headers = new Headers(response.headers);
        headers.delete("x-count-fail");
        return new Response(response.body, { status: response.status, headers });
      }
    } else if (url.pathname === "/api/room") {
      let exists = false;
      if (response.status === 200) {
        exists = await response.clone().json().then((data) => data?.exists === true, () => false);
      }
      // 不存在応答だけを失敗として確定し、存在確認の成功では解放する
      // （過去の失敗記録は消さない）。503等の非判定応答も解放する。
      await settleFailReservation(response.status === 200 && !exists);
    }
    return response;
  } catch (error) {
    await settleFailReservation(false);
    throw error;
  }
}

function addSecurityHeaders(response, { cacheControl = null } = {}) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  if (cacheControl) headers.set("Cache-Control", cacheControl);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
