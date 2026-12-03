// GitHub Actions の定時実行は遅延・欠落するため、Cloudflare の Cron Trigger から
// workflow_dispatch を呼んで起動する。GitHub 側の schedule は予備として残す。

// 時刻は UTC。各ワークフローの schedule と同じにする（頻度は増やさない）。
// 年3回の update-jma-tide.yml は対象外（日次ジョブに欠落時の再取得がある）。
export const SCHEDULES = [
  { workflow: "fetch-openmeteo.yml", minutes: [0, 30] },
  { workflow: "fetch-forecast.yml", minutes: [5], hours: [2, 8, 20] },
  { workflow: "fetch-wave-guidance.yml", minutes: [5], hours: [0, 6, 12] },
  { workflow: "update-daily-data.yml", minutes: [5], hours: [15] },
  {
    workflow: "fetch-heatstroke-alert.yml",
    minutes: [35, 45, 55],
    hours: [4, 7, 19],
  },
];

export function dueWorkflows(scheduledTime) {
  const date = new Date(scheduledTime);
  const hour = date.getUTCHours();
  const minute = date.getUTCMinutes();
  return SCHEDULES.filter(
    (s) => s.minutes.includes(minute) && (s.hours?.includes(hour) ?? true),
  ).map((s) => s.workflow);
}

export async function dispatch(workflow, env) {
  const response = await fetch(
    `https://api.github.com/repos/${env.REPO}/actions/workflows/${workflow}/dispatches`,
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        "User-Agent": "chiga-log-scheduler",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ ref: env.REF }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error(`${workflow}: HTTP ${response.status}`);
}

export default {
  async scheduled(controller, env) {
    if (!env.GH_DISPATCH_TOKEN) throw new Error("GH_DISPATCH_TOKEN が未設定");
    const results = await Promise.allSettled(
      dueWorkflows(controller.scheduledTime).map((w) => dispatch(w, env)),
    );
    const failed = results.filter((r) => r.status === "rejected");
    // 失敗は例外にして Cloudflare のログに残す（トークンは出力しない）。
    if (failed.length > 0) {
      throw new Error(failed.map((r) => r.reason.message).join(", "));
    }
  },
};
