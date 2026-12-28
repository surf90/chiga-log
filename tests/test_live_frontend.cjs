// フロントのデータ鮮度まわり（アメダスのライブ補完・波高の時系列選択・
// 風予報のカバレッジ判定）の回帰テスト。
// GitHub Actions の schedule 発火遅延（2026-08 実測で最大12時間）に対して、
// 「必要な時だけ外部取得する」「予報は誤警告しない」ことを固定する。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const APP_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "assets", "js", "app.js"),
  "utf8",
);

test("all inline SVG icons remain intact after CSS minification", () => {
  const iconNames = ["warning", "check", "wind-arrow", "refresh"];
  for (const file of ["style.css", "style.min.css"]) {
    const css = fs.readFileSync(
      path.join(__dirname, "..", "assets", "css", file),
      "utf8",
    );
    for (const name of iconNames) {
      const match = css.match(
        new RegExp(
          `--icon-${name}:\\s*url\\("data:image/svg\\+xml,([^"]+)"\\)`,
        ),
      );
      assert.ok(match, `${file}: ${name} data URI is present`);
      assert.doesNotMatch(
        match[1],
        /\s/,
        `${file}: ${name} URI has no raw spaces`,
      );
      const svg = decodeURIComponent(match[1]);
      assert.match(
        svg,
        /^<svg xmlns=/,
        `${file}: ${name} SVG attributes stay separated`,
      );
      assert.match(
        svg,
        /viewBox='0 0 24 24'/,
        `${file}: ${name} viewBox stays valid`,
      );
      assert.match(svg, /<path d='[^']+'/, `${file}: ${name} path stays valid`);
      assert.match(svg, /<\/svg>$/, `${file}: ${name} SVG remains complete`);
    }
  }
});

// 2026-08-29T10:30 JST 固定。アメダスの3時間ブロックは 09、直近スロットは 10:20。
const NOW_ISO = "2026-08-29T01:30:00Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeElement() {
  const el = {
    className: "",
    textContent: "",
    innerHTML: "",
    hidden: false,
    children: [],
    style: {
      _props: {},
      setProperty(k, v) {
        this._props[k] = v;
      },
    },
    attributes: {},
    classList: {
      _set: new Set(),
      add(c) {
        this._set.add(c);
      },
      remove(c) {
        this._set.delete(c);
      },
      contains(c) {
        return this._set.has(c);
      },
      toggle(c, on) {
        if (on) this._set.add(c);
        else this._set.delete(c);
      },
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    prepend(...nodes) {
      this.children.unshift(...nodes);
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    addEventListener() {},
  };
  return el;
}

/** 実ブラウザの Storage と同じ列挙API（length / key(i)）を持つスタブ。 */
function makeStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    _map: map,
  };
}

function buildContext({ fetchImpl } = {}) {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  };

  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [NOW_ISO]));
    }
    static now() {
      return NOW_MS;
    }
  }

  const calls = [];
  const sessionStorage = makeStorage();
  const context = {
    AbortSignal,
    Chart: function Chart() {},
    Date: FixedDate,
    Intl,
    URL,
    console,
    fetch: async (url) => {
      calls.push(String(url));
      if (fetchImpl) return fetchImpl(String(url));
      return { ok: true, json: async () => ({}) };
    },
    localStorage: makeStorage(),
    navigator: {},
    performance,
    requestAnimationFrame() {},
    sessionStorage,
    setInterval() {},
    setTimeout() {},
    clearInterval() {},
    clearTimeout() {},
    window: {
      SITE_CONFIG: {},
      addEventListener() {},
      location: { protocol: "https:" },
      matchMedia: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }),
    },
    document: {
      addEventListener() {},
      body: makeElement(),
      createElement: () => makeElement(),
      createTextNode: (textContent) => ({ textContent }),
      currentScript: null,
      getElementById,
      querySelectorAll: () => [],
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(APP_SOURCE, context);
  return { context, elements, calls, getElementById, sessionStorage };
}

const jsonResponse = (payload) => ({ ok: true, json: async () => payload });

// ─── アメダス値の品質管理フラグ ────────────────────────────────
test("amedasQcValue mirrors the Python _qc_value rules", () => {
  const { context } = buildContext();
  const run = (expr) => vm.runInContext(expr, context);
  assert.equal(run("amedasQcValue([25.3, 0])"), 25.3);
  assert.equal(run("amedasQcValue([25.3, 1])"), null);
  assert.equal(run("amedasQcValue([null, 0])"), null);
  assert.equal(run("amedasQcValue([25.3])"), null);
  assert.equal(run("amedasQcValue(25.3)"), null);
  assert.equal(run("amedasQcValue(undefined)"), null);
});

// ─── 地点別JSONのURL（JSTの3時間ブロック） ────────────────────
test("amedasPointRef builds the JST 3-hour block URL", () => {
  const { context } = buildContext();
  const ref = vm.runInContext("amedasPointRef(Date.now())", context);
  assert.equal(
    ref.url,
    "https://www.jma.go.jp/bosai/amedas/data/point/46141/20260829_09.json",
  );
  assert.equal(ref.key, "cache_amedas_46141_20260829_09");
  // 3時間前は 06 ブロック
  const prev = vm.runInContext(
    "amedasPointRef(Date.now() - 3 * 3600e3)",
    context,
  );
  assert.match(prev.url, /20260829_06\.json$/);
});

// ─── ライブ取得 ────────────────────────────────────────────────
test("fetchLiveAmedas takes the newest slot and drops QC-flagged values", async () => {
  const { context } = buildContext({
    fetchImpl: async () =>
      jsonResponse({
        20260829101000: { temp: [24.9, 0], wind: [3.0, 0] },
        20260829102000: {
          temp: [25.3, 0],
          wind: [3.2, 0],
          windDirection: [1, 0],
          humidity: [71, 0],
          precipitation1h: [0.5, 1],
        },
      }),
  });
  const live = await vm.runInContext("fetchLiveAmedas()", context);
  assert.equal(live.observed_at, "2026-08-29T10:20:00+09:00");
  assert.equal(live.temp, 25.3);
  assert.equal(live.humidity, 71);
  // フラグ1（品質不良）は欠測扱い
  assert.equal(live.precipitation1h, null);
});

test("fetchLiveAmedas falls back to the previous 3-hour block when empty", async () => {
  const { context, calls } = buildContext({
    fetchImpl: async (url) =>
      url.includes("_09.json")
        ? jsonResponse({})
        : jsonResponse({ 20260829085000: { temp: [24.1, 0] } }),
  });
  const live = await vm.runInContext("fetchLiveAmedas()", context);
  assert.equal(live.temp, 24.1);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /20260829_06\.json/);
});

test("fetchLiveAmedas returns null when the fetch fails", async () => {
  const { context } = buildContext({
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(await vm.runInContext("fetchLiveAmedas()", context), null);
});

test("fetchLiveAmedas returns null when every value is missing", async () => {
  const { context } = buildContext({
    fetchImpl: async () =>
      jsonResponse({ 20260829102000: { temp: [25.3, 1], wind: [3.2, 1] } }),
  });
  assert.equal(await vm.runInContext("fetchLiveAmedas()", context), null);
});

// ─── 取得を出す条件（三原則3: 必要な時だけ） ──────────────────
test("upgradeWithLiveAmedas issues no request while the observation is fresh", async () => {
  const { context, calls } = buildContext();
  const result = await vm.runInContext(
    `upgradeWithLiveAmedas({
       updated_at: "2026-08-29T10:00:00+09:00",
       jma_amedas: { observed_at: "2026-08-29T10:20:00+09:00", temp: 25.3 },
     })`,
    context,
  );
  assert.equal(result, null);
  assert.deepEqual(calls, []);
});

test("upgradeWithLiveAmedas refreshes a stale observation", async () => {
  const { context, calls } = buildContext({
    fetchImpl: async () =>
      jsonResponse({ 20260829102000: { temp: [25.3, 0], wind: [3.2, 0] } }),
  });
  const result = await vm.runInContext(
    `upgradeWithLiveAmedas({
       updated_at: "2026-08-29T06:30:00+09:00",
       jma_amedas: { observed_at: "2026-08-29T06:20:00+09:00", temp: 21.0 },
       marine: { current: { time: "2026-08-29T06:30+09:00", wave_height: 0.5 } },
     })`,
    context,
  );
  assert.equal(calls.length, 1);
  assert.equal(result.jma_amedas.temp, 25.3);
  // 差し替えるのはアメダスだけ。他のキーはスナップショットのまま残す。
  assert.equal(result.marine.current.wave_height, 0.5);
});

test("upgradeWithLiveAmedas fetches when the snapshot has no observation at all", async () => {
  // updated_at が新しくても jma_amedas が無ければ表示は Open-Meteo 値のまま。
  // 気象庁を一次ソースに戻すため取得を試みる（三原則1）。
  const { context, calls } = buildContext({
    fetchImpl: async () =>
      jsonResponse({ 20260829102000: { temp: [25.3, 0], wind: [3.2, 0] } }),
  });
  const result = await vm.runInContext(
    `upgradeWithLiveAmedas({
       updated_at: "2026-08-29T10:32:00+09:00",
       current_weather: { temperature: 24.7, windspeed: 3.47 },
     })`,
    context,
  );
  assert.equal(calls.length, 1);
  assert.equal(result.jma_amedas.temp, 25.3);
  assert.equal(result.current_weather.temperature, 24.7);
});

test("upgradeWithLiveAmedas keeps the snapshot when the live fetch fails", async () => {
  const { context } = buildContext({
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  const result = await vm.runInContext(
    `upgradeWithLiveAmedas({
       jma_amedas: { observed_at: "2026-08-29T06:20:00+09:00", temp: 21.0 },
     })`,
    context,
  );
  assert.equal(result, null);
});

// ─── 波高・海水温は時系列から現在時刻の行を選ぶ ───────────────
test("pickSeaState prefers the hourly row covering now over a stale current", () => {
  const { context } = buildContext();
  const sea = vm.runInContext(
    `pickSeaState({
       current: { time: "2026-08-29T06:30+09:00", wave_height: 0.9, sea_surface_temperature: 26.0 },
       hourly: {
         time: ["2026-08-29T09:00+09:00", "2026-08-29T10:00+09:00", "2026-08-29T11:00+09:00"],
         wave_height: [0.6, 0.5, 0.4],
         sea_surface_temperature: [27.1, 27.3, 27.5],
       },
     })`,
    context,
  );
  assert.equal(sea.wave_height, 0.5);
  assert.equal(sea.sea_surface_temperature, 27.3);
  assert.equal(sea.ms, Date.parse("2026-08-29T10:00:00+09:00"));
});

test("pickSeaState falls back to current when no hourly series exists", () => {
  const { context } = buildContext();
  const sea = vm.runInContext(
    `pickSeaState({
       current: { time: "2026-08-29T10:30+09:00", wave_height: 0.5, sea_surface_temperature: 27.3 },
     })`,
    context,
  );
  assert.equal(sea.wave_height, 0.5);
  assert.equal(sea.ms, Date.parse("2026-08-29T10:30:00+09:00"));
});

test("pickSeaState keeps current values for series the API did not return", () => {
  // hourly に sea_surface_temperature が無い場合でも、wave_height だけ
  // 新しい行へ更新し、海水温は current の値を残す（値を消さない）。
  const { context } = buildContext();
  const sea = vm.runInContext(
    `pickSeaState({
       current: { time: "2026-08-29T06:30+09:00", wave_height: 0.9, sea_surface_temperature: 26.0 },
       hourly: { time: ["2026-08-29T10:00+09:00"], wave_height: [0.5] },
     })`,
    context,
  );
  assert.equal(sea.wave_height, 0.5);
  assert.equal(sea.sea_surface_temperature, 26.0);
});

test("pickSeaState reports a gap in an existing series as missing", () => {
  const { context } = buildContext();
  const sea = vm.runInContext(
    `pickSeaState({
       current: { time: "2026-08-29T06:30+09:00", wave_height: 0.9 },
       hourly: {
         time: ["2026-08-29T10:00+09:00"],
         wave_height: [null],
         sea_surface_temperature: [27.3],
       },
     })`,
    context,
  );
  assert.equal(sea.wave_height, null);
  assert.equal(sea.sea_surface_temperature, 27.3);
});

test("pickSeaState ignores future hourly rows", () => {
  const { context } = buildContext();
  const sea = vm.runInContext(
    `pickSeaState({
       current: { time: "2026-08-29T10:00+09:00", wave_height: 0.5 },
       hourly: { time: ["2026-08-29T23:00+09:00"], wave_height: [2.0] },
     })`,
    context,
  );
  assert.equal(sea.wave_height, 0.5);
});

// ─── 描画と注記 ────────────────────────────────────────────────
test("renderWeatherCards shows the observation time and hides the stale note", () => {
  const { context, getElementById } = buildContext();
  vm.runInContext(
    `renderWeatherCards({
       updated_at: "2026-08-29T10:32:00+09:00",
       jma_amedas: { observed_at: "2026-08-29T10:20:00+09:00", temp: 25.3, wind: 3.2, humidity: 71, windDirection: 1, precipitation1h: 0 },
       marine: { current: { time: "2026-08-29T10:30+09:00", wave_height: 0.5, sea_surface_temperature: 27.3 } },
     })`,
    context,
  );
  assert.equal(getElementById("temp").textContent, "25.3℃");
  assert.equal(getElementById("amedas-observed").textContent, "（10:20 観測）");
  assert.equal(getElementById("amedas-observed").hidden, false);
  assert.equal(getElementById("marine-stale").hidden, true);
  assert.equal(getElementById("sea-stale").hidden, true);
});

test("renderWeatherCards warns when the observation itself is hours old", () => {
  const { context, getElementById } = buildContext();
  vm.runInContext(
    `renderWeatherCards({
       updated_at: "2026-08-29T10:32:00+09:00",
       jma_amedas: { observed_at: "2026-08-29T06:20:00+09:00", temp: 21.0 },
     })`,
    context,
  );
  // updated_at が新しくても、実測が4時間前なら警告する（誤読防止）
  assert.equal(getElementById("marine-stale").hidden, false);
  assert.match(getElementById("marine-stale").textContent, /4時間前/);
});

test("renderWeatherCards warns when the sea-state series no longer covers now", () => {
  const { context, getElementById } = buildContext();
  vm.runInContext(
    `renderWeatherCards({
       jma_amedas: { observed_at: "2026-08-29T10:20:00+09:00", temp: 25.3 },
       marine: { current: { time: "2026-08-28T18:00+09:00", wave_height: 0.9 } },
     })`,
    context,
  );
  assert.equal(getElementById("sea-stale").hidden, false);
  assert.match(getElementById("sea-stale").textContent, /16時間前の値/);
});

// ─── 風予報は「系列が現在時刻に届いているか」で判定する ────────
function windPayload(updatedAt, times) {
  return {
    updated_at: updatedAt,
    items: times.map((t) => ({
      time: t,
      wind_speed_ms: 3.0,
      wind_direction_deg: 180,
    })),
  };
}

test("wind card stays unwarned while the forecast still covers the future", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        // 生成は4時間前だが、系列は当日23時まで残っている
        windPayload("2026-08-29T06:30:00+09:00", [
          "2026-08-29T10:00",
          "2026-08-29T11:00",
          "2026-08-29T23:00",
        ]),
      ),
  });
  await vm.runInContext("fetchWindForecast()", context);
  assert.equal(getElementById("wind-stale").hidden, true);
});

test("wind card warns once the series no longer reaches the present", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        windPayload("2026-08-28T22:30:00+09:00", [
          "2026-08-29T08:00",
          "2026-08-29T09:00",
        ]),
      ),
  });
  await vm.runInContext("fetchWindForecast()", context);
  assert.equal(getElementById("wind-stale").hidden, false);
});

// ─── 風予報の行表示（平均/最大バー・風向矢印） ─────────────────
test("wind rows carry an average bar, a gust bar and a direction arrow", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse({
        updated_at: "2026-08-29T10:00:00+09:00",
        items: [
          {
            time: "2026-08-29T11:00",
            wind_speed_ms: 6.0,
            wind_gust_ms: 12.0,
            wind_direction_deg: 180,
          },
        ],
      }),
  });
  await vm.runInContext("fetchWindForecast()", context);

  const row = getElementById("wind-forecast-list").children[0];
  // 固定上限15m/s: 平均6.0→40%、最大12.0→80%。バーは行背景なので列幅を奪わない。
  assert.equal(row.style._props["--w"], "40");
  assert.equal(row.style._props["--g"], "80");

  const dirEl = row.children.find((c) => c.className === "wind-dir");
  const arrow = dirEl.children[0];
  // 南(180°)から吹く風は北へ向かう＝矢印は0°（上向き）。
  assert.equal(arrow.className, "wind-arrow");
  assert.equal(arrow.style._props["--deg"], "0deg");
  assert.equal(arrow.attributes["aria-hidden"], "true");
});

test("a row without gust data stops the bar at the average", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        windPayload("2026-08-29T10:00:00+09:00", ["2026-08-29T11:00"]),
      ),
  });
  await vm.runInContext("fetchWindForecast()", context);

  const row = getElementById("wind-forecast-list").children[0];
  // 最大が無い行は平均と同じ位置で止める（伸びた先が最大、という読みを壊さない）。
  assert.equal(row.style._props["--g"], row.style._props["--w"]);
  const gustEl = row.children.find((c) => c.className === "wind-gust");
  assert.equal(gustEl.children.length, 0);
});

test("a gust below the average is treated as missing", async () => {
  // 平均と最大は別モデルの値で、逆転することがある（2026-12-28 実測）。
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse({
        updated_at: "2026-08-29T10:00:00+09:00",
        items: [
          { time: "2026-08-29T11:00", wind_speed_ms: 9.2, wind_gust_ms: 5.9 },
          { time: "2026-08-29T12:00", wind_speed_ms: 6.0, wind_gust_ms: 6.0 },
        ],
      }),
  });
  await vm.runInContext("fetchWindForecast()", context);

  const [low, equal] = getElementById("wind-forecast-list").children;
  const gustOf = (row) => row.children.find((c) => c.className === "wind-gust");
  assert.equal(gustOf(low).children.length, 0);
  assert.equal(low.style._props["--g"], low.style._props["--w"]);
  // 同じ値は逆転ではないので出す。
  assert.notEqual(gustOf(equal).children.length, 0);
});

test("wind summary omits a maximum below the average", () => {
  const { context } = buildContext();
  const text = (entries) =>
    vm.runInContext(`summarizeWind(${JSON.stringify(entries)}).text`, context);
  assert.equal(text([{ deg: 0, speed: "9.2", gust: null }]), "平均9m/s台");
  // 強い時間の最大が欠け、弱い時間の最大だけ残った場合も逆転させない。
  assert.equal(
    text([
      { deg: 0, speed: "9.2", gust: null },
      { deg: 0, speed: "4.0", gust: "6.0" },
    ]),
    "平均9m/s台",
  );
});

// ─── 警告閾値とライブ取得トリガの分離 ─────────────────────────
test("a 1-hour-old observation triggers a live fetch but shows no warning", async () => {
  // 45分超なので取り直しには行くが、2時間以内なので警告は出さない。
  // ライブ取得が使えない環境で通常運用の cron 間隔でも警告が出続けるのを防ぐ。
  const { context, getElementById, calls } = buildContext({
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  const snapshot = `{
    updated_at: "2026-08-29T09:32:00+09:00",
    jma_amedas: { observed_at: "2026-08-29T09:30:00+09:00", temp: 24.1 },
  }`;
  vm.runInContext(`renderWeatherCards(${snapshot})`, context);
  assert.equal(getElementById("marine-stale").hidden, true);

  const result = await vm.runInContext(
    `upgradeWithLiveAmedas(${snapshot})`,
    context,
  );
  assert.equal(calls.length, 1, "45分超なのでライブ取得は試みる");
  assert.equal(result, null, "失敗したのでスナップショットのまま");
  assert.equal(getElementById("marine-stale").hidden, true, "警告は出さない");
});

// ─── アメダスキャッシュの掃除 ─────────────────────────────────
test("fetchLiveAmedas drops cache entries from earlier 3-hour blocks", async () => {
  const { context, sessionStorage } = buildContext({
    fetchImpl: async () =>
      jsonResponse({ 20260829102000: { temp: [25.3, 0], wind: [3.2, 0] } }),
  });
  // 前日・前ブロックの残骸と、無関係なキーを置いておく
  sessionStorage.setItem("chigalog:v6:cache_amedas_46141_20260828_21", "{}");
  sessionStorage.setItem("chigalog:v6:cache_amedas_46141_20260829_06", "{}");
  sessionStorage.setItem("chigalog:v6:cache_weather_marine", "{}");

  await vm.runInContext("fetchLiveAmedas()", context);

  const keys = [...sessionStorage._map.keys()].sort();
  assert.deepEqual(keys, [
    "chigalog:v6:cache_amedas_46141_20260829_09",
    "chigalog:v6:cache_weather_marine",
  ]);
});

// ─── 風予報: 系列が尽きたら時刻が読めなくても必ず警告する ──────
test("wind card warns even when updated_at is unusable", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse({
        updated_at: "not-a-date",
        items: [
          {
            time: "2026-08-29T08:00",
            wind_speed_ms: 3,
            wind_direction_deg: 180,
          },
        ],
      }),
  });
  await vm.runInContext("fetchWindForecast()", context);
  const note = getElementById("wind-stale");
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /現在時刻に届いていません/);
});

// ─── 風向矢印は16方位へ丸める ─────────────────────────────────
test("the direction arrow snaps to the same 16-point compass as the text", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse({
        updated_at: "2026-08-29T10:00:00+09:00",
        items: [
          {
            time: "2026-08-29T11:00",
            wind_speed_ms: 4.0,
            // 14° は北北東(22.5°)へ丸める。生の度数のままだと「北」の矢印と
            // 見分けが付かず、隣のテキストと矛盾する。
            wind_direction_deg: 14,
          },
        ],
      }),
  });
  await vm.runInContext("fetchWindForecast()", context);
  const row = getElementById("wind-forecast-list").children[0];
  const dirEl = row.children.find((c) => c.className === "wind-dir");
  assert.equal(dirEl.children[0].style._props["--deg"], "202.5deg");
});

test("the wind column header is hidden while there is no data", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () => jsonResponse({ updated_at: null, items: [] }),
  });
  await vm.runInContext("fetchWindForecast()", context);
  // 空欄を「0 m/s」と読み違えないよう、値が無い時は見出しごと隠す。
  assert.equal(getElementById("wind-head").hidden, true);
});

// ─── 警報バー ─────────────────────────────────────────────────
test("the floating alert writes into its live region, not the button itself", () => {
  const { context, getElementById } = buildContext();
  const bar = getElementById("floating-alert-bar");
  vm.runInContext(
    "setFloatingAlert(document.getElementById('floating-alert-bar'), '大雨警報 発令中', 'keiho')",
    context,
  );
  // 文言は role="alert" を持つ内側の span に入れる。バー本体を書き換えると
  // 操作説明(visually-hidden)ごと消え、警報文も読み上げ名に化ける。
  assert.equal(
    getElementById("floating-alert-text").textContent,
    "大雨警報 発令中",
  );
  assert.equal(bar.textContent, "");
  assert.equal(bar.className, "floating-alert level-keiho");
  assert.equal(bar.style.display, "block");
  assert.equal(
    context.document.body.classList.contains("has-floating-alert"),
    true,
  );

  vm.runInContext(
    "setFloatingAlert(document.getElementById('floating-alert-bar'), '')",
    context,
  );
  assert.equal(getElementById("floating-alert-text").textContent, "");
  assert.equal(bar.style.display, "none");
  assert.equal(
    context.document.body.classList.contains("has-floating-alert"),
    false,
  );
});

test("no arrow is drawn when the wind direction is missing", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse({
        updated_at: "2026-08-29T10:00:00+09:00",
        // 風速はあるが風向が無い行。deg は null で渡る。
        items: [{ time: "2026-08-29T11:00", wind_speed_ms: 5.0 }],
      }),
  });
  await vm.runInContext("fetchWindForecast()", context);
  const dirEl = getElementById("wind-forecast-list").children[0].children.find(
    (c) => c.className === "wind-dir",
  );
  // Number(null) は 0（＝北）。弾かないと「データなし」の横に南向きの矢印が出る。
  assert.equal(dirEl.textContent, "データなし");
  assert.deepEqual(dirEl.children, []);
});

test("no arrow is drawn in the empty state", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () => jsonResponse({ updated_at: null, items: [] }),
  });
  await vm.runInContext("fetchWindForecast()", context);
  const dirEl = getElementById("wind-forecast-list").children[0].children.find(
    (c) => c.className === "wind-dir",
  );
  assert.deepEqual(dirEl.children, []);
});

// ─── 注意報・警報：取得失敗・古いデータを「警報なし」と誤表示しない ─────────
async function renderWarning(payload) {
  const { context, elements } = buildContext({
    fetchImpl: async () => jsonResponse(payload),
  });
  await vm.runInContext("fetchJmaWarning()", context);
  const none = elements.get("jma-warning-list").children[0];
  return { none, elements };
}

test("fresh snapshot without warnings says there are none", async () => {
  const { none } = await renderWarning({
    fetchedAt: "2026-08-29T01:00:00Z",
    warnings: [],
  });
  assert.equal(none.textContent, "現在、注意報・警報はありません");
  assert.equal(none.className, "warning-none");
});

test("stale snapshot without warnings does not claim there are none", async () => {
  const { none } = await renderWarning({
    fetchedAt: "2026-08-28T13:30:00Z",
    warnings: [],
  });
  assert.match(
    none.textContent,
    /最新情報を確認できていません（最終取得 12時間前）/,
  );
  assert.doesNotMatch(none.textContent, /ありません/);
  assert.match(none.className, /warning-unconfirmed/);
});

test("snapshot without a timestamp is treated as unconfirmed", async () => {
  const { none } = await renderWarning({ warnings: [] });
  assert.match(none.textContent, /最新情報を確認できていません。/);
});

test("warning fetch failure shows the section error, not 'no warnings'", async () => {
  const { context, elements } = buildContext({
    fetchImpl: async () => ({ ok: false, json: async () => ({}) }),
  });
  await vm.runInContext("fetchJmaWarning()", context);
  assert.equal(elements.get("jma-warning-list")?.children.length ?? 0, 0);
});

// ─── 降水量の欠測表示 ─────────────────────────────────────────
test("missing 1h precipitation is shown as unknown, not 0 mm", () => {
  const { context, getElementById } = buildContext();
  vm.runInContext(
    `renderWeatherCards({
       updated_at: "2026-08-29T10:32:00+09:00",
       jma_amedas: { observed_at: "2026-08-29T10:20:00+09:00", temp: 25.3, precipitation1h: null },
     })`,
    context,
  );
  assert.equal(getElementById("precip-1h").textContent, "-- mm");
});

// ─── ストレージが使えない環境 ─────────────────────────────────
test("fetchCached still fetches when sessionStorage access throws", async () => {
  const { context } = buildContext({
    fetchImpl: async () => jsonResponse({ ok: 1 }),
  });
  Object.defineProperty(context, "sessionStorage", {
    get() {
      throw new Error("SecurityError");
    },
  });
  const data = await vm.runInContext(
    'fetchCached("data/weather_marine.json", "k")',
    context,
  );
  assert.deepEqual({ ...data }, { ok: 1 });
});

// ─── 天気予報: 発火遅延で古い発表のまま日付を跨いだ場合 ─────────
function forecastPayload(dayDefines, popDefines) {
  return {
    updated_at: "2026-08-29T05:10:00+09:00",
    forecast: [
      {
        timeSeries: [
          {
            timeDefines: dayDefines,
            areas: [
              {
                area: { code: "140010" },
                weathers: ["昨日の天気", "今日の天気", "明後日の天気"],
                winds: ["昨日の風", "今日の風", "明後日の風"],
              },
            ],
          },
          {
            timeDefines: popDefines,
            areas: [
              { area: { code: "140010" }, pops: ["90", "80", "30", "10"] },
            ],
          },
          { timeDefines: [], areas: [{ area: { code: "46106" }, temps: [] }] },
        ],
      },
    ],
    overview: { text: "" },
  };
}

test("forecast picks today's weather and the pop slot covering now", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        forecastPayload(
          [
            "2026-08-28T17:00:00+09:00",
            "2026-08-29T00:00:00+09:00",
            "2026-08-30T00:00:00+09:00",
          ],
          [
            "2026-08-28T18:00:00+09:00",
            "2026-08-29T00:00:00+09:00",
            "2026-08-29T06:00:00+09:00",
            "2026-08-29T12:00:00+09:00",
          ],
        ),
      ),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  assert.equal(getElementById("jma-weather").textContent, "今日の天気");
  assert.equal(getElementById("jma-wind").textContent, "今日の風");
  // 10:30 JST は 06-12時の区間
  assert.equal(getElementById("jma-pop").textContent, "30%");
  assert.equal(getElementById("forecast-stale").hidden, true);
});

test("forecast shows the upcoming pop slot right after issuance", () => {
  const { context } = buildContext();
  const idx = vm.runInContext(
    `forecastPopIndex(["2026-08-29T12:00:00+09:00", "2026-08-29T18:00:00+09:00"], Date.now())`,
    context,
  );
  assert.equal(idx, 0);
});

test("forecast without a row for today says so instead of showing old values", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        forecastPayload(
          ["2026-08-27T17:00:00+09:00", "2026-08-28T00:00:00+09:00"],
          ["2026-08-27T18:00:00+09:00", "2026-08-28T00:00:00+09:00"],
        ),
      ),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  assert.equal(getElementById("jma-weather").textContent, "--");
  assert.equal(getElementById("jma-pop").textContent, "--");
  assert.equal(getElementById("forecast-stale").hidden, false);
});

// ─── 新たな防災気象情報（2026-05-28〜）: レベル付き名称・危険警報 ─────
test("level-4 danger warnings get their own badge, ordered above warnings", async () => {
  const { elements } = await renderWarning({
    fetchedAt: "2026-08-29T01:00:00Z",
    warnings: [
      { code: "10", name: "レベル２大雨注意報" },
      { code: "03", name: "レベル３大雨警報" },
      { code: "49", name: "レベル４土砂災害危険警報" },
    ],
  });
  const items = elements.get("jma-warning-list").children;
  const badges = items.map((it) => it.children[0]);
  assert.deepEqual(
    badges.map((b) => b.textContent),
    ["危険警報", "警報", "注意報"],
  );
  assert.equal(badges[0].className, "warning-badge badge-kiken");
  assert.equal(
    elements.get("floating-alert-text").textContent,
    "危険警報・警報 発令中",
  );
  assert.equal(
    elements.get("floating-alert-bar").className,
    "floating-alert level-kiken",
  );
});

test("a single danger warning is named on the floating bar", async () => {
  const { elements } = await renderWarning({
    fetchedAt: "2026-08-29T01:00:00Z",
    warnings: [{ code: "49", name: "レベル４土砂災害危険警報" }],
  });
  assert.equal(
    elements.get("floating-alert-text").textContent,
    "レベル４土砂災害危険警報 発令中",
  );
});

test("advisories alone do not raise the floating bar", async () => {
  const { elements } = await renderWarning({
    fetchedAt: "2026-08-29T01:00:00Z",
    warnings: [{ code: "10", name: "レベル２大雨注意報" }],
  });
  assert.equal(elements.get("floating-alert-bar").style.display, "none");
});

// ─── 更新日時は閲覧端末のTZに依らず JST ─────────────────────────
test("the fetch time is shown in JST regardless of the device time zone", () => {
  const { context, getElementById } = buildContext();
  vm.runInContext("displayFetchTime()", context);
  // NOW は 2026-08-29T10:30 JST（UTC 01:30）
  assert.match(getElementById("current-time").textContent, /10:30/);
  // ヘッダーのピルは字数を節約して「更新 8月29日(土) 10:30」（「更新日時:」と書かない）。
  assert.match(getElementById("current-time").textContent, /^更新 \d/);
});

// ─── 最高/最低気温: 夜（17時発表後）は明日の値であることを明示 ─────────
function tempPayload(timeDefines, temps) {
  const p = forecastPayload(
    ["2026-08-29T05:00:00+09:00", "2026-08-30T00:00:00+09:00"],
    ["2026-08-29T06:00:00+09:00", "2026-08-29T12:00:00+09:00"],
  );
  p.forecast[0].timeSeries[2] = {
    timeDefines,
    areas: [{ area: { code: "46106" }, temps }],
  };
  return p;
}

test("today's high/low is shown without a day label", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        tempPayload(
          ["2026-08-29T09:00:00+09:00", "2026-08-30T00:00:00+09:00"],
          ["31", "24"],
        ),
      ),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  // 当日の最低が無い時間帯は明日の最低に「明日」を付ける
  assert.equal(getElementById("jma-temp").textContent, "31℃ / 明日24℃");
});

test("the 00:00 slot of a same-day issue is not shown as today's low", async () => {
  // 2026-12-25 5時・11時発表の実例。[日中の最高, 今日の最高, 明日の最低, 明日の最高]
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        tempPayload(
          [
            "2026-08-29T09:00:00+09:00",
            "2026-08-29T00:00:00+09:00",
            "2026-08-30T00:00:00+09:00",
            "2026-08-30T09:00:00+09:00",
          ],
          ["7", "10", "6", "8"],
        ),
      ),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  assert.equal(getElementById("jma-temp").textContent, "7℃ / 明日6℃");
});

test("the previous evening's issue gives today's real low, even if equal", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        tempPayload(
          ["2026-08-29T00:00:00+09:00", "2026-08-29T09:00:00+09:00"],
          ["6", "6"],
        ),
      ),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  assert.equal(getElementById("jma-temp").textContent, "6℃ / 6℃");
});

test("charts start at midnight JST so the now line is visible before the first tide", () => {
  const { context } = buildContext();
  assert.equal(
    vm.runInContext("chartDayStartMs()", context),
    Date.parse("2026-08-29T00:00:00+09:00"),
  );
});

test("a warning response without a list is an error, not 'no warnings'", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () => jsonResponse({ fetchedAt: "2026-08-29T01:00:00Z" }),
  });
  await vm.runInContext("fetchJmaWarning()", context);
  assert.equal(getElementById("jma-warning-list").children.length, 0);
  assert.equal(getElementById("jma-warning-error").style.display, "block");
});

test("tomorrow-only temperatures are labelled as tomorrow", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        tempPayload(
          ["2026-08-30T00:00:00+09:00", "2026-08-30T09:00:00+09:00"],
          ["23", "30"],
        ),
      ),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  assert.equal(getElementById("jma-temp").textContent, "30℃ / 23℃（明日）");
});

// ─── 風予報: 24時間先まで（翌朝を含む）と日付区切り ─────────────
test("wind forecast reaches into tomorrow morning with a day divider", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        windPayload("2026-08-29T10:00:00+09:00", [
          "2026-08-29T10:00",
          "2026-08-29T23:00",
          "2026-08-30T02:00", // 深夜は出さない
          "2026-08-30T05:00",
          "2026-08-30T10:00",
          "2026-08-30T11:00", // 24時間より先は出さない
        ]),
      ),
  });
  await vm.runInContext("fetchWindForecast()", context);
  const visible = getElementById("wind-forecast-list").children;
  const more = getElementById("wind-forecast-more").children;
  const text = (els) =>
    els.map((el) =>
      el.className === "wind-day" ? el.textContent : el.children[0].textContent,
    );
  // 先頭6列は常時表示。現在時刻（10:30）を含む10:00の列は「いま」と書く
  // （先頭の子が「いま」、その後ろに読み上げ用の時刻）。
  assert.deepEqual(text(visible), ["いま", "23:00", "明日", "05:00", "10:00"]);
  assert.match(visible[0].children[0].children[0].textContent, /10:00/);
  // 6列に収まるので折りたたみ側は空、トグルも隠す。
  assert.deepEqual(text(more), []);
  assert.equal(getElementById("wind-forecast-toggle").hidden, true);
});

// ─── 風予報の要約（向き・強さ） ─────────────────────────────────
test("wind shore type follows the south-facing beach", () => {
  const { context } = buildContext();
  const t = (deg) => vm.runInContext(`windShoreType(${deg})`, context);
  assert.equal(t(0), "陸風（オフショア）");
  assert.equal(t(300), "陸風（オフショア）");
  assert.equal(t(180), "海風（オンショア）");
  assert.equal(t(90), "横風");
  assert.equal(t(270), "横風");
  assert.equal(t("null"), null);
});

test("wind summary uses the first three hours and hides without data", () => {
  const { context } = buildContext();
  const sum = (entries) =>
    vm.runInContext(`summarizeWind(${JSON.stringify(entries)})`, context);
  const r = sum([
    { deg: 0, speed: "5.2", gust: "9.3" },
    { deg: 10, speed: "5.7", gust: "10.2" },
    { deg: 180, speed: "3.0", gust: "6.0" },
    { deg: 180, speed: "12.0", gust: "20.0" }, // 4件目は見ない
  ]);
  assert.equal(r.type, "陸風（オフショア）");
  assert.equal(r.level, "やや強い");
  assert.equal(r.text, "平均5m/s台、最大10m/s前後");
  assert.equal(sum([{ deg: null, speed: null, gust: null }]), null);
  // 翌朝の列（いまから3時間より先）は要約に入れない。NOW は 2026-08-29 10:30 JST。
  const night = sum([
    { ts: Date.parse("2026-08-29T10:00:00+09:00"), deg: 0, speed: "3.0" },
    { ts: Date.parse("2026-08-30T05:00:00+09:00"), deg: 180, speed: "9.0" },
  ]);
  assert.equal(night.level, "弱い");
  assert.equal(night.type, "陸風（オフショア）");
  assert.equal(sum([]), null);
});

// ─── Chart.js の非同期読込 ─────────────────────────────────────
test("whenChartReady rejects when Chart.js never arrived after page load", async () => {
  const { context } = buildContext();
  delete context.Chart;
  context.document.readyState = "complete";
  await assert.rejects(
    vm.runInContext("whenChartReady()", context),
    /Chart\.js/,
  );
});

test("whenChartReady resolves immediately when Chart.js is already loaded", async () => {
  const { context } = buildContext();
  context.Chart.defaults = { font: {} };
  await vm.runInContext("whenChartReady()", context);
});

// ─── 気象庁の天気・風の文の整形 ──────────────────────────────
test("formatJmaText joins particles to the preceding word", () => {
  const { context } = buildContext();
  const fmt = (t) =>
    vm.runInContext(`formatJmaText(${JSON.stringify(t)})`, context);
  assert.equal(
    fmt("北の風　後　東の風　海上　では　はじめ　北東の風　やや強く"),
    "北の風 後 東の風 海上では はじめ 北東の風 やや強く",
  );
  assert.equal(fmt("くもり　時々　晴れ"), "くもり 時々 晴れ");
  assert.equal(fmt("　では　"), "では"); // 先頭の助詞は付け先が無いのでそのまま
  assert.equal(fmt("--"), "--");
});

// ─── 取得回数・エラー耐性（2026-10-15 点検） ──────────────────
test("fetchLiveAmedas falls back to the previous block when the new one 404s", async () => {
  const { context, calls } = buildContext({
    fetchImpl: async (url) =>
      url.includes("_09.json")
        ? { ok: false, status: 404, json: async () => ({}) }
        : jsonResponse({ 20260829085000: { temp: [24.1, 0] } }),
  });
  const live = await vm.runInContext("fetchLiveAmedas()", context);
  assert.equal(live.temp, 24.1);
  assert.equal(calls.length, 2);
});

test("tsunami detail is fetched once per bulletin, not on every recheck", async () => {
  const { context, calls } = buildContext({
    fetchImpl: async (url) =>
      url.includes("list.json")
        ? jsonResponse([{ ttl: "津波注意報", json: "20260101_VTSE41.json" }])
        : jsonResponse({ Body: { Tsunami: { Forecast: { Item: [] } } } }),
  });
  await vm.runInContext("fetchTsunami()", context);
  await vm.runInContext("fetchTsunami()", context);
  assert.equal(calls.filter((u) => u.includes("VTSE41")).length, 1);
  assert.equal(calls.filter((u) => u.includes("list.json")).length, 2);
});

test("heatstroke alerts are not fetched outside the operating season", async () => {
  // NOW は 8/29（期間内）。期間判定だけを関数で確かめ、期間外の取得抑止を見る。
  const { context, calls, getElementById } = buildContext();
  assert.equal(vm.runInContext("inHeatstrokeSeason()", context), true);
  assert.equal(
    vm.runInContext(
      "inHeatstrokeSeason(Date.parse('2026-11-01T00:00:00+09:00'))",
      context,
    ),
    false,
  );
  assert.equal(
    vm.runInContext(
      "inHeatstrokeSeason(Date.parse('2026-10-31T23:59:00+09:00'))",
      context,
    ),
    true,
  );
  vm.runInContext("inHeatstrokeSeason = () => false", context);
  await vm.runInContext("fetchHeatstrokeAlert()", context);
  assert.equal(calls.length, 0);
  assert.ok(getElementById("heatstroke-box").classList.contains("hidden"));
});

test("warning report time is shown as month/day and time", () => {
  const { context } = buildContext();
  assert.equal(
    vm.runInContext("formatReportDateTime('2026/10/15 08:10')", context),
    "10月15日 8:10",
  );
  assert.equal(
    vm.runInContext("formatReportDateTime('unknown')", context),
    "unknown",
  );
});

// ─── 天気予報: 気象庁の「海上の波」と明日の予報 ─────────────────
test("forecast shows JMA sea waves and a tomorrow summary", async () => {
  const payload = forecastPayload(
    [
      "2026-08-29T05:00:00+09:00",
      "2026-08-30T00:00:00+09:00",
      "2026-08-31T00:00:00+09:00",
    ],
    [
      "2026-08-29T06:00:00+09:00",
      "2026-08-29T12:00:00+09:00",
      "2026-08-30T00:00:00+09:00",
      "2026-08-30T06:00:00+09:00",
      "2026-08-30T12:00:00+09:00",
    ],
  );
  const area = payload.forecast[0].timeSeries[0].areas[0];
  area.weathers = ["晴れ", "くもり　時々　雨", "晴れ"];
  area.waves = [
    "１．５メートル　後　２メートル　うねり　を　伴う",
    "１メートル",
    "",
  ];
  payload.forecast[0].timeSeries[1].areas[0].pops = [
    "0",
    "10",
    "20",
    "50",
    "30",
  ];
  payload.forecast[0].timeSeries[2] = {
    timeDefines: ["2026-08-30T00:00:00+09:00", "2026-08-30T09:00:00+09:00"],
    areas: [{ area: { code: "46106" }, temps: ["23", "30"] }],
  };
  const { context, getElementById } = buildContext({
    fetchImpl: async () => jsonResponse(payload),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  assert.equal(getElementById("jma-wave-row").hidden, false);
  assert.equal(
    getElementById("jma-wave").textContent,
    "1.5m 後 2m うねりを 伴う",
  );
  const tomorrow = getElementById("jma-tomorrow");
  assert.equal(tomorrow.textContent, "くもり 時々 雨");
  assert.equal(
    tomorrow.children.at(-1).textContent,
    "波 1m・降水 最大50%・30℃ / 23℃",
  );
});

test("the sea-wave row stays hidden when JMA sends no wave text", async () => {
  const { context, getElementById } = buildContext({
    fetchImpl: async () =>
      jsonResponse(
        forecastPayload(
          ["2026-08-28T17:00:00+09:00", "2026-08-29T00:00:00+09:00"],
          ["2026-08-29T06:00:00+09:00"],
        ),
      ),
  });
  await vm.runInContext("fetchJmaForecast()", context);
  assert.equal(getElementById("jma-wave-row").hidden, true);
  // 明日の要素が無ければ空欄にせず "--"
  assert.equal(getElementById("jma-tomorrow").textContent, "--");
});

// ─── 潮汐: 日次ジョブが日付を跨いで遅れても前日の極値を出さない ────
test("tide list uses today's forecast entry, not yesterday's 'today'", async () => {
  const widget = {
    updated_at: "2026-08-28T00:10:00+09:00",
    today: [{ time: "2026-08-28T05:00:00+09:00", type: "high", height: 1.1 }],
    forecast: {
      "2026-08-28": [
        { time: "2026-08-28T05:00:00+09:00", type: "high", height: 1.1 },
      ],
      "2026-08-29": [
        { time: "2026-08-29T06:12:00+09:00", type: "high", height: 1.3 },
        { time: "2026-08-29T12:40:00+09:00", type: "low", height: 0.2 },
      ],
    },
  };
  const { context, getElementById } = buildContext({
    fetchImpl: async () => jsonResponse(widget),
  });
  await vm.runInContext("fetchTideExtremes()", context);
  const rows = getElementById("tide-extremes-container").children;
  const chipText = (row) =>
    row.children
      .at(-1)
      .children.map((c) => c.children[0].textContent)
      .join(",");
  assert.equal(rows.length, 2);
  assert.equal(chipText(rows[0]), "06:12");
  assert.equal(chipText(rows[1]), "12:40");
});

test("an old 'today' list without a forecast entry is not shown as today", async () => {
  const widget = {
    updated_at: "2026-08-28T00:10:00+09:00",
    today: [{ time: "2026-08-28T05:00:00+09:00", type: "high", height: 1.1 }],
    forecast: {
      "2026-08-28": [
        { time: "2026-08-28T05:00:00+09:00", type: "high", height: 1.1 },
      ],
    },
  };
  const { context, getElementById } = buildContext({
    fetchImpl: async () => jsonResponse(widget),
  });
  await vm.runInContext("fetchTideExtremes()", context);
  const rows = getElementById("tide-extremes-container").children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children.at(-1).textContent, "データなし");
});

test("the hero wave card shows the sea state rounded to 0.1 m", () => {
  const { context, getElementById } = buildContext();
  context.__wm = {
    marine: {
      current: {
        time: "2026-08-29T10:30",
        wave_height: 1.24,
        sea_surface_temperature: 26.1,
      },
    },
  };
  vm.runInContext("renderWeatherCards(__wm)", context);
  assert.equal(getElementById("hero-wave").textContent, "1.2");
  assert.equal(getElementById("hero-sea-temp").textContent, 26.1);
});
