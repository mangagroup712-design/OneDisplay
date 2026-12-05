const button = document.getElementById("check-browser");
const result = document.getElementById("browser-result");

button.addEventListener("click", () => {
  const secure = window.isSecureContext;
  const screenCapture = typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const webRtc = typeof window.RTCPeerConnection === "function";
  const checks = [
    { label: "安全な接続（HTTPS/localhost）", ok: secure },
    { label: "画面共有API", ok: screenCapture },
    { label: "WebRTC映像・音声通信", ok: webRtc },
  ];
  const ready = checks.every((check) => check.ok);
  const summary = document.createElement("strong");
  summary.textContent = ready
    ? "基本機能に対応しています。画面共有を開始して動作を確認してください。"
    : "この環境では画面共有を開始できません。HTTPSと最新のデスクトップブラウザーを確認してください。";
  const list = document.createElement("ul");
  for (const check of checks) {
    const item = document.createElement("li");
    item.className = check.ok ? "check-pass" : "check-fail";
    item.textContent = `${check.ok ? "対応" : "未対応"}: ${check.label}`;
    list.append(item);
  }
  const note = document.createElement("p");
  note.textContent = "この確認では許可ダイアログを出しません。音声はOS・選んだ共有範囲によって利用できない場合があります。";
  result.replaceChildren(summary, list, note);
  result.classList.remove("hidden");
});
