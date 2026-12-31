#!/usr/bin/env bash
set -euo pipefail

# 実行中のブランチに追従する。手動実行でも main に切り替えない。
attempt=1
while ((attempt <= 3)); do
  if git -c rebase.updateRefs=false pull --rebase origin "$GITHUB_REF_NAME" && git push; then
    exit 0
  fi

  if [[ -d "$(git rev-parse --git-path rebase-merge)" || -d "$(git rev-parse --git-path rebase-apply)" ]]; then
    mapfile -d '' -t conflicts < <(git diff --name-only --diff-filter=U -z)
    git rebase --abort
    if ((${#conflicts[@]} == 0)); then
      echo "::error::rebase が中断しました。変更は反映されていません。"
      exit 1
    fi

    # 先行更新が同じ生成 JSON を書き込んだ競合だけを吸収する。
    # 相手側で削除された場合などは、データが更新済みとはみなさない。
    for path in "${conflicts[@]}"; do
      if [[ "$path" != data/*.json ]] ||
        ! git cat-file -e "FETCH_HEAD:$path" ||
        git diff --quiet HEAD^ FETCH_HEAD -- "$path"; then
        echo "::error::先行更新を確認できない rebase 競合です: $path"
        exit 1
      fi
    done

    # 熱中症や年次潮汐だけが競合しても、警報や月齢などの取得結果は残す。
    git restore --source=HEAD^ --staged --worktree -- "${conflicts[@]}"
    if git diff --cached --quiet HEAD^; then
      git restore --source=HEAD --staged --worktree -- "${conflicts[@]}"
      echo "::notice::先行 run が同じデータを更新済みのため、この run の反映を省略します。"
      exit 0
    fi
    git commit --amend --no-edit
    echo "::notice::競合した JSON は先行更新を採用し、残りのデータを反映します。"
    continue
  fi

  # 通信・権限エラーなどは、リトライを使い切ったら必ず失敗として通知する。
  if ((attempt < 3)); then
    sleep $((RANDOM % 10 + 5))
  fi
  ((attempt += 1))
done

echo "::error::push に3回失敗しました。変更は反映されていません。"
exit 1
