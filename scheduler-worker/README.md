# chiga-log-scheduler

GitHub Actions の定時実行の遅延対策。Cloudflare の Cron Trigger（1件）から `workflow_dispatch` を呼ぶ。
起動時刻は各ワークフローの `schedule` と同じで、GitHub 側の `schedule` は予備として残す。
時刻を変えるときは、ワークフロー・`src/index.js`・`wrangler.jsonc` をそろえる（テストが不一致を検出する）。

## 導入手順（初回のみ・手作業）

### 1. トークンを発行する

GitHub の Settings → Developer settings → Fine-grained tokens で新規作成する。

- Resource owner: `surf90`
- Repository access: Only select repositories → `chiga-log`
- Repository permissions: **Actions: Read and write** のみ（Metadata の読み取りは自動で付く）
- 有効期限を設定し、更新日をカレンダーに入れる

`surf90` は Organization のため、設定によっては管理者の承認が必要（承認されるまで起動に失敗する）。

トークンはファイル・チャット・コミットに残さない。

### 2. デプロイしてトークンを登録する

wrangler は `warning-worker` のものを使う（PowerShell）。

```powershell
cd warning-worker
```

```powershell
npm ci
```

```powershell
npx wrangler login
```

```powershell
npx wrangler deploy -c ../scheduler-worker/wrangler.jsonc
```

```powershell
npx wrangler secret put GH_DISPATCH_TOKEN -c ../scheduler-worker/wrangler.jsonc
```

最後のコマンドの入力欄にトークンを貼り付ける。

### 3. 確認する

次の 0 分か 30 分を過ぎてから実行する。`workflow_dispatch` の実行が増えていれば成功。

```powershell
gh run list --workflow=fetch-openmeteo.yml --limit 5
```

増えない場合は Cloudflare ダッシュボードの `chiga-log-scheduler` のログを見る（`HTTP 401`・`403`・`404` はトークンの期限・権限・対象リポジトリを確認）。

## 停止する

```powershell
npx wrangler delete -c ../scheduler-worker/wrangler.jsonc
```

停止後は GitHub 側の `schedule` だけで動く。トークンも削除する。

## 注意

- 定時どおりに動くと、Actions の実行と Pages の再配信は遅延時より増える（Open-Meteo 取得は最大 48 回/日）。
- トークンが失効すると手動起動が止まり、GitHub 側の `schedule` だけに戻る。
