#!/usr/bin/env bash
# Run from the fork's default branch. Read-only unless explicitly asked to propose.
set -euo pipefail
repo=${GITHUB_REPOSITORY:?}
git fetch --no-tags https://github.com/alansid/aigile-oss.git refs/heads/main
upstream=$(git rev-parse FETCH_HEAD)
base=$(git rev-parse origin/main)
if git merge-base --is-ancestor "$upstream" "$base"; then
  echo "Product main already includes upstream $upstream"
  exit 0
fi
open=$(gh pr list -R "$repo" --state open --base main --json headRefName,isCrossRepository,url \
  --jq '.[] | select(.isCrossRepository == false and (.headRefName | startswith("sync/upstream-"))) | .url')
if [[ -n $open ]]; then
  echo "Review pending upstream integration first: $open"
  exit 0
fi
branch=sync/upstream-${upstream:0:12}
echo "Propose $upstream into $base via $branch"
[[ ${1:-} == --propose ]] || exit 0
# Keep the checkout on trusted main. Never run the incoming code with this job's token.
if ! git ls-remote --exit-code origin "refs/heads/$branch"; then
  if tree=$(git merge-tree --write-tree "$base" "$upstream"); then
    tip=$(git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit-tree "$tree" -p "$base" -p "$upstream" -m "Merge alansid/aigile-oss at $upstream for review")
  else
    echo '::warning::Resolve conflicts on the sync branch by merging main before approval.'
    tip=$upstream
  fi
  git push origin "$tip:refs/heads/$branch"
fi
gh pr create -R "$repo" --base main --head "$branch" --title "Sync alansid/aigile-oss at ${upstream:0:12}" --body "## Summary

alansid/aigile-oss@$upstream → $branch → main

## Evidence

- **Before** Product main at $base lacks this upstream revision.
- **After** Check the merge diff and all required CI jobs before merging. Resolve conflicts on the sync branch.

## Merge Danger

**Door** Two-way by revert. Use a merge commit to preserve upstream history.

**Blast Radius** Fork. Check version, update source, permissions, database migrations and publication workflows."
