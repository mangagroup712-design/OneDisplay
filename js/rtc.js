// OneDisplay 共通: WebRTC設定とSDP調整
export const RTC_CONFIG = {
  iceServers: [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] },
  ],
  bundlePolicy: "max-bundle",
};

// Opusを高音質(ステレオ・高ビットレート・FEC)にする
export function tuneSdp(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/);
  if (!m) return sdp;
  const pt = m[1];
  const extra = "stereo=1;sprop-stereo=1;maxaveragebitrate=256000;useinbandfec=1;usedtx=0;minptime=10";
  const re = new RegExp(`(a=fmtp:${pt} )(.*)`);
  if (re.test(sdp)) return sdp.replace(re, (_, a, b) => `${a}${b.replace(/;?(stereo|sprop-stereo|maxaveragebitrate|useinbandfec|usedtx|minptime)=[^;]*/g, "").replace(/^;/, "")};${extra}`);
  return sdp.replace(`a=rtpmap:${pt} opus/48000/2`, `a=rtpmap:${pt} opus/48000/2\r\na=fmtp:${pt} ${extra}`);
}

export async function api(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let res;
  try {
    res = await fetch(path, body === undefined
      ? { signal: controller.signal }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `エラー (${res.status})`);
  return data;
}
