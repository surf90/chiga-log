// Service Worker 登録。
// 新しい SW に切り替わってもページは再読み込みしない。HTML はネットワーク優先、
// CSS/JS は ?v= 付き URL で取るため、表示中のページは既に新版で動いている。
// 以前は切り替え時に reload しており、更新後の初回訪問がまるごと二重読み込みに
// なって、低速回線で白い画面が数秒延びていた（2026-12-23）。
(function () {
  if (!("serviceWorker" in navigator)) return;
  const swUrl = document.currentScript?.dataset?.swUrl || "./sw.js";
  const scope = document.currentScript?.dataset?.scope || "./";
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register(swUrl, { scope })
      .catch((err) => console.error("SW登録失敗:", err));
  });
})();
