import { RTC_CONFIG, tuneSdp, api } from "./rtc.js";
import { acceptMessageRate, acceptSequence, eventSourceReconnectDelay, parseControlMessage, shouldRecreateEventSource } from "./control.js";

const $ = (id) => document.getElementById(id);
const banner = $("banner");
const profiles = {
  quality: { bitrate: 20_000_000, fps: 60, hint: "detail" },
  balanced: { bitrate: 10_000_000, fps: 60, hint: "motion" },
  latency: { bitrate: 5_000_000, fps: 60, hint: "motion" },
};

let stream = null;
let session = null;
let starting = false;
let switching = false;
// sender.track が null（切替中の無音）でも種別を判定できるよう保持する。
const senderKinds = new WeakMap();
// peerごとのICE再起動・再ネゴシエーション状態。receiveSignalからも参照する。
const peerMeta = new WeakMap();

function senderKind(sender) {
  return senderKinds.get(sender) ?? sender.track?.kind ?? null;
}

// その時点で各senderへ載せるべきトラック。
// 切替先が確定したら switchTarget、確定前（ブラックアウト中）は
// 映像=黒・音声=無音(null)にして旧画面・旧音声を漏らさない。
function desiredTrack(kind) {
  if (!session) return null;
  if (session.switchTarget) {
    return kind === "video"
      ? session.switchTarget.getVideoTracks()[0] ?? null
      : session.switchTarget.getAudioTracks()[0] ?? null;
  }
  if (session.blackout) return kind === "video" ? session.blackTrack ?? null : null;
  return kind === "video"
    ? stream?.getVideoTracks()[0] ?? null
    : stream?.getAudioTracks()[0] ?? null;
}

// peerのsenderを desiredTrack に一致させる。トラックを新規追加したら
// true（再ネゴシエーションが必要）。初期化中のpeerへの追加は
// addViewer側の最終照合に任せる（offer前なので再ネゴシエーション不要）。
async function reconcilePeerTracks(id, peer) {
  // 音声・映像を並行に差し替える。直列だと応答しない種別・peerの分だけ
  // 旧音声・旧映像の漏れ窓が伸びる（ブラックアウト対策）。
  const results = await Promise.all(["audio", "video"].map(async (kind) => {
    if (!session || session.peers.get(id) !== peer) return {};
    const desired = desiredTrack(kind);
    let sender = peer.getSenders().find((item) => senderKind(item) === kind);
    if (sender) {
      senderKinds.set(sender, kind);
      if (sender.track === desired) return {};
      try {
        // replaceTrackが解決しない場合に切替が固まらないよう期限を付ける。
        await Promise.race([
          sender.replaceTrack(desired),
          new Promise((_, reject) => window.setTimeout(
            () => reject(new Error("replaceTrack timeout")), 3000)),
        ]);
        return {};
      } catch (error) {
        // 失敗を握りつぶすと旧映像・旧音声が漏れうる。呼び出し側で
        // 該当peerを即切断できるよう失敗を返す。
        console.warn("トラック差し替え失敗", error);
        return { failed: true };
      }
    }
    if (!desired || peerMeta.get(peer)?.initializing) return {};
    try {
      sender = peer.addTrack(desired, session.switchTarget ?? stream);
    } catch (error) {
      console.warn("トラック追加失敗", error);
      return { failed: true };
    }
    senderKinds.set(sender, kind);
    try {
      const parameters = sender.getParameters();
      parameters.encodings = parameters.encodings?.length ? parameters.encodings : [{}];
      if (kind === "video") {
        parameters.encodings[0].maxBitrate = session.profile.bitrate;
        parameters.encodings[0].maxFramerate = session.profile.fps;
      } else {
        parameters.encodings[0].maxBitrate = 256_000;
      }
      await Promise.race([
        sender.setParameters(parameters),
        new Promise((_, reject) => window.setTimeout(
          () => reject(new Error("setParameters timeout")), 3000)),
      ]);
    } catch (error) {
      console.warn(`${kind}の配信設定を適用できませんでした。`, error);
    }
    return { added: true };
  }));
  return {
    added: results.some((r) => r.added),
    failed: results.some((r) => r.failed),
  };
}

async function reconcileAllPeers(current) {
  // 全peerを並行に照合する。応答しないpeerがいても後続の音声停止・
  // 映像停止が遅れず、失敗peerは全台照合を待たず即切断する。
  // 漏れ窓は最悪でも1種別分のタイムアウト（3秒）以内に収まる。
  const addedIds = [];
  let anyFailed = false;
  await Promise.all([...current.peers].map(async ([id, peer]) => {
    if (session !== current || current.peers.get(id) !== peer) return;
    const result = await reconcilePeerTracks(id, peer);
    if (result.added) addedIds.push(id);
    if (result.failed) {
      anyFailed = true;
      // 差し替えに失敗したpeerは旧映像・旧音声を送り続ける恐れがある
      // ため即切断する（ブラックアウトの漏れ防止を優先）。
      if (session === current && current.peers.get(id) === peer) removeViewer(id);
    }
  }));
  if (anyFailed && session === current) {
    showBanner("一部の閲覧端末で映像の切り替えに失敗したため、その接続を切断しました。");
  }
  return addedIds;
}

// tagはバナーの出所管理用。再接続バナーの消去で無関係なバナーを
// 消したり、古いtagが残って誤消去したりしないよう表示のたびに付け替える。
function showBanner(message, kind = "error", tag = "") {
  banner.textContent = message;
  banner.className = `banner ${kind}`;
  banner.dataset.tag = tag;
}

function clearBanner(tag = "") {
  if (tag && banner.dataset.tag !== tag) return;
  banner.classList.add("hidden");
  banner.dataset.tag = "";
}

async function baseOrigin() {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
    return location.origin;
  }
  try {
    const { ips } = await api("/api/info");
    const ip = Array.isArray(ips) ? ips.find((v) => /^\d{1,3}(\.\d{1,3}){3}$/.test(v)
      && v.split(".").every((part) => Number(part) <= 255)) : null;
    if (ip) {
      const url = new URL(location.origin);
      url.hostname = ip;
      return url.origin;
    }
  } catch (error) {
    console.warn("LANアドレスを取得できませんでした。", error);
  }
  return location.origin;
}

function updateCount() {
  const active = session
    ? [...session.peers.values()].filter((peer) => !["failed", "closed"].includes(peer.connectionState)).length
    : 0;
  $("viewer-count").textContent = `視聴者: ${active}人`;
  updateViewerResolutions();
}

function sendControl(id, message) {
  const channel = session?.channels.get(id)?.ctrl;
  if (channel?.readyState === "open") channel.send(JSON.stringify(message));
}

function sendAgent(message) {
  const socket = session?.agentSocket;
  if (!socket || socket.readyState !== WebSocket.OPEN || !session.agentToken) return false;
  socket.send(JSON.stringify({ ...message, token: session.agentToken }));
  return true;
}

function sendPairRequest(code) {
  const socket = session?.agentSocket;
  if (!socket || socket.readyState !== WebSocket.OPEN || !session.agentHello) return false;
  socket.send(JSON.stringify({ t: "pair", code }));
  return true;
}

const GRANT_TTL_MS = 30 * 60 * 1000;

// grantをエージェントへ登録する。承認からの残りTTLだけを渡し、
// 再接続・同意再ON・再ペアリングで許可が延長・復活しないようにする。
function sendGrantToAgent(id) {
  const grant = session?.grants.get(id);
  if (!grant) return;
  const ttlMs = grant.expiresAt - Date.now();
  if (ttlMs <= 0) {
    revokeViewer(id, "expired");
    return;
  }
  sendAgent({ t: "grant", viewer: id, scopes: grant.scopes, ttlMs, gen: grant.gen });
}

function expireGrants() {
  if (!session) return;
  const now = Date.now();
  for (const [id, grant] of [...session.grants]) {
    if (grant.expiresAt <= now) {
      revokeViewer(id, "expired");
      showBanner("操作許可が30分の期限切れで失効しました。再度リクエストしてもらってください。", "ok");
    }
  }
}

function setAgentStatus(state, detail) {
  if (!session) return;
  const previousState = session.agentState;
  session.agentState = state;
  // トレイ（エージェント同意）OFFへの遷移では既存grantを全取消する。
  // 再度ONにしても再承認なしに操作が自動復活しないようにする
  // （共有ページ側スイッチOFF・panicと揃える）。同意OFF中に新規承認
  // された分は、ON遷移時の登録で開始する（復活ではない）。
  if (previousState === "connected" && state === "control-disabled"
    && session.grants.size) {
    revokeAll();
    showBanner("エージェント側の操作許可がOFFになったため、操作許可を取り消しました。再開には再承認が必要です。", "ok");
  }
  session.agentConnected = state === "connected";
  // エージェントが一時的に切れても承認は取り消さない。入力だけ止め、
  // 復帰したら未失効の承認だけを残りTTLで再登録して自動で再開する。
  if (session.agentConnected) {
    expireGrants();
    for (const id of [...session.grants.keys()]) sendGrantToAgent(id);
  }
  $("agent-status").textContent = state === "connected"
    ? `ネイティブエージェントに接続済み: ${detail || ""}`
    : state === "control-disabled"
      ? "操作するにはエージェントのダイアログで「リモート操作を許可する」にチェックを入れてください（通知領域のアイコンからも許可できます）。"
      : `ネイティブエージェント: ${detail || "接続できません"}`;
  updateControlUi();
}

function scheduleAgentReconnect() {
  if (!session || session.agentReconnectTimer) return;
  session.agentReconnectTimer = window.setTimeout(() => {
    if (session) session.agentReconnectTimer = 0;
    connectAgent();
  }, 3000);
}

function connectAgent() {
  if (!session) return;
  if (session.agentSocket && session.agentSocket.readyState <= WebSocket.OPEN) return;
  const ports = [17655, 17656, 17657, 17658, 17659];
  let index = 0;
  const tryPort = () => {
    if (!session) return;
    if (index >= ports.length) {
      session.agentSocket = null;
      session.agentSocketOpen = false;
        setAgentStatus("error", "未起動です。共有PCで OneDisplayAgent.exe を起動してください（自動で再接続します）");
      $("agent-pair-btn").classList.add("hidden");
      scheduleAgentReconnect();
      return;
    }
    const socket = new WebSocket(`ws://127.0.0.1:${ports[index]}`);
    session.agentSocket = socket;
    let opened = false;
    const probeTimer = window.setTimeout(() => {
      if (!opened && session?.agentSocket === socket) {
        try { socket.close(); } catch {}
        index++;
        tryPort();
      }
    }, 1500);
    socket.onopen = () => {
      if (!session || session.agentSocket !== socket) return;
      window.clearTimeout(probeTimer);
      opened = true;
      session.agentSocketOpen = true;
      session.agentPort = ports[index];
      session.agentHello = false;
      session.agentScopesCapable = null;
      setAgentStatus("error", "エージェントを確認しています…");
      $("agent-pair-btn").classList.add("hidden");
    };
    socket.onmessage = (event) => {
      if (!session || session.agentSocket !== socket) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.t === "hello") {
        session.agentHello = true;
        session.agentKind = message.kind === "exe" ? "exe版" : message.kind === "node" ? "Node版" : "";
        // scope分離に対応しない旧エージェントでは権限分離が無効化され
        // うるため、操作許可を無効化する（既存許可も取り消す）。
        // scopes対応でもgrantTtl（期限管理）未対応の中間版では延長・
        // 取消不全が残るため、両方そろって初めて対応版とみなす。
        session.agentScopesCapable = message.caps?.scopes === true
          && message.caps?.grantTtl === true;
        if (!session.agentScopesCapable) {
          if (session.grants.size) revokeAll();
          showBanner("接続中のエージェントは古いバージョンのため、リモート操作を許可できません。OneDisplayAgent.exeを最新版に更新してください。");
        }
        if (!session.agentPaired) {
          setAgentStatus("error", "ペアリングコードを入力してください");
          $("agent-pair-btn").classList.remove("hidden");
        }
        updateControlUi();
      } else if (message.t === "pair-failed") {
        showBanner(message.reason === "locked"
          ? "ペアリングの試行回数が上限に達しました。しばらく待ってから、エージェント画面の新しいコードを入力してください。"
          : message.reason === "rotated"
            ? "ペアリングに失敗したため、エージェントが新しいコードを表示しました。新しいコードを入力してください。"
            : "ペアリングコードが違います。エージェント画面のコードを確認してください。");
      } else if (message.t === "paired" && session.agentHello && typeof message.token === "string") {
        session.agentPaired = true;
        session.agentToken = message.token;
        session.agentSocketOrigin = location.origin;
        setAgentStatus("control-disabled", "ペアリング済み。エージェントの許可状態を確認しています");
        $("agent-pair-btn").textContent = "再ペアリング";
        sendAgent({ t: "list-displays" });
      } else if (message.t === "status" && session.agentHello) {
        setAgentStatus(message.state, message.detail);
      } else if (message.t === "displays") {
        session.displays = Array.isArray(message.list) ? message.list : [];
        updateAgentDisplayUi();
      } else if (message.t === "consent-off") {
        // 同意OFF遷移の明示通知。status遷移の取りこぼしがあっても
        // grantを保持したまま再ONで復活させない。
        if (session.grants.size) {
          revokeAll();
          showBanner("エージェント側の操作許可がOFFになったため、操作許可を取り消しました。再開には再承認が必要です。", "ok");
        }
      } else if (message.t === "panic") {
        // 緊急停止後は再承認必須（許可を保持したまま再ONで復活させない）。
        revokeAll();
        setAgentStatus("control-disabled", "緊急停止");
      } else if (message.t === "grant-result" && !message.ok && session.grants.has(message.viewer)) {
        // 世代が一致しない古い結果で新しい許可を取り消さない。
        const grant = session.grants.get(message.viewer);
        if (message.gen != null && grant.gen !== message.gen) return;
        // エージェント側で記録されなかった許可をフロントだけ保持しない。
        if (message.reason === "control-disabled") {
          // 同意OFF中の新規承認分。トレイON後に setAgentStatus が
          // 残りTTLで登録する（OFF遷移で取消済みの旧grantは戻らない）。
        } else if (message.reason === "limit") {
          revokeViewer(message.viewer);
          showBanner("操作許可の上限（4台）に達したため、許可を取り消しました。");
        } else if (message.reason === "expired") {
          revokeViewer(message.viewer, "expired");
          showBanner("操作許可が期限切れのため、許可を取り消しました。");
        } else {
          // invalid-viewer / no-scope / 未知の理由は救済不能として取消。
          revokeViewer(message.viewer);
          showBanner("エージェントが操作許可を記録できなかったため、許可を取り消しました。");
        }
      }
    };
    socket.onerror = () => {
      if (!opened && session?.agentSocket === socket) {
        window.clearTimeout(probeTimer);
        index++;
        tryPort();
      }
    };
    socket.onclose = () => {
      if (!session || session.agentSocket !== socket) return;
      session.agentSocket = null;
      session.agentSocketOpen = false;
      session.agentPaired = false;
      session.agentHello = false;
      session.agentScopesCapable = null;
      session.agentToken = "";
      $("agent-pair-btn").classList.add("hidden");
      setAgentStatus("error", "接続が切断されました（自動で再接続します）");
      scheduleAgentReconnect();
    };
  };
  tryPort();
}

function updateAgentDisplayUi() {
  if (!session) return;
  const virtualDisplay = session.displays.find((display) => display.virtual) || session.displays.find((display) => display.primary);
  if (virtualDisplay) sendAgent({ t: "set-target", id: virtualDisplay.id });
}

function currentControlBlockReason() {
  if (!session?.pinConfigured) return "no-pin";
  if (!session.controlEnabled) return "disabled";
  if (stream?.getVideoTracks()[0]?.getSettings().displaySurface !== "monitor") return "not-monitor";
  // scope未対応の旧エージェント接続中は承認自体を止める。
  if (session.agentHello && session.agentScopesCapable === false) return "agent-outdated";
  return null;
}

function denyControl(id, reason) {
  sendControl(id, { t: "control-deny", reason });
}

function updateControlChecklist() {
  const list = $("control-checklist");
  if (!list || !session) return;
  const surface = stream?.getVideoTracks()[0]?.getSettings().displaySurface;
  const agentLine = session.agentHello && session.agentScopesCapable === false
    ? "エージェントが古いバージョンです（最新版へ更新が必要）"
    : session.agentConnected
    ? "エージェント接続・トレイ許可: OK"
    : session.agentPaired
      ? "エージェント接続: OK / トレイの「リモート操作を許可」: 未許可"
      : session.agentSocketOpen
        ? `エージェント接続: OK${session.agentKind ? `（${session.agentKind}）` : ""} / ペアリング: 未完了（表示中のコードがこのエージェントのものか確認）`
        : "エージェント接続: 未接続（OneDisplayAgent.exeを起動）";
  const items = [
    [session.pinConfigured, "PIN設定"],
    [surface === "monitor", surface === "monitor" ? "モニター全体を共有中" : "モニター全体の共有（ウィンドウ/タブ共有では操作不可）"],
    [session.controlEnabled, "「リモート操作を許可する」スイッチ"],
    [session.agentConnected, agentLine],
    [session.grants.size > 0, "閲覧者の操作要求を承認"],
  ];
  list.replaceChildren(...items.map(([done, label]) => {
    const item = document.createElement("li");
    item.className = done ? "check-pass" : "check-fail";
    item.textContent = `${done ? "✓" : "○"} ${label}`;
    return item;
  }));
}

function broadcastAgentStatus() {
  if (!session) return;
  const ready = Boolean(session.agentConnected && session.controlEnabled);
  // 未起動・未ペアリング・トレイ許可OFFを区別して伝える。
  // 以前は全て agent-off になり、未ペアリングでも「トレイのチェックを」
  // と誤表示していた。
  const agentState = session.agentConnected ? "ready"
    : session.agentPaired ? "tray-off"
      : session.agentSocketOpen || session.agentHello ? "unpaired"
        : "none";
  const reason = ready ? "ready"
    : !session.controlEnabled ? "control-off"
      : agentState === "tray-off" ? "agent-off"
        : agentState === "unpaired" ? "agent-unpaired"
          : "agent-none";
  const detail = ready ? "操作用エージェントに接続済み"
    : reason === "control-off" ? "共有側の「リモート操作を許可する」がOFFです"
      : reason === "agent-off" ? "共有側のエージェント許可がOFFです"
        : reason === "agent-unpaired" ? "共有側のエージェントが未ペアリングです"
          : "共有側に操作用エージェントがありません";
  for (const id of session.peers.keys()) sendControl(id, {
    t: "agent-status",
    state: ready ? "connected" : agentState === "none" ? "none" : "error",
    agentState,
    reason,
    detail,
  });
}

function updateControlUi() {
  const switchInput = $("control-switch");
  $("control-switch-label").classList.toggle("hidden", !session?.pinConfigured);
  switchInput.disabled = !session?.pinConfigured;
  switchInput.checked = Boolean(session?.controlEnabled);
  $("control-hint").textContent = session?.pinConfigured
    ? "PINを設定した部屋です。許可要求は毎回この画面で確認します。"
    : "PINなしのためリモート操作は利用できません。使う場合は共有を停止してPINを設定し直してください。";
  $("control-indicator").classList.toggle("hidden", !session?.grants.size);
  $("control-indicator").textContent = session?.grants.size
    ? `リモート操作を許可中: ${session.grants.size}台（${[...session.grants.values()].map((grant) => grant.scopes.map((s) => ({ mouse: "マウス", keyboard: "キー", system: "システム" }[s] || s)).join("+")).join(", ")}）`
    : "リモート操作は許可されていません";
  updateControlChecklist();
  updateViewerResolutions();
  broadcastAgentStatus();
}

function updateViewerResolutions() {
  const list = $("viewer-resolutions");
  if (!list) return;
  list.replaceChildren();
  for (const [id, info] of session?.viewerInfo ?? []) {
    const item = document.createElement("li");
    const viewport = info.viewport;
    const description = document.createElement("span");
    if (viewport) {
      const width = Math.max(2, Math.round(viewport.w * viewport.dpr / 2) * 2);
      const height = Math.max(2, Math.round(viewport.h * viewport.dpr / 2) * 2);
      description.textContent = `${id}: ${viewport.w}×${viewport.h} CSS px (${viewport.dpr}x) · 推奨 ${width}×${height} px`;
    } else {
      description.textContent = `${id}: 解像度を取得しています`;
    }
    item.append(description);
    if (session?.grants.has(id)) {
      const button = document.createElement("button");
      button.className = "secondary";
      button.type = "button";
      button.textContent = "操作を停止";
      button.addEventListener("click", () => revokeViewer(id));
      item.append(button);
    }
    list.append(item);
  }
}

function revokeViewer(id, reason) {
  if (!session) return;
  session.grants.delete(id);
  session.pendingRequests.delete(id);
  const info = session.viewerInfo.get(id);
  if (info) info.keys?.clear();
  sendControl(id, reason ? { t: "control-revoke", reason } : { t: "control-revoke" });
  sendAgent({ t: "revoke", viewer: id });
  if ($("control-dialog").dataset.viewer === id) $("control-dialog").close();
  updateControlUi();
}

function revokeAll() {
  if (!session) return;
  for (const id of new Set([...session.grants.keys(), ...session.pendingRequests])) revokeViewer(id);
}

// 切断（disconnected / failed）時に押下残留を残さない。grantはICE
// 再起動用に保持し、キー/ボタンだけエージェント側で解放する。
// ボタン解放は最後のカーソル位置で行い、画面中央へ跳ばさない。
function releaseViewerInputs(id) {
  const info = session?.viewerInfo.get(id);
  if (info) info.keys?.clear();
  const point = info?.lastPoint ?? { x: 0.5, y: 0.5 };
  sendAgent({ t: "input", viewer: id, m: { t: "keysync", codes: [] } });
  for (const btn of [0, 1, 2]) {
    sendAgent({ t: "input", viewer: id, m: { t: "up", btn, x: point.x, y: point.y } });
  }
}

function handleControlRequest(id) {
  const now = Date.now();
  if (session.requestCooldownUntil?.get(id) > now) return;
  const reason = currentControlBlockReason();
  if (reason) {
    denyControl(id, reason);
    return;
  }
  if (session.grants.size || session.pendingRequests.size) {
    session.requestCooldownUntil.set(id, Date.now() + 10_000);
    denyControl(id, "limit");
    return;
  }
  session.pendingRequests.add(id);
  $("scope-mouse").checked = true;
  $("scope-keyboard").checked = true;
  $("scope-system").checked = false;
  $("control-dialog").dataset.viewer = id;
  $("control-dialog-message").textContent = `閲覧端末「${id}」から操作要求が届きました。相手と共有対象を確認してください。`
    + (session.agentConnected ? "" : "（エージェント未準備のため、承認してもペアリングとトレイ許可が済むまで操作は始まりません）");
  $("control-dialog").showModal();
  $("control-deny").focus();
}

function approveControlRequest(approved) {
  const dialog = $("control-dialog");
  const id = dialog.dataset.viewer;
  dialog.close();
  delete dialog.dataset.viewer;
  if (!session || !id) return;
  session.pendingRequests.delete(id);
  if (!approved) {
    session.requestCooldownUntil.set(id, Date.now() + 10_000);
    denyControl(id, "user-denied");
    return;
  }
  const reason = currentControlBlockReason();
  if (reason) {
    denyControl(id, reason);
    return;
  }
  const scopes = [];
  if ($("scope-mouse").checked) scopes.push("mouse");
  // systemはキーボード権限を内包する（system単独でも使えるよう正規化）。
  if ($("scope-keyboard").checked || $("scope-system").checked) scopes.push("keyboard");
  if ($("scope-system").checked) scopes.push("system");
  if (!scopes.length) {
    // 全scope未チェック承認の連打にもクールダウンを付ける。
    session.requestCooldownUntil.set(id, Date.now() + 10_000);
    denyControl(id, "user-denied");
    return;
  }
  session.grantGen = (session.grantGen ?? 0) + 1;
  session.grants.set(id, {
    scopes,
    expiresAt: Date.now() + GRANT_TTL_MS,
    gen: session.grantGen,
  });
  sendControl(id, { t: "control-grant", scopes });
  sendGrantToAgent(id);
  broadcastAgentStatus();
  updateControlUi();
}

// エージェント側（agent/core.mjs isSystemChord）と同じ判定。
function isSystemChord(keys) {
  const has = (...codes) => codes.some((code) => keys.has(code));
  if (has("MetaLeft", "MetaRight", "ContextMenu")) return true;
  const alt = has("AltLeft", "AltRight");
  const ctrl = has("ControlLeft", "ControlRight");
  const shift = has("ShiftLeft", "ShiftRight");
  if (alt && has("Tab", "F4", "Escape", "Space")) return true;
  if (ctrl && has("Escape")) return true;
  if (shift && has("F10")) return true;
  return ctrl && alt && has("Delete");
}

function receiveControlMessage(id, channelName, raw) {
  if (!session) return;
  let message = parseControlMessage(channelName, raw);
  if (!message) return;
  {
    const state = session.viewerInfo.get(id);
    if (!state) return;
    // 解放系はレート制限で落とさない。wheel等の洪水でkeyupが消えると
    // 共有PC側にキーが残留する。
    const releaseOnly = message.t === "up" || (message.t === "key" && !message.down)
      || (message.t === "keysync" && message.codes.length === 0);
    if (!releaseOnly && !acceptMessageRate(state.limits, channelName)) return;
    // 解放系も無制限にはしない（別枠で緩い上限。洪水転送の防止）。
    if (releaseOnly && !acceptMessageRate(state.limits, "release")) return;
  }
  const peerState = session.viewerInfo.get(id);
  if (!peerState) return;
  if (channelName === "input-fast" || channelName === "input-reliable") {
    if (channelName === "input-fast" && !acceptSequence(peerState, message.seq)) return;
    const grant = session.grants.get(id);
    if (!grant || !session.agentConnected) return;
    if (grant.expiresAt <= Date.now()) {
      revokeViewer(id, "expired");
      return;
    }
    const releaseOnly = message.t === "up" || (message.t === "key" && !message.down)
      || (message.t === "keysync" && message.codes.length === 0);
    // ブラックアウト中も解放系（up / key up）は通し、押下残留を防ぐ。
    if (session.blackout && !releaseOnly) return;
    // 転送前scope照合（多層防御。最終判定はエージェント側）。
    if (!releaseOnly) {
      const scopes = new Set(grant.scopes);
      if (["move", "down", "wheel"].includes(message.t) && !scopes.has("mouse")) return;
      if (["key", "text", "keysync"].includes(message.t) && !scopes.has("keyboard")) return;
      if (!scopes.has("system") && (message.t === "key" || message.t === "keysync")) {
        // 押下後の和集合（跨閲覧者含む）でシステムchordを評価する。
        const union = new Set();
        for (const [viewerId, info] of session.viewerInfo) {
          if (message.t === "keysync" && viewerId === id) continue;
          for (const code of info.keys ?? []) union.add(code);
        }
        if (message.t === "key") union.add(message.code);
        else for (const code of message.codes) union.add(code);
        if (isSystemChord(union)) {
          if (message.t === "key") return;
          // keysyncは解放分だけ通すため空同期へ落とす。
          message = { t: "keysync", codes: [] };
        }
      }
    }
    // 押下集合を追跡する（chord評価と取消時の後始末用）。
    peerState.keys ??= new Set();
    if (message.t === "key") {
      if (message.down) peerState.keys.add(message.code);
      else peerState.keys.delete(message.code);
    } else if (message.t === "keysync") {
      peerState.keys = new Set(message.codes);
    }
    // 最後のカーソル位置を保持する。切断時のボタン解放を画面中央で
    // 行うとカーソルが跳ぶため、解放座標に使う。
    if (Number.isFinite(message.x) && Number.isFinite(message.y)) {
      peerState.lastPoint = { x: message.x, y: message.y };
    }
    sendAgent({ t: "input", viewer: id, m: message });
    return;
  }
  if (message.t === "hello") {
    peerState.viewport = message.viewport;
    peerState.caps = message.caps;
    updateViewerResolutions();
  } else if (message.t === "viewport") {
    peerState.viewport = { w: message.w, h: message.h, dpr: message.dpr };
    updateViewerResolutions();
  } else if (message.t === "control-request") {
    handleControlRequest(id);
  } else if (message.t === "ping") {
    sendControl(id, { t: "pong", ts: message.ts });
  }
}

function send(to, data) {
  const current = session;
  if (!current) return;
  // 送信時点のpeer世代に束縛する。同IDで再参加した新peerへ
  // 旧offer/候補が混入しないよう、実行時・再試行時に照合する。
  const peer = current.peers.get(to);
  if (!peer) return;
  const isCurrent = () => session === current && current.peers.get(to) === peer;
  current.sendQueueLengths ??= new Map();
  const pending = current.sendQueueLengths.get(to) ?? 0;
  if (pending >= 64 && data.candidate) return; // 候補の滞留を上限で切る
  current.sendQueueLengths.set(to, pending + 1);
  const queue = current.sendQueues.get(to) ?? Promise.resolve();
  const task = queue.then(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!isCurrent()) return; // 世代不一致のキューは破棄する
      try {
        await api("/api/signal", {
          room: current.room, id: "host", token: current.token, to, data,
        });
        return;
      } catch (error) {
        if (attempt === 2 || !isCurrent()) {
          if (isCurrent()) {
            console.warn("接続情報を送信できませんでした。", error);
            showBanner("閲覧端末への接続情報の送信に失敗しました。再接続してください。");
          }
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      }
    }
  });
  current.sendQueues.set(to, task.catch(() => {}).finally(() => {
    const left = (current.sendQueueLengths.get(to) ?? 1) - 1;
    if (left <= 0) current.sendQueueLengths.delete(to);
    else current.sendQueueLengths.set(to, left);
  }));
}

function connectEvents() {
  const { room, token } = session;
  const eventsUrl = `/api/events?room=${encodeURIComponent(room)}&id=host&token=${encodeURIComponent(token)}`;
  let events = null;
  let eventsErrorTimer = 0;
  let eventsReconnectTimer = 0;
  let eventsReconnectAttempt = 0;
  const isCurrentEvents = () => session?.events === events;
  const connect = () => {
    events = new EventSource(eventsUrl);
    session.events = events;
    events.onopen = () => {
      window.clearTimeout(eventsErrorTimer);
      eventsErrorTimer = 0;
      eventsReconnectAttempt = 0;
      if (isCurrentEvents()) clearBanner("reconnect");
    };
    events.onmessage = handleMessage;
    events.onerror = handleError;
  };
  const handleMessage = async (event) => {
    if (!session || !isCurrentEvents()) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === "viewer") {
      try {
        await addViewer(message.id);
      } catch (error) {
        console.error("閲覧端末との接続を開始できませんでした。", error);
        showBanner("閲覧端末との接続を開始できませんでした。もう一度接続してください。");
      }
    } else if (message.type === "leave") {
      removeViewer(message.id);
    } else if (message.type === "signal") {
      const peer = session?.peers.get(message.from);
      if (peer) queueSignal(message.from, peer, message.data);
    }
  };
  const handleError = () => {
    if (!isCurrentEvents()) return;
    // HTTPエラー（429/503等）ではEventSourceは自動再接続せず恒久停止
    // する。CLOSEDを検出したらバックオフ付きで再生成する。
    if (shouldRecreateEventSource(events.readyState) && !eventsReconnectTimer) {
      const delay = eventSourceReconnectDelay(eventsReconnectAttempt++);
      eventsReconnectTimer = window.setTimeout(() => {
        eventsReconnectTimer = 0;
        if (session && isCurrentEvents()) connect();
      }, delay);
    }
    // SSE定期ローテーション（5分）の自動再接続で一瞬切れるだけの
    // 場合はバナーを出さない。初回エラー基準で2.5秒待ち、再武装で
    // 実障害でも出なくならないようにする。無関係バナーは上書きしない。
    if (!eventsErrorTimer) {
      eventsErrorTimer = window.setTimeout(() => {
        eventsErrorTimer = 0;
        if (isCurrentEvents()
          && (banner.classList.contains("hidden") || banner.dataset.tag === "reconnect")) {
          showBanner("接続サーバーとの通信を復旧しています…", "ok", "reconnect");
        }
      }, 2500);
    }
  };
  connect();
}

function queueSignal(id, peer, data) {
  const current = session;
  if (!current) return;
  const queue = current.signalQueues.get(id) ?? Promise.resolve();
  current.signalQueues.set(id, queue.then(() => {
    if (session !== current || current.peers.get(id) !== peer) return;
    return receiveSignal(id, peer, data);
  }).catch(() => {}));
}

async function receiveSignal(id, peer, data) {
  const current = session;
  if (!current || current.peers.get(id) !== peer) return;
  const isCurrent = () => session === current && current.peers.get(id) === peer;
  try {
    if (data.sdp) {
      if (data.sdp.type !== "answer") return;
      await peer.setRemoteDescription(data.sdp);
      // await中に同ID再参加していたら、新peerの候補を消費しない。
      if (!isCurrent()) return;
      const meta = peerMeta.get(peer);
      if (meta) {
        // answer受信でICE再起動待ちを解除する。
        meta.restarting = false;
        window.clearTimeout(meta.answerTimer);
        meta.answerTimer = 0;
        meta.candidateCount = 0;
      }
      const pending = current.pendingCandidates.get(id) ?? [];
      current.pendingCandidates.delete(id);
      for (const candidate of pending) {
        if (!isCurrent()) return;
        try { await peer.addIceCandidate(candidate); } catch {}
      }
      if (!isCurrent()) return;
      meta?.handleAnswer?.();
      clearBanner();
    } else if (data.candidate) {
      if (peer.remoteDescription) await peer.addIceCandidate(data.candidate);
      else {
        const pending = current.pendingCandidates.get(id) ?? [];
        if (pending.length < 100) {
          pending.push(data.candidate);
          current.pendingCandidates.set(id, pending);
        }
      }
    }
  } catch (error) {
    if (!isCurrent()) return;
    console.warn("WebRTC接続情報を適用できませんでした。", error);
    showBanner("接続情報を処理できませんでした。両方の端末で接続し直してください。");
  }
}

async function addViewer(id) {
  removeViewer(id);
  const peer = new RTCPeerConnection(RTC_CONFIG);
  session.peers.set(id, peer);
  const channels = {
    ctrl: peer.createDataChannel("ctrl", { ordered: true }),
    reliable: peer.createDataChannel("input-reliable", { ordered: true }),
    fast: peer.createDataChannel("input-fast", { ordered: false, maxRetransmits: 0 }),
  };
  session.channels.set(id, channels);
  session.viewerInfo.set(id, {
    viewport: null, caps: null, limits: {}, keys: new Set(), lastPoint: { x: 0.5, y: 0.5 },
  });
  const isCurrent = () => session?.peers.get(id) === peer;
  const meta = {
    candidateCount: 0,
    iceRestarts: 0,
    disconnectTimer: 0,
    answerTimer: 0,
    restarting: false,
    negotiating: false,
    renegotiateNeeded: false,
    restartNeeded: false,
    initializing: true,
    handleAnswer: null,
    requestRenegotiation: null,
  };
  peerMeta.set(peer, meta);
  channels.ctrl.onmessage = (event) => { if (isCurrent()) receiveControlMessage(id, "ctrl", event.data); };
  channels.ctrl.onopen = () => {
    if (!isCurrent()) return;
    // 切替中に参加した閲覧者にも現在のブラックアウト状態を通知する。
    sendControl(id, { t: "blackout", on: Boolean(session.blackout) });
    broadcastAgentStatus();
  };
  channels.reliable.onmessage = (event) => { if (isCurrent()) receiveControlMessage(id, "input-reliable", event.data); };
  channels.fast.onmessage = (event) => { if (isCurrent()) receiveControlMessage(id, "input-fast", event.data); };
  updateCount();
  peer.onicecandidate = (event) => {
    if (!event.candidate || !isCurrent()) return;
    if (++meta.candidateCount > 200) return;
    send(id, { candidate: event.candidate });
  };
  const armAnswerTimer = (isRestart = false) => {
    window.clearTimeout(meta.answerTimer);
    meta.answerTimer = window.setTimeout(async () => {
      meta.answerTimer = 0;
      if (!isCurrent()) return;
      // answer期限まで「再起動中」とし、期限切れで初めて次を許可する。
      if (isRestart) meta.restarting = false;
      if (peer.connectionState === "connected" && peer.signalingState === "stable") return;
      // 未応答offerが残っていると再起動offerが重なるため、まず
      // ロールバックしてstableへ戻してから再起動する。
      if (peer.signalingState !== "stable") {
        try { await peer.setLocalDescription({ type: "rollback" }); } catch {}
        if (!isCurrent()) return;
      }
      restartIce();
    }, 15_000);
  };
  const restartIce = async () => {
    if (!isCurrent() || meta.restarting) return;
    if (meta.negotiating || peer.signalingState !== "stable") {
      // 既存offerと重ねない。answer受信（handleAnswer）か期限切れ
      // ロールバック後に消化する。
      meta.restartNeeded = true;
      return;
    }
    if (meta.iceRestarts >= 3) {
      sendControl(id, { t: "control-revoke" });
      removeViewer(id);
      return;
    }
    // offer生成中だけでなくanswer受信/期限まで再起動中として
    // 重複トリガーを吸収し、再起動予算を短時間で消費しない。
    meta.restarting = true;
    meta.restartNeeded = false;
    meta.renegotiateNeeded = false; // 再起動offerに新トラックも含まれる
    meta.iceRestarts += 1;
    meta.candidateCount = 0;
    meta.negotiating = true;
    try {
      const offer = await peer.createOffer({ iceRestart: true });
      if (!isCurrent()) { meta.restarting = false; return; }
      offer.sdp = tuneSdp(offer.sdp);
      await peer.setLocalDescription(offer);
      if (!isCurrent()) { meta.restarting = false; return; }
      send(id, { sdp: peer.localDescription });
      armAnswerTimer(true);
    } catch (error) {
      meta.restarting = false;
      console.warn("ICE再接続に失敗しました。", error);
      if (isCurrent()) removeViewer(id);
    } finally {
      meta.negotiating = false;
    }
  };
  meta.requestRenegotiation = async () => {
    if (!isCurrent()) return;
    if (meta.restarting || meta.negotiating || peer.signalingState !== "stable") {
      meta.renegotiateNeeded = true;
      return;
    }
    meta.renegotiateNeeded = false;
    meta.candidateCount = 0;
    meta.negotiating = true;
    try {
      const offer = await peer.createOffer();
      if (!isCurrent()) return;
      offer.sdp = tuneSdp(offer.sdp);
      await peer.setLocalDescription(offer);
      if (!isCurrent()) return;
      send(id, { sdp: peer.localDescription });
      armAnswerTimer();
    } catch (error) {
      console.warn("再ネゴシエーションに失敗しました。", error);
    } finally {
      meta.negotiating = false;
    }
  };
  meta.handleAnswer = () => {
    if (!isCurrent()) return;
    if (meta.restartNeeded) {
      meta.restartNeeded = false;
      restartIce();
    } else if (meta.renegotiateNeeded) {
      meta.renegotiateNeeded = false;
      meta.requestRenegotiation();
    }
  };
  peer.onconnectionstatechange = () => {
    if (!isCurrent()) return;
    if (peer.connectionState === "connected") {
      window.clearTimeout(meta.disconnectTimer);
      clearBanner();
      // 未応答offerがある間（stableでない）は再起動中・answer期限を
      // 解除しない（connectedだけで解除するとofferが重なる）。
      if (peer.signalingState === "stable") {
        meta.iceRestarts = 0;
        meta.candidateCount = 0;
        meta.restarting = false;
        window.clearTimeout(meta.answerTimer);
        meta.answerTimer = 0;
        if (meta.restartNeeded) {
          meta.restartNeeded = false;
          restartIce();
        } else if (meta.renegotiateNeeded) {
          meta.renegotiateNeeded = false;
          meta.requestRenegotiation();
        }
      }
    }
    if (peer.connectionState === "closed") removeViewer(id);
    if (peer.connectionState === "disconnected") {
      releaseViewerInputs(id);
      window.clearTimeout(meta.disconnectTimer);
      meta.disconnectTimer = window.setTimeout(() => {
        if (isCurrent() && peer.connectionState === "disconnected") restartIce();
      }, 8_000);
    }
    if (peer.connectionState === "failed") {
      // disconnectedを経ずにfailedへ落ちる経路でも解放する。
      // ICE再起動で復帰しても、押下が残留したままにならない。
      releaseViewerInputs(id);
      restartIce();
    }
  };

  for (const track of stream.getTracks()) {
    if (!isCurrent()) return;
    const kind = track.kind;
    // 切替中は旧画面・旧音声を載せない（映像=黒、音声=無音sender）。
    // await中に切替が進んだ場合は、その時点のdesiredTrackを使う。
    // 切替側の照合が先にsenderを作っていたら重複追加しない。
    let sender = peer.getSenders().find((item) => senderKind(item) === kind);
    if (!sender) {
      const effective = desiredTrack(kind);
      sender = effective
        ? peer.addTrack(effective, session.switchTarget ?? stream)
        : peer.addTransceiver(kind, { direction: "sendonly", streams: [session.switchTarget ?? stream] }).sender;
      senderKinds.set(sender, kind);
    }
    const profile = session.profile;
    const parameters = sender.getParameters();
    parameters.encodings = parameters.encodings?.length ? parameters.encodings : [{}];
    if (kind === "video") {
      parameters.encodings[0].maxBitrate = profile.bitrate;
      parameters.encodings[0].maxFramerate = profile.fps;
      parameters.degradationPreference = profile.hint === "detail" ? "maintain-resolution" : "balanced";
      parameters.encodings[0].priority = "high";
      parameters.encodings[0].networkPriority = "high";
    } else {
      parameters.encodings[0].maxBitrate = 256_000;
    }
    try {
      await sender.setParameters(parameters);
    } catch (error) {
      console.warn(`${kind}の配信設定を適用できませんでした。`, error);
    }
    if (!isCurrent()) return;
  }
  meta.initializing = false;
  // 初期化中に切替が完了/進行していた場合の不一致をoffer前に直す
  // （停止済み黒トラックや旧音声のまま固まらせない）。
  const reconciled = await reconcilePeerTracks(id, peer);
  if (!isCurrent()) return;
  if (reconciled.failed && session.blackout) {
    // ブラックアウト中に差し替え失敗したpeerへ旧映像を送らない。
    removeViewer(id);
    return;
  }

  meta.negotiating = true;
  try {
    const offer = await peer.createOffer();
    if (!isCurrent()) return;
    offer.sdp = tuneSdp(offer.sdp);
    await peer.setLocalDescription(offer);
    if (!isCurrent()) return;
    send(id, { sdp: peer.localDescription });
    armAnswerTimer(); // 初回offerにもanswer期限を付ける
  } finally {
    meta.negotiating = false;
  }
}

function removeViewer(id) {
  if (!session) return;
  const peer = session.peers.get(id);
  const meta = peer ? peerMeta.get(peer) : null;
  if (meta) {
    window.clearTimeout(meta.disconnectTimer);
    window.clearTimeout(meta.answerTimer);
    meta.restarting = false;
    meta.renegotiateNeeded = false;
    meta.restartNeeded = false;
  }
  revokeViewer(id);
  peer?.close();
  session.peers.delete(id);
  session.channels.delete(id);
  session.viewerInfo.delete(id);
  session.pendingCandidates.delete(id);
  session.signalQueues.delete(id);
  session.sendQueues.delete(id);
  session.sendQueueLengths?.delete(id);
  // クールダウンは離脱で消さない（取消直後の再要求防止）。期限切れだけ掃除する。
  for (const [key, until] of session.requestCooldownUntil) {
    if (until <= Date.now()) session.requestCooldownUntil.delete(key);
  }
  updateCount();
}

function onStreamEnded() { stop(); }

async function switchStream() {
  if (!session || !stream || switching) return;
  switching = true;
  const current = session;
  const button = $("switch-btn");
  button.disabled = true;
  const oldStream = stream;
  const blackCanvas = document.createElement("canvas");
  blackCanvas.width = 640; blackCanvas.height = 360;
  const ctx = blackCanvas.getContext("2d");
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, 640, 360);
  const blackTrack = blackCanvas.captureStream(5).getVideoTracks()[0];
  current.blackout = true;
  current.blackTrack = blackTrack;
  current.switchTarget = null;
  for (const id of current.peers.keys()) sendControl(id, { t: "blackout", on: true });
  // 映像=黒・音声=無音へ。切替中に参加した閲覧者はaddViewer側で
  // 同じdesiredTrackを使うため旧音声が漏れない。
  try {
    await reconcileAllPeers(current);
    if (session !== current) return;
    const profile = current.profile;
    const next = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: profile.fps, max: profile.fps }, displaySurface: "monitor", cursor: "always" },
      audio: $("audio-input").checked
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      systemAudio: "include",
      surfaceSwitching: "include",
    });
    if (session !== current) {
      // 切り替え中に共有が停止された。取得した画面を残さない。
      next.getTracks().forEach((track) => track.stop());
      return;
    }
    const nextVideo = next.getVideoTracks()[0];
    if (nextVideo) {
      nextVideo.contentHint = profile.hint;
      nextVideo.addEventListener("ended", onStreamEnded);
      nextVideo.addEventListener("configurationchange", () => {
        if (currentControlBlockReason() === "not-monitor") revokeAll();
      });
    }
    stream = next;
    $("preview").srcObject = next;
    // 切替先を確定してから全peerを照合する。この後に参加した閲覧者も
    // switchTargetのトラックで開始し、finallyの再照合で不一致を直す。
    current.switchTarget = next;
    const addedIds = await reconcileAllPeers(current);
    for (const viewerId of addedIds) {
      // 音声senderが無かった場合は追加済み。再ネゴシエーションする
      // （ICE再起動中ならanswer後に繰り延べられる）。
      const peer = current.peers.get(viewerId);
      if (peer && session === current) peerMeta.get(peer)?.requestRenegotiation?.();
    }
    for (const track of oldStream.getTracks()) {
      track.removeEventListener("ended", onStreamEnded);
      track.stop();
    }
    if (session !== current) return;
    if (currentControlBlockReason() === "not-monitor" && current.grants.size) revokeAll();
    updateControlChecklist();
    clearBanner();
  } catch (error) {
    if (session !== current) return;
    // キャンセル時は元の配信へ戻す（切替中に参加した閲覧者含む全員へ）
    current.switchTarget = oldStream;
    const addedIds = await reconcileAllPeers(current);
    for (const viewerId of addedIds) {
      const peer = current.peers.get(viewerId);
      if (peer && session === current) peerMeta.get(peer)?.requestRenegotiation?.();
    }
    if (error.name !== "NotAllowedError") {
      showBanner(`配信を切り替えられませんでした: ${error.message}`);
    }
  } finally {
    if (session === current) {
      // 適用ループ終了後・黒トラック停止前に参加した閲覧者も含め、
      // 不一致を最後に再適用してからブラックアウトを解除する。
      // この照合中に参加した閲覧者はswitchTargetで開始するため
      // 停止済み黒トラックのまま固まらない。
      if (!current.switchTarget) current.switchTarget = stream;
      try {
        const addedIds = await reconcileAllPeers(current);
        for (const viewerId of addedIds) {
          const peer = current.peers.get(viewerId);
          if (peer && session === current) peerMeta.get(peer)?.requestRenegotiation?.();
        }
      } catch (error) {
        console.warn("切替完了後のトラック照合に失敗しました。", error);
      }
    }
    current.switchTarget = null;
    current.blackTrack = null;
    current.blackout = false;
    blackTrack.stop();
    switching = false;
    if (session === current) {
      for (const id of current.peers.keys()) sendControl(id, { t: "blackout", on: false });
    }
    button.disabled = false;
  }
}

async function start() {
  if (starting || session) return;
  starting = true;
  try {
    await startInner();
  } finally {
    starting = false;
  }
}

async function startInner() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showBanner("このブラウザーは画面共有に対応していません。パソコンの最新ブラウザーをお試しください。");
    return;
  }
  if (!window.isSecureContext) {
    showBanner("画面共有には信頼済みHTTPS接続が必要です。HTTPSのURLで開き直してください（localhostを除く）。");
    return;
  }

  clearBanner();
  const pin = $("pin-input").value.trim();
  if (pin && !/^\d{6,8}$/.test(pin)) {
    showBanner("PINは6〜8桁の数字にしてください");
    return;
  }

  const button = $("start-btn");
  button.disabled = true;
  const profile = profiles[$("quality").value];
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: profile.fps, max: profile.fps },
        displaySurface: "monitor",
        cursor: "always",
      },
      audio: $("audio-input").checked
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        : false,
      systemAudio: "include",
      surfaceSwitching: "include",
    });
  } catch (error) {
    const message = error.name === "NotAllowedError"
      ? "画面共有がキャンセルされたか、ブラウザーで許可されませんでした。"
      : `画面共有を開始できませんでした: ${error.message}`;
    showBanner(message);
    button.disabled = false;
    return;
  }

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack) {
    videoTrack.contentHint = profile.hint;
    videoTrack.addEventListener("ended", onStreamEnded);
  }
  $("preview").srcObject = stream;

  try {
    const info = await api("/api/host", { pin });
    session = {
      room: info.room,
      token: info.token,
      peers: new Map(),
      pendingCandidates: new Map(),
      profile,
      events: null,
      pinConfigured: Boolean(pin),
      controlEnabled: false,
      grants: new Map(), // viewer -> {scopes, expiresAt, gen}（H4権限分離・30分失効）
      grantGen: 0,
      pendingRequests: new Set(),
      viewerInfo: new Map(),
      channels: new Map(),
      signalQueues: new Map(),
      sendQueues: new Map(),
      requestCooldownUntil: new Map(),
      blackout: false,
      blackTrack: null,
      switchTarget: null,
      agentHello: false,
      agentScopesCapable: null,
      agentConnected: false,
      agentState: "none",
      agentSocket: null,
      agentSocketOpen: false,
      agentPaired: false,
      agentReconnectTimer: 0,
      agentToken: "",
      displays: [],
      monitorTimer: 0,
    };
    updateControlUi();
    connectAgent();
    const videoTrack = stream.getVideoTracks()[0];
    session.monitorTimer = window.setInterval(() => {
      expireGrants();
      if (currentControlBlockReason() === "not-monitor" && session.grants.size) revokeAll();
      updateControlChecklist();
    }, 500);
    videoTrack?.addEventListener("configurationchange", () => {
      if (currentControlBlockReason() === "not-monitor") revokeAll();
    });
    const url = `${await baseOrigin()}/join.html?room=${info.room}`;
    $("room-code").textContent = info.room.replace(/(\d{3})(\d{3})/, "$1 $2");
    $("join-url").href = url;
    $("join-url").textContent = url;
    $("pin-show").textContent = pin
      ? "閲覧には設定したPINが必要です"
      : "PINなし: 部屋番号を知っている人は閲覧できます";
    $("setup-card").classList.add("hidden");
    $("transfer-panel").classList.remove("hidden");
    updateCount();
    $("pin-input").value = "";
    connectEvents();
    if (new URL(url).protocol !== "https:") {
      showBanner("閲覧端末で映像を見るには信頼済みHTTPS接続が必要です。TLS_CERT_PATHとTLS_KEY_PATHを設定して起動してください。", "ok");
    } else if ($("audio-input").checked && stream.getAudioTracks().length === 0) {
      showBanner("音声を取得できませんでした。共有ダイアログで「システム音声を共有」を選択してください。", "ok");
    }
  } catch (error) {
    // セッション作成後の例外でも後始末して再試行可能にする。
    if (session) stop();
    else {
      stream?.getTracks().forEach((track) => track.stop());
      stream = null;
      $("preview").srcObject = null;
      button.disabled = false;
    }
    showBanner(error.message || "共有用の部屋を作成できませんでした。再試行できます。");
  }
}

function stop() {
  if (session) {
    revokeAll();
    const closing = session;
    window.clearTimeout(closing.agentReconnectTimer);
    closing.agentSocket?.close();
    session = null;
    window.clearInterval(closing.monitorTimer);
    closing.events?.close();
    closing.peers.forEach((peer) => peer.close());
    navigator.sendBeacon?.(
      "/api/close",
      new Blob([JSON.stringify({ room: closing.room, id: "host", token: closing.token })], {
        type: "application/json",
      }),
    );
  }
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
  $("preview").srcObject = null;
  $("transfer-panel").classList.add("hidden");
  $("setup-card").classList.remove("hidden");
  $("start-btn").disabled = false;
  $("pin-input").value = "";
  $("agent-code-input").value = "";
  $("control-switch").checked = false;
  $("control-switch").disabled = true;
  $("control-hint").textContent = "操作許可にはPINが必要です。";
  $("control-indicator").classList.add("hidden");
  $("viewer-resolutions").replaceChildren();
  if ($("control-dialog").open) $("control-dialog").close();
  clearBanner();
}

$("start-form").addEventListener("submit", (event) => { event.preventDefault(); start(); });
$("pin-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); start(); }
});
$("agent-code-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); $("agent-pair-submit").click(); }
});
// 全入力Enter確定: scopeチェックボックスでは承認ボタンへフォーカスを移す
// （誤承認防止のため即承認はしない）。select/checkboxでもEnterで開始。
for (const id of ["scope-mouse", "scope-keyboard", "scope-system"]) {
  $(id).addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); $("control-approve").focus(); }
  });
}
$("control-switch").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); $("control-switch").click(); }
});
for (const id of ["quality", "audio-input"]) {
  $(id)?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); start(); }
  });
}
$("stop-btn").addEventListener("click", stop);
$("switch-btn").addEventListener("click", switchStream);
$("control-switch").addEventListener("change", () => {
  if (!session) return;
  session.controlEnabled = $("control-switch").checked && session.pinConfigured;
  if (!session.controlEnabled) revokeAll();
  updateControlUi();
});
$("control-approve").addEventListener("click", () => approveControlRequest(true));
$("control-deny").addEventListener("click", () => approveControlRequest(false));
$("control-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  approveControlRequest(false);
});
$("agent-pair-btn").addEventListener("click", () => {
  $("agent-code-input").value = "";
  $("agent-dialog").showModal();
});
$("agent-pair-cancel").addEventListener("click", () => $("agent-dialog").close());
$("agent-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const code = $("agent-code-input").value.replace(/\D/g, "").slice(0, 6);
  if (!/^\d{6}$/.test(code)) {
    showBanner("ペアリングコードは6桁で入力してください。");
    return;
  }
  $("agent-code-input").value = "";
  if (!sendPairRequest(code)) {
    showBanner("エージェントに接続できません。エージェントを起動してください。");
    return;
  }
  $("agent-dialog").close();
});
$("copy-btn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("join-url").href);
    showBanner("閲覧リンクをコピーしました。", "ok");
  } catch (error) {
    console.warn("閲覧リンクをコピーできませんでした。", error);
    showBanner("コピーできませんでした。閲覧リンクを手動でコピーしてください。");
  }
});
window.addEventListener("pagehide", stop);
