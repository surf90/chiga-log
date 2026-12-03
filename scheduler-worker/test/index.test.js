import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { SCHEDULES, dueWorkflows } from "../src/index.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

// cron の1フィールドを数値の配列にする（このリポジトリで使う書式のみ）
function expand(field, size) {
  const all = [...Array(size).keys()];
  if (field === "*") return all;
  if (field.startsWith("*/"))
    return all.filter((n) => n % field.slice(2) === 0);
  return field.split(",").map(Number);
}

// 1日ぶんの起動時刻（"時:分"）
function times(cron) {
  const [minute, hour] = cron.split(" ");
  return expand(hour, 24).flatMap((h) =>
    expand(minute, 60).map((m) => `${h}:${m}`),
  );
}

const trigger = read("../wrangler.jsonc").match(/"crons": \["([^"]+)"\]/)[1];

test("起動時刻がワークフローの schedule と一致する", () => {
  const fired = times(trigger);
  for (const { workflow } of SCHEDULES) {
    const yml = read(`../../.github/workflows/${workflow}`);
    assert.match(yml, /workflow_dispatch:/);
    const expected = [...yml.matchAll(/- cron: "([^"]+)"/g)].flatMap((m) =>
      times(m[1]),
    );
    const actual = fired.filter((t) => {
      const [h, m] = t.split(":").map(Number);
      return dueWorkflows(Date.UTC(2026, 11, 3, h, m)).includes(workflow);
    });
    assert.deepEqual(actual.sort(), expected.sort(), workflow);
  }
});

const env = { REPO: "o/r", REF: "main", GH_DISPATCH_TOKEN: "dummy" };
const at = (h, m) => ({ scheduledTime: Date.UTC(2026, 11, 3, h, m) });

test("該当するワークフローを main で起動する", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.body]);
    return new Response(null, { status: 204 });
  });
  await worker.scheduled(at(0, 5), env);
  assert.deepEqual(calls, [
    [
      "https://api.github.com/repos/o/r/actions/workflows/fetch-wave-guidance.yml/dispatches",
      '{"ref":"main"}',
    ],
  ]);
});

test("API の失敗とトークン未設定は例外にする", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 401 }),
  );
  await assert.rejects(worker.scheduled(at(0, 0), env), /HTTP 401/);
  await assert.rejects(
    worker.scheduled(at(0, 0), { ...env, GH_DISPATCH_TOKEN: "" }),
    /未設定/,
  );
});
