#!/usr/bin/env bash
# Keep only the 2 most-recent versioned tags of each image a deploy makes (the current
# deployed tag + one prior for rollback) and delete every other build/version tag.
# Also untags `latest` if older than the most-recent versioned tag (it'll be re-tagged
# on next push).
#
# A deploy makes two images under one tag (FR-20 B03): the server's (`lgr`, the server package)
# and the workspace's (`lgr-ops`, for the scheduled jobs and the scripts pod). Both are pruned
# here by the same rule, each in its own repository.
#
# Run before each `docker push` to prevent the build host from filling its disk: the workspace
# image is ~1.7 GB (it was ~7.5 GB while every app had its own UI build), and a deploy adds one
# of each.
#
# ⚠ The build cache is TRIMMED to a budget, never emptied. Until 2026-11 this script ran
# `docker builder prune -af` before every build, so no layer was ever reused: each deploy
# reinstalled the OS packages and node_modules and rebuilt the SPA (2 min), then pushed the 1.5 GB
# it had just remade (1.8 min). It also emptied the cache of every other project that builds on
# this host, nine times a day. The budget keeps the most recently used layers
# (LGR_BUILD_CACHE_KEEP, 20 GB unless set); what a deploy adds is the ~35 MB its commit changed.
#
# Usage:
#   ./scripts/prune-docker-tags.sh           # dry-run
#   ./scripts/prune-docker-tags.sh --apply   # actually untag

set -euo pipefail

REPO="registry.roomler.ai/lgr"
REPOS=("$REPO" "$REPO-ops")
KEEP=2
CACHE_KEEP="${LGR_BUILD_CACHE_KEEP:-20GB}"
APPLY="${1:-}"

# List versioned tags (v20260428-..., build-..., p2-p3, final, etc.) sorted by created-at desc.
# The CLI returns "<tag>\t<created>"; we sort by the timestamp column reverse-numerically.
DROPPED=0
for repo in "${REPOS[@]}"; do
  mapfile -t TAGS < <(
    docker images "$repo" --format '{{.Tag}}\t{{.CreatedAt}}' \
      | grep -v -E '^latest\b' \
      | sort -k2 -r -t$'\t' \
      | cut -f1
  )

  if [[ ${#TAGS[@]} -le $KEEP ]]; then
    echo "[prune-docker-tags] $repo: ${#TAGS[@]} tag(s), nothing to prune (keep=$KEEP)"
    continue
  fi

  KEEP_LIST=("${TAGS[@]:0:$KEEP}")
  DROP_LIST=("${TAGS[@]:$KEEP}")
  DROPPED=$((DROPPED + ${#DROP_LIST[@]}))

  echo "[prune-docker-tags] Keeping (${#KEEP_LIST[@]}):"
  for t in "${KEEP_LIST[@]}"; do echo "  - $repo:$t"; done
  echo "[prune-docker-tags] Dropping (${#DROP_LIST[@]}):"
  for t in "${DROP_LIST[@]}"; do echo "  - $repo:$t"; done

  if [[ "$APPLY" == "--apply" ]]; then
    for t in "${DROP_LIST[@]}"; do
      docker rmi "$repo:$t" 2>&1 | tail -1
    done
  fi
done

# Nothing to drop in either repository: as before, the build cache is left alone too.
[[ $DROPPED -gt 0 ]] || exit 0

if [[ "$APPLY" != "--apply" ]]; then
  echo
  echo "DRY-RUN — re-run with --apply to untag."
  exit 0
fi

# Final cleanup: dangling layers, and the build cache down to its budget (least recently used first).
docker image prune -f >/dev/null
docker builder prune -af --keep-storage "$CACHE_KEEP" >/dev/null

echo "[prune-docker-tags] Done."
for repo in "${REPOS[@]}"; do
  docker images "$repo" --format 'table {{.Repository}}\t{{.Tag}}\t{{.CreatedAt}}\t{{.Size}}'
done
