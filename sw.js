const VERSION = "v50";
const CACHE = `onedisplay-${VERSION}`;
const SHELL = [
  "/", "/client.html", "/join.html", "/faq.html", "/404.html",
  "/css/main.css", "/js/client.js", "/js/join.js", "/js/faq.js", "/js/rtc.js", "/js/pwa.js", "/js/control.js",
  "/manifest.json", "/favicon.ico", "/icon.svg", "/404.png",
];
const RUNTIME_ORIGINS = [];

// リダイレクト済みレスポンスは、ナビゲーションで返すと拒否されるので作り直す
const clean = async (res) =>
  res.redirected
    ? new Response(await res.blob(), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    : res;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 必須シェル（HTML/JS/CSS）が欠けたらinstallを失敗させ、
    // 壊れたキャッシュで起動しない。任意素材は失敗を許す。
    const critical = SHELL.filter((path) => /\.(?:html|js|css)$/.test(path) || path === "/");
    await Promise.all(critical.map(async (path) => {
      const res = await fetch(path, { cache: "reload" });
      if (!res.ok) throw new Error(`shell fetch failed: ${path}`);
      await cache.put(path, await clean(res));
    }));
    await Promise.allSettled(SHELL.filter((path) => !critical.includes(path)).map(async (path) => {
      const res = await fetch(path, { cache: "reload" });
      if (res.ok) await cache.put(path, await clean(res));
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith("onedisplay-") && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// キャッシュキーはクエリを落として正規化する。部屋番号付きURL
// （/join.html?room=…）をそのままキーにすると、部屋番号がキャッシュに
// 残り続ける上、クエリ違いでシェルが重複する。
function cacheKey(request) {
  const url = new URL(request.url);
  url.search = "";
  url.hash = "";
  return url.href;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  const key = cacheKey(request);
  try {
    const res = await fetch(request);
    if (res.ok) {
      await cache.put(key, (await clean(res)).clone());
      return res;
    }
    // 404/500をそのまま返すと、キャッシュ済みシェルがあるのに
    // エラーページで起動してしまう。ヒット時はキャッシュを使う。
    // ヒットしなければ元のエラー応答を返す（未知パスの404を隠さない）。
    const hit = await cache.match(key);
    return hit || res;
  } catch {
    const hit = await cache.match(key);
    if (hit) return hit;
    // 未知パスの遷移をトップで誤魔化さず404を返す。
    if (request.mode === "navigate") {
      const notFound = await cache.match("/404.html");
      if (notFound) return new Response(await notFound.blob(), { status: 404, headers: notFound.headers });
    }
    return (await cache.match("/")) || Response.error();
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const key = cacheKey(request);
  const hit = await cache.match(key);
  const update = fetch(request)
    .then(async (res) => {
      if (res.ok) await cache.put(key, (await clean(res)).clone());
      return res;
    })
    .catch(() => hit);
  return hit || update;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("range")) return;
  const requestUrl = new URL(req.url);
  if (requestUrl.pathname.startsWith("/api/")) return;
  if (requestUrl.origin !== self.location.origin && !RUNTIME_ORIGINS.includes(requestUrl.origin)) return;

  // HTML/JS/CSSは常にネットワーク優先。旧JSと新HTMLのような
  // バージョン混在で画面が映らなくなる事故を防ぐ（オフライン時はキャッシュ）。
  const isCode = /\.(?:html|js|css)$/.test(requestUrl.pathname);
  event.respondWith(
    req.mode === "navigate" || isCode ? networkFirst(req) : staleWhileRevalidate(req),
  );
});