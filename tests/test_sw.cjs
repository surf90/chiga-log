// sw.js のトップページ応答（respondShell）と事前保存のテスト。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../sw.js"), "utf8");
const ORIGIN = "https://example.test";
const DATA = "/chiga-log/data/weather_marine.json";
const SHELL = "/chiga-log/index.html";

function makeSw(fetchImpl, stored = {}) {
  const store = new Map(Object.entries(stored));
  const listeners = {};
  const cache = {
    put: async (k, v) => void store.set(k.url ?? k, v),
    match: async (k) => store.get(k.url ?? k),
    add: async (k) => void store.set(k, "added"),
    addAll: async () => {},
  };
  const context = {
    self: {
      location: { pathname: "/chiga-log/sw.js", origin: ORIGIN },
      addEventListener: (type, fn) => (listeners[type] = fn),
      skipWaiting() {},
      clients: { claim() {} },
    },
    caches: { open: async () => cache, match: cache.match },
    fetch: fetchImpl,
    setTimeout,
    URL,
    Response,
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  const navigate = (p = "/chiga-log/") => {
    const pending = [];
    let response;
    listeners.fetch({
      request: { method: "GET", mode: "navigate", url: ORIGIN + p },
      respondWith: (r) => (response = r),
      waitUntil: (x) => pending.push(x),
    });
    return { response, pending };
  };
  const data = (cache = "default") => {
    let response;
    listeners.fetch({
      request: { method: "GET", mode: "cors", cache, url: ORIGIN + DATA },
      respondWith: (r) => (response = r),
      waitUntil() {},
    });
    return response;
  };
  return { listeners, store, navigate, data, context };
}

function page(body) {
  return {
    status: 200,
    ok: true,
    type: "basic",
    body,
    clone: () => page(body),
  };
}
const later = (ms, v) => new Promise((r) => setTimeout(r, ms, v));

test("a fast network response wins over the stored shell", async () => {
  const sw = makeSw(async () => page("new"), { [SHELL]: page("old") });
  const { response } = sw.navigate();
  assert.equal((await response).body, "new");
});

test("a slow network shows the stored shell and saves the late page", async () => {
  const sw = makeSw(() => later(900, page("new")), { [SHELL]: page("old") });
  const { response, pending } = sw.navigate();
  assert.equal((await response).body, "old");
  await Promise.all(pending);
  await later(10);
  assert.equal(sw.store.get(SHELL).body, "new");
});

test("a slow network without a stored shell keeps waiting", async () => {
  const sw = makeSw(() => later(900, page("new")));
  assert.equal((await sw.navigate().response).body, "new");
});

test("offline falls back to the stored shell, or 504 without one", async () => {
  const offline = async () => {
    throw new TypeError("offline");
  };
  const sw = makeSw(offline, { [SHELL]: page("old") });
  assert.equal((await sw.navigate().response).body, "old");
  assert.equal((await makeSw(offline).navigate().response).status, 504);
});

test("other pages are never stored as the shell", async () => {
  const sw = makeSw(async () => page("404"), { [SHELL]: page("old") });
  const { response, pending } = sw.navigate("/chiga-log/other.html");
  assert.equal((await response).body, "404");
  await Promise.all(pending);
  assert.equal(sw.store.get(SHELL).body, "old");
});

test("install also stores the versioned site-config.js", async () => {
  const src = "/chiga-log/assets/js/site-config.js?v=x";
  const sw = makeSw(async () => page(""), {
    [SHELL]: { text: async () => `<script src="${src}" defer></script>` },
  });
  const pending = [];
  sw.listeners.install({ waitUntil: (x) => pending.push(x) });
  await Promise.all(pending);
  assert.ok(sw.store.has(src));
});

test("the prefetched data is used once, then fetched again", async () => {
  const calls = [];
  const sw = makeSw(async (r) => {
    calls.push(typeof r === "string" ? "prefetch" : r.mode);
    return page(String(calls.length));
  });
  await sw.navigate().response;
  await sw.data();
  assert.deepEqual(calls, ["prefetch", "navigate"]);
  await sw.data();
  assert.deepEqual(calls, ["prefetch", "navigate", "cors"]);
});

test("manual refresh, expiry and failure all bypass the prefetch", async () => {
  for (const kind of ["reload", "expired", "failed"]) {
    const calls = [];
    const sw = makeSw(async (r) => {
      if (typeof r === "string" && kind === "failed") throw new TypeError("x");
      if (typeof r !== "string") calls.push(r.mode);
      return page("x");
    });
    await sw.navigate().response;
    if (kind === "expired")
      vm.runInContext("prefetched.at -= 60000", sw.context);
    await sw.data(kind === "reload" ? "reload" : "default");
    assert.deepEqual(calls, ["navigate", "cors"], kind);
  }
});
