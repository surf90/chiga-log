// ============================================================
// ちがログ フロントエンドアプリ
//
// セクション構成:
//   0. 定数 / モジュール状態
//   1. キャッシュヘルパー (sessionStorage/localStorage 統合)
//   2. ユーティリティ (風向き、JST日付など)
//   3. チャート共通 (X軸構築、スクロール同期、Nowライン)
//   4. 潮汐 (calculateTide, fetchTideExtremes, drawTideChart)
//   5. 波 (fetchWaveGuidance, drawWaveCombinedChart)
//   6. 警報・注意報 / 熱中症情報 (fetchJmaWarning, fetchHeatstrokeAlert)
//   7. 天気予報 (fetchJmaForecast)
//   8. 風予報 (fetchWindForecast)
//   9. 統合フェッチ (fetchWeatherData)
//  10. ダークモード追従
//  11. DOMイベントバインド (onclick除去後の置換)
// ============================================================

// ─── 0. 定数 / モジュール状態 ───────────────────────────────
// 地点設定: Jekyll が site-config.js に展開した window.SITE_CONFIG を参照。
// 未定義（生配信・CSP遮断・読込失敗）時は現行リテラルにフォールバックする。
const _cfg = window.SITE_CONFIG || {};
const _cfgJma = _cfg.jma || {};
const WAVE_GUID_AREA = _cfgJma.wave_guid_area ?? "20";
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const STORAGE_PREFIX = "chigalog:v6:";
const _reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

let _isFetching = false;
let _toastShown = false;
let _lastFetchTime = Date.now();

let tideChartInstance = null;
let waveChartInstance = null;
let chartXMin = null;
const CHART_DAYS = 2;
const PX_PER_HOUR = 14;
const CHART_TOTAL_PX = PX_PER_HOUR * 24 * CHART_DAYS;
let chartScrollSynced = false;
let windForecastRange = "";
// 風予報バーの固定上限(m/s)。行ごとの最大値で正規化すると行同士を比較できない。
const WIND_BAR_MAX_MS = 15;
// 波グラフの描画元データ。日付をまたいで原点が動いた場合に、
// 同じ原点で描き直すため保持する（下の drawTideChart 参照）。
let waveChartData = null;

// ─── 1. キャッシュヘルパー ──────────────────────────────────
/**
 * URLからJSONを取得し、指定ストレージにTTL付きでキャッシュする。
 * @param {string} url
 * @param {string} key
 * @param {{store?: 'session'|'local', ttlMs?: number}} [opts]
 */
async function fetchCached(
  url,
  key,
  { store = "session", ttlMs = 30 * 60 * 1000, force = false, timeoutMs } = {},
) {
  // Cookie/サイトデータをブロックした Safari・一部の埋め込みWebView では
  // `window.sessionStorage` の参照自体が SecurityError を投げる。キャッシュは
  // 節約のための付加機能なので、使えない環境では素通しでネットワーク取得する
  // （ここで例外を投げると NOW/MARINE カードが丸ごと「データなし」になる）。
  let storage = null;
  try {
    storage = store === "local" ? localStorage : sessionStorage;
  } catch {
    storage = null;
  }
  // 同オリジン内の他コードとのキー衝突を避けるためプレフィックスを付与する
  key = STORAGE_PREFIX + key;
  let cached = null;
  try {
    cached = storage?.getItem(key) ?? null;
  } catch {
    cached = null;
  }
  // 手動更新(force)時はキャッシュ読み取りをスキップし常に再取得する
  if (!force && cached) {
    try {
      const { data, ts } = JSON.parse(cached);
      // 端末時計が戻された等で ts が未来だと差が負になり、永久に期限切れに
      // ならない。負の経過時間は無効として再取得する。
      const age = Date.now() - ts;
      if (age >= 0 && age < ttlMs) return data;
    } catch {
      try {
        storage.removeItem(key);
      } catch {
        // 削除できなくても次回の取得で上書きされるだけなので無視する
      }
    }
  }
  const res = await fetchWithTimeout(url, {
    force,
    ...(timeoutMs && { timeoutMs }),
  });
  if (!res.ok) {
    // 呼び出し側が「HTTPエラー（ファイル未生成など）」と「通信断・タイムアウト」を
    // 区別できるよう、ステータスを載せて投げる（fetchLiveAmedas 参照）。
    const err = new Error(`fetch failed: ${url}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  try {
    storage?.setItem(key, JSON.stringify({ data, ts: Date.now() }));
  } catch {
    // QuotaExceeded等は無視（取得済みデータはそのまま返す）
  }
  return data;
}

// ─── 1.5 データ鮮度（stale）判定 ──────────────────────────────
// 各データJSONの updated_at / fetchedAt を読み、更新停止や古いデータを
// UI上で明示する（三原則1: 誤読を誘発しない）。閾値は cron 頻度＋余裕で
// データ種別ごとに個別設定（数回のスキップは許容）。
//
// 実測値（アメダス）と予報値では「古い」の意味が違うため、判定軸も分ける。
//   - 実測値: 観測時刻そのものが古い＝表示値が過去のもの。年齢で判定する。
//   - 予報値: 未来の時系列を含むため、生成が数時間前でも表示行は妥当。
//             系列が現在時刻をカバーしているかを主判定にし、年齢は
//             「更新完全停止」の検知用に緩めの値を置く。
//
// 警告の閾値とライブ補完のトリガ閾値は分ける。警告は「利用者に伝える価値が
// あるほど古い」ライン、トリガは「取り直す価値があるか」のラインで、後者の方が
// 短くてよい。同じ値にすると、ライブ取得が使えない環境（CORS遮断・オフライン）で
// 通常運用の cron 間隔でも警告が出続け、かえって誤読を招く（オオカミ少年化）。
const FRESHNESS = {
  marine: 2 * 3600e3, // NOW: アメダス observed_at 基準の警告ライン
  wind: 6 * 3600e3, // wind_forecast: 主判定は系列カバレッジ。これは停止検知用
  seaState: 12 * 3600e3, // 波高/海水温: 同上（hourly系列を持つため緩め）
  forecast: 18 * 3600e3, // forecast: 1日3回(~8h間隔)
  wave: 15 * 3600e3, // wave_guid: 1日3回(~6h間隔)
  warning: 3 * 3600e3, // warning: */30 (fetchedAt基準)
  tide: 30 * 3600e3, // tide_widget: 日次
};

/**
 * データJSONから生成時刻を種別非依存で取り出す（命名揺れ吸収）。
 * updated_at / fetchedAt / observed_at のいずれかを順にフォールバック。
 * @param {object|null|undefined} obj データオブジェクト
 * @returns {string|null} ISO日時文字列、なければ null
 */
function pickTimestamp(obj) {
  return obj?.updated_at ?? obj?.fetchedAt ?? obj?.observed_at ?? null;
}

/**
 * ISO日時文字列を epoch ミリ秒へ変換する。解釈不能なら null。
 * @param {string} s
 * @returns {number|null}
 */
function parseIso(s) {
  if (!s || typeof s !== "string") return null;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * TZ表記が無いISO日時（例: "2026-06-03T00:00"）をJSTとして解釈する。
 * Open-Meteo は timezone=Asia/Tokyo でもオフセットを付けないため、
 * ブラウザTZ依存の解釈になるのを防ぐ。
 * @param {string} s
 * @returns {number|null} epochミリ秒。解釈不能なら null
 */
function parseJstIso(s) {
  if (!s || typeof s !== "string") return null;
  const suffix = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? "" : "+09:00";
  return parseIso(s + suffix);
}

/**
 * 経過ミリ秒を「12分前」「3時間前」「2日前」の日本語表記へ整形する。
 * @param {number} ageMs
 * @returns {string}
 */
function humanAge(ageMs) {
  const min = Math.max(0, Math.floor(ageMs / 60000));
  if (min < 60) return `${min}分前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}時間前`;
  return `${Math.floor(hour / 24)}日前`;
}

/**
 * updated_at と閾値から鮮度情報を返す。
 * @param {string} iso 生成時刻のISO文字列
 * @param {number} thresholdMs 古いと判定する経過ミリ秒
 * @returns {{ms: number|null, ageMs: number|null, isStale: boolean, label: string}}
 */
function freshness(iso, thresholdMs) {
  const ms = parseIso(iso);
  if (ms == null) return { ms: null, ageMs: null, isStale: false, label: "" };
  const ageMs = Date.now() - ms;
  return {
    ms,
    ageMs,
    isStale: ageMs > thresholdMs,
    label: humanAge(ageMs),
  };
}

/**
 * セクション別の stale 注記要素を鮮度に応じて出し分ける。
 * 古い場合のみ「最終更新 X前」を表示、新鮮なら hidden に戻す。
 * @param {string} noteElId 注記要素のid
 * @param {string} iso 生成時刻のISO文字列
 * @param {number} thresholdMs 閾値ミリ秒
 */
function markStale(noteElId, iso, thresholdMs) {
  const el = document.getElementById(noteElId);
  if (!el) return;
  const f = freshness(iso, thresholdMs);
  if (f.isStale) {
    el.textContent = `データが古い可能性（最終更新 ${f.label}）`;
    el.hidden = false;
  } else {
    el.hidden = true;
  }
  setSourceFreshness(el, f.ms, f.isStale);
}

/**
 * 見出し右の出典の横に、データの時刻と鮮度の印を出す。
 * 「● 気象庁 21:40」＝新しい、黄色い「少し古い」＝閾値超え、時刻なし＝不明。
 * 文章の注記（.stale-note）は従来どおり出すので、これは一目で分かる補助。
 * @param {Element} anyInBox セクション内の任意の要素（.weather-box を辿る）
 * @param {number|null} ms データ時刻（epoch ms）。不明なら null
 * @param {boolean} isStale 古いか
 */
function setSourceFreshness(anyInBox, ms, isStale) {
  const h2 = anyInBox?.closest?.(".weather-box")?.querySelector("h2");
  const src = h2?.querySelector(".section-source");
  if (!src) return;
  let t = src.nextElementSibling;
  if (!t || !t.classList.contains("section-time")) {
    t = document.createElement("span");
    t.className = "section-time";
    src.after(t);
  }
  t.textContent = "";
  if (ms == null) {
    h2.removeAttribute("data-fresh");
    return;
  }
  h2.dataset.fresh = isStale ? "stale" : "ok";
  const label = document.createElement("span");
  label.className = "visually-hidden";
  label.textContent = "データ時刻";
  t.append(label, formatSourceTime(ms));
  if (isStale) {
    const pill = document.createElement("span");
    pill.className = "source-pill";
    pill.textContent = "少し古い";
    t.append(pill);
  }
}

/** 出典横の時刻。今日なら "21:40"、別の日なら "12/14 21:40"（JST）。 */
function formatSourceTime(ms) {
  const d = new Date(ms + JST_OFFSET_MS);
  const today = new Date(Date.now() + JST_OFFSET_MS);
  const sameDay =
    d.getUTCFullYear() === today.getUTCFullYear() &&
    d.getUTCMonth() === today.getUTCMonth() &&
    d.getUTCDate() === today.getUTCDate();
  const hm = formatJstHhMm(ms);
  return sameDay ? hm : `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${hm}`;
}

/** ミリ秒(epoch)を JST の "HH:MM"（時をゼロ埋め）に整形する。ブラウザTZ非依存。 */
function formatJstHhMm(ms) {
  const jst = new Date(ms + JST_OFFSET_MS);
  return (
    String(jst.getUTCHours()).padStart(2, "0") +
    ":" +
    String(jst.getUTCMinutes()).padStart(2, "0")
  );
}

/** ミリ秒(epoch)を JST の "H:MM"（時は先頭ゼロなし）に整形する。ブラウザTZ非依存。 */
function formatJstHm(ms) {
  const jst = new Date(ms + JST_OFFSET_MS);
  return jst.getUTCHours() + ":" + String(jst.getUTCMinutes()).padStart(2, "0");
}

// ─── 1.6 ライブ補完（アメダス実測値） ────────────────────────
// GitHub Actions の schedule 発火は最大12時間まで遅延する実測があり
// （2026-08、cron 頻度では解決できない＝三原則3で追加も禁止）、
// スナップショットの jma_amedas が「数時間前の実測値」になり得る。
// NOW カードだけは表示中に気象庁 bosai から直接取り直して現在値へ寄せる。
// 予報系（風・波）は未来の時系列を含み表示行が妥当なままなので対象外。
//
// 取得先は津波カードと同じ bosai（CORS対応・CSPで許可済み）。地点別JSONを
// 使うのは、fetch_openmeteo.py が使う map/{ymdhns}.json が全国分で重く、
// モバイルの初期表示に載せられないため（三原則2）。
const LIVE_AMEDAS = {
  staleAfterMs: 45 * 60e3, // observed_at がこれより古い時だけ取得
  ttlMs: 10 * 60e3, // アメダスの観測周期は10分。これ未満のTTLは無意味
  // 付加的な取得なので本体より短く切る。ここで待たされる間は
  // fetchWeatherData が再入を弾くため、手動更新の反応も止まる。
  timeoutMs: 6000,
};
const AMEDAS_CODE = _cfgJma.amedas_code ?? "46141";
const AMEDAS_POINT_BASE = "https://www.jma.go.jp/bosai/amedas/data/point/";

/**
 * 気象庁アメダスの品質管理フラグ付き配列から値を取り出す。
 * fetch_openmeteo.py の _qc_value と同じ規則（flag が 0 以外は欠測扱い）。
 * @param {unknown} field [値, フラグ, ...] 形式の配列
 * @returns {number|null}
 */
function amedasQcValue(field) {
  if (!Array.isArray(field) || field.length < 2) return null;
  const [value, flag] = field;
  if (flag !== 0 || value == null) return null;
  return value;
}

/**
 * 地点別アメダスJSONのURLとキャッシュキーを組み立てる。
 * ファイルは JST の3時間ブロック単位（00,03,...,21）。
 * @param {number} ms epochミリ秒
 */
function amedasPointRef(ms) {
  const jst = new Date(ms + JST_OFFSET_MS);
  const ymd = jst.toISOString().slice(0, 10).replace(/-/g, "");
  const block = String(Math.floor(jst.getUTCHours() / 3) * 3).padStart(2, "0");
  const name = `${ymd}_${block}`;
  return {
    url: `${AMEDAS_POINT_BASE}${AMEDAS_CODE}/${name}.json`,
    key: `cache_amedas_${AMEDAS_CODE}_${name}`,
  };
}

/**
 * "YYYYMMDDHHmmss" 形式のキーを JST の ISO 文字列へ変換する。
 * 形式が違えば null（呼び出し側でそのスロットを捨てる）。
 * @param {string} key
 * @returns {string|null}
 */
function amedasKeyToIso(key) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(key);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec] = m;
  return `${y}-${mo}-${d}T${h}:${mi}:${sec}+09:00`;
}

/**
 * 現在のブロック以外のアメダスキャッシュを sessionStorage から捨てる。
 * キーは3時間ブロックごとに変わるため、PWAで開きっぱなしのタブでは
 * 掃除しないと1日8件ずつ増え続ける（TTLでは消えない）。
 * @param {string} keepKey 残すキー（プレフィックス無し）
 */
function pruneAmedasCache(keepKey) {
  const prefix = STORAGE_PREFIX + `cache_amedas_${AMEDAS_CODE}_`;
  const keep = STORAGE_PREFIX + keepKey;
  try {
    // Storage の列挙は key(i)/length を使う（Object.keys は環境依存）。
    // 削除で添字がずれるため、先に対象を集めてから消す。
    const doomed = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(prefix) && k !== keep) doomed.push(k);
    }
    doomed.forEach((k) => sessionStorage.removeItem(k));
  } catch {
    // ストレージ参照が拒否される環境（プライベートモード等）では何もしない
  }
}

/**
 * 気象庁アメダス（地点別）の最新観測値を取得する。
 * 取得・解釈に失敗したら null を返し、呼び出し側はスナップショットを維持する
 * （三原則1: 失敗時に推測値・ダミー値を作らない）。
 * @returns {Promise<object|null>} jma_amedas と同形のオブジェクト
 */
async function fetchLiveAmedas(force = false) {
  const now = Date.now();
  // 3時間ブロックの切り替わり直後はファイルが未生成・空になり得るため、
  // 現在ブロックで拾えなければ1つ前のブロックまで遡る。
  const blocks = [now, now - 3 * 3600e3];
  for (const [i, ms] of blocks.entries()) {
    const { url, key } = amedasPointRef(ms);
    let data;
    try {
      data = await fetchCached(url, key, {
        ttlMs: LIVE_AMEDAS.ttlMs,
        timeoutMs: LIVE_AMEDAS.timeoutMs,
        force,
      });
      pruneAmedasCache(key);
    } catch (e) {
      // 切り替わり直後の新ブロックは 404 で返ることがある。HTTPエラーなら
      // 前のブロックを試す。通信断・タイムアウトは前のブロックでも同じ結果に
      // なり待ち時間が倍になるだけなので、そこで打ち切る。
      if (e?.status && i < blocks.length - 1) continue;
      console.warn("Live amedas fetch failed:", e);
      return null;
    }
    const slots = Object.keys(data || {})
      .filter((k) => /^\d{14}$/.test(k))
      .sort();
    if (slots.length === 0) continue;
    const slot = slots[slots.length - 1];
    const point = data[slot];
    if (!point || typeof point !== "object") continue;
    const observedAt = amedasKeyToIso(slot);
    if (observedAt == null) continue;
    const live = {
      observed_at: observedAt,
      amedas_code: AMEDAS_CODE,
      temp: amedasQcValue(point.temp),
      wind: amedasQcValue(point.wind),
      windDirection: amedasQcValue(point.windDirection),
      humidity: amedasQcValue(point.humidity),
      precipitation1h: amedasQcValue(point.precipitation1h),
    };
    // 全項目が欠測なら差し替える意味がない（スナップショットの方がまだ読める）
    if (live.temp == null && live.wind == null && live.humidity == null) {
      continue;
    }
    return live;
  }
  return null;
}

// ─── 2. ユーティリティ ──────────────────────────────────────
/**
 * タイムアウト付き fetch。既定10秒を超えると AbortError を投げる。
 * 回線ハング時にローディング表示が固着するのを防ぐ。
 * @param {string} url
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<Response>}
 */
function fetchWithTimeout(url, { timeoutMs = 10000, force = false } = {}) {
  const opts = { signal: AbortSignal.timeout(timeoutMs) };
  // 手動更新時はHTTPキャッシュを迂回しネットワークから再取得する
  if (force) opts.cache = "reload";
  return fetch(url, opts);
}

/**
 * id要素が存在すれば textContent を設定する（無ければ何もしない）。
 * @param {string} id
 * @param {string} text
 */
function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

/**
 * セクション単位のエラー表示を出し分ける。
 *
 * 3時間ごとの自動更新・手動更新・visibilitychange で再取得が成功しても、
 * 以前の失敗で出したエラー行を消していなかったため、正常なデータの横に
 * 「取得に失敗しました」が残り続けていた（誤読の原因＝三原則1）。
 * 各セクションの成功パスで show=false を呼んで確実に消す。
 * @param {string} id エラー要素のid
 * @param {boolean} show 表示するか
 */
function setSectionError(id, show) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.display = show ? "block" : "none";
  // 取得失敗時は出典横の時刻を消し、印を「取得失敗」の色にする（値の鮮度を装わない）。
  const h2 = el.closest?.(".weather-box")?.querySelector("h2");
  if (!h2) return;
  if (show) {
    h2.dataset.fresh = "error";
    const t = h2.querySelector(".section-time");
    if (t) t.textContent = "";
  } else if (h2.dataset.fresh === "error") {
    h2.removeAttribute("data-fresh");
  }
}

/**
 * `media="print"` で先読みしたCSS（Webフォント）を、読み込み完了後に
 * `data-media-onload` の値へ切り替えて適用する。
 *
 * CSP `script-src 'self'` 下ではインラインの onload 属性が実行されない
 * （script-src-attr は script-src にフォールバックする）ため、従来の
 * `onload="this.media='all'"` はブロックされフォントが当たらなかった。
 * defer 実行時点で既に読み込み済み（link.sheet あり）なら即時適用する。
 */
function applyDeferredStyles() {
  document.querySelectorAll("link[data-media-onload]").forEach((link) => {
    const media = link.dataset.mediaOnload;
    if (!media) return;
    if (link.sheet) {
      link.media = media;
      return;
    }
    link.addEventListener(
      "load",
      () => {
        link.media = media;
      },
      { once: true },
    );
  });
}

function getWindDirection16(degree) {
  // null/空文字は Number() で 0 になり「北」と誤表示されるため先に弾く。
  if (degree == null || degree === "") return "--";
  const deg = Number(degree);
  if (!Number.isFinite(deg)) return "--";
  const directions = [
    "北",
    "北北東",
    "北東",
    "東北東",
    "東",
    "東南東",
    "南東",
    "南南東",
    "南",
    "南南西",
    "南西",
    "西南西",
    "西",
    "西北西",
    "北西",
    "北北西",
  ];
  // 負値・360超も 0-15 に正規化する（負の剰余で undefined になるのを防ぐ）
  return directions[((Math.round(deg / 22.5) % 16) + 16) % 16];
}

function getWindDirectionJma(num) {
  // 気象庁アメダスの風向: 1=北北東, 2=北東, ..., 16=北, 0=静穏
  if (num == null) return "--";
  if (num === 0) return "静穏";
  const directions = [
    "北北東",
    "北東",
    "東北東",
    "東",
    "東南東",
    "南東",
    "南南東",
    "南",
    "南南西",
    "南西",
    "西南西",
    "西",
    "西北西",
    "北西",
    "北北西",
    "北",
  ];
  return directions[(num - 1) % 16] || "--";
}

/** Dateを「JST基準のYYYY-MM-DD」文字列に変換する。 */
function toJstDateStr(date) {
  return new Date(date.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

// 日の出・日の入りは端末内で計算する（外部API・Actions を増やさない＝三原則3）。
const SUN_LAT = Number(_cfg.location?.lat ?? 35.3175);
const SUN_LON = Number(_cfg.location?.lon ?? 139.4151);
const DAY_MS = 86400000;

/**
 * 日の出・日の入り時刻を求める（日出没方程式。太陽の上辺が地平線に接する
 * 高度 -0.833°＝大気差＋視半径）。国立天文台の暦との差は概ね1〜2分以内。
 * @param {string} dayKey JST の "YYYY-MM-DD"
 * @param {number} [lat] 緯度（北が正）
 * @param {number} [lon] 経度（東が正）
 * @returns {{rise: number, set: number}|null} UTC ミリ秒。白夜・極夜は null
 */
function sunTimes(dayKey, lat = SUN_LAT, lon = SUN_LON) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey));
  if (!m || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const rad = Math.PI / 180;
  // その日の UTC 正午のユリウス日から J2000.0 起点の日数を出し、経度で
  // 現地の南中へ寄せる（東経 139° なら同日 UTC 2:40 頃＝JST 11:40 頃）。
  const jdNoon = Date.UTC(+m[1], +m[2] - 1, +m[3], 12) / DAY_MS + 2440587.5;
  const jStar = Math.round(jdNoon - 2451545.0) - lon / 360;
  const M = (((357.5291 + 0.98560028 * jStar) % 360) + 360) % 360;
  const C =
    1.9148 * Math.sin(M * rad) +
    0.02 * Math.sin(2 * M * rad) +
    0.0003 * Math.sin(3 * M * rad);
  const lambda = (M + C + 180 + 102.9372) % 360;
  const jTransit =
    2451545.0 +
    jStar +
    0.0053 * Math.sin(M * rad) -
    0.0069 * Math.sin(2 * lambda * rad);
  const sinDec = Math.sin(lambda * rad) * Math.sin(23.4397 * rad);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH =
    (Math.sin(-0.833 * rad) - Math.sin(lat * rad) * sinDec) /
    (Math.cos(lat * rad) * cosDec);
  if (cosH < -1 || cosH > 1) return null;
  const h = Math.acos(cosH) / rad / 360;
  const toMs = (jd) => Math.round((jd - 2440587.5) * DAY_MS);
  return { rise: toMs(jTransit - h), set: toMs(jTransit + h) };
}

/**
 * 「更新日時」表示を更新する。
 * リロード・手動更新でデータを参照できた時点の現在時刻を表示する
 * （Actions側のデータ生成を待たず、参照の成功を示す）。
 * データ生成時刻(iso)が閾値超過なら「（データ: X前）＋警告アイコン」を併記して
 * 古いデータであることを警告する。
 * @param {string|null} [iso] weather_marine 等の updated_at
 * @param {number} [thresholdMs] 古いと判定する閾値
 */
function displayFetchTime(iso = null, thresholdMs = FRESHNESS.marine) {
  const el = document.getElementById("current-time");
  if (!el) return;
  // 他の表示（潮汐・観測時刻など）と同じく JST 固定。閲覧端末のTZのままだと
  // 海外・UTC設定の端末で「更新日時」だけが9時間ずれ、観測時刻と矛盾する。
  const options = {
    timeZone: "Asia/Tokyo",
    month: "short",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  };
  const dt = new Date().toLocaleString("ja-JP", options);
  el.classList.remove("is-loading");
  const f = iso ? freshness(iso, thresholdMs) : null;
  if (f && f.isStale) {
    el.textContent = `更新 ${dt}（データ: ${f.label}）`;
    el.classList.add("is-stale");
  } else {
    el.textContent = `更新 ${dt}`;
    el.classList.remove("is-stale");
  }
}

// ─── 3. チャート共通 ────────────────────────────────────────
// 両プラグインとも afterDatasetsDraw で描く（plugins 配列の順に nowLine → 軸）。
// afterDraw だとツールチップ（Chart.js 組み込み、afterDraw）より後に描かれ、
// 右端に貼り付けた周期の軸がツールチップを塗りつぶして読めなくなっていた。
const nowLinePlugin = {
  id: "nowLine",
  afterDatasetsDraw(chart) {
    const now = Date.now();
    const xScale = chart.scales.x;
    if (now < xScale.min || now > xScale.max) return;
    const x = xScale.getPixelForValue(now);
    const ctx = chart.ctx;
    const { top, bottom } = chart.chartArea;
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = "#ff6600";
    ctx.fillRect(x - 3, top, 6, bottom - top);
    ctx.restore();
  },
};

/**
 * 日の入り〜翌日の出の時間帯を薄く塗る（グラフ本体より先に描く）。
 * 色はカードの CSS 変数 --chart-night から取り、ダークモードに追従する。
 */
const nightShadePlugin = {
  id: "nightShade",
  beforeDatasetsDraw(chart) {
    const xScale = chart.scales.x;
    if (!xScale) return;
    const { top, bottom, left, right } = chart.chartArea;
    const color =
      getComputedStyle(chart.canvas).getPropertyValue("--chart-night").trim() ||
      "rgba(20,36,48,0.06)";
    const ctx = chart.ctx;
    ctx.save();
    ctx.fillStyle = color;
    // 表示範囲の前日から1日ずつ、日の入り→翌日の出を塗る。
    for (let t = xScale.min - DAY_MS; t <= xScale.max; t += DAY_MS) {
      const today = sunTimes(toJstDateStr(new Date(t)));
      const next = sunTimes(toJstDateStr(new Date(t + DAY_MS)));
      if (!today || !next) continue;
      const x1 = Math.max(left, xScale.getPixelForValue(today.set));
      const x2 = Math.min(right, xScale.getPixelForValue(next.rise));
      if (x2 > x1) ctx.fillRect(x1, top, x2 - x1, bottom - top);
    }
    ctx.restore();
  },
};

/**
 * Y軸をスクロールに追従させず、常に表示領域の端に貼り付けて描画する。
 *
 * グラフは2日分(672px)を横スクロールで見せるため、「今」の位置へ寄せると
 * キャンバス左端に描かれたY軸（潮位m・波高m）が画面外へ出てしまう。
 * スクロール量ぶん平行移動した位置へ、カード背景で下地を塗ってから
 * Chart.js の scale 自身に再描画させることで、目盛りの見た目を保ったまま
 * 軸だけを固定する。右側の軸（周期）は表示領域の右端へ貼り付ける。
 */
const stickyYAxisPlugin = {
  id: "stickyYAxis",
  afterDatasetsDraw(chart) {
    const scroller = chart.canvas.closest(".chart-scroll");
    if (!scroller) return;
    const maxScroll = scroller.scrollWidth - scroller.clientWidth;
    if (maxScroll <= 0) return;
    // 帯の色は白・灰色・画面幅で変わるため、載っている面の実際の色で塗る。
    const box = chart.canvas.closest(".weather-box");
    const bg = (box && getComputedStyle(box).backgroundColor) || "#ffffff";
    Object.values(chart.scales).forEach((scale) => {
      if (scale.axis !== "y" || scale.options.display === false) return;
      const dx =
        scale.position === "right"
          ? scroller.scrollLeft - maxScroll
          : scroller.scrollLeft;
      if (dx === 0) return; // 端まで戻っていれば元の位置で既に見えている
      // 塗る範囲はキャンバス端まで広げる。Chart.js は点の半径ぶん軸の外側に
      // 余白を取るため、軸の幅だけだと端の点が軸の外へ半分はみ出して見えた。
      const fillL = scale.position === "right" ? scale.left : 0;
      const fillR = scale.position === "right" ? chart.width : scale.right;
      // 軸より先に塗る（後だと軸の最下段の目盛り文字まで欠ける）。
      hideCutXLabels(chart, fillL + dx, fillR + dx, bg);
      const ctx = chart.ctx;
      ctx.save();
      ctx.translate(dx, 0);
      // データ線とX軸ラベルの断片が目盛りの下に透けないよう、
      // 軸の幅ぶんをキャンバス全高で塗りつぶしてから軸を描く。
      ctx.fillStyle = bg;
      ctx.fillRect(fillL, 0, fillR - fillL, chart.height);
      scale.draw(chart.chartArea);
      ctx.restore();
    });
  },
};

/**
 * 貼り付けたY軸に一部だけ隠れたX軸ラベル（例: 「13:00」が「3:00」に見える）を
 * X軸ラベルの帯だけ塗りつぶして丸ごと隠す。読み違いを防ぐ（三原則1）。
 * @param {object} chart Chart.js インスタンス
 * @param {number} left 貼り付けたY軸の左端（キャンバス座標）
 * @param {number} right 同右端
 * @param {string} bg 塗りつぶし色
 */
function hideCutXLabels(chart, left, right, bg) {
  const x = chart.scales.x;
  if (!x || typeof Chart === "undefined") return;
  const ctx = chart.ctx;
  ctx.save();
  ctx.font = Chart.helpers.toFont(x.options.ticks.font).string;
  ctx.fillStyle = bg;
  x.ticks.forEach((tick) => {
    const label = String(tick.label ?? "");
    if (!label) return;
    const cx = x.getPixelForValue(tick.value);
    const half = ctx.measureText(label).width / 2 + 2;
    if (cx + half <= left || cx - half >= right) return; // 重なっていない
    const a = Math.min(cx - half, left);
    const b = Math.max(cx + half, right);
    // 軸線（x.top）は残す。目盛り文字だけを消す。
    const top = x.top + 2;
    ctx.fillRect(a, top, b - a, chart.height - top);
  });
  ctx.restore();
}

/**
 * ツールチップを横スクロールの表示領域の内側へ向けて出す（Chart.js の xAlign 用）。
 * Chart.js はキャンバス全幅（2日分）を基準に左右を決めるため、表示領域の右端付近の
 * 点では画面外側へ出て切れていた。点が表示領域の右半分なら左側へ出す。
 */
function tooltipXAlignInView(ctx) {
  const scroller = ctx.chart.canvas.closest(".chart-scroll");
  const x = ctx.tooltip?.dataPoints?.[0]?.element?.x;
  if (!scroller || x == null) return undefined;
  return x - scroller.scrollLeft > scroller.clientWidth / 2 ? "right" : "left";
}

/**
 * 横スクロール中にY軸の貼り付け位置を追従させる。
 * スクロールイベントごとではなく1フレームに1回へ間引く。
 */
let _axisRedrawQueued = false;
function redrawChartAxesForScroll() {
  if (_axisRedrawQueued) return;
  _axisRedrawQueued = true;
  requestAnimationFrame(() => {
    _axisRedrawQueued = false;
    if (tideChartInstance) tideChartInstance.draw();
    if (waveChartInstance) waveChartInstance.draw();
  });
}

/**
 * Chart.js の読み込み完了を待つ Promise を返す（初回呼び出しで生成し共有）。
 *
 * Chart.js（約206KB）は async で読み、文字情報の表示を待たせない。以前は defer
 * で app.js より先に実行させていたため、低速回線ではグラフ用ライブラリの到着まで
 * 潮汐・天気・風などテキストの表示まで止まっていた（三原則2）。グラフ描画だけを
 * この Promise の後ろへ回す。読み込み失敗時は reject し、呼び出し側はグラフ領域
 * だけを諦める（テキストは表示済みのまま）。
 * @returns {Promise<void>}
 */
let _chartReady = null;
function whenChartReady() {
  if (_chartReady) return _chartReady;
  _chartReady = new Promise((resolve, reject) => {
    if (typeof Chart !== "undefined") {
      resolve();
      return;
    }
    const el = document.getElementById("chartjs");
    if (!el) {
      reject(new Error("Chart.js の script 要素がありません"));
      return;
    }
    const fail = () => reject(new Error("Chart.js の読み込みに失敗しました"));
    // async の読み込み失敗は app.js の実行前に起き得るため、error イベントを
    // 取り逃がす。全リソースの読み込み完了（window の load）時点でまだ未定義
    // なら失敗とみなし、空のグラフ枠を残さない。
    const failIfMissing = () => {
      if (typeof Chart === "undefined") fail();
      else resolve();
    };
    el.addEventListener("load", () => resolve(), { once: true });
    el.addEventListener("error", fail, { once: true });
    if (document.readyState === "complete") failIfMissing();
    else window.addEventListener("load", failIfMissing, { once: true });
  }).then(() => _updateChartsTheme(_prefersDark));
  return _chartReady;
}

/**
 * 潮汐・波グラフ共通の左端（JST の今日 0:00）。最初の干満を左端にすると、
 * 未明はそれより前になり「いま」の線も潮の動きも画面に出ない。
 */
function chartDayStartMs() {
  return (
    Math.floor((Date.now() + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS
  );
}

function buildChartXTicks(xMin, xMax) {
  const h4ms = 4 * 60 * 60 * 1000;
  const ticks = [{ value: xMin }];
  const xMinJst = xMin + JST_OFFSET_MS;
  const firstBoundary = Math.ceil(xMinJst / h4ms) * h4ms - JST_OFFSET_MS;
  for (let t = firstBoundary; t <= xMax; t += h4ms) {
    if (t > xMin + 60000) ticks.push({ value: t });
  }
  return ticks;
}

function chartXTickCallback(value, index) {
  const d = new Date(value + JST_OFFSET_MS);
  const jstH = d.getUTCHours();
  const jstM = d.getUTCMinutes();
  const timeStr =
    jstM === 0 ? jstH + ":00" : jstH + ":" + String(jstM).padStart(2, "0");
  if (jstH === 0 && jstM === 0 && index > 0) {
    return d.getUTCMonth() + 1 + "/" + d.getUTCDate() + " " + timeStr;
  }
  return timeStr;
}

function setChartContainerWidth(containerId, px) {
  const el = document.getElementById(containerId);
  if (el) el.style.width = px + "px";
}

function syncChartScroll() {
  if (chartScrollSynced) return;
  const tideScroll = document.getElementById("tide-chart-scroll");
  const waveScroll = document.getElementById("wave-chart-scroll");
  // 片方が未生成の段階で呼ばれても恒久的に同期を無効化しないよう、
  // 両要素が揃ってから「登録済み」フラグを立てる。
  if (!tideScroll || !waveScroll) return;
  chartScrollSynced = true;
  let syncing = false;
  tideScroll.addEventListener(
    "scroll",
    () => {
      redrawChartAxesForScroll();
      if (syncing) return;
      syncing = true;
      waveScroll.scrollLeft = tideScroll.scrollLeft;
      syncing = false;
    },
    { passive: true },
  );
  waveScroll.addEventListener(
    "scroll",
    () => {
      redrawChartAxesForScroll();
      if (syncing) return;
      syncing = true;
      tideScroll.scrollLeft = waveScroll.scrollLeft;
      syncing = false;
    },
    { passive: true },
  );
}

function scrollChartsToNow() {
  if (chartXMin === null) return;
  const nowMs = Date.now();
  const pxPerMs = PX_PER_HOUR / (60 * 60 * 1000);
  const scrollLeft = Math.max(0, (nowMs - chartXMin) * pxPerMs - 80);
  const tideScroll = document.getElementById("tide-chart-scroll");
  const waveScroll = document.getElementById("wave-chart-scroll");
  if (tideScroll) tideScroll.scrollLeft = scrollLeft;
  if (waveScroll) waveScroll.scrollLeft = scrollLeft;
}

// ─── 4. 潮汐 ────────────────────────────────────────────────
function tideTypeForLunarDay(lunarDay) {
  if ([1, 2, 14, 15, 16, 17, 29, 30].includes(lunarDay)) return "大潮";
  if (
    (lunarDay >= 3 && lunarDay <= 6) ||
    [12, 13].includes(lunarDay) ||
    (lunarDay >= 18 && lunarDay <= 21) ||
    [27, 28].includes(lunarDay)
  )
    return "中潮";
  if ((lunarDay >= 7 && lunarDay <= 9) || (lunarDay >= 22 && lunarDay <= 24))
    return "小潮";
  if ([10, 25].includes(lunarDay)) return "長潮";
  if ([11, 26].includes(lunarDay)) return "若潮";
  return "不明";
}

function approximateLunarDay(dayKey, knownNewMoon, synodicMonthMs) {
  const dayStart = new Date(`${dayKey}T00:00:00+09:00`).getTime();
  const dayEnd = dayStart + 24 * 60 * 60 * 1000 - 1;
  // 当日中に朔が来る場合も陰暦1日として扱うため、日末以前の直近の朔を使う。
  const cycle = Math.floor((dayEnd - knownNewMoon) / synodicMonthMs);
  const newMoon = knownNewMoon + cycle * synodicMonthMs;
  const newMoonDay = toJstDateStr(new Date(newMoon));
  const newMoonDayStart = new Date(`${newMoonDay}T00:00:00+09:00`).getTime();
  return Math.round((dayStart - newMoonDayStart) / (24 * 60 * 60 * 1000)) + 1;
}

async function calculateTide(force = false) {
  const synodicMonth = 29.530588853;
  const synodicMonthMs = synodicMonth * 24 * 60 * 60 * 1000;
  // 2000-01-06 18:14 UTC。旧実装は同じ時刻をJSTとして解釈し9時間ずれていた。
  const knownNewMoon = new Date("2000-01-06T18:14:00Z").getTime();
  const dayKey = toJstDateStr(new Date());
  const targetDate = new Date(`${dayKey}T12:00:00+09:00`);

  let age =
    ((targetDate.getTime() - knownNewMoon) / (1000 * 60 * 60 * 24)) %
    synodicMonth;
  if (age < 0) age += synodicMonth;
  let ageSource = "計算値";
  let lunarDay = approximateLunarDay(dayKey, knownNewMoon, synodicMonthMs);
  // 照度（0-1）。月相アイコンの描画にのみ使う。NASA の phase(%) を優先する。
  let illumination = null;

  try {
    // 日付キーはJST基準。toISOString()(UTC)だと 0-9時JSTの間だけ前日キーのまま
    // となり、日次ジョブ(JST 0:05)が更新した月齢を最大9時間拾えない。
    const resp = await fetchWithTimeout(`data/moon_daily.json?d=${dayKey}`, {
      force,
    });
    if (resp.ok) {
      const moonToday = await resp.json();
      const nasaAge = moonToday?.age;
      const nasaLunarDay = moonToday?.lunar_day;
      const calendarLunarDay = moonToday?.tide_calendar?.[dayKey]?.lunar_day;
      // 当日ぶんであることを date で必ず検証する。mooninfo_YYYY.json は手動
      // 更新のため、翌年ぶんの配置漏れで extract_daily_data.py が月齢を
      // 書き出せなくなると moon_daily.json は前年末の値のまま凍結する。
      // date を見ないと、その古い月齢を「NASA」表示のまま出し続け、
      // 潮回り(大潮/中潮)判定まで連動して誤る（三原則1: 誤読を誘発しない）。
      const isToday = moonToday?.date === dayKey;
      // NaN や範囲外は採用せず計算値のまま（"月齢: NaN" 表示を防ぐ）
      const ageValid = Number.isFinite(nasaAge) && nasaAge >= 0 && nasaAge < 30;
      if (isToday && ageValid) {
        age = nasaAge;
        ageSource = "NASA";
      } else if (ageValid) {
        // 日次ジョブの遅れで数日前の値しか無い場合は、平均朔望月の式より
        // 正確な「直近のNASA月齢＋経過日数」で推す（表示は計算値のまま）。
        // 朔を跨いだ可能性がある（29日を超える）なら推さずに式へ任せる。
        const baseMs = Date.parse(`${moonToday?.date}T12:00:00+09:00`);
        const days = Math.round((targetDate.getTime() - baseMs) / 864e5);
        if (days >= 1 && days <= 3 && nasaAge + days < 29) {
          age = nasaAge + days;
        }
      }
      const nasaPhase = moonToday?.phase;
      if (
        isToday &&
        Number.isFinite(nasaPhase) &&
        nasaPhase >= 0 &&
        nasaPhase <= 100
      ) {
        illumination = nasaPhase / 100;
      }
      // 日次更新が遅れて date が前日のままでも、生成済みのNASA由来カレンダー
      // に当日キーがあれば潮回りは概算へ落とさず維持する。
      if (
        Number.isInteger(calendarLunarDay) &&
        calendarLunarDay >= 1 &&
        calendarLunarDay <= 30
      ) {
        lunarDay = calendarLunarDay;
      } else if (
        isToday &&
        Number.isInteger(nasaLunarDay) &&
        nasaLunarDay >= 1 &&
        nasaLunarDay <= 30
      ) {
        // 新フィールド配信前の旧moon_daily.jsonとの互換経路。
        lunarDay = nasaLunarDay;
      }
    }
  } catch {
    // フォールバック：数式の計算値を使用
  }

  const tideType = tideTypeForLunarDay(lunarDay);

  const ageLabel =
    ageSource === "NASA"
      ? `月齢: ${age.toFixed(1)}`
      : `月齢: ${age.toFixed(1)} / 計算値`;
  const tideTypeEl = document.getElementById("tide-type");
  if (!tideTypeEl) return;
  tideTypeEl.textContent = "";
  tideTypeEl.appendChild(document.createTextNode(tideType + " "));
  tideTypeEl.appendChild(buildMoonPhase(age, illumination, synodicMonth));
  const ageSpan = document.createElement("span");
  ageSpan.className = "tide-age-label";
  ageSpan.textContent = `(${ageLabel})`;
  tideTypeEl.appendChild(ageSpan);
}

/**
 * 月相アイコンを作る（CSS のみで満ち欠けを描画。画像・ライブラリ不要）。
 * 月齢はテキストで併記されるため、アイコン自体は支援技術から隠す。
 * @param {number} age 月齢（日）
 * @param {number|null} illumination 照度 0-1。null なら月齢から近似する
 * @param {number} synodicMonth 朔望月（日）
 * @returns {HTMLElement}
 */
function buildMoonPhase(age, illumination, synodicMonth) {
  const el = document.createElement("span");
  el.className = "moon-phase";
  el.setAttribute("aria-hidden", "true");
  const f =
    illumination != null
      ? illumination
      : (1 - Math.cos((2 * Math.PI * age) / synodicMonth)) / 2;
  // |1 - 2f|: 0 = 上弦/下弦（半月）、1 = 新月/満月。
  el.style.setProperty("--term", Math.abs(1 - 2 * f).toFixed(3));
  if (f > 0.5) el.classList.add("is-gibbous");
  // 朔望月の後半は欠けていく側。北半球基準で明側が左になるため反転する。
  if (age >= synodicMonth / 2) el.classList.add("is-waning");
  return el;
}

function updateTideSource(sourceName) {
  const el = document.getElementById("tide-source-label");
  if (el) el.textContent = sourceName;
}

/** 明日から7日分の満潮・干潮を折りたたみ内に並べる。データが無ければ欄ごと隠す。 */
function renderTideWeek(week, todayKey, types) {
  const box = document.getElementById("tide-week");
  const list = document.getElementById("tide-week-list");
  if (!box || !list) return;
  // 日次ジョブの遅れで過ぎた日が残るため、必ず「今日より後」だけを出す。
  const days = Object.keys(week || {})
    .filter((d) => d > todayKey && week[d]?.length)
    .sort()
    .slice(0, 7);
  list.textContent = "";
  box.hidden = days.length === 0;
  days.forEach((day) => {
    const [, month, date] = day.split("-").map(Number);
    const weekday = "日月火水木金土"[new Date(`${day}T00:00:00Z`).getUTCDay()];
    const row = document.createElement("div");
    row.className = "data-row";
    const label = document.createElement("dt");
    label.textContent = `${month}/${date}(${weekday})`;
    if (types?.[day]) {
      const type = document.createElement("span");
      type.className = "tide-week-type";
      type.textContent = types[day];
      label.appendChild(type);
    }
    const value = document.createElement("dd");
    [
      ["high", "満", "tide-high"],
      ["low", "干", "tide-low"],
    ].forEach(([type, mark, cssClass]) => {
      const times = week[day]
        .filter((t) => t.type === type)
        .map((t) => formatJstHhMm(new Date(t.time).getTime()));
      if (!times.length) return;
      const line = document.createElement("div");
      line.className = cssClass;
      line.textContent = `${mark} ${times.join("  ")}`;
      value.appendChild(line);
    });
    row.append(label, " ", value);
    list.appendChild(row);
  });
}

function showTideError() {
  // 三原則1: 取得失敗時はダミー値を出さず、UI上で明示する。
  const container = document.getElementById("tide-extremes-container");
  if (!container) return;
  container.innerHTML = "";
  const row = document.createElement("div");
  row.className = "data-row tide-error";
  row.textContent = "※潮汐データの取得に失敗しました。";
  container.appendChild(row);
  renderTideWeek(null);
  const chartContainer = document.getElementById("tide-chart-container");
  if (chartContainer) chartContainer.style.display = "none";
}

async function fetchTideExtremes(force = false) {
  setText("tide-status", "読み込み中...");

  if (!window.location.protocol.startsWith("http")) {
    showTideError();
    updateTideSource("file:// プロトコル非対応");
    return;
  }

  try {
    // 月齢と同じくJST基準。UTC日付だと日替わり直後の潮汐表を取り逃がす。
    const dayKey = toJstDateStr(new Date());
    const res = await fetchWithTimeout(`data/tide_widget.json?d=${dayKey}`, {
      force,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    // 「今日」の極値は forecast の当日キーから引く。data.today は日次ジョブが
    // 走った日の値で、日付が変わってからジョブが走るまで（cron 遅延で
    // 半日に及ぶことがある）は前日の満潮・干潮を今日として出してしまう。
    const forecastDays = data.forecast || {};
    const todayTides = Array.isArray(forecastDays[dayKey])
      ? forecastDays[dayKey]
      : (data.today || []).filter(
          (t) => toJstDateStr(new Date(t?.time)) === dayKey,
        );
    const allTides = Object.values(forecastDays).flat();

    if (allTides.length > 0) {
      // 前日最後の干満は、0:00 から今日最初の干満までの線を引くためだけに使う。
      displayTideData(todayTides, [...(data.previous || []), ...allTides]);
      renderTideWeek(data.week, dayKey, data.week_types);
      updateTideSource(data.source || "気象庁");
      markStale("tide-stale", pickTimestamp(data), FRESHNESS.tide);
      return;
    }
    throw new Error("tide_widget.json にデータがありません");
  } catch (e) {
    console.error("tide_widget.json 取得失敗:", e);
    showTideError();
    updateTideSource("取得失敗");
  }
}

// extremes: 当日のみ（テキスト表示用）、chartExtremes: 複数日（グラフ用）
function displayTideData(extremes, chartExtremes) {
  const container = document.getElementById("tide-extremes-container");
  if (!container) return;
  container.innerHTML = "";

  // 当日ぶんの極値が無い日でも、複数日データがあればグラフは描ける。
  // 以前はここで return していたためタイドグラフごと消えていた。
  const hasToday = Array.isArray(extremes) && extremes.length > 0;
  if (!hasToday) {
    const row = document.createElement("div");
    row.className = "data-row";
    const l = document.createElement("dt");
    l.textContent = "満潮・干潮";
    const v = document.createElement("dd");
    v.textContent = "データなし";
    row.append(l, " ", v);
    container.appendChild(row);
  }

  const highTides = [],
    lowTides = [];
  (hasToday ? extremes : []).forEach((item) => {
    const dateObj = new Date(item.time);
    // 潮汐データはJST基準。閲覧端末のTZに引きずられないよう固定で整形する。
    const timeStr = formatJstHhMm(dateObj.getTime());
    (item.type === "high" ? highTides : lowTides).push({
      timeStr,
      height: item.height,
    });
  });

  const addRow = (label, list, cssClass) => {
    const row = document.createElement("div");
    row.className = "data-row";
    const labelSpan = document.createElement("dt");
    labelSpan.textContent = label;
    const valueSpan = document.createElement("dd");
    // 時刻と潮位の対ごとにチップへ分ける。読点で1行に詰めると縦に揃わず、
    // 屋外で目的の時刻を拾いにくい。
    valueSpan.className = `tide-chips ${cssClass}`;
    list.forEach((entry) => {
      const chip = document.createElement("span");
      chip.className = "tide-chip";
      chip.appendChild(document.createTextNode(entry.timeStr));
      if (entry.height != null) {
        const h = document.createElement("span");
        h.className = "tide-height";
        h.textContent = `${parseFloat(entry.height).toFixed(1)} m`;
        chip.appendChild(h);
      }
      valueSpan.appendChild(chip);
    });
    row.append(labelSpan, " ", valueSpan);
    container.appendChild(row);
  };
  if (highTides.length > 0) addRow("満潮", highTides, "tide-high");
  if (lowTides.length > 0) addRow("干潮", lowTides, "tide-low");

  const chartData = chartExtremes?.length ? chartExtremes : extremes || [];
  if (chartData.length === 0) return;
  const chartDataPoints = [];
  let hasHeightData = false;
  chartData.forEach((item) => {
    const dateObj = new Date(item.time);
    const timeStr = formatJstHhMm(dateObj.getTime());
    let heightValue = item.type === "high" ? 1 : 0;
    if (item.height != null) {
      hasHeightData = true;
      heightValue = parseFloat(item.height);
    }
    chartDataPoints.push({
      timeMs: dateObj.getTime(),
      timeStr,
      type: item.type,
      height: heightValue,
    });
  });
  whenChartReady()
    .then(() => drawTideChart(chartDataPoints, hasHeightData))
    .catch((e) => {
      // テキストの満潮・干潮は表示済み。グラフ領域だけを畳む。
      console.warn("Tide chart unavailable:", e);
      const chartContainer = document.getElementById("tide-chart-container");
      if (chartContainer) chartContainer.style.display = "none";
    });
}

function drawTideChart(extremes, hasHeightData) {
  const chartContainer = document.getElementById("tide-chart-container");
  const canvas = document.getElementById("tideChart");
  // 要素欠落時に例外を投げるとグローバルエラー境界が全面エラーへ倒すため、
  // 描画対象が無ければ静かに諦める（テキストの満潮・干潮は既に描画済み）。
  if (!chartContainer || !canvas || !extremes.length) return;
  extremes.sort((a, b) => a.timeMs - b.timeMs);
  const dayStart = chartDayStartMs();
  // 日次更新が何日も止まり今日以降の干満が無ければ、空の枠を出さない。
  if (extremes[extremes.length - 1].timeMs < dayStart) {
    chartContainer.style.display = "none";
    return;
  }
  chartContainer.style.display = "block";
  setChartContainerWidth("tide-chart-container", CHART_TOTAL_PX);

  canvas.width = CHART_TOTAL_PX;
  canvas.height = 134;
  const ctx = canvas.getContext("2d");

  // 左端は波グラフと同じ「今日 0:00」。再取得が日付をまたいで波が前日の
  // 原点で描かれていた場合だけ、時刻軸がずれないよう波も描き直す。
  const prevXMin = chartXMin;
  chartXMin = dayStart;
  const needWaveRedraw =
    waveChartInstance !== null &&
    waveChartData !== null &&
    prevXMin !== null &&
    prevXMin !== chartXMin;
  const xMax = chartXMin + CHART_DAYS * 24 * 60 * 60 * 1000;

  const dataPoints = [],
    pointRadii = [],
    pointColors = [];
  if (extremes.length >= 2) {
    const step = 30 * 60 * 1000;
    for (let i = 0; i < extremes.length - 1; i++) {
      const pt1 = extremes[i],
        pt2 = extremes[i + 1];
      dataPoints.push({ x: pt1.timeMs, y: pt1.height });
      pointRadii.push(5);
      pointColors.push(pt1.type === "high" ? "#0275d8" : "#d9534f");
      for (let t = pt1.timeMs + step; t < pt2.timeMs; t += step) {
        const norm = (t - pt1.timeMs) / (pt2.timeMs - pt1.timeMs);
        const cosV = (1 - Math.cos(Math.PI * norm)) / 2;
        dataPoints.push({
          x: t,
          y: pt1.height + (pt2.height - pt1.height) * cosV,
        });
        pointRadii.push(0);
        pointColors.push("#0056b3");
      }
    }
    const last = extremes[extremes.length - 1];
    dataPoints.push({ x: last.timeMs, y: last.height });
    pointRadii.push(5);
    pointColors.push(last.type === "high" ? "#0275d8" : "#d9534f");
  }

  if (tideChartInstance) {
    tideChartInstance.destroy();
    tideChartInstance = null;
  }
  const xTicks = buildChartXTicks(chartXMin, xMax);
  // 極値が1件しか無い日は補間点が作れず dataPoints が空になる。
  // Math.min(...[]) は Infinity のため、そのまま軸へ渡すと目盛りが壊れる。
  const ys = dataPoints.map((d) => d.y);
  const yMin = ys.length ? Math.min(...ys) - 0.2 : -0.2;
  const yMax = ys.length ? Math.max(...ys) + 0.2 : 1.2;

  tideChartInstance = new Chart(ctx, {
    type: "line",
    plugins: [nightShadePlugin, nowLinePlugin, stickyYAxisPlugin],
    data: {
      datasets: [
        {
          label: hasHeightData ? "潮位 (m)" : "潮位イメージ",
          data: dataPoints,
          borderColor: "#0056b3",
          backgroundColor: "rgba(0,86,179,0.15)",
          borderWidth: 2,
          pointBackgroundColor: pointColors,
          pointBorderColor: "#fff",
          pointRadius: pointRadii,
          pointHoverRadius: 7,
          fill: true,
          tension: 0.4,
        },
      ],
    },
    options: {
      responsive: false,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          xAlign: tooltipXAlignInView,
          callbacks: {
            title(items) {
              return items.length ? formatJstHm(items[0].parsed.x) : "";
            },
            label: (c) =>
              hasHeightData ? c.parsed.y.toFixed(2) + " m" : "潮位イメージ",
          },
        },
      },
      scales: {
        y: {
          display: hasHeightData,
          suggestedMin: hasHeightData ? yMin : -0.2,
          suggestedMax: hasHeightData ? yMax : 1.2,
          ticks: { callback: (v) => v.toFixed(1) + " m" },
          afterFit: (scale) => {
            scale.width = 55;
          },
        },
        x: {
          type: "linear",
          min: chartXMin,
          max: xMax,
          afterBuildTicks(axis) {
            axis.ticks = xTicks;
          },
          ticks: { maxRotation: 0, callback: chartXTickCallback },
          grid: { display: false },
        },
      },
    },
  });

  if (needWaveRedraw) {
    waveChartInstance = drawWaveCombinedChart(
      "waveChart",
      waveChartInstance,
      waveChartData,
    );
  }

  syncChartScroll();
  scrollChartsToNow();
}

// ─── 5. 波 ──────────────────────────────────────────────────
async function fetchWaveGuidance(force = false) {
  try {
    const hour3Buster = Math.floor(Date.now() / (3 * 60 * 60 * 1000));
    const resp = await fetchWithTimeout(
      `data/wave_guid_${WAVE_GUID_AREA}.json?t=${hour3Buster}`,
      { force },
    );
    if (!resp.ok)
      throw new Error(`wave_guid_${WAVE_GUID_AREA}.json の読み込みに失敗`);
    const json = await resp.json();

    // ロケール文字列の再パース（実装依存でInvalid Dateになり得る）を避け、
    // JSTオフセット加算による日付算出で統一する。
    // グラフのx軸は今日 0:00 から48時間ぶん。右端まで線を届かせるため、日付は
    // CHART_DAYS+1 日ぶん拾っておき、表示範囲での切り出しは
    // drawWaveCombinedChart 側に任せる。
    const dateStrs = [];
    for (let i = 0; i <= CHART_DAYS; i++) {
      dateStrs.push(toJstDateStr(new Date(Date.now() + i * 86400000)));
    }

    const todayData = (json.data || []).filter(
      (d) =>
        typeof d?.time === "string" &&
        dateStrs.some((s) => d.time.startsWith(s)),
    );
    if (todayData.length === 0) throw new Error("本日の波浪データがありません");

    waveChartData = todayData;
    whenChartReady()
      .then(() => {
        waveChartInstance = drawWaveCombinedChart(
          "waveChart",
          waveChartInstance,
          waveChartData,
        );
      })
      .catch((e) => {
        // 空のグラフ枠を残さず、波セクションは取得失敗として明示する。
        console.error("Wave chart error:", e);
        document.getElementById("wave-guid-content")?.classList.add("hidden");
        setSectionError("wave-guid-error", true);
      });

    document.getElementById("wave-guid-loading").classList.add("hidden");
    document.getElementById("wave-guid-content").classList.remove("hidden");
    setSectionError("wave-guid-error", false);
    markStale("wave-stale", pickTimestamp(json), FRESHNESS.wave);
  } catch (e) {
    console.error("Wave guidance error:", e);
    document.getElementById("wave-guid-loading").classList.add("hidden");
    setSectionError("wave-guid-error", true);
  }
}

// 波高軸が取りうる最小の表示幅 [m]。下限をデータに追従させると凪の日に
// 0.1m の差が画面全高に引き伸ばされ大波と誤読されるため、この幅までは
// 必ず軸を広げて変動の小ささが見た目に残るようにする。
const WAVE_MIN_SPAN_M = 1.0;

// 気象庁 波浪ガイダンスの時間刻み。表示範囲の前後にこの1コマぶんを含めて
// 線を端まで届かせる。
const WAVE_STEP_MS = 3 * 60 * 60 * 1000;

/**
 * 波高軸の下限・上限・目盛り間隔を決める。
 *
 * データ範囲を含む 0.5 の倍数へ丸めた下限・上限を取り、目盛りは常に
 * 0.5 の倍数刻みにする。Chart.js の自動スケールに任せると凪の日
 * （例: 1.5〜1.6m）に 0.03 刻みの目盛りが作られ、0.1m 単位の表示で
 * 同じラベルが並ぶ。下限は 0 を下回らない。
 *
 * @param {number[]} values 波高の配列 [m]
 * @returns {{min: number, max: number, stepSize: number}} 軸設定
 */
function waveAxisBounds(values) {
  const round = (v) => Math.round(v * 100) / 100;
  const valid = values.filter((v) => Number.isFinite(v));
  if (valid.length === 0)
    return { min: 0, max: WAVE_MIN_SPAN_M, stepSize: 0.5 };

  const dataMin = Math.min(...valid);
  const dataMax = Math.max(...valid);
  const span = Math.max(dataMax - dataMin, WAVE_MIN_SPAN_M);
  const stepSize = [0.5, 1, 2, 5].find((s) => span <= s * 4) ?? 10;

  let min = Math.max(0, Math.floor(dataMin / stepSize) * stepSize);
  let max = Math.ceil(dataMax / stepSize) * stepSize;
  // 最小表示幅を満たすまで広げる。0 に近い側を優先して伸ばし、
  // 下限が 0 に達したら上限側へ回す。
  while (max - min < WAVE_MIN_SPAN_M - 1e-9) {
    if (min > 0) min = Math.max(0, min - stepSize);
    else max += stepSize;
  }
  return { min: round(min), max: round(max), stepSize };
}

function drawWaveCombinedChart(canvasId, existingInstance, data) {
  if (existingInstance) {
    existingInstance.destroy();
    existingInstance = null;
  }

  const xMin = chartDayStartMs();
  // 潮汐取得が失敗した場合でも scrollChartsToNow() が波グラフを
  // 「今」へ寄せられるよう、共有の基準時刻を確定させる。
  chartXMin = xMin;
  const xMax = xMin + CHART_DAYS * 24 * 60 * 60 * 1000;

  // 表示範囲で切り出す。ガイダンスは3時間刻みなので前後1コマぶんを含めて
  // おき、線が両端まで届くようにする（含めないと右端に最大3時間の空白が
  // 残る）。範囲外を除くことで、画面に出ていない値が波高軸のスケールを
  // 引き伸ばすのも防ぐ。
  const visible = data.filter((d) => {
    const t = new Date(d.time).getTime();
    return t >= xMin - WAVE_STEP_MS && t <= xMax + WAVE_STEP_MS;
  });

  const heightData = visible.map((d) => ({
    x: new Date(d.time).getTime(),
    y: d.wave_height,
  }));
  const waveAxis = waveAxisBounds(heightData.map((d) => d.y));
  const periodData = visible.map((d) => ({
    x: new Date(d.time).getTime(),
    y: d.period,
  }));

  setChartContainerWidth("wave-chart-container", CHART_TOTAL_PX);
  const waveXTicks = buildChartXTicks(xMin, xMax);

  const waveCanvas = document.getElementById(canvasId);
  waveCanvas.width = CHART_TOTAL_PX;
  waveCanvas.height = 140;
  const ctx = waveCanvas.getContext("2d");
  const chart = new Chart(ctx, {
    type: "line",
    plugins: [nowLinePlugin, stickyYAxisPlugin],
    data: {
      datasets: [
        {
          label: "波高（海域最大）[m]",
          data: heightData,
          borderColor: "#0275d8",
          backgroundColor: "#0275d826",
          borderWidth: 2,
          pointRadius: 5,
          pointBackgroundColor: "#0275d8",
          pointBorderColor: "#fff",
          pointHoverRadius: 7,
          fill: true,
          tension: 0.3,
          yAxisID: "yWave",
        },
        {
          label: "周期 [秒]",
          data: periodData,
          borderColor: "#27ae60",
          backgroundColor: "transparent",
          borderWidth: 2,
          pointRadius: 5,
          pointBackgroundColor: "#27ae60",
          pointBorderColor: "#fff",
          pointHoverRadius: 7,
          fill: false,
          tension: 0.3,
          yAxisID: "yPeriod",
        },
      ],
    },
    options: {
      responsive: false,
      maintainAspectRatio: false,
      // 下パディングは不要（凡例は .chart-scroll の外に出したため）。
      // 残すとX軸ラベルの下に空白が生まれ、注記との間が間延びする。
      layout: { padding: 0 },
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          xAlign: tooltipXAlignInView,
          callbacks: {
            title(items) {
              return items.length ? formatJstHm(items[0].parsed.x) : "";
            },
            label(c) {
              return c.dataset.yAxisID === "yWave"
                ? `波高（海域最大）: ${c.parsed.y.toFixed(1)} m`
                : `周期: ${c.parsed.y.toFixed(0)} 秒`;
            },
          },
        },
      },
      scales: {
        x: {
          type: "linear",
          min: xMin,
          max: xMax,
          afterBuildTicks(axis) {
            axis.ticks = waveXTicks;
          },
          ticks: { maxRotation: 0, callback: chartXTickCallback },
          grid: { display: false },
        },
        yWave: {
          type: "linear",
          position: "left",
          title: { display: false },
          min: waveAxis.min,
          max: waveAxis.max,
          ticks: {
            padding: 0,
            stepSize: waveAxis.stepSize,
            callback: (v) => v.toFixed(1),
          },
          grid: { color: "rgba(0,0,0,0.05)", drawTicks: false, tickLength: 0 },
          afterFit: (scale) => {
            scale.width = 55;
          },
        },
        yPeriod: {
          type: "linear",
          position: "right",
          title: { display: false },
          ticks: {
            padding: 0,
            maxTicksLimit: 4,
            stepSize: 1,
            callback: (v) => (Number.isInteger(v) ? v : null),
          },
          grid: { display: false, drawTicks: false, tickLength: 0 },
        },
      },
    },
  });

  // カスタムHTML凡例を生成（イベント委譲でdataset表示切替）
  let legendDiv = document.getElementById(canvasId + "-custom-legend");
  if (!legendDiv) {
    legendDiv = document.createElement("div");
    legendDiv.id = canvasId + "-custom-legend";
    legendDiv.className = "wave-legend";
    // 横スクロール領域の内側に置くと凡例も一緒にスクロールし、
    // 2つ目の項目が画面外へ出てしまうため、スクロールしない親へ挿入する。
    const anchor = waveCanvas.closest(".chart-scroll") || waveCanvas;
    anchor.parentNode.insertBefore(legendDiv, anchor);
  }

  legendDiv.textContent = "";
  const legendItems = [
    { color: "#0275d8", label: "波高（海域最大）[m]" },
    { color: "#27ae60", label: "周期 [秒]" },
  ];
  legendItems.forEach((meta, idx) => {
    // キーボード操作・支援技術対応のため button 要素で生成
    const item = document.createElement("button");
    item.type = "button";
    item.className = "wave-legend-item";
    item.dataset.index = String(idx);
    item.setAttribute("aria-pressed", "true");
    // テキストは可読な既定色（--text-main）を使い、系列色はスウォッチ（丸）で示す。
    // 系列色を文字色にするとコントラスト比が WCAG2AA 未満になるため（緑 #27ae60 で 2.87:1）。
    const swatch = document.createElement("span");
    swatch.className = "wave-legend-swatch";
    swatch.style.backgroundColor = meta.color;
    item.append(swatch, meta.label);
    legendDiv.appendChild(item);
  });

  legendDiv.querySelectorAll(".wave-legend-item").forEach((item) => {
    item.addEventListener("click", () => {
      const idx = Number(item.dataset.index);
      const isVisible = chart.isDatasetVisible(idx);
      chart.setDatasetVisibility(idx, !isVisible);
      chart.update();
      item.classList.toggle("disabled", isVisible);
      item.setAttribute("aria-pressed", String(!isVisible));
    });
  });

  syncChartScroll();
  scrollChartsToNow();

  return chart;
}

// ─── 6. 警報・注意報 ────────────────────────────────────────
// JMA bosai の警報JSON(140000.json)は神奈川で更新停止が確認されたため、
// Cloudflare Worker が最新のレガシーフィードから茅ヶ崎市分を閲覧時に抽出する。
// Worker障害時はActions生成済みJSONへフォールバックし、可用性を確保する。

const WARNING_API_URL = _cfgJma.warning_api_url ?? "";

/**
 * 画面下端に固定する警報バーの表示を切り替える。
 * バーは position:fixed でフッター最下部に重なるため、表示中は body 側に
 * 逃がしぶんの余白を確保する（重なってフッターが読めなくなるのを防ぐ）。
 * @param {HTMLElement} bar #floating-alert-bar
 * @param {string} text 表示文言。空なら非表示
 * @param {string} [level] "keiho" | "tokubetsu"
 */
function setFloatingAlert(bar, text, level) {
  // 文言は role="alert" を持つ内側の span にだけ入れる。バー本体(button)の
  // textContent を書き換えると、操作の説明(visually-hidden)ごと消えてしまう。
  const textEl = document.getElementById("floating-alert-text");
  if (textEl) textEl.textContent = text || "";
  if (text) {
    bar.className = `floating-alert level-${level}`;
    bar.style.display = "block";
  } else {
    bar.style.display = "none";
    bar.className = "floating-alert";
  }
  document.body.classList.toggle("has-floating-alert", Boolean(text));
}

// 2026-05-28 運用開始の新たな防災気象情報で、警戒レベル4相当の「危険警報」が
// 新設され、名称にレベルが付く（例: "レベル４土砂災害危険警報"）。危険警報も
// 「警報」を含むため、判定は重い順に行う。表示色は気象庁の警戒レベル配色
// （レベル5=黒・4=紫・3=赤・2=黄）に揃える。
const WARNING_LEVELS = {
  tokubetsu: { order: 0, label: "特別警報" },
  kiken: { order: 1, label: "危険警報" },
  keiho: { order: 2, label: "警報" },
  chuiho: { order: 3, label: "注意報" },
};

/** 警報名からバッジ用レベルを判定する。 */
function warningLevelFromName(name) {
  if (name.includes("特別警報")) return "tokubetsu";
  if (name.includes("危険警報")) return "kiken";
  if (name.includes("警報")) return "keiho";
  return "chuiho";
}

/**
 * 気象庁の発表時刻 "2026/10/15 08:10" を「10月15日 8:10」に整える。
 * 形式が違えば元の文字列のまま返す（表示を空にしない）。
 * @param {string} s
 * @returns {string}
 */
function formatReportDateTime(s) {
  const m = /^\d{4}\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(String(s));
  if (!m) return String(s);
  return `${Number(m[1])}月${Number(m[2])}日 ${Number(m[3])}:${m[4]}`;
}

async function fetchJmaWarning(force = false) {
  try {
    const bust = Math.floor(Date.now() / (15 * 60000));
    let res;
    if (WARNING_API_URL) {
      try {
        const separator = WARNING_API_URL.includes("?") ? "&" : "?";
        res = await fetchWithTimeout(
          `${WARNING_API_URL}${separator}t=${bust}`,
          {
            force,
          },
        );
        if (!res.ok) throw new Error(`warning API returned ${res.status}`);
      } catch (apiError) {
        console.warn("Live warning API failed; using snapshot", apiError);
        res = await fetchWithTimeout(`data/warning_chigasaki.json?t=${bust}`, {
          force,
        });
      }
    } else {
      res = await fetchWithTimeout(`data/warning_chigasaki.json?t=${bust}`, {
        force,
      });
    }
    if (!res.ok) throw new Error("warning_chigasaki.json fetch failed");
    const data = await res.json();
    // 配列が無い応答を「警報なし」と読ませない（三原則1）。
    if (!Array.isArray(data?.warnings))
      throw new Error("warnings is missing in the response");

    const listEl = document.getElementById("jma-warning-list");
    const warningBox = document.getElementById("jma-warning-box");
    const floatingBar = document.getElementById("floating-alert-bar");
    if (!listEl || !warningBox || !floatingBar) return;
    listEl.innerHTML = "";

    const activeWarnings = data.warnings.filter((w) => w && w.name);

    // ライブ API が落ちて古いスナップショットに頼っている場合、「警報なし」と断定しない
    // （三原則1: 取得失敗を「異常なし」と誤読させない）。
    const warningFreshness = freshness(pickTimestamp(data), FRESHNESS.warning);
    const warningUnconfirmed =
      warningFreshness.ms == null || warningFreshness.isStale;

    if (activeWarnings.length === 0) {
      const none = document.createElement("div");
      none.className = warningUnconfirmed
        ? "warning-none warning-unconfirmed"
        : "warning-none";
      none.textContent = warningUnconfirmed
        ? `注意報・警報の最新情報を確認できていません${warningFreshness.label ? `（最終取得 ${warningFreshness.label}）` : ""}。気象庁の発表を確認してください`
        : "現在、注意報・警報はありません";
      listEl.appendChild(none);
      warningBox.classList.remove("warning-active");
      setFloatingAlert(floatingBar, "");
    } else {
      warningBox.classList.add("warning-active");
      const rank = (w) => WARNING_LEVELS[warningLevelFromName(w.name)].order;
      activeWarnings.sort((a, b) => rank(a) - rank(b));
      activeWarnings.forEach((w) => {
        const level = warningLevelFromName(w.name);
        const item = document.createElement("div");
        item.className = "warning-item";
        const badge = document.createElement("span");
        badge.className = `warning-badge badge-${level}`;
        badge.textContent = WARNING_LEVELS[level].label;
        const name = document.createElement("span");
        name.className = "warning-name";
        name.textContent = w.name;
        item.append(badge, name);
        listEl.appendChild(item);
      });

      // 画面下端のバーは警報以上（警戒レベル3以上）のときだけ出す。
      const severeList = activeWarnings.filter(
        (w) => warningLevelFromName(w.name) !== "chuiho",
      );
      if (severeList.length > 0) {
        const topLevel = warningLevelFromName(severeList[0].name);
        // 複数発表時は、出ている種別を重い順に並べる（例: "危険警報・警報 発令中"）。
        const kinds = [
          ...new Set(
            severeList.map(
              (w) => WARNING_LEVELS[warningLevelFromName(w.name)].label,
            ),
          ),
        ];
        const barText =
          severeList.length === 1
            ? `${severeList[0].name} 発令中`
            : `${kinds.join("・")} 発令中`;
        setFloatingAlert(floatingBar, barText, topLevel);
      } else {
        setFloatingAlert(floatingBar, "");
      }
    }

    const contentEl = document.getElementById("jma-warning-content");
    let headlineEl = document.getElementById("jma-warning-headline");
    if (!headlineEl) {
      headlineEl = document.createElement("p");
      headlineEl.id = "jma-warning-headline";
      headlineEl.className = "warning-headline";
      contentEl.appendChild(headlineEl);
    }
    if (activeWarnings.length > 0 && data.reportDateTime) {
      headlineEl.textContent = `気象庁 ${formatReportDateTime(data.reportDateTime)} 発表`;
      headlineEl.style.display = "block";
    } else {
      headlineEl.style.display = "none";
    }

    document.getElementById("jma-warning-loading").classList.add("hidden");
    contentEl.classList.remove("hidden");
    setSectionError("jma-warning-error", false);
    markStale("warning-stale", pickTimestamp(data), FRESHNESS.warning);
  } catch (e) {
    console.error("JMA warning error:", e);
    document.getElementById("jma-warning-loading").classList.add("hidden");
    setSectionError("jma-warning-error", true);
  }
}

// 熱中症警戒アラートの運用期間（月, 日）。scripts/fetch_heatstroke_alert.py の
// SEASON_START / SEASON_END と同じ値（例年4月下旬〜10月下旬に前後の余裕を持たせた幅）。
// 期間外は発表が無く JSON も更新されないため、5分ごとの再確認を出さない。
const HEATSTROKE_SEASON_START = [4, 15];
const HEATSTROKE_SEASON_END = [10, 31];

/** JST の日付が熱中症警戒アラートの運用期間内かを返す。 */
function inHeatstrokeSeason(nowMs = Date.now()) {
  const jst = new Date(nowMs + JST_OFFSET_MS);
  const md = (jst.getUTCMonth() + 1) * 100 + jst.getUTCDate();
  const [sm, sd] = HEATSTROKE_SEASON_START;
  const [em, ed] = HEATSTROKE_SEASON_END;
  return md >= sm * 100 + sd && md <= em * 100 + ed;
}

/** 発表対象日を「今日」「明日」または月日で表示する。 */
function heatstrokeDateLabel(date) {
  const today = toJstDateStr(new Date());
  const tomorrow = toJstDateStr(new Date(Date.now() + 24 * 3600e3));
  if (date === today) return "今日";
  if (date === tomorrow) return "明日";
  const [, month, day] = (date || "").split("-");
  return month && day ? `${Number(month)}月${Number(day)}日` : date;
}

async function fetchHeatstrokeAlert(force = false) {
  const box = document.getElementById("heatstroke-box");
  const list = document.getElementById("heatstroke-list");
  const title = document.getElementById("heatstroke-title");
  const source = document.getElementById("heatstroke-source");
  if (!box || !list || !title || !source) return;
  if (!inHeatstrokeSeason()) {
    box.classList.add("hidden");
    return;
  }
  try {
    // 発表時刻（5時・14時・17時）直後に、発表前のsessionStorageが
    // 最大30分残らないよう、5分粒度のURLで同一オリジンJSONを直接取得する。
    const bust = Math.floor(Date.now() / (5 * 60 * 1000));
    const response = await fetchWithTimeout(
      `data/heatstroke_alert.json?t=${bust}`,
      { force },
    );
    if (!response.ok)
      throw new Error(`heatstroke alert returned ${response.status}`);
    const data = await response.json();
    const today = toJstDateStr(new Date());
    const tomorrow = toJstDateStr(new Date(Date.now() + 24 * 3600e3));
    const now = Date.now();
    const alerts = (data.alerts ?? []).filter(
      (alert) =>
        (alert.level === "warning" || alert.level === "special") &&
        (alert.date === today || alert.date === tomorrow) &&
        (!alert.publishedAt || Date.parse(alert.publishedAt) <= now),
    );
    if (alerts.length === 0) {
      box.classList.add("hidden");
      box.classList.remove("heatstroke-special");
      return;
    }

    const hasSpecial = alerts.some((alert) => alert.level === "special");
    title.textContent = hasSpecial
      ? "熱中症特別警戒アラート"
      : "熱中症警戒アラート";
    source.textContent = hasSpecial ? "環境省" : "環境省・気象庁";
    box.classList.toggle("heatstroke-special", hasSpecial);
    list.innerHTML = "";
    alerts.forEach((alert) => {
      const item = document.createElement("div");
      item.className = "heatstroke-item";
      const date = document.createElement("div");
      date.className = "heatstroke-date";
      date.textContent = `${heatstrokeDateLabel(alert.date)}（${alert.date}） 神奈川県に発表中`;
      const message = document.createElement("p");
      message.className = "heatstroke-message";
      message.textContent =
        alert.level === "special"
          ? "危険な暑さから、自分と周りの人の命を守る行動をしてください。"
          : "涼しい環境で過ごし、こまめに水分・塩分を補給してください。";
      item.append(date, message);
      list.appendChild(item);
    });
    box.classList.remove("hidden");
  } catch (error) {
    console.warn("Heatstroke alert fetch failed", error);
    box.classList.add("hidden");
    box.classList.remove("heatstroke-special");
  }
}

// ─── 6.5 津波注意報・警報（相模湾・三浦半島） ──────────────────
// 注: 気象庁 bosai 津波フィードはCORS対応のためクライアントから直接取得する。
// 相模湾・三浦半島(予報区コード330)に津波注意報/警報が出ている時だけカード表示。
const TSUNAMI_AREA_CODE = _cfgJma.tsunami_area_code ?? "330"; // 相模湾・三浦半島
const TSUNAMI_LIST_URL = "https://www.jma.go.jp/bosai/tsunami/data/list.json";
const TSUNAMI_BASE_URL = "https://www.jma.go.jp/bosai/tsunami/data/";
const TSUNAMI_DETAIL_TTL_MS = 24 * 3600e3;

/** Kind.Codeから津波バッジのレベルを判定する。52:大津波警報 53:津波警報 62:津波注意報。*/
function tsunamiLevelFromCode(code) {
  if (code === "52") return { cls: "badge-tsunami-major", show: true };
  if (code === "53") return { cls: "badge-tsunami-warn", show: true };
  if (code === "62") return { cls: "badge-tsunami-adv", show: true };
  return { cls: "", show: false }; // 71:津波予報 や解除相当は非表示
}

/** ISO日時を JST の HH:MM 形式に整形する。失敗時は空文字。*/
function formatTsunamiTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  // 気象庁の到達予想時刻はJST。閲覧端末のTZで表示すると誤読を招くため固定。
  return formatJstHhMm(d.getTime());
}

async function fetchTsunami(force = false) {
  const box = document.getElementById("tsunami-box");
  if (!box) return;
  const errEl = document.getElementById("tsunami-error");
  if (errEl) errEl.hidden = true; // 平常時・成功時は失敗注記を消す
  try {
    const bust = Math.floor(Date.now() / 60000);
    const listRes = await fetchWithTimeout(`${TSUNAMI_LIST_URL}?t=${bust}`, {
      force,
    });
    if (!listRes.ok) throw new Error("tsunami list.json fetch failed");
    const list = await listRes.json();

    // 「津波警報・注意報・予報」系の最新エントリ（満潮時刻情報VTSE51は除外）
    const latest = (list ?? []).find(
      (e) =>
        e &&
        typeof e.ttl === "string" &&
        e.ttl.includes("津波") &&
        !e.ttl.includes("満潮") &&
        !e.ttl.includes("到達予想時刻") &&
        e.json,
    );
    if (!latest) {
      box.classList.add("hidden");
      return;
    }

    // 詳細JSONは発表ごとに別ファイル名で、中身は後から変わらない。平常時も
    // list.json の先頭は過去の発表を指し続けるため、5分ごとの再確認で同じ
    // 詳細を取り直さないようファイル名をキーにキャッシュする。新しい発表が
    // 出れば list.json 側のファイル名が変わるので、取りこぼしは起きない。
    const det = await fetchCached(
      `${TSUNAMI_BASE_URL}${latest.json}`,
      `cache_tsunami_${latest.json}`,
      { ttlMs: TSUNAMI_DETAIL_TTL_MS, force },
    );

    const items = det?.Body?.Tsunami?.Forecast?.Item ?? [];
    const area = items.find((it) => it?.Area?.Code === TSUNAMI_AREA_CODE);
    const kind = area?.Category?.Kind;
    const level = tsunamiLevelFromCode(kind?.Code);
    if (!area || !level.show) {
      box.classList.add("hidden");
      return;
    }

    // タイトルとバッジ
    document.getElementById("tsunami-title").textContent =
      kind.Name ?? "津波注意報";

    const listEl = document.getElementById("tsunami-list");
    listEl.innerHTML = "";

    const item = document.createElement("div");
    item.className = "warning-item";
    const badge = document.createElement("span");
    badge.className = `warning-badge ${level.cls}`;
    badge.textContent = kind.Name ?? "";
    const name = document.createElement("span");
    name.className = "warning-name";
    name.textContent = area.Area.Name ?? "相模湾・三浦半島";
    item.append(badge, name);
    listEl.appendChild(item);

    // 予想高さ・第一波到達（数値高さには m を付与。"巨大"等の文言やConditionはそのまま）
    const rawHeight = area?.MaxHeight?.TsunamiHeight;
    const height = /^[\d.]+$/.test(rawHeight ?? "")
      ? `${rawHeight}m`
      : (rawHeight ?? area?.MaxHeight?.Condition);
    const arrival =
      formatTsunamiTime(area?.FirstHeight?.ArrivalTime) ||
      area?.FirstHeight?.Condition ||
      "";
    const detail = document.createElement("p");
    detail.className = "warning-headline";
    const parts = [];
    if (height) parts.push(`予想の高さ: ${height}`);
    if (arrival) parts.push(`第一波到達: ${arrival}`);
    detail.textContent = parts.join("　");
    if (parts.length) listEl.appendChild(detail);

    box.classList.remove("hidden");
  } catch (e) {
    console.error("Tsunami fetch error:", e);
    // 失敗時はダミー(津波警報)を出さず本体は非表示。ただし「取得できていない」
    // ことは小さく明示し、平常(津波なし)との誤認を避ける。
    box.classList.add("hidden");
    if (errEl) errEl.hidden = false;
  }
}

// ─── 7. 天気予報 ────────────────────────────────────────────
// 予報区コード（天気・降水確率の timeSeries）と、気温の timeSeries が使う
// 代表地点コード。フォーク時に _data/site.json を書き換えれば追従する。
const FORECAST_AREA_CODE = _cfgJma.forecast_area_code ?? "140010";
const FORECAST_TEMP_CODE = _cfgJma.forecast_temp_code ?? "46106";
// 降水確率の時間区切り（気象庁 短期予報は6時間ごと）。
const FORECAST_POP_SLOT_MS = 6 * 3600e3;

/**
 * 天気・風の timeDefines（日単位）から JST の今日に当たる添字を返す。
 * timeDefines は "+09:00" 付きなので先頭10文字がそのまま JST の日付。
 * @param {string[]|undefined} timeDefines
 * @param {string} todayJst "YYYY-MM-DD"
 * @returns {number} 見つからなければ -1
 */
function forecastDayIndex(timeDefines, todayJst) {
  return (timeDefines || []).findIndex(
    (t) => typeof t === "string" && t.slice(0, 10) === todayJst,
  );
}

/**
 * 降水確率の timeDefines（6時間区切りの開始時刻）から、現在時刻を含む
 * 区間の添字を返す。発表直後は次の区間から始まる（17時発表は18時〜）ため、
 * 6時間以内に始まる直近の区間を代わりに返す。どちらも無ければ -1。
 * @param {string[]|undefined} timeDefines
 * @param {number} nowMs epochミリ秒
 * @returns {number}
 */
function forecastPopIndex(timeDefines, nowMs) {
  const starts = (timeDefines || []).map(parseIso);
  const current = starts.findIndex(
    (s) => s != null && s <= nowMs && nowMs < s + FORECAST_POP_SLOT_MS,
  );
  if (current >= 0) return current;
  return starts.findIndex(
    (s) => s != null && s > nowMs && s - nowMs < FORECAST_POP_SLOT_MS,
  );
}

// 天気・風の文で前の語に付ける助詞（単独の語として区切られて届く）。
const JMA_TEXT_PARTICLES = new Set(["では", "で", "は", "を"]);

/**
 * 気象庁の天気・風の文（語句ごとに全角スペース区切り）を表示用に整える。
 * 区切りは半角スペースにするが、助詞だけの語（「海上　では」の「では」）は
 * 前の語に付ける。全語を空けると「海上 では はじめ」と文が途切れて読める。
 * @param {string} text
 * @returns {string}
 */
function formatJmaText(text) {
  const words = String(text)
    .split(/[\s　]+/)
    .filter(Boolean);
  const out = [];
  for (const w of words) {
    if (out.length > 0 && JMA_TEXT_PARTICLES.has(w)) out[out.length - 1] += w;
    else out.push(w);
  }
  return out.join(" ");
}

/**
 * 気象庁の波の予報文（"１．５メートル　後　２メートル"）を表示用に整える。
 * 全角の数字・小数点を半角にし、「メートル」を "m" に縮める。
 * @param {string} text
 * @returns {string}
 */
function formatJmaWave(text) {
  return formatJmaText(text)
    .replace(/[０-９．]/g, (c) =>
      c === "．" ? "." : String.fromCharCode(c.charCodeAt(0) - 0xfee0),
    )
    .replace(/メートル/g, "m");
}

/**
 * 明日の天気（天気文・海上の波・降水確率の最大・最高/最低）を1行にまとめる。
 * 短期予報（3日分）だけを使う。無い項目は省き、天気文が無ければ "--"。
 * @returns {{weather: string, detail: string}}
 */
function buildTomorrowForecast({
  timeSeries0,
  timeSeries1,
  areaWeather,
  areaPop,
  tomorrowJst,
  findTemp,
}) {
  const idx = forecastDayIndex(timeSeries0.timeDefines, tomorrowJst);
  const weather = idx >= 0 ? areaWeather.weathers?.[idx] : null;
  const wave = idx >= 0 ? areaWeather.waves?.[idx] : null;
  const pops = (timeSeries1.timeDefines || [])
    .map((t, i) => (String(t).slice(0, 10) === tomorrowJst ? i : -1))
    .filter((i) => i >= 0)
    .map((i) => Number.parseInt(areaPop.pops?.[i], 10))
    .filter(Number.isFinite);
  const max = findTemp(tomorrowJst, "09");
  const min = findTemp(tomorrowJst, "00");
  const parts = [];
  if (wave) parts.push(`波 ${formatJmaWave(wave)}`);
  if (pops.length > 0) parts.push(`降水 最大${Math.max(...pops)}%`);
  if (max != null || min != null)
    parts.push(`${max ?? "--"}℃ / ${min ?? "--"}℃`);
  return {
    weather: weather ? formatJmaText(weather) : "--",
    detail: parts.join("・"),
  };
}

async function fetchJmaForecast(force = false) {
  const hour8Buster = Math.floor(Date.now() / (8 * 60 * 60 * 1000));
  try {
    const res = await fetchWithTimeout(`data/forecast.json?t=${hour8Buster}`, {
      force,
    });
    if (!res.ok) throw new Error("forecast.json fetch failed");
    const data = await res.json();

    const shortTerm = data?.forecast?.[0];
    const timeSeries0 = shortTerm?.timeSeries?.[0];
    const timeSeries1 = shortTerm?.timeSeries?.[1];
    const timeSeries2 = shortTerm?.timeSeries?.[2];
    if (!timeSeries0 || !timeSeries1 || !timeSeries2) {
      throw new Error("forecast.json の構造が不正です");
    }
    const areaWeather =
      timeSeries0.areas?.find((a) => a.area?.code === FORECAST_AREA_CODE) ||
      timeSeries0.areas?.[0];
    const areaPop =
      timeSeries1.areas?.find((a) => a.area?.code === FORECAST_AREA_CODE) ||
      timeSeries1.areas?.[0];
    const areaTemp =
      timeSeries2.areas?.find((a) => a.area?.code === FORECAST_TEMP_CODE) ||
      timeSeries2.areas?.[0];
    if (!areaWeather || !areaPop || !areaTemp) {
      throw new Error("forecast.json に対象エリアがありません");
    }

    // 先頭要素の決め打ちをやめ、時刻で「今」に当たる要素を選ぶ。Actions の
    // 発火が数時間〜半日遅れる（CLAUDE.md 参照）と、先頭は昨日の天気・
    // 過ぎた時間帯の降水確率になり、今日の予報として誤読される（三原則1）。
    const nowMs = Date.now();
    const dayIdx = forecastDayIndex(
      timeSeries0.timeDefines,
      toJstDateStr(new Date(nowMs)),
    );
    const popIdx = forecastPopIndex(timeSeries1.timeDefines, nowMs);

    // 気象庁の天気文は全角スペース区切り。風と同じ扱いで整える。
    document.getElementById("jma-weather").textContent = formatJmaText(
      (dayIdx >= 0 && areaWeather.weathers?.[dayIdx]) || "--",
    );
    const pop = popIdx >= 0 ? areaPop.pops?.[popIdx] : null;
    document.getElementById("jma-pop").textContent =
      pop != null && pop !== "" ? pop + "%" : "--";

    // 配列順依存をやめ、timeDefines の HH時刻で最高/最低を判定する
    const nowJstDate = toJstDateStr(new Date());
    const tomorrowJstDate = toJstDateStr(new Date(Date.now() + 86400000));
    const findTemp = (datePrefix, hour) => {
      const idx = (timeSeries2.timeDefines || []).findIndex((t) =>
        t.startsWith(`${datePrefix}T${hour}:`),
      );
      const v = idx >= 0 ? areaTemp.temps?.[idx] : null;
      return v !== "" && v != null ? v : null;
    };
    // 17時発表以降は今日の最高/最低が既に無く、明日の値だけになる。どちらの日の
    // 値かを併記しないと、夜に「明日の最高気温」を今日の値として読ませてしまう。
    const todayMax = findTemp(nowJstDate, "09");
    const tempMax = todayMax ?? findTemp(tomorrowJstDate, "09");
    const maxIsTomorrow = todayMax == null && tempMax != null;
    // 5時・11時発表の「今日00時」の枠は最低気温ではなく、今日の最高気温
    // （日中の最高と同じか高い値）が入る。並びが「09時→00時」ならこの枠なので
    // 最低として使わない（「7℃ / 10℃」と逆転していた）。前日17時発表は
    // 「00時→09時」の順で、00時が本当の最低気温。
    const tempSlot = (hour) =>
      (timeSeries2.timeDefines || []).findIndex((t) =>
        t.startsWith(`${nowJstDate}T${hour}:`),
      );
    const maxSlot = tempSlot("09");
    const todayMin =
      maxSlot >= 0 && maxSlot < tempSlot("00")
        ? null
        : findTemp(nowJstDate, "00");
    const tomorrowMin = findTemp(tomorrowJstDate, "00");
    const minIsToday = todayMin != null;
    const tempMin = todayMin ?? tomorrowMin;
    const minIsTomorrow = !minIsToday && tomorrowMin != null;
    const tempText = `${tempMax ?? "--"}℃ / ${tempMin ?? "--"}℃`;
    document.getElementById("jma-temp").textContent =
      maxIsTomorrow && (minIsTomorrow || tempMin == null)
        ? `${tempText}（明日）`
        : maxIsTomorrow || minIsTomorrow
          ? `${maxIsTomorrow ? "明日" : ""}${tempMax ?? "--"}℃ / ${minIsTomorrow ? "明日" : ""}${tempMin ?? "--"}℃`
          : tempText;

    document.getElementById("jma-wind").textContent = formatJmaText(
      (dayIdx >= 0 && areaWeather.winds?.[dayIdx]) || "--",
    );

    // 海上の波（気象庁の短期予報。県東部の海上が対象）。一次ソースの波予報なので
    // 数値モデル（Open-Meteo・波浪ガイダンス）と並べて確認できるようにする。
    const waveText = dayIdx >= 0 ? areaWeather.waves?.[dayIdx] : null;
    const waveRow = document.getElementById("jma-wave-row");
    if (waveRow) waveRow.hidden = !waveText;
    if (waveText) {
      document.getElementById("jma-wave").textContent = formatJmaWave(waveText);
    }

    const tomorrow = buildTomorrowForecast({
      timeSeries0,
      timeSeries1,
      areaWeather,
      areaPop,
      tomorrowJst: tomorrowJstDate,
      findTemp,
    });
    const tomorrowEl = document.getElementById("jma-tomorrow");
    if (tomorrowEl) {
      tomorrowEl.textContent = tomorrow.weather;
      if (tomorrow.detail) {
        const sub = document.createElement("span");
        sub.className = "forecast-sub";
        sub.textContent = tomorrow.detail;
        tomorrowEl.appendChild(sub);
      }
    }
    const overviewText = data?.overview?.text ?? "";
    document.getElementById("jma-overview-body").textContent = overviewText;
    const hasTyphoon = overviewText.includes("台風");
    document.getElementById("jma-typhoon-notice").style.display = hasTyphoon
      ? "flex"
      : "none";

    document.getElementById("jma-loading").classList.add("hidden");
    document.getElementById("jma-forecast-content").classList.remove("hidden");
    setSectionError("jma-error", false);
    markStale("forecast-stale", pickTimestamp(data), FRESHNESS.forecast);
    // 年齢の閾値内でも、日付を跨いで今日の要素が無ければ必ず知らせる。
    const forecastNote = document.getElementById("forecast-stale");
    if (dayIdx < 0 && forecastNote) {
      forecastNote.textContent = "今日の予報を取得できていません";
      forecastNote.hidden = false;
    }
  } catch (e) {
    console.error("JMA forecast error:", e);
    document.getElementById("jma-loading").classList.add("hidden");
    setSectionError("jma-error", true);
  }
}

function toggleOverview() {
  const el = document.getElementById("jma-overview-text");
  const btn = document.getElementById("jma-overview-toggle");
  const isHidden = el.style.display === "none" || !el.style.display;
  el.style.display = isHidden ? "block" : "none";
  btn.textContent = isHidden ? "概況を閉じる ▲" : "概況を表示 ▼";
  btn.setAttribute("aria-expanded", String(isHidden));
}

// ─── 8. 風予報 ──────────────────────────────────────────────
// 折りたたまずに常時表示する件数（縦棒の列数）。開かなくても数時間先まで読める。
const WIND_VISIBLE_COUNT = 6;
// 要約（陸風/海風・強さ）に使う先頭の時間数。
const WIND_SUMMARY_HOURS = 3;
// 風予報を表示する範囲。cutoff（1時間前）から25時間＝現在から24時間先まで。
const WIND_WINDOW_MS = 25 * 3600e3;

/** 風予報1行（時刻・風向・風速）を生成する。 */
/**
 * 風速を行背景バーの長さ（0-100%）へ正規化する。
 * 行ごとの最大値で正規化すると行同士を比べられないため、固定上限を使う。
 * @param {number|string|null|undefined} v m/s
 * @returns {number} 0-100
 */
function windBarPercent(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(100, Math.round((n / WIND_BAR_MAX_MS) * 100));
}

/**
 * 平均を下回る最大風速は「値なし」（null）にする。
 * Open-Meteo の既定では平均が気象庁モデル、最大は別モデルの値で補われ、
 * 最大が平均より小さくなる時刻がある（2026-12-28 実測: 平均9.2・最大5.9）。
 * そのまま出すと風を実際より弱く読ませるため、描かない（三原則1）。
 * @param {number|null|undefined} gust m/s
 * @param {number|null|undefined} speed m/s
 * @returns {number|null}
 */
function validGust(gust, speed) {
  if (gust == null || !Number.isFinite(Number(gust))) return null;
  if (speed != null && Number(gust) < Number(speed)) return null;
  return Number(gust);
}

function createWindRow({ time, dir, deg, speed, gust }) {
  const row = document.createElement("div");
  row.className = "wind-row";
  const mkSpan = (cls, text) => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    return s;
  };

  const dirEl = mkSpan("wind-dir", dir || "データなし");
  // null/空文字は Number() で 0（＝北）になる。弾かないと風向が欠測の行に
  // 「データなし」と南向きの矢印が並び、無い値を描くことになる（三原則1）。
  if (deg != null && deg !== "" && Number.isFinite(Number(deg))) {
    // 風向は「風が吹いてくる方位」。矢印は進行方向（+180°）を指す。
    // 角度は隣のテキストと同じ16方位へ丸める。生の度数のままだと「北(4°)」と
    // 「北北東(14°)」の矢印が 10° しか違わず、別方位に見えない。
    const snapped = Math.round(Number(deg) / 22.5) * 22.5;
    const arrow = document.createElement("span");
    arrow.className = "wind-arrow";
    arrow.setAttribute("aria-hidden", "true");
    arrow.style.setProperty(
      "--deg",
      `${(((snapped + 180) % 360) + 360) % 360}deg`,
    );
    dirEl.prepend(arrow);
  }

  // 単位と「平均/最大」の別は列見出し（.wind-head）で一度だけ示し、行には
  // 数値だけを置く。見出しとの対応は支援技術には伝わらないため、読み上げ用の
  // 語と単位だけを視覚的に隠して添える。
  const speedEl = mkSpan("wind-speed", "");
  speedEl.append(
    mkSpan("visually-hidden", "平均 "),
    document.createTextNode(speed ?? "-"),
    mkSpan("visually-hidden", " m/s"),
  );

  const gustEl = mkSpan("wind-gust", "");
  if (gust != null) {
    gustEl.append(
      mkSpan("visually-hidden", "最大 "),
      document.createTextNode(String(gust)),
      mkSpan("visually-hidden", " m/s"),
    );
  }

  // 平均と最大を1本の縦棒に重ねる（CSS 側 .wind-bar の背景グラデーション）。
  // 列は上から 時刻・風向・最大値・縦棒・平均値 の順に CSS で並べる。
  const avgPct = windBarPercent(speed);
  row.style.setProperty("--w", String(avgPct));
  row.style.setProperty("--g", String(Math.max(windBarPercent(gust), avgPct)));
  const bar = mkSpan("wind-bar", "");
  bar.setAttribute("aria-hidden", "true");

  row.append(mkSpan("wind-time", time), dirEl, speedEl, gustEl, bar);
  return row;
}

/**
 * 風向（吹いてくる方位, 度）を茅ヶ崎の浜に対する向きへ分類する。
 * 浜は南向きなので、北寄り＝陸から海へ吹く「陸風（オフショア）」、
 * 南寄り＝海から陸へ吹く「海風（オンショア）」、東西寄り＝「横風」。
 * @param {number|null} deg
 * @returns {string|null}
 */
function windShoreType(deg) {
  if (deg == null || !Number.isFinite(Number(deg))) return null;
  const d = ((Number(deg) % 360) + 360) % 360;
  if (d >= 292.5 || d < 67.5) return "陸風（オフショア）";
  if (d >= 112.5 && d < 247.5) return "海風（オンショア）";
  return "横風";
}

/**
 * 先頭 WIND_SUMMARY_HOURS 件から「向き・強さ」の一文を作る。
 * 値が1件も無ければ null（要約を出さない＝三原則1）。
 * 強さは平均風速の最大で 4未満＝弱い、4〜8未満＝やや強い、8以上＝強い。
 * @param {Array<{deg:number|null, speed:string|null, gust:string|null}>} entries
 * @returns {{type:string|null, level:string, text:string}|null}
 */
function summarizeWind(entries) {
  // 夜は先頭の列が翌朝に飛ぶため、件数ではなく「いまから3時間以内」で切る。
  const limit = Date.now() + WIND_SUMMARY_HOURS * 3600e3;
  const head = (entries || [])
    .filter((e) => !Number.isFinite(e.ts) || e.ts < limit)
    .slice(0, WIND_SUMMARY_HOURS);
  // null・空文字は Number() で 0 になる。無い値を「0m/s」と要約しないよう先に弾く。
  const nums = (key) =>
    head
      .map((e) => e[key])
      .filter((v) => v != null && v !== "")
      .map(Number)
      .filter(Number.isFinite);
  const speeds = nums("speed");
  if (speeds.length === 0) return null;
  const maxAvg = Math.max(...speeds);
  const gusts = nums("gust");
  // 最大が一部の時間にしか無いと、残りの最大が平均の最大を下回ることがある。
  const maxGust = gusts.length ? validGust(Math.max(...gusts), maxAvg) : null;
  // 向きは件数の多い分類（同数なら先頭の時間を優先）。
  const counts = new Map();
  head.forEach((e) => {
    const t = windShoreType(e.deg);
    if (t) counts.set(t, (counts.get(t) || 0) + 1);
  });
  let type = null;
  counts.forEach((n, t) => {
    if (type == null || n > counts.get(type)) type = t;
  });
  const level = maxAvg >= 8 ? "強い" : maxAvg >= 4 ? "やや強い" : "弱い";
  const gustText = maxGust != null ? `、最大${Math.round(maxGust)}m/s前後` : "";
  return {
    type,
    level,
    text: `平均${Math.floor(maxAvg)}m/s台${gustText}`,
  };
}

/** 要約行（#wind-summary）を描く。要約できない時は隠す。 */
function renderWindSummary(entries) {
  const el = document.getElementById("wind-summary");
  if (!el) return;
  el.textContent = "";
  const sum = summarizeWind(entries);
  if (!sum) {
    el.hidden = true;
    return;
  }
  const mk = (cls, text) => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    return s;
  };
  el.append(mk("wind-summary-lead", `この先${WIND_SUMMARY_HOURS}時間`));
  if (sum.type) el.append(mk("wind-summary-type", sum.type));
  el.append(
    mk(
      `wind-summary-level is-${{ 弱い: "weak", やや強い: "mid", 強い: "strong" }[sum.level]}`,
      sum.level,
    ),
    mk("wind-summary-text", sum.text),
  );
  el.hidden = false;
}

/**
 * 風予報を描画する。先頭 WIND_VISIBLE_COUNT 件は常時表示し、
 * 残りは折りたたみ側へ入れる。残りが無ければトグル自体を隠す
 * （押しても何も出ないボタンを見せない）。
 */
function renderWindForecast(entries) {
  const grid = document.getElementById("wind-forecast-list");
  const moreGrid = document.getElementById("wind-forecast-more");
  const toggle = document.getElementById("wind-forecast-toggle");
  const head = document.getElementById("wind-head");
  if (!grid) return;
  grid.innerHTML = "";
  if (moreGrid) moreGrid.innerHTML = "";
  // 値が無い時に「平均 m/s / 最大 m/s」の列見出しだけ残ると、空欄を
  // 「0 m/s」と読み違える余地が出る（三原則1）。
  if (head) head.hidden = !entries || entries.length === 0;
  renderWindSummary(entries);

  if (!entries || entries.length === 0) {
    grid.appendChild(
      createWindRow({
        time: "--:--",
        dir: "データなし",
        deg: null,
        speed: null,
        gust: null,
      }),
    );
    if (toggle) toggle.hidden = true;
    return;
  }

  // 日付が変わる行の直前に「明日」の区切りを入れる。時刻だけだと
  // 23:00 の次の 04:00 が翌日だと読み取れない。
  let prevTomorrow = false;
  const appendWithDivider = (target, entry) => {
    if (entry.isTomorrow && !prevTomorrow) {
      const divider = document.createElement("div");
      divider.className = "wind-day";
      divider.textContent = "明日";
      target.appendChild(divider);
    }
    prevTomorrow = Boolean(entry.isTomorrow);
    // 現在時刻を含む1時間の列は「いま」と書く（時刻は読み上げ用に残す）。
    const now = Date.now();
    const isNow =
      Number.isFinite(entry.ts) && entry.ts <= now && now < entry.ts + 3600e3;
    const row = createWindRow(entry);
    if (isNow) {
      row.classList.add("is-now");
      const timeEl = row.children[0];
      timeEl.textContent = "いま";
      const hidden = document.createElement("span");
      hidden.className = "visually-hidden";
      hidden.textContent = `（${entry.time}）`;
      timeEl.append(hidden);
    }
    target.appendChild(row);
  };

  entries
    .slice(0, WIND_VISIBLE_COUNT)
    .forEach((entry) => appendWithDivider(grid, entry));

  const rest = entries.slice(WIND_VISIBLE_COUNT);
  if (moreGrid) {
    rest.forEach((entry) => appendWithDivider(moreGrid, entry));
    // 折りたたみは常に閉じた状態から始める
    moreGrid.style.display = "none";
  }
  if (toggle) toggle.hidden = rest.length === 0;
}

function updateWindForecastToggleLabel(isOpen) {
  const btn = document.getElementById("wind-forecast-toggle");
  if (!btn) return;
  const range = windForecastRange ? `（${windForecastRange}）` : "";
  btn.textContent = isOpen
    ? `この先の風${range}を閉じる ▲`
    : `この先の風${range}を表示 ▼`;
  btn.setAttribute("aria-expanded", String(isOpen));
}

function toggleWindForecast() {
  const el = document.getElementById("wind-forecast-more");
  if (!el) return;
  const isHidden = el.style.display === "none" || !el.style.display;
  // 列を横に並べる（.wind-grid は flex）。block にすると縦一列に崩れる。
  el.style.display = isHidden ? "flex" : "none";
  updateWindForecastToggleLabel(isHidden);
}

async function fetchWindForecast(force = false) {
  try {
    const hourBuster = Math.floor(Date.now() / (60 * 60 * 1000));
    const res = await fetchWithTimeout(
      `data/wind_forecast.json?t=${hourBuster}`,
      { force },
    );
    if (!res.ok) throw new Error("wind_forecast.json fetch failed");
    const data = await res.json();
    const now = new Date();
    const cutoff = now.getTime() - 60 * 60 * 1000;
    // JST基準の日付文字列で比較（ブラウザTZがJST以外でも安定）
    const todayJst = toJstDateStr(now);
    // 表示用フィルタ（24時間先までの4-23時）とは別に、系列全体の時刻を保持する。
    // 深夜など「今日の表示行が無い」状態と「系列自体が古い」状態を区別するため。
    const allTs = [];
    const items = (data.items || [])
      .map((item) => {
        const gust = validGust(item.wind_gust_ms, item.wind_speed_ms);
        // item.time は TZ無しISO（例: "2026-06-03T00:00"）。JST固定で解釈する。
        const dt = new Date(parseJstIso(item.time) ?? NaN);
        if (Number.isFinite(dt.getTime())) allTs.push(dt.getTime());
        // ブラウザTZ非依存にJST時刻を抽出
        const jstMs = dt.getTime() + JST_OFFSET_MS;
        const jstDate = new Date(jstMs);
        const hh = jstDate.getUTCHours();
        const mm = jstDate.getUTCMinutes();
        return {
          h: hh,
          ts: dt.getTime(),
          dateJst: toJstDateStr(dt),
          time: String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0"),
          dir:
            item.wind_direction_text ||
            (item.wind_direction_deg != null
              ? getWindDirection16(Number(item.wind_direction_deg))
              : "データなし"),
          deg:
            item.wind_direction_deg != null
              ? Number(item.wind_direction_deg)
              : null,
          speed:
            item.wind_speed_ms != null
              ? Number(item.wind_speed_ms).toFixed(1)
              : null,
          gust: gust != null ? gust.toFixed(1) : null,
        };
      })
      // 24時間先までの日中（4-23時）を出す。当日に限ると夕方以降は残りが
      // 1〜2行しかなく、朝の海に入る判断に要る「明日の朝の風」が見えない。
      .filter(
        (item) =>
          item.h >= 4 &&
          item.h <= 23 &&
          item.ts >= cutoff &&
          item.ts < cutoff + WIND_WINDOW_MS,
      )
      .map((item) => ({ ...item, isTomorrow: item.dateJst !== todayJst }))
      .slice(0, 21);

    // ラベルは折りたたむ側（4件目以降）の時間帯を示す。
    // 1件しか残らない時に "23:00-23:00" とならないよう分岐する。
    const rest = items.slice(WIND_VISIBLE_COUNT);
    const label = (it) => `${it.isTomorrow ? "明日" : ""}${it.time}`;
    windForecastRange =
      rest.length === 0
        ? ""
        : rest.length === 1
          ? label(rest[0])
          : // 両端とも明日なら「明日06:00-23:00」と1回だけ書く
            `${label(rest[0])}-${
              rest[0].isTomorrow
                ? rest[rest.length - 1].time
                : label(rest[rest.length - 1])
            }`;
    renderWindForecast(items);
    updateWindForecastToggleLabel(false);
    document.getElementById("wind-forecast-loading").classList.add("hidden");
    document.getElementById("wind-forecast-content").classList.remove("hidden");
    setSectionError("wind-forecast-error", false);
    // wind_forecast.json は未来48時間分を含むため、生成が数時間前でも
    // 「これから先の行」は妥当なまま。ファイル年齢だけで警告すると
    // Actions の発火遅延のたびに誤警告になるので、系列が現在時刻に
    // 届いているかを主判定にする。
    const covered = allTs.some((ts) => ts >= now.getTime());
    const windNote = document.getElementById("wind-stale");
    if (!covered && windNote) {
      // 系列が現在時刻に届いていない＝表示できる予報が無い。updated_at が
      // 壊れていて経過時間を出せない場合も警告は必ず出す（markStale は
      // 時刻を解釈できないと警告しない設計なので、ここは通さない）。
      const f = freshness(pickTimestamp(data), 0);
      windNote.textContent = f.ms
        ? `データが古い可能性（最終更新 ${f.label}）`
        : "予報データが現在時刻に届いていません";
      windNote.hidden = false;
    } else {
      markStale("wind-stale", pickTimestamp(data), FRESHNESS.wind);
    }
  } catch (e) {
    console.error("Wind forecast error:", e);
    document.getElementById("wind-forecast-loading").classList.add("hidden");
    setSectionError("wind-forecast-error", true);
  }
}

// ─── 9. 統合フェッチ ────────────────────────────────────────
/**
 * NOWカードの鮮度判定に使う時刻を返す。
 * updated_at はジョブ実行時刻でしかないため、実測の観測時刻を優先する。
 * @param {object|null|undefined} wmData weather_marine.json のデータ
 * @returns {string|null} ISO日時文字列
 */
function amedasTimestamp(wmData) {
  return wmData?.jma_amedas?.observed_at ?? pickTimestamp(wmData);
}

/**
 * 波高・海水温として表示する値を選ぶ。
 *
 * marine.current は生成時刻に固定された1点なので、Actions の発火が
 * 数時間遅れるとそのまま「数時間前の波高」になる。hourly 系列があれば
 * 「現在時刻以前で最新の行」を優先し、遅延の影響を受けないようにする。
 * @param {object|null|undefined} marine weather_marine.json の marine
 * @returns {{ms: number|null, wave_height: number|null, sea_surface_temperature: number|null}}
 */
function pickSeaState(marine) {
  const out = { ms: null, wave_height: null, sea_surface_temperature: null };
  const cur = marine?.current;
  if (cur) {
    out.ms = parseJstIso(cur.time);
    out.wave_height = cur.wave_height ?? null;
    out.sea_surface_temperature = cur.sea_surface_temperature ?? null;
  }
  const hourly = marine?.hourly;
  if (hourly && Array.isArray(hourly.time)) {
    const now = Date.now();
    let bestIdx = -1;
    let bestMs = -Infinity;
    hourly.time.forEach((t, i) => {
      const ms = parseJstIso(t);
      if (ms != null && ms <= now && ms > bestMs) {
        bestMs = ms;
        bestIdx = i;
      }
    });
    // 系列そのものが無い項目（APIが返さなかった場合）は current の値を残す。
    // 系列はあるが当該時刻が欠測の場合は「データなし」＝実態どおりに出す。
    const hasWave = Array.isArray(hourly.wave_height);
    const hasSst = Array.isArray(hourly.sea_surface_temperature);
    if (
      bestIdx >= 0 &&
      (hasWave || hasSst) &&
      (out.ms == null || bestMs > out.ms)
    ) {
      out.ms = bestMs;
      if (hasWave) out.wave_height = hourly.wave_height[bestIdx] ?? null;
      if (hasSst) {
        out.sea_surface_temperature =
          hourly.sea_surface_temperature[bestIdx] ?? null;
      }
    }
  }
  return out;
}

/**
 * NOW（気温･風）・MARINE（水温･波高）カードとヒーローの数値を描画する。
 * スナップショット描画とライブ差し替え描画の両方から同じ関数を通すため、
 * 副作用はDOM反映のみに留める。
 * @param {object|null} wmData weather_marine.json 相当のデータ
 */
function renderWeatherCards(wmData) {
  const jma = wmData?.jma_amedas;
  const cw = wmData?.current_weather;

  // 鮮度の警告はページ上部にまとめず、影響を受けるカード内にのみ出す。
  // Actions のスケジュール遅延は種別ごとに独立して起きるため、全体バナーだと
  // 更新できている他の情報まで古いと誤認させてしまう（三原則1: 誤読を防ぐ）。
  const marineFresh = freshness(amedasTimestamp(wmData), FRESHNESS.marine);
  const marineStale = wmData == null || marineFresh.isStale;
  const marineNote = document.getElementById("marine-stale");
  if (marineNote) {
    if (marineStale) {
      marineNote.textContent = marineFresh.ms
        ? `データが古い可能性（最終更新 ${marineFresh.label}）`
        : "最新データを取得できませんでした（表示中の値は古い可能性）";
      marineNote.hidden = false;
    } else {
      marineNote.hidden = true;
    }
    setSourceFreshness(marineNote, marineFresh.ms, marineStale);
  }

  // 観測時刻を明示する。「いつの実測値か」が分かれば、多少古くても
  // 利用者が自分で判断できる（三原則1）。
  const observedEl = document.getElementById("amedas-observed");
  if (observedEl) {
    const observedMs = parseIso(jma?.observed_at);
    if (observedMs != null) {
      observedEl.textContent = `（${formatJstHhMm(observedMs)} 観測）`;
      observedEl.hidden = false;
    } else {
      observedEl.hidden = true;
    }
  }

  // アメダスstale(前回値引き継ぎ)またはweather_marine取得失敗時に注記を点灯。
  const staleEl = document.getElementById("amedas-stale");
  if (staleEl)
    staleEl.hidden = !((jma && jma.stale === true) || wmData == null);

  if (jma) {
    setText("temp", jma.temp != null ? `${jma.temp}℃` : "--℃");
    setText("humidity", jma.humidity != null ? `${jma.humidity} %` : "-- %");
    setText("wind", jma.wind != null ? `${jma.wind} m/s` : "-- m/s");
    setText("wind-dir", getWindDirectionJma(jma.windDirection));
    setText(
      "precip-1h",
      // 欠測（品質管理フラグ不良・未観測）を「0 mm」と書くと、降っていても
      // 「降っていない」と読ませてしまう（三原則1: ダミー値で誤読させない）。
      jma.precipitation1h != null ? `${jma.precipitation1h} mm` : "-- mm",
    );
    setHeroValue("hero-temp", jma.temp != null ? jma.temp : "--");
    setHeroValue("hero-wind", jma.wind != null ? jma.wind : "--");
    setText("hero-temp-sub", "辻堂の実測");
    // アメダスの風向は 1=北北東 … 16=北（22.5°刻み）、0=静穏。
    const wd = jma.windDirection;
    setHeroWind(
      getWindDirectionJma(wd),
      Number.isInteger(wd) && wd > 0 ? wd * 22.5 : null,
    );
  } else if (cw) {
    setText("temp", `${cw.temperature}℃`);
    setText("humidity", "-- %");
    setText("wind", `${cw.windspeed} m/s`);
    setText("wind-dir", getWindDirection16(cw.winddirection));
    setText("precip-1h", "-- mm");
    setHeroValue("hero-temp", cw.temperature);
    setHeroValue("hero-wind", cw.windspeed);
    setText("hero-temp-sub", "予測値");
    setHeroWind(getWindDirection16(cw.winddirection), cw.winddirection);
  } else {
    setText("temp", "データなし");
    setText("humidity", "--");
    setText("wind", "データなし");
    setText("wind-dir", "--");
    setText("precip-1h", "--");
    setHeroValue("hero-temp", "--");
    setHeroValue("hero-wind", "--");
    setText("hero-temp-sub", "--");
    setHeroWind("--", null);
  }

  const sea = pickSeaState(wmData?.marine);
  setText(
    "wave-height",
    sea.wave_height != null ? `${sea.wave_height} m` : "データなし",
  );
  setHeroValue(
    "hero-wave",
    sea.wave_height != null ? Number(sea.wave_height).toFixed(1) : "--",
  );
  if (sea.sea_surface_temperature != null) {
    setText("sea-temp", `${sea.sea_surface_temperature}℃`);
    setHeroValue("hero-sea-temp", sea.sea_surface_temperature);
  } else {
    setText("sea-temp", "データなし");
    setHeroValue("hero-sea-temp", "--");
  }
  // 予測値なので系列が現在時刻に届いていれば古くない。届かない時だけ警告する。
  const seaNote = document.getElementById("sea-stale");
  if (seaNote) {
    const ageMs = sea.ms == null ? null : Date.now() - sea.ms;
    if (wmData != null && ageMs != null && ageMs <= FRESHNESS.seaState) {
      seaNote.hidden = true;
    } else {
      seaNote.textContent =
        ageMs != null
          ? `データが古い可能性（${humanAge(ageMs)}の値）`
          : "最新データを取得できませんでした（表示中の値は古い可能性）";
      seaNote.hidden = false;
    }
    setSourceFreshness(
      seaNote,
      sea.ms,
      !(wmData != null && ageMs != null && ageMs <= FRESHNESS.seaState),
    );
  }
}

/**
 * ヒーローの数値を差し替える。更新で値が変わった時だけ短く強調し、
 * 「どこが変わったか」を目で追えるようにする（初回表示・同値では動かさない）。
 * @param {string} id
 * @param {string|number} text
 */
function setHeroValue(id, text) {
  const el = document.getElementById(id);
  if (!el) return;
  const prev = el.textContent.trim();
  const next = String(text);
  el.textContent = text;
  if (prev === next || prev === "--" || prev === "" || next === "--") return;
  el.classList.remove("is-changed");
  // クラスを付け直してもアニメーションは再生されないため、リフローを挟む。
  void el.offsetWidth;
  el.classList.add("is-changed");
}

/**
 * ヒーローの WIND カードに風向（16方位の語＋矢印）を出す。
 * 矢印は風下（風が向かう方位）を指し、風予報の矢印と向きをそろえる。
 * @param {string} label 「北」「静穏」「--」など
 * @param {number|null} deg 風が吹いてくる方位（度）。無ければ矢印を隠す
 */
function setHeroWind(label, deg) {
  setText("hero-wind-dir", label);
  const arrow = document.getElementById("hero-wind-arrow");
  if (!arrow) return;
  const n = deg == null || deg === "" ? NaN : Number(deg);
  if (!Number.isFinite(n) || label === "静穏" || label === "--") {
    arrow.hidden = true;
    return;
  }
  const snapped = Math.round(n / 22.5) * 22.5;
  arrow.style.setProperty(
    "--deg",
    `${(((snapped + 180) % 360) + 360) % 360}deg`,
  );
  arrow.hidden = false;
}

/**
 * 潮汐カードに今日の日の出・日の入りを出す（端末内の計算値）。
 * @param {number} [nowMs]
 */
function renderSunTimes(nowMs = Date.now()) {
  const row = document.getElementById("sun-row");
  if (!row) return;
  const st = sunTimes(toJstDateStr(new Date(nowMs)));
  if (!st) {
    row.hidden = true;
    return;
  }
  setText("sun-rise", formatJstHhMm(st.rise));
  setText("sun-set", formatJstHhMm(st.set));
  row.hidden = false;
}

/** 要素のテキストを空白を詰めて返す（無ければ空文字）。 */
function textOf(sel) {
  const el = document.querySelector(sel);
  return el ? el.textContent.replace(/\s+/g, " ").trim() : "";
}

/**
 * 共有用の要約文を、画面に表示中の値から組み立てる。
 * 取得できていない項目（"--" 等）は載せない（三原則1: ダミー値を広めない）。
 * @returns {string}
 */
function buildShareSummary() {
  const ok = (v) => v && !/^(--|データなし|読み込み中)/.test(v);
  const now = new Date().toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const lines = [`ちがログ（${now}）`];

  const tideType = textOf("#tide-type").replace(/\s*\(.*$/, "");
  const chips = (cls) =>
    [...document.querySelectorAll(`.${cls} .tide-chip`)]
      .map((c) => c.firstChild?.textContent?.trim())
      .filter(Boolean)
      .join("・");
  const high = chips("tide-high");
  const low = chips("tide-low");
  const tideParts = [];
  if (ok(tideType)) tideParts.push(tideType);
  if (high) tideParts.push(`満潮 ${high}`);
  if (low) tideParts.push(`干潮 ${low}`);
  if (tideParts.length) lines.push(`潮: ${tideParts.join("／")}`);

  const wave = textOf("#hero-wave");
  const sea = textOf("#hero-sea-temp");
  const air = textOf("#hero-temp");
  const wind = textOf("#hero-wind");
  const dir = textOf("#hero-wind-dir");
  const now2 = [];
  if (ok(wave)) now2.push(`波 ${wave}m`);
  if (ok(sea)) now2.push(`水温 ${sea}℃`);
  if (ok(air)) now2.push(`気温 ${air}℃`);
  if (ok(wind)) now2.push(`${ok(dir) ? `${dir}の風 ` : "風 "}${wind}m/s`);
  if (now2.length) lines.push(now2.join("・"));

  // 警報は確認できている時だけ載せる（未確認を「なし」と伝えない）。
  if (!document.querySelector(".warning-unconfirmed")) {
    const names = [
      ...document.querySelectorAll("#jma-warning-list .warning-name"),
    ]
      .map((n) => n.textContent.trim())
      .filter(Boolean);
    if (names.length) lines.push(`発表中: ${names.join("・")}`);
  }

  lines.push(location.href.split(/[?#]/)[0]);
  return lines.join("\n");
}

let _statusToastTimer = null;
/**
 * 手動更新の完了・共有の結果を約2秒知らせる。
 * 更新プロンプト用 #toast とは別要素（#refresh-toast）のため状態が競合しない。
 */
function showStatusToast(text) {
  const t = document.getElementById("refresh-toast");
  if (!t) return;
  clearTimeout(_statusToastTimer);
  t.textContent = text;
  t.style.display = "block";
  requestAnimationFrame(() => t.classList.add("show"));
  _statusToastTimer = setTimeout(() => {
    t.classList.remove("show");
    setTimeout(() => {
      t.style.display = "none";
    }, 400);
  }, 2000);
}

/** Web Share API があれば共有シートへ、無ければクリップボードへ写す。 */
async function shareSummary() {
  const text = buildShareSummary();
  if (navigator.share) {
    try {
      await navigator.share({ text });
    } catch (e) {
      // 利用者が閉じた（AbortError）だけなら何も出さない。
      if (e && e.name !== "AbortError") console.warn("share failed", e);
    }
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showStatusToast("今の海の情報をコピーしました");
  } catch (e) {
    console.warn("clipboard failed", e);
    showStatusToast("コピーできませんでした");
  }
}

/**
 * アメダスの観測が古い場合だけ、気象庁から実測値を取り直して差し替える。
 * 十分新しければ外部リクエストを1本も出さない（三原則3: API節約）。
 * @param {object|null} wmData スナップショット
 * @returns {Promise<object|null>} 差し替え後のデータ。差し替え不要・失敗時は null
 */
async function upgradeWithLiveAmedas(wmData, force = false) {
  const f = freshness(
    wmData?.jma_amedas?.observed_at,
    LIVE_AMEDAS.staleAfterMs,
  );
  // jma_amedas 自体が無い場合（気象庁側の取得が失敗し引き継ぎ値も無い）は
  // updated_at が新しくても表示が Open-Meteo 値のままになるため取得を試みる。
  if (f.ms != null && !f.isStale && !force) return null;
  const live = await fetchLiveAmedas(force);
  if (!live) return null;
  return { ...(wmData || {}), jma_amedas: live };
}

// 骨組み（スケルトン）を出し続ける上限。波・気温の取得が遅くても、これを過ぎたら
// 届いた区画から見せる（未着の区画は「取得中...」「--」のまま）。
const REVEAL_MAX_WAIT_MS = 1500;
// 波・気温が届いた後、同時に届く他の自サイトデータを待つ猶予。まとめて描くと
// レイアウトのずれが減る。
const REVEAL_GRACE_MS = 200;

const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 骨組みを消して本体を見せる。2回目以降は何も変わらない。 */
function revealContent() {
  const skeletonEl = document.getElementById("skeleton-loading");
  if (skeletonEl) skeletonEl.style.display = "none";
  const contentEl = document.getElementById("weather-content");
  if (!contentEl || !contentEl.classList.contains("hidden")) return;
  contentEl.classList.remove("hidden");
  // グラフ描画時点では #weather-content が display:none のため、
  // そこでの scrollLeft 代入は 0 にクランプされて捨てられる。
  // レイアウト確定後に改めて「今」の位置へ寄せる。
  requestAnimationFrame(scrollChartsToNow);
  // 未設定(0)のままだと、表示直後のタップで「更新する」トーストが出る。
  if (!_lastFetchTime) _lastFetchTime = Date.now();
}

async function fetchWeatherData(isManual = false) {
  if (_isFetching) return;
  _isFetching = true;
  const timeEl = document.getElementById("current-time");
  try {
    // 事前UI更新は try 内で行う。ここで例外が出ると finally を経ずに
    // _isFetching が true のまま残り、以降の更新が全て無視されるため。
    if (timeEl && timeEl.textContent !== "") {
      timeEl.textContent = "データを更新中…";
      timeEl.classList.add("is-loading");
      const wc = document.getElementById("weather-content");
      if (wc) wc.classList.add("is-updating");
      if (isManual) {
        if (_reducedMotion.matches) {
          window.scrollTo(0, 0);
        } else {
          (function smoothTop() {
            const start = window.scrollY,
              t0 = performance.now();
            function step(t) {
              const p = Math.min((t - t0) / 500, 1);
              window.scrollTo(0, start * (1 - p * p * (3 - 2 * p)));
              if (p < 1) requestAnimationFrame(step);
            }
            requestAnimationFrame(step);
          })();
        }
      }
    }

    // 各セクションは相互依存がないため全fetchを並行実行（初期表示を高速化）。
    // 部分失敗はセクション単位のエラーUIで吸収する。
    const localTasks = Promise.allSettled([
      calculateTide(isManual),
      fetchTideExtremes(isManual),
      fetchJmaForecast(isManual),
      fetchHeatstrokeAlert(isManual),
      fetchWaveGuidance(isManual),
      fetchWindForecast(isManual),
    ]);
    // 外部API（警報BFF・気象庁）は応答が遅れることがあるため、本体の表示を
    // 待たせない。届くまで警報の区画は「取得中...」と出る（三原則1・2）。
    const externalTasks = Promise.allSettled([
      fetchJmaWarning(isManual),
      fetchTsunami(isManual),
    ]);
    const wmTask = fetchCached(
      "data/weather_marine.json",
      "cache_weather_marine",
      { force: isManual },
    ).catch((e) => {
      console.warn("weather_marine.json fetch failed:", e);
      return null;
    });
    _sleep(REVEAL_MAX_WAIT_MS).then(revealContent);

    const wmData = await wmTask;
    // まずスナップショットで描画する。ライブ補完は表示確定後に回し、
    // 初期表示を外部APIの応答で待たせない（三原則2）。
    renderWeatherCards(wmData);
    renderSunTimes();
    await Promise.race([localTasks, _sleep(REVEAL_GRACE_MS)]);
    revealContent();
    // 数値タイルは更新済み。残りの区画を待つ間まで明滅させ続けない。
    document.getElementById("weather-content")?.classList.remove("is-updating");
    // 初回は更新ボタンを空のまま待たせない（再取得中は「更新中」を保つ）。
    if (timeEl && timeEl.textContent === "")
      displayFetchTime(amedasTimestamp(wmData));

    // アメダスの観測が古い時だけ気象庁から取り直して差し替える。
    // ここまでで描画は完了しているため、失敗してもスナップショット表示が残る。
    // 残りの区画の完了は待たずに始める。
    const liveTask = upgradeWithLiveAmedas(wmData, isManual).then((live) => {
      if (live) renderWeatherCards(live);
      return live;
    });

    await Promise.all([localTasks, externalTasks]);
    _lastFetchTime = Date.now();
    displayFetchTime(amedasTimestamp(wmData));
    // 手動更新時はデータが同一でも完了フィードバックを表示する
    if (isManual) showRefreshDone();

    const live = await liveTask;
    if (live) displayFetchTime(amedasTimestamp(live));
  } catch (error) {
    console.error("Fetch error:", error);
    _showGlobalError();
    const wc = document.getElementById("weather-content");
    if (wc) wc.classList.remove("is-updating");
    if (timeEl && timeEl.textContent.includes("更新中")) displayFetchTime();
  } finally {
    _isFetching = false;
    if (timeEl) timeEl.classList.remove("is-loading");
  }
}

function showToast() {
  if (_toastShown) return;
  const t = document.getElementById("toast");
  if (!t) return;
  _toastShown = true;
  t.style.display = "block";
  setTimeout(() => t.classList.add("show"), 10);
  setTimeout(() => hideToast(), 8000);
}

function hideToast() {
  const t = document.getElementById("toast");
  if (!t) return;
  t.classList.remove("show");
  setTimeout(() => {
    t.style.display = "none";
    _toastShown = false;
  }, 400);
}

/** 手動更新の完了トーストを約2秒表示する（#toast とは別要素）。 */
function showRefreshDone() {
  showStatusToast("最新の情報に更新しました");
}

// ─── 10. ダークモード追従 ───────────────────────────────────
const _prefersDark = window.matchMedia("(prefers-color-scheme: dark)");

function _updateChartsTheme(e) {
  const isDark = e.matches;
  const tickColor = isDark ? "#94a3b8" : "#707070";
  const gridColor = isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.05)";
  if (window.Chart) {
    Chart.defaults.font.family =
      'Inter, "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Noto Sans CJK JP", "Yu Gothic UI", "Yu Gothic", Meiryo, sans-serif';
    Chart.defaults.color = tickColor;
    Chart.defaults.borderColor = gridColor;
  }
  if (tideChartInstance) {
    tideChartInstance.options.scales.x.ticks.color = tickColor;
    tideChartInstance.options.scales.y.ticks.color = tickColor;
    tideChartInstance.update();
  }
  if (waveChartInstance) {
    waveChartInstance.options.scales.x.ticks.color = tickColor;
    waveChartInstance.options.scales.yWave.ticks.color = tickColor;
    waveChartInstance.options.scales.yPeriod.ticks.color = tickColor;
    waveChartInstance.update();
  }
}

_prefersDark.addEventListener("change", _updateChartsTheme);
_updateChartsTheme(_prefersDark);

// ─── 11. DOMイベントバインド ────────────────────────────────
function _onUserInteraction() {
  if (Date.now() - _lastFetchTime >= 3 * 60 * 60 * 1000) showToast();
}

// defer 実行時点でDOMは構築済みのため、フォントCSSは即時に適用開始する。
applyDeferredStyles();

document.addEventListener("DOMContentLoaded", () => {
  fetchWeatherData();
  // 災害情報は通常データより高頻度に再確認する。Worker/JMA側の60秒
  // キャッシュにより、閲覧者数に比例して取得元へ負荷を掛けない。
  const ALERT_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
  setInterval(() => {
    if (document.visibilityState === "visible") {
      Promise.allSettled([
        fetchJmaWarning(),
        fetchTsunami(),
        fetchHeatstrokeAlert(),
      ]);
    }
  }, ALERT_REFRESH_INTERVAL_MS);
  // 背景タブで間引かれるsetIntervalを避け、経過時間を見て再帰実行
  const REFRESH_INTERVAL_MS = 3 * 60 * 60 * 1000;
  const scheduleNextFetch = () => {
    setTimeout(() => {
      const elapsed = Date.now() - _lastFetchTime;
      if (elapsed >= REFRESH_INTERVAL_MS) {
        fetchWeatherData().finally(scheduleNextFetch);
      } else {
        scheduleNextFetch();
      }
    }, REFRESH_INTERVAL_MS);
  };
  scheduleNextFetch();

  // 旧インライン onclick の置換
  // data-scroll-to は必ず <button> に付ける。div + tabindex だと Enter/Space を
  // 自前で拾う必要があり、役割も支援技術に伝わらない。
  document.querySelectorAll("[data-scroll-to]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = document.getElementById(el.dataset.scrollTo);
      if (!target) return;
      const behavior = _reducedMotion.matches ? "auto" : "smooth";
      target.scrollIntoView({ behavior, block: "start" });
    });
  });
  const overviewBtn = document.getElementById("jma-overview-toggle");
  if (overviewBtn) overviewBtn.addEventListener("click", toggleOverview);
  const windBtn = document.getElementById("wind-forecast-toggle");
  if (windBtn) windBtn.addEventListener("click", toggleWindForecast);
  const toast = document.getElementById("toast");
  if (toast)
    toast.addEventListener("click", () => {
      fetchWeatherData();
      hideToast();
    });
  const currentTime = document.getElementById("current-time");
  if (currentTime)
    currentTime.addEventListener("click", () => fetchWeatherData(true));
  // 共有シートもクリップボードも無い環境ではボタン自体を出さない。
  const shareBtn = document.getElementById("share-btn");
  if (shareBtn && (navigator.share || navigator.clipboard)) {
    shareBtn.hidden = false;
    shareBtn.addEventListener("click", shareSummary);
  }

  // ヘッダーが画面外に出たら簡易サイトバーを表示
  const siteBar = document.getElementById("site-bar");
  const headerEl = document.querySelector("header");
  if (siteBar && headerEl && "IntersectionObserver" in window) {
    new IntersectionObserver(
      ([entry]) =>
        siteBar.classList.toggle("is-visible", !entry.isIntersecting),
      { rootMargin: "-8px 0px 0px 0px", threshold: 0 },
    ).observe(headerEl);
  }
});

["click", "touchstart"].forEach((ev) =>
  document.addEventListener(ev, _onUserInteraction),
);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  const elapsed = Date.now() - _lastFetchTime;
  if (elapsed >= 10 * 60 * 1000) {
    fetchWeatherData();
  } else if (elapsed >= 3 * 60 * 1000) {
    showToast();
  }
});

window.addEventListener("pageshow", (e) => {
  if (e.persisted) fetchWeatherData();
});

// ─── グローバルエラー境界 ───────────────────────────────────
// 想定外の例外・未処理Promiseでも、骨組み残り/白画面を避けてエラーUIを表示する。
function _showGlobalError() {
  // 初期表示が済んでいれば全面エラーへは戻さない。以降の想定外エラー
  // （グラフ操作中の例外など）で、正常に表示中のデータの上に
  // 「取得に失敗しました」を出し続けてしまうため。各セクションは
  // 個別のエラーUIと鮮度注記を持つ。この境界の目的は骨組み残り・白画面の救済。
  const content = document.getElementById("weather-content");
  if (content && !content.classList.contains("hidden")) return;
  const sk = document.getElementById("skeleton-loading");
  if (sk) sk.style.display = "none";
  const err = document.getElementById("error");
  if (err) {
    err.classList.remove("hidden");
    err.style.display = "block";
  }
}

window.addEventListener("error", _showGlobalError);
window.addEventListener("unhandledrejection", _showGlobalError);

// ─── 英語表示（おまけ） ─────────────────────────────────────
// 日本語版が本体。英語表示はいつ削除してもよい補助機能で、日本語版の速度・
// 保守を優先する（CLAUDE.md「英語表示（おまけ）の扱い」）。日本語利用者には
// en.js を配らず、「English」を押した時と、その選択を覚えている再訪時だけ読み込む。
// 削除する時は、このブロック・index.html の #lang-toggle・style.css の
// .lang-toggle・assets/js/en.js を消せば日本語版には影響しない。
//
// en.js の URL は app.js 自身の URL から作り、?v= も引き継ぐ（sw.js の
// Stale-While-Revalidate で古い en.js が返らないよう、版を app.min.js と揃える）。
const _EN_SRC = (
  document.currentScript?.src ||
  document.querySelector?.('script[src*="/app.min.js"], script[src*="/app.js"]')
    ?.src
)?.replace(/app(\.min)?\.js/, "en.js");

function _loadEnglish() {
  if (!_EN_SRC || document.getElementById("en-script")) return;
  const s = document.createElement("script");
  s.id = "en-script";
  s.src = _EN_SRC;
  // 取得失敗（オフライン等）なら要素を外して、もう一度押せば再試行できるようにする。
  s.onerror = () => s.remove();
  document.head.appendChild(s);
}

(function () {
  let saved = null;
  try {
    saved = localStorage.getItem("lang");
  } catch {
    // ストレージを使えない環境では日本語のまま
  }
  if (saved === "en") {
    _loadEnglish();
    return;
  }
  // 英語表示中のボタン（日本語へ戻す）は en.js 側が受け持つ。
  document.getElementById?.("lang-toggle")?.addEventListener?.("click", () => {
    if (document.documentElement.lang === "en") return;
    try {
      localStorage.setItem("lang", "en");
    } catch {
      // 保存できなくても今回の表示は英語にする
    }
    _loadEnglish();
  });
})();
