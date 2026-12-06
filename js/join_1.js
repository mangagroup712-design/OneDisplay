import { RTC_CONFIG, tuneSdp, api } from "./rtc.js";

const $ = (id) => document.getElementById(id);
const banner = $("banner");
const video = $("screen");
const params = new URLSearchParams(location.search);

let connection = null;
let remoteStream = null;
let statsTimer = 0;
let lastStats = null;

function showBanner(message, kind = "error") {
  banner.textContent = message;
  banner.className = `banner ${kind}`;
}

function clearBanner() {
  banner.classList.add("hidden");
}

function setStatus(message) {
  $("status").textContent = message;
}

async function checkRoom() {
  const room = $("room-input").value.replace(/\D/g, "").slice(0, 6);
  $("room-input").value = room;
  $("pin-field").classList.add("hidden");
  if (room.length !== 6) return;
  try {
    const result = await api(`/api/room?room=${encodeURIComponent(room)}`);
    if (!result.exists) {
      showBanner("部屋が見つかりません。共有側で新しい部屋を作成してください。");
      return;
    }
    $("pin-field").classList.toggle("hidden", !result.pinRequired);
    clearBanner();
  } catch (error) {
    showBanner(error.message || "部屋を確認できませんでした。");
  }
}

function send(data) {
  if (!connection) return;
  api("/api/signal", {
    room: connection.room,
    id: connection.id,
    token: connection.token,
    data,
  }).catch((error) => {
    console.warn("接続情報を送信できませんでした。", error);
    if (connection) showBanner("接続情報を送信できませんでした。接続し直してください。");
  });
}

async function receiveSignal(peer, data) {
  try {
    if (data.sdp) {
      await peer.setRemoteDescription(data.sdp);
      const pending = connection.pendingCandidates.splice(0);
      for (const candidate of pending) await peer.addIceCandidate(candidate);
      if (data.sdp.type === "offer") {
        const answer = await peer.createAnswer();
        answer.sdp = tuneSdp(answer.sdp);
        await peer.setLocalDescription(answer);
        send({ sdp: peer.localDescription });
      }
    } else if (data.candidate) {
      if (peer.remoteDescription) await peer.addIceCandidate(data.candidate);
      else connection.pendingCandidates.push(data.candidate);
    }
  } catch (error) {
    console.error("WebRTC接続情報を処理できませんでした。", error);
    showBanner("共有側との接続に失敗しました。部屋番号とPINを確認して再接続してください。");
    setStatus("接続に失敗しました");
  }
}

function updateStats() {
  const peer = connection?.peer;
  if (!peer || peer.connectionState !== "connected") return;
  peer.getStats().then((report) => {
    let bytes = 0;
    let framesPerSecond = 0;
    for (const stat of report.values()) {
      if (stat.type === "inbound-rtp" && stat.kind === "video" && !stat.isRemote) {
        bytes += stat.bytesReceived ?? 0;
        framesPerSecond = stat.framesPerSecond ?? framesPerSecond;
      }
    }
    const now = performance.now();
    if (lastStats) {
      const kbps = Math.max(0, ((bytes - lastStats.bytes) * 8) / (now - lastStats.time));
      $("stats").textContent = `${kbps.toFixed(0)} kbps · ${framesPerSecond.toFixed(0)} fps`;
    }
    lastStats = { bytes, time: now };
  }).catch((error) => {
    console.warn("受信統計を取得できませんでした。", error);
  });
}

async function join() {
  clearBanner();
  if (!window.isSecureContext) {
    showBanner("閲覧には信頼済みHTTPS接続が必要です。HTTPSのURLで開き直してください（localhostを除く）。");
    return;
  }
  if (typeof RTCPeerConnection !== "function") {
    showBanner("このブラウザーはWebRTCに対応していません。最新のデスクトップブラウザーをお試しください。");
    return;
  }
  const room = $("room-input").value.replace(/\D/g, "").slice(0, 6);
  const pin = $("pin-input").value.trim();
  if (room.length !== 6) {
    showBanner("部屋番号を6桁で入力してください。");
    return;
  }

  const button = $("join-btn");
  button.disabled = true;
  try {
    const result = await api("/api/join", { room, pin });
    connection = {
      room,
      id: result.id,
      token: result.token,
      peer: new RTCPeerConnection(RTC_CONFIG),
      events: null,
      pendingCandidates: [],
    };
    const peer = connection.peer;
    peer.onicecandidate = (event) => {
      if (event.candidate) send({ candidate: event.candidate });
    };
    peer.ontrack = (event) => {
      if (event.streams[0]) {
        remoteStream = event.streams[0];
      } else {
        remoteStream ??= new MediaStream();
        remoteStream.addTrack(event.track);
      }
      video.srcObject = remoteStream;
      if (event.track.kind === "audio") $("unmute-btn").classList.remove("hidden");
      setStatus("映像を受信しています");
      video.play().catch(() => {
        showBanner("再生がブロックされました。画面をタップして再生してください。", "ok");
      });
    };
    peer.onconnectionstatechange = () => {
      if (!connection || connection.peer !== peer) return;
      if (peer.connectionState === "connected") {
        setStatus("接続しました");
        clearBanner();
        window.clearInterval(statsTimer);
        statsTimer = window.setInterval(updateStats, 1500);
      } else if (peer.connectionState === "disconnected") {
        setStatus("接続が不安定です。再接続しています…");
      } else if (peer.connectionState === "failed") {
        setStatus("接続できませんでした");
        showBanner("端末間の接続に失敗しました。同じWi-Fiに接続していることを確認してください。");
      }
    };

    connection.events = new EventSource(
      `/api/events?room=${encodeURIComponent(room)}&id=${encodeURIComponent(result.id)}&token=${encodeURIComponent(result.token)}`,
    );
    connection.events.onmessage = async (event) => {
      const message = JSON.parse(event.data);
      if (message.type === "signal") await receiveSignal(peer, message.data);
      else if (message.type === "ended") {
        setStatus("共有が終了しました");
        leave(false);
      }
    };
    connection.events.onerror = () => {
      if (connection) showBanner("接続サーバーとの通信を復旧しています…", "ok");
    };

    $("join-card").classList.add("hidden");
    $("viewer-panel").classList.remove("hidden");
    setStatus("共有側からの映像を待っています…");
  } catch (error) {
    showBanner(error.message || "部屋に接続できませんでした。");
  } finally {
    button.disabled = false;
  }
}

function leave(notify = true) {
  window.clearInterval(statsTimer);
  statsTimer = 0;
  const current = connection;
  connection = null;
  current?.events?.close();
  current?.peer.close();
  if (notify && current) {
    api("/api/close", {
      room: current.room,
      id: current.id,
      token: current.token,
    }).catch((error) => console.warn("退出を通知できませんでした。", error));
  }
  video.pause();
  video.srcObject = null;
  video.muted = true;
  remoteStream = null;
  $("unmute-btn").classList.add("hidden");
  $("viewer-panel").classList.add("hidden");
  $("join-card").classList.remove("hidden");
  $("stats").textContent = "";
  lastStats = null;
  if (notify) clearBanner();
}

$("room-input").addEventListener("input", () => {
  $("room-input").value = $("room-input").value.replace(/\D/g, "").slice(0, 6);
});
$("room-input").addEventListener("blur", checkRoom);
$("join-btn").addEventListener("click", join);
$("leave-btn").addEventListener("click", () => leave());
$("unmute-btn").addEventListener("click", async () => {
  video.muted = false;
  try {
    await video.play();
    $("unmute-btn").classList.add("hidden");
  } catch (error) {
    showBanner(`音声を再生できませんでした: ${error.message}`);
  }
});
$("fs-btn").addEventListener("click", async () => {
  try {
    if (!document.fullscreenElement) await video.requestFullscreen();
    else await document.exitFullscreen();
  } catch (error) {
    showBanner(`全画面表示にできませんでした: ${error.message}`);
  }
});
window.addEventListener("pagehide", () => leave());

if (params.get("room")) {
  $("room-input").value = params.get("room").replace(/\D/g, "").slice(0, 6);
  checkRoom();
}
