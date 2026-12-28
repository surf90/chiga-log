const CACHE_NAME = "chigalog-v32";
const BASE = self.location.pathname.replace(/sw\.js$/, "");
const ASSETS = [
  BASE,
  BASE + "index.html",
  // index.html と同じ ?v= 付き URL で持つ（caches.match はクエリも照合する）
  BASE + "assets/css/style.min.css?v=12",
  BASE + "assets/js/app.min.js?v=10",
  // defer スクリプトは全部そろうまで DOMContentLoaded（データ取得の開始）を
  // 待たせるので、登録用の小さなファイルも保存しておく。
  BASE + "assets/js/sw-register.js?v=2",
  BASE + "assets/vendor/chart.umd.min.js",
];

// HTML のネットワーク応答を待つ上限。電波が弱いと応答まで数秒かかり、その間は
// 白い画面のままになる。これを過ぎたら保存済みの骨組みを先に出す。
const SHELL_TIMEOUT_MS = 700;

// 数値タイルのデータ。ページ遷移と同時に取り始め、HTML を待つ時間と重ねる。
const PREFETCH_PATH = BASE + "data/weather_marine.json";
// 先読みを使ってよい時間。過ぎたら使わずに取り直す（原則1）。
const PREFETCH_MAX_AGE_MS = 15000;
let prefetched = null;

function startPrefetch() {
  const entry = { at: Date.now(), response: fetch(PREFETCH_PATH) };
  // 失敗は使う側で通常の取得へ切り替える。未使用でも例外を残さない。
  entry.response.catch(() => {});
  prefetched = entry;
}

/** 先読みがあれば1回だけ使い、無い・古い・失敗なら通常どおり取得する。 */
async function fetchData(request) {
  const entry = prefetched;
  // 手動更新（cache: "reload"）には先読みを使わない。
  if (
    entry &&
    request.cache !== "reload" &&
    new URL(request.url).pathname === PREFETCH_PATH
  ) {
    prefetched = null;
    if (Date.now() - entry.at < PREFETCH_MAX_AGE_MS) {
      const res = await entry.response.catch(() => null);
      if (res && res.ok) return res;
    }
  }
  return fetch(request);
}

/**
 * トップページの HTML を返す。ネットワーク優先だが、SHELL_TIMEOUT_MS を過ぎたら
 * 保存済みの HTML で先に表示する。HTML に観測値・予報値は含まれず、データは
 * 表示後に必ずネットワークから取るため、古い値を最新に見せることはない（原則1）。
 * 遅れて届いた HTML も保存し、次回の表示に使う。
 */
async function respondShell(e) {
  const shellUrl = BASE + "index.html";
  const network = fetch(e.request).then((res) => {
    if (res && res.status === 200 && res.type === "basic") {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE_NAME).then((c) => c.put(shellUrl, copy)));
    }
    return res;
  });
  // 先に骨組みを返した後も取得・保存を続ける。失敗はここで握り、下で扱う。
  const settled = network.catch(() => null);
  e.waitUntil(settled);
  const timeout = new Promise((r) => setTimeout(r, SHELL_TIMEOUT_MS, null));
  const quick = await Promise.race([settled, timeout]);
  if (quick) return quick;
  return (
    (await caches.match(shellUrl)) ||
    (await settled) ||
    new Response("", { status: 504, statusText: "offline" })
  );
}

/**
 * 骨組みを事前保存する。site-config.js は ?v= を Jekyll が作るため ASSETS に
 * 書けない。保存した index.html から URL を読み取って加える。これが無いと
 * 2回目の訪問で設定を取り直し、データ取得の開始が1往復ぶん遅れる。
 */
async function precache() {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(ASSETS);
  const html = await (await cache.match(BASE + "index.html")).text();
  const config = html.match(/src="([^"]*\/site-config\.js[^"]*)"/);
  // 失敗しても登録は成立させる（設定は通常の経路でも取得・保存される）。
  if (config) await cache.add(config[1]).catch(() => {});
}

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(precache());
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)),
        ),
      ),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  // 前方一致で判定すると同一オリジンを接頭辞に持つ別ドメイン
  // (例: https://example.github.io.attacker.test/) まで自オリジン扱いに
  // なるため、URLを解析してオリジンを厳密比較する。
  let url;
  try {
    url = new URL(e.request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // データJSON(?t=, ?d= 等のキャッシュバスター付き)はネットワーク優先。
  // 成功レスポンスはクエリを除いた正規URLへ1件だけ退避し、オフライン時に返す。
  // リクエストURLをそのままキーにすると、時間ごとに変わるキャッシュバスターの
  // 数だけエントリが増え続けるため、検索パラメータを保存キーに含めない。
  if (url.pathname.startsWith(BASE + "data/")) {
    const fallbackUrl = new URL(url.pathname, self.location.origin).href;
    e.respondWith(
      fetchData(e.request)
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            e.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put(fallbackUrl, copy)),
            );
          }
          return res;
        })
        .catch(
          async () =>
            (await caches.match(fallbackUrl)) ||
            new Response("", { status: 504, statusText: "offline" }),
        ),
    );
    return;
  }

  // トップページ：ネットワーク優先・待ち時間に上限あり（respondShell 参照）。
  if (
    e.request.mode === "navigate" &&
    (url.pathname === BASE || url.pathname === BASE + "index.html")
  ) {
    startPrefetch();
    // waitUntil はイベント処理中に呼ぶ必要があるため、同期的に開始する。
    e.respondWith(respondShell(e));
    return;
  }

  // それ以外のページ遷移：オフライン時だけ App Shell(index.html) を返す。
  if (e.request.mode === "navigate") {
    e.respondWith(
      fetch(e.request).catch(
        async () =>
          (await caches.match(BASE + "index.html")) ||
          new Response("", { status: 504, statusText: "offline" }),
      ),
    );
    return;
  }

  // 静的アセット：Stale-While-Revalidate。
  // キャッシュがあれば即返して描画をブロックせず(原則2)、裏で再取得して次回に反映する。
  // Cache-First のままだと minify.yml が更新した style.min.css / app.min.js が
  // CACHE_NAME を手で上げるまで永久に古いまま配信され、修正が届かなかった。
  // index.html は URL 不変・クエリ無しで参照されるため、この経路以外に更新手段がない。
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const network = fetch(e.request)
        .then((res) => {
          if (res && res.status === 200 && res.type === "basic") {
            const copy = res.clone();
            e.waitUntil(
              caches.open(CACHE_NAME).then((c) => c.put(e.request, copy)),
            );
          }
          return res;
        })
        .catch(
          () => hit || new Response("", { status: 504, statusText: "offline" }),
        );
      // キャッシュ命中時は応答後も裏で再取得・保存が続く。waitUntil で
      // 延命しないと SW が先に停止し、更新版がキャッシュに入らないことがある
      // （延命中なので上の then 内の waitUntil も呼べる）。
      if (hit) e.waitUntil(network);
      return hit || network;
    }),
  );
});
