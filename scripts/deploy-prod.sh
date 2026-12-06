#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# deploy-prod.sh — build → push → GitOps bump → ArgoCD rollout for LGR prod.
#
# MUST run on the build host (`master-node`, reachable as `mars`): docker,
# kubectl and BOTH git checkouts live there.
#
#   ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 mars
#   cd ~/lgr && git pull --ff-only && ./scripts/deploy-prod.sh
#
# Pipeline:
#   ~/lgr (source)  --docker build-->  <registry>/lgr:<tag>       what production SERVES: the server
#                                                                 package (Dockerfile target `runtime`)
#                                      <registry>/lgr-ops:<tag>   the WORKSPACE, for the scheduled jobs
#                                          |                      and the scripts pod (target `ops`)
#   ~/lgr-deploy (gitops) k8s/overlays/prod/kustomization.yaml  <-- newTag bump, both in one commit
#                                          |  git push origin master
#                                   ArgoCD (auto-sync, selfHeal, 60s reconcile)
#                                          |
#                                   namespace lgr: deploy/lgr, deploy/lgr-ops, deploy/lgr-ocr
#
# One build, two images, one tag (FR-20 B03). The tag is the server image's; the workspace image is
# pushed under the same one, so the two never drift apart by a deploy.
#
# Usage:
#   ./scripts/deploy-prod.sh                     # app image only (the common case)
#   ./scripts/deploy-prod.sh --ocr               # app + OCR sidecar image
#   ./scripts/deploy-prod.sh --ocr-only          # OCR sidecar only
#   ./scripts/deploy-prod.sh --tag v20260727-ba367670be89   # no build: redeploy/rollback
#                                                # (the workspace image follows only where that tag
#                                                # has one: a tag from before 2026-12 has none, and
#                                                # the jobs and the scripts pod then stay as they are)
#   ./scripts/deploy-prod.sh --ocr-tag v20260726-a5beff4da7c0
#   ./scripts/deploy-prod.sh --build-only        # build+push, no gitops bump
#   ./scripts/deploy-prod.sh --dry-run           # print every mutating step, run none
#   ./scripts/deploy-prod.sh --no-pull           # deploy the checkout's commit (HEAD) without pulling;
#                                                # its uncommitted or untracked files are NOT deployed
#   SUPTO_RUNNING=<v> ./scripts/deploy-prod.sh   # the SUPTO version prod runs, when the pod cannot say
#
# #926: the image is built from a clean, detached `git worktree` of the commit in a temp dir, never
# from the checkout's files: the build context, the Dockerfile, the two gates' JSON and the prune
# script are all read from it. A `git pull` leaves a moved package's ignored `node_modules`/`dist`
# behind (18 empty `packages/*` dirs reached the 2026-11-24 image), and an untracked file in the
# checkout reached every image twice before (.dockerignore). The worktree is removed on any exit.
#
# FR-20.50: a build whose SUPTO version (packages/config/src/supto.json) is new and not declared to
# НАП is refused, once anything is declared. See `supto_gate` below.
#
# How long it takes: about a minute for a commit that changes no dependency, plus ~30 s when it
# changes the UI. The image's layers are ordered so that only what the commit touched is rebuilt,
# pushed and pulled (see the Dockerfile's header). The first deploy of a month, a lockfile change
# or a new base image rebuilds everything: ~5 min, which is what EVERY deploy took until 2026-11.
# Background it and poll the log file, never tmux scrollback (.claude/skills/deploy-prod/SKILL.md).
#
# Prints `DEPLOY_TIMING total=… prepare=… build-lgr=… push-lgr=… build-lgr-ops=… push-lgr-ops=…
# bump=… rollout=… smoke=… rollout-ops=…` and which layers were reused (of the server image's
# build: the workspace image's stages are the same ones), then `DEPLOY_DONE <sha> <tag>` on success, `DEPLOY_FAILED <sha>` on
# error. ⚠ Read DEPLOY_TIMING when a deploy feels slow: a `deps=rebuilt` or `os=rebuilt` that no
# lockfile change or new month explains means the build cache was lost, and every deploy pays the
# full five minutes again until someone notices (nothing else would say so).
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

SRC="${LGR_SRC:-$HOME/lgr}"
DEPLOY_REPO="${LGR_DEPLOY:-$HOME/lgr-deploy}"
KUSTOMIZATION="$DEPLOY_REPO/k8s/overlays/prod/kustomization.yaml"
REGISTRY="registry.roomler.ai"
NS="lgr"
APP_IMAGE_NAME="lgr"                          # kustomize `images[].name` for the server (the package)
OPS_IMAGE_NAME="lgr-ops"                      # ... for the workspace: the jobs and the scripts pod.
                                              # Its repository in the registry has the same name.
OCR_IMAGE_NAME="$REGISTRY/lgr-ocr"            # kustomize `images[].name` for the sidecar
TAG_RE='v[0-9]{8}-[0-9a-f]{12}'

DO_APP=1 DO_OCR=0 DO_BUILD=1 DO_BUMP=1 DO_PULL=1 DRY=0
APP_TAG="" OCR_TAG="" SHA="unknown" COMMIT="" COMMIT_DATE=""

log()  { printf '\n\033[1;36m[deploy]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33m[deploy] WARN:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[deploy] FATAL:\033[0m %s\n' "$*" >&2; exit 1; }
run()  { if [[ $DRY == 1 ]]; then printf '  DRY: %s\n' "$*"; else "$@"; fi; }

# #926: the clean worktree the build reads (see build_worktree). WT_DIR is the temp dir holding it.
WT_DIR="" WT=""
remove_worktree() {
  [[ -n "$WT_DIR" ]] || return 0
  git -C "$SRC" worktree remove --force "$WT" >/dev/null 2>&1 || true
  rm -rf -- "$WT_DIR"
  git -C "$SRC" worktree prune >/dev/null 2>&1 || true
  WT_DIR="" WT=""
}
# ONE handler for every exit (a second `trap … EXIT` would replace the first): report a failure as
# before, then remove the worktree, keeping the exit code. Ctrl-C and a TERM exit through it too.
on_exit() {
  local rc=$?
  [[ $rc -eq 0 ]] || echo "DEPLOY_FAILED $SHA (exit $rc)"
  remove_worktree
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Where the time went: `phase_done <name>` closes the phase that just ran.
TIMINGS="" LAYERS=""
PHASE_AT=$SECONDS
phase_done() { TIMINGS+="$1=$((SECONDS - PHASE_AT))s "; PHASE_AT=$SECONDS; }
print_timing() { echo "DEPLOY_TIMING total=${SECONDS}s ${TIMINGS}${LAYERS:+| layers: $LAYERS}"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ocr)        DO_OCR=1 ;;
    --ocr-only)   DO_OCR=1; DO_APP=0 ;;
    --tag)        APP_TAG="${2:?--tag needs a value}"; DO_BUILD=0; shift ;;
    --ocr-tag)    OCR_TAG="${2:?--ocr-tag needs a value}"; DO_OCR=1; DO_BUILD=0; shift ;;
    --build-only) DO_BUMP=0 ;;
    --no-pull)    DO_PULL=0 ;;
    --dry-run)    DRY=1 ;;
    -h|--help)    sed -n '2,/^# ─.*─$/p' "$0"; exit 0 ;;
    *)            die "unknown flag: $1" ;;
  esac
  shift
done
[[ -n "$OCR_TAG" && -z "$APP_TAG" ]] && DO_APP=0   # --ocr-tag alone = OCR redeploy

# ── preflight ────────────────────────────────────────────────────────────────
for bin in docker kubectl git awk jq; do command -v "$bin" >/dev/null || die "$bin not found — are you on master-node?"; done
[[ -d "$SRC/.git" ]]         || die "source checkout missing: $SRC"
# #926: forget the worktree of a run that died before its trap ran, once its temp dir is gone.
git -C "$SRC" worktree prune
[[ -f "$KUSTOMIZATION" ]]    || die "gitops checkout missing: $KUSTOMIZATION"
docker info >/dev/null 2>&1  || die "docker daemon unreachable"
kubectl -n "$NS" get deploy "$NS" >/dev/null || die "cannot reach cluster / namespace $NS"

# What the overlay gives one image now (newTag or newName); empty when it names no such image.
image_field() {   # $1 = kustomize image name, $2 = newTag|newName
  awk -v img="$1" -v field="$2" '
    /^[[:space:]]*-[[:space:]]*name:[[:space:]]*/ {
      nm = $0
      sub(/^[[:space:]]*-[[:space:]]*name:[[:space:]]*/, "", nm)
      sub(/[[:space:]]*$/, "", nm)
      inblk = (nm == img)
      next
    }
    inblk && $0 ~ ("^[[:space:]]*" field ":[[:space:]]*") {
      v = $0
      sub("^[[:space:]]*" field ":[[:space:]]*", "", v)
      sub(/[[:space:]]+#.*$/, "", v)
      sub(/[[:space:]]*$/, "", v)
      print v
      exit
    }
  ' "$KUSTOMIZATION"
}

has_ops_entry() { [[ -n "$(image_field "$OPS_IMAGE_NAME" newName)" && -n "$(image_field "$OPS_IMAGE_NAME" newTag)" ]]; }

# FR-20 B03: the server's image is the package, so everything that ran from the workspace in it (the
# scheduled jobs, the scripts a person or a session runs in the pod) needs the workspace image and
# a place in the overlay for it. Without that place a deploy would roll a server image the nightly
# job cannot run from. Checked before anything is built. A --tag builds nothing and is judged at
# the bump: a rollback to a tag from before the package needs no such place, and is never held.
if [[ $DO_APP == 1 && $DO_BUMP == 1 && $DO_BUILD == 1 ]]; then
  run git -C "$DEPLOY_REPO" pull --ff-only origin master
  has_ops_entry \
    || die "the overlay names no '$OPS_IMAGE_NAME' image (newName and newTag) in $KUSTOMIZATION. Production's jobs and its scripts pod run from the workspace image, which the server's no longer is: the manifests that give them one go in first (lgr-deploy), then this. Nothing was built."
fi

if [[ $DO_PULL == 1 ]]; then
  git -C "$SRC" diff --quiet && git -C "$SRC" diff --cached --quiet \
    || die "$SRC has uncommitted tracked changes — commit/stash first, or pass --no-pull"
  log "Pulling $SRC"
  run git -C "$SRC" pull --ff-only origin master
fi
SHA="$(git -C "$SRC" rev-parse --short HEAD)"
# What the package's manifest and both images' labels say they were built from (the build context
# has no .git: the Dockerfile's `package` stage is told).
COMMIT="$(git -C "$SRC" rev-parse HEAD)"
COMMIT_DATE="$(git -C "$SRC" log -1 --format=%cI)"
log "Source at $SHA — $(git -C "$SRC" log -1 --pretty=%s)"

# ── #926: build from the commit, never from the checkout's files ─────────────
# A detached worktree of HEAD in a temp dir (outside the repo, so it is never in a build context),
# removed by on_exit. Not `git archive`: an archive leaves out what .gitattributes marks
# `export-ignore`; a worktree is a plain checkout of the commit. umask 022, so the files' modes, which
# BuildKit's COPY cache key includes, do not depend on the shell that started the deploy. Made for a
# --dry-run too: the gates read it, and it is only a temp dir.
build_worktree() {
  local commit
  commit="$(git -C "$SRC" rev-parse --verify 'HEAD^{commit}')" || die "cannot resolve HEAD in $SRC"
  WT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lgr-deploy-src.XXXXXX")" || die "cannot create a temp dir for the build's worktree"
  WT="$WT_DIR/lgr"
  (umask 022 && git -C "$SRC" worktree add --detach --quiet "$WT" "$commit") \
    || die "cannot create a clean worktree of $SHA at $WT (git worktree add failed): nothing was built"
  [[ -f "$WT/Dockerfile" ]] || die "the worktree of $SHA at $WT has no Dockerfile: nothing was built"
  log "Building from a clean worktree of $SHA: $WT"
}
if [[ $DO_BUILD == 1 ]]; then
  build_worktree
  if [[ $DO_PULL == 0 ]] && ! { git -C "$SRC" diff --quiet && git -C "$SRC" diff --cached --quiet; }; then
    warn "$SRC has uncommitted changes: --no-pull deploys its commit $SHA, not its files"
  fi
fi

df -h "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /)" | tail -1

# ── FR-20.50 (P3-8c): a SUPTO version travels only once declared ─────────────
# lgrai.app serves the cloud orgs' SUPTO and the mirrors' auditor access, so its deploys wait for a
# declaration the way a master's updates do. Read with jq (there is no Bun here): the supto.json of
# what is about to be built, and what the pod itself says it runs (`running_supto`). Not enforced
# while nothing is declared (LGR is not on НАП's list yet); then a declared version goes, and so
# does a build within the version that runs. A --tag redeploy builds nothing: its image passed this
# at its build.

# The SUPTO version lgrai.app runs, from the pod: the manifest of the package it serves, or, in a pod
# of an image from before the package (2026-12), the workspace's own file.
running_supto() {
  local v
  v="$(kubectl -n "$NS" exec deploy/lgr -c lgr -- cat /app/package/server-manifest.json 2>/dev/null | jq -r '.supto // empty' 2>/dev/null || true)"
  [[ -n "$v" ]] || v="$(kubectl -n "$NS" exec deploy/lgr -c lgr -- cat /app/packages/config/src/supto.json 2>/dev/null | jq -r '.version // empty' 2>/dev/null || true)"
  printf '%s' "$v"
}
supto_gate() {
  local file="$WT/packages/config/src/supto.json" new running
  [[ -f "$file" ]] || { warn "no $file: the SUPTO gate has nothing to read"; return 0; }
  new="$(jq -er '.version' "$file")" || die "packages/config/src/supto.json names no SUPTO version"
  if [[ "$(jq -r '.declared | length > 0' "$file")" != true ]]; then
    log "SUPTO version $new: nothing is declared yet, so nothing waits"
    return 0
  fi
  if [[ "$(jq -r --arg v "$new" 'any(.declared[]; . == $v)' "$file")" == true ]]; then
    log "SUPTO version $new: declared"
    return 0
  fi
  running="${SUPTO_RUNNING:-$(running_supto)}"
  if [[ -n "$running" && "$running" == "$new" ]]; then
    log "SUPTO version $new: a build within the version lgrai.app runs"
    return 0
  fi
  die "SUPTO version $new is not declared (lgrai.app runs ${running:-a version it cannot say}). Declare it to НАП, record it in packages/config/src/supto.json (\"declared\"), then deploy. FR-20.50"
}
if [[ $DO_BUILD == 1 && $DO_APP == 1 ]]; then supto_gate; fi

# ── FR-20 plan F.4.4: a test build is never deployed ─────────────────────────
# A tree whose build-kind.json says "testKeys": true makes a TEST build, which trusts licence and
# identity keys named at run time. Only the field lanes' throwaway global runs one.
test_keys_gate() {
  local file="$WT/packages/config/src/build-kind.json"
  [[ -f "$file" ]] || die "no $file: cannot tell whether $SHA makes a test build"
  [[ "$(jq -r '.testKeys' "$file")" == false ]] \
    || die "packages/config/src/build-kind.json does not say \"testKeys\": false. A TEST build trusts keys named at run time and is never deployed (FR-20 plan F.4.4)"
  log "Not a test build"
}
if [[ $DO_BUILD == 1 && $DO_APP == 1 ]]; then test_keys_gate; fi

# ── build + push ─────────────────────────────────────────────────────────────
# `prune-docker-tags.sh --apply` keeps only the 2 newest local tags and trims the builder cache to
# its budget — run BEFORE building so the push can never hit a full disk.

# Which of the slow layers this build reused, read from BuildKit's plain progress
# (`#9 [deps 3/3] RUN bun install …` followed by `#9 CACHED`, or by `#9 DONE 33.7s`). Each is
# looked for in its own stage: the `builder` stage runs apt-get too, and it is not the OS layer.
layer_report() {   # $1 = build log
  local buildlog="$1" entry name stage pat n out=""
  for entry in 'os:base:apt-get update' 'deps:deps:bun install --frozen-lockfile' 'web:web:bun run build' 'pdf:pdf:fetch-pdf-browser'; do
    name="${entry%%:*}" entry="${entry#*:}"
    stage="${entry%%:*}" pat="${entry#*:}"
    n="$(grep -m1 -E "^#[0-9]+ \[${stage} +[0-9]+/[0-9]+\] RUN .*${pat}" "$buildlog" | sed -E 's/^#([0-9]+) .*/\1/' || true)"
    if [[ -z "$n" ]]; then out+="$name=? "
    elif grep -qE "^#$n CACHED" "$buildlog"; then out+="$name=reused "
    else out+="$name=rebuilt "; fi
  done
  printf '%s' "$out"
}

# What was built is what it is about to be pushed as. The Dockerfile's default target is the
# workspace started as a server: built without its target, that would go out under the server's
# name. Each image also says which commit it is, and that is the commit being deployed.
verify_built() {   # $1 = repo suffix, $2 = image
  local want got
  case "$1" in lgr) want=runtime ;; lgr-ops) want=ops ;; *) return 0 ;; esac
  got="$(docker inspect -f '{{index .Config.Labels "lgr.target"}}' "$2" 2>/dev/null || true)"
  if [[ "$got" != "$want" ]]; then
    docker rmi "$2" >/dev/null 2>&1 || true
    die "$2 is the Dockerfile's '${got:-unnamed}' target, not '$want': nothing was pushed"
  fi
  got="$(docker inspect -f '{{index .Config.Labels "lgr.commit"}}' "$2" 2>/dev/null || true)"
  if [[ "$got" != "$COMMIT" ]]; then
    docker rmi "$2" >/dev/null 2>&1 || true
    die "$2 says it was built from '${got:-no commit}', not from $COMMIT: nothing was pushed"
  fi
}

# TAG_AS: push under this tag, not one made from the image's own id (the workspace image takes the server's).
BUILT_TAG="" TAG_AS=""
build_and_push() {   # $1 = repo suffix (lgr|lgr-ops|lgr-ocr), $2 = dockerfile, $3… = extra build flags; sets BUILT_TAG
  local repo="$REGISTRY/$1" dockerfile="$2" tmp="$REGISTRY/$1:build-tmp" id buildlog
  local name="$1"; shift 2
  [[ -n "$WT" && -d "$WT" ]] || die "no clean worktree to build $repo from (#926)"
  log "Building $repo (dockerfile: $dockerfile)"
  if [[ $DRY == 1 ]]; then
    printf '  DRY: DOCKER_BUILDKIT=1 docker build --progress=plain %s -f %s -t %s %s\n' "$*" "$WT/$dockerfile" "$tmp" "$WT"
    BUILT_TAG="${TAG_AS:-v00000000-000000000000}"; return
  fi
  buildlog="$(mktemp)"
  # BuildKit, said out loud: the Dockerfile's reuse is BuildKit's content-keyed COPY. Plain
  # progress, so the log reads the same from a terminal as from nohup (layer_report parses it).
  DOCKER_BUILDKIT=1 docker build --progress=plain "$@" -f "$WT/$dockerfile" -t "$tmp" "$WT" 2>&1 | tee "$buildlog"
  [[ "$name" == lgr ]] && LAYERS="$(layer_report "$buildlog")"
  rm -f "$buildlog"
  phase_done "build-$name"
  id="$(docker images -q "$tmp" | head -c 12)"
  [[ -n "$id" ]] || die "build produced no image id for $tmp"
  verify_built "$name" "$tmp"
  BUILT_TAG="${TAG_AS:-v$(date +%Y%m%d)-$id}"
  docker tag "$tmp" "$repo:$BUILT_TAG"
  docker tag "$tmp" "$repo:latest"
  docker rmi "$tmp" >/dev/null
  docker push "$repo:$BUILT_TAG"
  docker push "$repo:latest"
  phase_done "push-$name"
}

if [[ $DO_BUILD == 1 ]]; then
  log "Pruning old local image tags (keeps 2, trims the builder cache to its budget)"
  run "$WT/scripts/prune-docker-tags.sh" --apply
  phase_done prepare
  # OS_REFRESH: the OS packages are not pinned, so they are reinstalled once a month (Dockerfile).
  # LGR_COMMIT*: the package names the commit it is built from, and this worktree is that commit and
  # nothing else (#926), which is what lets it say the tree was clean.
  # The same arguments to both targets, so the stages they share are built once: the second build
  # adds the repository to layers the first one made or reused.
  if [[ $DO_APP == 1 ]]; then
    BUILD_ARGS=(--build-arg "OS_REFRESH=$(date +%Y-%m)" --build-arg "LGR_COMMIT=$COMMIT" --build-arg "LGR_COMMIT_DATE=$COMMIT_DATE" --build-arg LGR_COMMIT_DIRTY=false)
    build_and_push lgr Dockerfile --target runtime "${BUILD_ARGS[@]}"; APP_TAG="$BUILT_TAG"
    TAG_AS="$APP_TAG"
    build_and_push lgr-ops Dockerfile --target ops "${BUILD_ARGS[@]}"
    TAG_AS=""
  fi
  if [[ $DO_OCR == 1 ]]; then build_and_push lgr-ocr Dockerfile.ocr; OCR_TAG="$BUILT_TAG"; fi
fi
[[ $DO_APP == 1 ]] && log "App image tag: $APP_TAG"
[[ $DO_OCR == 1 ]] && log "OCR image tag: $OCR_TAG"

if [[ $DO_BUMP == 0 ]]; then
  log "--build-only: skipping gitops bump"
  print_timing
  echo "DEPLOY_DONE $SHA ${APP_TAG:-$OCR_TAG}"
  exit 0
fi

# ── which images move ────────────────────────────────────────────────────────
# The server's tag moves. The workspace image moves with it wherever that tag has one:
#   - a tag this run built has both;
#   - a --tag from before the package (2026-12) has no workspace image of its own, and neither has
#     one the registry no longer keeps. The jobs and the scripts pod then stay on the image they
#     have, which is complete in itself, and the deploy says so. A rollback of the server never
#     waits for them.
# Looked up in the registry (a read), so a --dry-run prints what the real run would do.
OPS_FOLLOWS=0
if [[ $DO_APP == 1 ]]; then
  if [[ $DO_BUILD == 1 ]]; then
    OPS_FOLLOWS=1
  else
    docker manifest inspect "$REGISTRY/$APP_IMAGE_NAME:$APP_TAG" >/dev/null 2>&1 \
      || warn "$REGISTRY/$APP_IMAGE_NAME:$APP_TAG is not in the registry: the roll works only where the node still holds that image"
    if docker manifest inspect "$REGISTRY/$OPS_IMAGE_NAME:$APP_TAG" >/dev/null 2>&1; then OPS_FOLLOWS=1; fi
  fi
fi

# ── gitops bump ──────────────────────────────────────────────────────────────
# The overlay lists THREE images (the server, the workspace, the OCR sidecar), each with its own newTag.
# A blanket `sed s|newTag:.*|...|` clobbers all of them → lgr-ocr ImagePullBackOff.
# This edit is entry-scoped: it only rewrites the newTag inside the matching
# `- name:` block and fails loudly if it doesn't hit exactly one line.
bump_image_tag() {   # $1 = kustomize image name, $2 = new tag
  local img="$1" newtag="$2" tmp
  [[ "$newtag" =~ ^$TAG_RE$ ]] || die "refusing to write malformed tag '$newtag'"
  if [[ $DRY == 1 ]]; then printf '  DRY: bump %s -> %s in %s\n' "$img" "$newtag" "$KUSTOMIZATION"; return; fi
  tmp="$(mktemp)"
  awk -v img="$img" -v newtag="$newtag" '
    BEGIN { inblk = 0; hits = 0 }
    {
      line = $0
      if (line ~ /^[[:space:]]*-[[:space:]]*name:[[:space:]]*/) {
        nm = line
        sub(/^[[:space:]]*-[[:space:]]*name:[[:space:]]*/, "", nm)
        sub(/[[:space:]]*$/, "", nm)
        inblk = (nm == img)
      } else if (inblk && line ~ /^[[:space:]]*newTag:[[:space:]]*/) {
        sub(/newTag:.*/, "newTag: " newtag, line)
        inblk = 0; hits++
      }
      print line
    }
    END { if (hits != 1) { printf("newTag lines matched for %s: %d (want 1)\n", img, hits) > "/dev/stderr"; exit 3 } }
  ' "$KUSTOMIZATION" > "$tmp" || { rm -f "$tmp"; die "bump failed for image '$img'"; }
  mv "$tmp" "$KUSTOMIZATION"
}

# The workspace image's entry also names its repository, and that has to move with the tag: until
# the first deploy of a package image the entry points at the server's own repository (an image from
# before the package IS the workspace). Same scope and the same "exactly one" as the tag.
set_image_name() {   # $1 = kustomize image name, $2 = newName
  local img="$1" newname="$2" tmp
  [[ "$newname" =~ ^[A-Za-z0-9./_-]+$ ]] || die "refusing to write malformed image name '$newname'"
  if [[ $DRY == 1 ]]; then printf '  DRY: name %s -> %s in %s\n' "$img" "$newname" "$KUSTOMIZATION"; return; fi
  tmp="$(mktemp)"
  awk -v img="$img" -v newname="$newname" '
    BEGIN { inblk = 0; hits = 0 }
    {
      line = $0
      if (line ~ /^[[:space:]]*-[[:space:]]*name:[[:space:]]*/) {
        nm = line
        sub(/^[[:space:]]*-[[:space:]]*name:[[:space:]]*/, "", nm)
        sub(/[[:space:]]*$/, "", nm)
        inblk = (nm == img)
      } else if (inblk && line ~ /^[[:space:]]*newName:[[:space:]]*/) {
        sub(/newName:.*/, "newName: " newname, line)
        hits++
      }
      print line
    }
    END { if (hits != 1) { printf("newName lines matched for %s: %d (want 1)\n", img, hits) > "/dev/stderr"; exit 3 } }
  ' "$KUSTOMIZATION" > "$tmp" || { rm -f "$tmp"; die "name change failed for image '$img'"; }
  mv "$tmp" "$KUSTOMIZATION"
}

# FR-13.31 — the overlay also patches `LGR_IMAGE_TAG` into lgr-config, which a restored backup's
# manifest is compared against, and the overlay says it MUST equal the app's newTag. Nothing kept
# it so: it sat at v20260911-… while the image moved on to v20261014-…, so the restore check
# compared against a version that was not running. Rewrites only the `value:` line that follows
# `path: /data/LGR_IMAGE_TAG`, and fails unless exactly one matched.
bump_image_tag_env() {   # $1 = new tag
  local newtag="$1" tmp
  [[ "$newtag" =~ ^$TAG_RE$ ]] || die "refusing to write malformed tag '$newtag'"
  if [[ $DRY == 1 ]]; then printf '  DRY: LGR_IMAGE_TAG -> %s in %s\n' "$newtag" "$KUSTOMIZATION"; return; fi
  tmp="$(mktemp)"
  awk -v newtag="$newtag" '
    BEGIN { armed = 0; hits = 0 }
    {
      line = $0
      if (line ~ /path:[[:space:]]*\/data\/LGR_IMAGE_TAG[[:space:]]*$/) { armed = 1 }
      else if (armed && line ~ /^[[:space:]]*value:[[:space:]]*/) {
        sub(/value:.*/, "value: " newtag, line); armed = 0; hits++
      }
      print line
    }
    END { if (hits != 1) { printf("LGR_IMAGE_TAG value lines matched: %d (want 1)\n", hits) > "/dev/stderr"; exit 3 } }
  ' "$KUSTOMIZATION" > "$tmp" || { rm -f "$tmp"; die "LGR_IMAGE_TAG bump failed"; }
  mv "$tmp" "$KUSTOMIZATION"
}

log "Bumping $KUSTOMIZATION"
run git -C "$DEPLOY_REPO" pull --ff-only origin master
if [[ $DO_APP == 1 ]]; then
  if [[ $OPS_FOLLOWS == 1 ]] && ! has_ops_entry; then
    die "$APP_TAG is a package image (the registry has its workspace image, $REGISTRY/$OPS_IMAGE_NAME:$APP_TAG), and the overlay names no '$OPS_IMAGE_NAME' image for the jobs and the scripts pod to run from. The manifests that add it go in first (lgr-deploy). Nothing was changed."
  fi
  log "Server (deploy/lgr): $(image_field "$APP_IMAGE_NAME" newName):$(image_field "$APP_IMAGE_NAME" newTag) -> $REGISTRY/$APP_IMAGE_NAME:$APP_TAG"
  bump_image_tag "$APP_IMAGE_NAME" "$APP_TAG"
  bump_image_tag_env "$APP_TAG"
  if [[ $OPS_FOLLOWS == 1 ]]; then
    log "Workspace (jobs, deploy/lgr-ops): $(image_field "$OPS_IMAGE_NAME" newName):$(image_field "$OPS_IMAGE_NAME" newTag) -> $REGISTRY/$OPS_IMAGE_NAME:$APP_TAG"
    set_image_name "$OPS_IMAGE_NAME" "$REGISTRY/$OPS_IMAGE_NAME"
    bump_image_tag "$OPS_IMAGE_NAME" "$APP_TAG"
  elif ! has_ops_entry; then
    log "No workspace image in the overlay, and $APP_TAG brings none: an image from before the package carries the workspace itself"
  else
    warn "Workspace (jobs, deploy/lgr-ops): STAYS on $(image_field "$OPS_IMAGE_NAME" newName):$(image_field "$OPS_IMAGE_NAME" newTag). The registry has no $REGISTRY/$OPS_IMAGE_NAME:$APP_TAG: that tag is from before the package (2026-12), or is no longer kept"
  fi
fi
[[ $DO_OCR == 1 && -n "$OCR_TAG" ]] && bump_image_tag "$OCR_IMAGE_NAME" "$OCR_TAG"

if [[ $DRY == 0 ]]; then
  # Every newTag in the overlay must still look like a real tag (catches the
  # historical "two tags concatenated onto one line" corruption).
  if grep -E '^[[:space:]]*newTag:' "$KUSTOMIZATION" | grep -qvE "^[[:space:]]*newTag: $TAG_RE\$"; then
    git -C "$DEPLOY_REPO" checkout -- "$KUSTOMIZATION"
    die "malformed newTag after bump — reverted, nothing pushed"
  fi
  git -C "$DEPLOY_REPO" --no-pager diff -- "$KUSTOMIZATION"
  if git -C "$DEPLOY_REPO" diff --quiet -- "$KUSTOMIZATION"; then
    warn "kustomization unchanged (already on this tag) — skipping commit"
  else
    git -C "$DEPLOY_REPO" commit -m "chore(k8s): bump lgr to ${APP_TAG:-$OCR_TAG} ($SHA)" -- "$KUSTOMIZATION"
    git -C "$DEPLOY_REPO" push origin master
  fi
fi
phase_done bump

# ── sync + rollout ───────────────────────────────────────────────────────────
# ArgoCD auto-syncs (automated + selfHeal, 60s reconcile); the patch just skips
# the wait. The argocd CLI token on the host is expired — kubectl always works.
log "Nudging ArgoCD"
run kubectl -n argocd patch application lgr --type merge \
  --patch '{"operation":{"sync":{"revision":"master"}}}'

wait_rollout() {   # $1 = deployment, $2 = expected tag
  local dep="$1" want="$2" i
  [[ $DRY == 1 ]] && { echo "  DRY: wait for $dep -> $want"; return; }
  log "Waiting for $dep to pick up $want (ArgoCD reconcile ≤60s)"
  for i in $(seq 1 60); do
    kubectl -n "$NS" get deploy "$dep" -o jsonpath='{..image}' | grep -q "$want" && break
    [[ $i == 60 ]] && die "$dep never got tag $want — check: kubectl -n argocd get app lgr"
    sleep 5
  done
  kubectl -n "$NS" rollout status "deploy/$dep" --timeout=300s
}
[[ $DO_APP == 1 ]] && wait_rollout lgr "$APP_TAG"
[[ $DO_OCR == 1 && -n "$OCR_TAG" ]] && wait_rollout lgr-ocr "$OCR_TAG"
phase_done rollout

# ── verify ───────────────────────────────────────────────────────────────────
if [[ $DRY == 0 ]]; then
  log "Live state"
  kubectl -n "$NS" get deploy -o custom-columns=NAME:.metadata.name,IMAGE:.spec.template.spec.containers[*].image
  kubectl -n "$NS" get pods -o wide
  NODE_IP="$(kubectl -n "$NS" get pod -l app=lgr -o jsonpath='{.items[0].status.hostIP}')"
  # `/` alone is not enough. From 2026-10-04 every SPA route answered its HTML with status 404
  # (NODE_ENV=production flipped @elysiajs/static's mode; api/src/spa-fallback.ts). A deep
  # link must be the shell with 200, and an unknown API route a 404, never the shell, so a
  # catch-all that swallows /api fails here too.
  smoke() { # <path> <expected HTTP status>
    local code
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "http://$NODE_IP:30040$1" || echo 000)"
    log "Smoke http://$NODE_IP:30040$1 → HTTP $code (want $2)"
    [[ "$code" == "$2" ]] || die "smoke check failed: $1 answered HTTP $code, expected $2"
  }
  smoke / 200   # first hit after a restart pays ~6s cold start (Bun JIT + Mongoose compile)
  smoke /app-hub 200
  smoke /api/__smoke_unknown_route__ 404
  phase_done smoke
fi

# The scripts pod, last: nothing is served from it, and it rolled beside the server (one sync), so
# by now this only reads that it did. In a subshell, so that a failure here is said for what it is:
# the server is deployed and answers, the jobs' image is what is wrong.
if [[ $DO_APP == 1 && $OPS_FOLLOWS == 1 ]]; then
  ( wait_rollout lgr-ops "$APP_TAG" ) \
    || die "the SERVER is on $APP_TAG and answers. The scripts pod (deploy/lgr-ops) did not come up on that tag, and the scheduled jobs run from the same image. Check: kubectl -n $NS describe deploy/lgr-ops"
  phase_done rollout-ops
fi

print_timing
echo "DEPLOY_DONE $SHA ${APP_TAG:-$OCR_TAG}"
