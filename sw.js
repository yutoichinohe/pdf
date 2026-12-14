// オフラインでも起動できるようにするためのキャッシュ。
// 起動は手元のキャッシュから即座に行い、裏で新しい版を確認する。
// アプリ本体が変わっていたら画面に知らせ、タップで新しい版に切り替える。
// VERSION は publish.sh が公開のたびに書き換える。sw.js が変わることで、端末側が新しい版を確実に取り込む
const VERSION = '20261214-1607';
const CACHE = 'pdf-reader-' + VERSION;
// 中身を比べて更新を知らせる対象（アプリ本体）
const WATCH = /(\/|index\.html|app\.js|style\.css)$/;
const CORE = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './vendor/pdf.min.mjs',
  './vendor/pdf.worker.min.mjs',
  './vendor/wasm/jbig2.wasm',
  './vendor/wasm/jbig2_nowasm_fallback.js',
  './vendor/wasm/openjpeg.wasm',
  './vendor/wasm/openjpeg_nowasm_fallback.js',
  './vendor/wasm/qcms_bg.wasm',
];

self.addEventListener('install', (e) => {
  // ブラウザのHTTPキャッシュを使わず、必ずサーバーから最新を取る
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(CORE.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function notifyUpdate() {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage({ type: 'update-ready' });
}

// キャッシュを先に返し、裏でネットワークから更新する
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const watched = WATCH.test(url.pathname);
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      const hitCopy = watched && hit ? hit.clone() : null; // 本体を画面に渡す前に比較用の写しを取っておく
      // アプリ本体はブラウザのHTTPキャッシュを使わず、必ずサーバーに確認する
      const netReq = watched ? new Request(url.href, { cache: 'no-cache', credentials: 'same-origin' }) : req;
      const net = fetch(netReq)
        .then(async (res) => {
          if (!res.ok) return res;
          if (hitCopy) {
            const [a, b] = await Promise.all([hitCopy.text(), res.clone().text()]);
            if (a !== b) { await cache.put(req, res.clone()); await notifyUpdate(); return res; }
          }
          await cache.put(req, res.clone());
          return res;
        })
        .catch(() => null);
      if (hit) { e.waitUntil(net); return hit; }
      return (await net) || new Response('offline', { status: 503 });
    })
  );
});

// 画面から版の番号を聞かれたら答える
self.addEventListener('message', (e) => {
  if (e.data?.type === 'version') e.source?.postMessage({ type: 'version', version: VERSION });
});
