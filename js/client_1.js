import { RTC_CONFIG, tuneSdp, api } from "./rtc.js";

const $ = (id) => document.getElementById(id);
const banner = $("banner");
const profiles = {
  quality: { bitrate: 20_000_000, fps: 60, hint: "detail" },
  balanced: { bitrate: 10_000_000, fps: 60, hint: "motion" },
  latency: { bitrate: 5_000_000, fps: 60, hint: "motion" },
};

let stream = null;
let session = null;

function showBanner(message, kind = "error") {
  banner.textContent = message;
  banner.className = `banner ${kind}`;
}

function clearBanner() {
  banner.classList.add("hidden");
}

async function baseOrigin() {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
    return location.origin;
  }
  try {
    const { ips } = await api("/api/info");
    if (ips[0]) {
      return `${location.protocol}//${ips[0]}${location.port ? `:${location.port}` : ""}`;
    }
  } catch (error) {
    console.warn("LANアドレスを取得できませんでした。", error);
  }
  return location.origin;
}

function updateCount() {
  $("viewer-count").textContent = `視聴者: ${session?.peers.size ?? 0}人`;
}

function send(to, data) {
  if (!session) return;
  api("/api/signal", {
    room: session.room,
    id: "host",
    token: session.token,
    to,
    data,
  }).catch((error) => {
    console.warn("接続情報を送信できませんでした。", error);
    if (session) showBanner("閲覧端末への接続情報の送信に失敗しました。再接続してください。");
  });
}

function connectEvents() {
  const { room, token } = session;
  const events = new EventSource(`/api/events?room=${encodeURIComponent(room)}&id=host&token=${encodeURIComponent(token)}`);
  session.events = events;
  events.onmessage = async (event) => {
    const message = JSON.parse(event.data);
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
      if (peer) await receiveSignal(message.from, peer, message.data);
    }
  };
  events.onerror = () => {
    if (session) showBanner("接続サーバーとの通信を復旧しています…", "ok");
  };
}

async function receiveSignal(id, peer, data) {
  try {
    if (data.sdp) {
      await peer.setRemoteDescription(data.sdp);
      const pending = session.pendingCandidates.get(id) ?? [];
      session.pendingCandidates.delete(id);
      for (const candidate of pending) await peer.addIceCandidate(candidate);
      if (data.sdp.type === "answer") {
        clearBanner();
      }
    } else if (data.candidate) {
      if (peer.remoteDescription) await peer.addIceCandidate(data.candidate);
      else session.pendingCandidates.set(id, [...(session.pendingCandidates.get(id) ?? []), data.candidate]);
    }
  } catch (error) {
    console.warn("WebRTC接続情報を適用できませんでした。", error);
    showBanner("接続情報を処理できませんでした。両方の端末で接続し直してください。");
  }
}

async function addViewer(id) {
  removeViewer(id);
  const peer = new RTCPeerConnection(RTC_CONFIG);
  session.peers.set(id, peer);
  updateCount();
  peer.onicecandidate = (event) => {
    if (event.candidate) send(id, { candidate: event.candidate });
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === "connected") clearBanner();
    if (["failed", "closed"].includes(peer.connectionState)) removeViewer(id);
  };

  for (const track of stream.getTracks()) {
    const sender = peer.addTrack(track, stream);
    const profile = session.profile;
    const parameters = sender.getParameters();
    parameters.encodings = parameters.encodings?.length ? parameters.encodings : [{}];
    if (track.kind === "video") {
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
      console.warn(`${track.kind}の配信設定を適用できませんでした。`, error);
    }
  }

  const offer = await peer.createOffer();
  offer.sdp = tuneSdp(offer.sdp);
  await peer.setLocalDescription(offer);
  send(id, { sdp: peer.localDescription });
}

function removeViewer(id) {
  const peer = session?.peers.get(id);
  if (!peer) return;
  peer.close();
  session.peers.delete(id);
  session.pendingCandidates.delete(id);
  updateCount();
}

async function start() {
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
        width: { ideal: 3840 },
        height: { ideal: 2160 },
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
    videoTrack.addEventListener("ended", stop, { once: true });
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
    };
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
    connectEvents();
    if (new URL(url).protocol !== "https:") {
      showBanner("閲覧端末で映像を見るには信頼済みHTTPS接続が必要です。TLS_CERT_PATHとTLS_KEY_PATHを設定して起動してください。", "ok");
    } else if ($("audio-input").checked && stream.getAudioTracks().length === 0) {
      showBanner("音声を取得できませんでした。共有ダイアログで「システム音声を共有」を選択してください。", "ok");
    }
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    stream = null;
    $("preview").srcObject = null;
    showBanner(error.message || "共有用の部屋を作成できませんでした。");
    button.disabled = false;
  }
}

function stop() {
  if (session) {
    const closing = session;
    session = null;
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
  clearBanner();
}

$("start-btn").addEventListener("click", start);
$("stop-btn").addEventListener("click", stop);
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
