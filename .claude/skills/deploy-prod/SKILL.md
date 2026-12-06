---
name: deploy-prod
description: Ship LGR to the production Kubernetes cluster — build the Docker image on the master-node build host, push it to registry.roomler.ai, bump the image tag in the separate lgr-deploy GitOps repo, and let ArgoCD roll it out. Use when the user wants to deploy/ship/release master to prod, rebuild the OCR sidecar, roll back to a previous image tag, or diagnose a rollout that is stuck or serving old code.
allowed-tools: Bash(ssh:*), Bash(scp:*), Bash(git:*), Bash(kubectl:*), Bash(docker:*)
---

# Deploy LGR to production

## Topology (verified 2026-08-05)

```
Windows dev box            master-node  (ssh alias `mars`)                cluster
──────────────────         ─────────────────────────────────────          ────────────────────
git push master  ─────►  ~/lgr            (source; docker build here)
                              │ docker push
                              ▼
                         registry.roomler.ai/lgr:<tag>        (the server: the package, `runtime`)
                         registry.roomler.ai/lgr-ops:<tag>    (the workspace, `ops`: same build, same tag)
                         registry.roomler.ai/lgr-ocr:<tag>    (OCR sidecar, own Deployment)
                              │
                         ~/lgr-deploy     (GitOps: k8s/overlays/prod/kustomization.yaml)
                              │ git push origin master
                              ▼
                         ArgoCD app `lgr` ──auto-sync──►  ns lgr: deploy/lgr, deploy/lgr-ops,
                         (automated, prune, selfHeal,       cronjob/lgr-org-sync, deploy/lgr-ocr,
                          60s reconcile, ServerSideApply)                sts/mongodb
```

- **Everything runs on one host.** `mars`, `zeus`, `jupiter`, `lgr`, `lgr-deploy`, `deploy` are
  tmux *session names* that all terminate on **master-node** — not distinct hosts. Docker,
  kubectl, and both checkouts live there. (tmux is often not running; plain SSH is fine.)
- **Non-interactive SSH**: the `mars` entry in `~/.ssh/config` uses a passphrase-protected
  putty key → headless ssh hangs. Always:
  `ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 mars`
- **Three images, two tags.** `kustomization.yaml` has an `images:` list with `- name: lgr`
  (the server: the Dockerfile's `runtime` target, the server package), `- name: lgr-ops` (the
  workspace: its `ops` target, built with the server's and under the SAME tag; the nightly
  `lgr-org-sync` job and the scripts pod `deploy/lgr-ops` run from it) and
  `- name: registry.roomler.ai/lgr-ocr` (sidecar). The script moves `lgr` and `lgr-ops` together
  (and `lgr-ops`'s `newName` to `registry.roomler.ai/lgr-ops` the first time), the sidecar on its
  own. A build is refused while the overlay has no `lgr-ops` entry (FR-20 B03).
- **The server's image holds no workspace** (since FR-20 B03): no sources, no `node_modules`, no
  `scripts/`. A script runs in `deploy/lgr-ops` (see "Querying the prod DB" below); the built SPA
  is `/app/package/ui/web/` in the server's pod.
- **The GitOps repo is the only deploy path.** ArgoCD runs with `selfHeal: true` — a
  `kubectl set image` / `kubectl edit deploy` is reverted within ~60s. Bump the tag in git.
- Service is NodePort `30040`; there is no Ingress. Smoke test hits `http://<nodeIP>:30040/`.

## Preflight gates

| Change | Gate | Where |
|---|---|---|
| Backend (models/services/controllers) | `bun run test` — ~8,000 tests; CI's `test (ubuntu)` lane, ~8 min | CI, else **on the host**, not Windows |
| Frontend (views/stores/composables) | `bun run build` | either box |
| Full flow | `bun run test:e2e` | either box |

CI's run of the commit is the gate. When CI cannot give one, run the suite on master-node — the
Windows box hits the Bun async-matcher deadlock (see Known Issues in CLAUDE.md), so red runs there
are usually not real:

```bash
ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 mars \
  'cd ~/lgr && PATH=$HOME/.bun/bin:$PATH PDF_CHROME_NO_SANDBOX=1 bun run test'
```

- `PDF_CHROME_NO_SANDBOX=1`, as CI sets it: the host's kernel refuses Chrome's sandbox to this user, and
  without it every PDF test fails with "Chrome could not start its sandbox".
- ⚠ It is slow there: on 2026-11-11 it took 45 minutes for under half the files, where CI runs all
  of them in about 8. Prefer re-running CI.

The Docker build compiles all 6 UIs, so a broken UI build fails the deploy — but ~20 minutes
in. Run `bun run build` locally first.

## Deploy (happy path)

`scripts/deploy-prod.sh` does the whole pipeline: pull → prune → build → tag → push →
targeted kustomization bump → commit/push → ArgoCD nudge → rollout wait → smoke check.
It prints `DEPLOY_DONE <sha> <tag>` or `DEPLOY_FAILED <sha>`.

A deploy takes **about a minute** when the commit changes no dependency (~30 s more when it
changes the UI), and **~5 min** when everything is rebuilt: the first deploy of a month, a
`bun.lock` / `package.json` change, a new base image. Background it either way and poll a
per-run log file — never the tmux scrollback, where a stale marker from an earlier build
reads as a false success.

The log's last lines say where the time went and what was reused:

    DEPLOY_TIMING total=62s prepare=3s build-lgr=6s push-lgr=4s bump=6s rollout=42s smoke=1s | layers: os=reused deps=reused web=reused
    DEPLOY_DONE <sha> <tag>

⚠ `deps=rebuilt` or `os=rebuilt` with no lockfile change and no new month means the build
cache was lost (someone ran `docker builder prune -af`, or the disk was cleaned). Nothing
fails, every deploy is just five minutes again: say so rather than letting it stand.

```bash
# 0. push the code first — the host deploys what's on origin/master
git push origin master
SHA=$(git rev-parse --short HEAD)

# 1. launch, detached
ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 mars \
  "nohup bash -c 'cd ~/lgr && git pull --ff-only origin master && ./scripts/deploy-prod.sh' \
   > /tmp/deploy-$SHA.log 2>&1 < /dev/null &"

# 2. poll in ≤9-min chunks (repeat until the marker appears)
ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 mars \
  "timeout 500 bash -c 'until grep -qE \"DEPLOY_(DONE|FAILED) $SHA\" /tmp/deploy-$SHA.log; \
   do sleep 20; done'; tail -30 /tmp/deploy-$SHA.log"
```

Interactive equivalent (when you're already on the host): `cd ~/lgr && ./scripts/deploy-prod.sh`.

### Flags

```
./scripts/deploy-prod.sh                       # app image (the common case)
./scripts/deploy-prod.sh --ocr                 # app + OCR sidecar
./scripts/deploy-prod.sh --ocr-only            # sidecar only
./scripts/deploy-prod.sh --tag v20260727-...   # no build: redeploy / roll back to an existing tag
./scripts/deploy-prod.sh --ocr-tag v20260726-...
./scripts/deploy-prod.sh --build-only          # build+push, no gitops bump
./scripts/deploy-prod.sh --no-pull             # deploy the checkout's commit (HEAD) without pulling; not its uncommitted files
./scripts/deploy-prod.sh --dry-run             # print every mutating step, run none
```

Rebuild the sidecar (`--ocr`) only when `packages/ocr-server/` or `Dockerfile.ocr` changed;
it is otherwise stable across app deploys.

## Manual pipeline (if the script is unavailable or a step failed)

```bash
ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 mars
cd ~/lgr && git pull --ff-only origin master

./scripts/prune-docker-tags.sh --apply                     # BEFORE building (disk safety)
git status --porcelain                                      # must print nothing: the build names this commit as clean
# Both targets, with the same arguments. The package stage refuses a build that cannot name its commit.
A=(--build-arg "OS_REFRESH=$(date +%Y-%m)" --build-arg "LGR_COMMIT=$(git rev-parse HEAD)" \
   --build-arg "LGR_COMMIT_DATE=$(git log -1 --format=%cI)" --build-arg LGR_COMMIT_DIRTY=false)
DOCKER_BUILDKIT=1 docker build "${A[@]}" --target runtime -t registry.roomler.ai/lgr:build-tmp .
DOCKER_BUILDKIT=1 docker build "${A[@]}" --target ops -t registry.roomler.ai/lgr-ops:build-tmp .
TAG="v$(date +%Y%m%d)-$(docker images -q registry.roomler.ai/lgr:build-tmp | head -c 12)"   # the server image's id
for r in lgr lgr-ops; do
  docker tag registry.roomler.ai/$r:build-tmp registry.roomler.ai/$r:$TAG
  docker tag registry.roomler.ai/$r:build-tmp registry.roomler.ai/$r:latest
  docker rmi registry.roomler.ai/$r:build-tmp
  docker push registry.roomler.ai/$r:$TAG && docker push registry.roomler.ai/$r:latest
done

cd ~/lgr-deploy && git pull --ff-only origin master
# TARGETED, never a blanket sed (see the clobber gotcha below). `lgr`, `lgr-ops` and LGR_IMAGE_TAG
# carry the same OLD tag literal; the OCR sidecar's differs and stays.
sed -i -e "s|newTag: <oldAppTagLiteral>\$|newTag: $TAG|" -e "s|value: <oldAppTagLiteral>\$|value: $TAG|" \
  -e "/- name: lgr-ops\$/,/newTag:/ s|newName: .*|newName: registry.roomler.ai/lgr-ops|" k8s/overlays/prod/kustomization.yaml
git diff                                                    # lgr newTag, lgr-ops newName + newTag, LGR_IMAGE_TAG: nothing else
grep -cE '^ *newTag: v[0-9]{8}-[0-9a-f]{12}$' k8s/overlays/prod/kustomization.yaml   # must print 3
git commit -am "chore(k8s): bump lgr to $TAG" && git push origin master

kubectl -n argocd patch application lgr --type merge --patch '{"operation":{"sync":{}}}'
until kubectl -n lgr get deploy lgr -o jsonpath='{..image}' | grep -q "$TAG"; do sleep 5; done
kubectl -n lgr rollout status deploy/lgr && kubectl -n lgr rollout status deploy/lgr-ops
```

## Roll back

```bash
git -C ~/lgr-deploy log --oneline -8 -- k8s/overlays/prod/kustomization.yaml   # previous tags
./scripts/deploy-prod.sh --tag v20260727-5a653b935392 --dry-run    # prints the rollback, changes nothing
./scripts/deploy-prod.sh --tag v20260727-5a653b935392
```

The server moves at once. `lgr-ops` (the nightly job, the scripts pod) follows only where the
registry holds `lgr-ops:<that tag>`; a tag from before the package (2026-12) has none, and the job
and the scripts pod then STAY on the workspace image they have, which is complete in itself. The
dry run reads the registry and prints which of the two it will be.

⚠ **An old tag in that history is usually gone from the registry.** A weekly cron on the build
host (`~/.local/bin/registry-retention.sh 1`, Sundays 04:00) keeps only `latest`, the single
newest tag per repo, and whatever the cluster is currently running — so after a Sunday the
previous release is deleted. `--tag` does not check, and rolling back to a deleted tag leaves
the new pod in `ImagePullBackOff` (the old pod keeps serving, so it reads as a stuck rollout).
Check first — `200` means redeployable:

```bash
PW=$(sudo cat /gjovanov/registry/auth/.password.gjovanov)
curl -s -o /dev/null -w '%{http_code}\n' -I -u "gjovanov:$PW" \
  -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
  http://127.0.0.1:5000/v2/lgr/manifests/v20260727-5a653b935392
```

A deleted tag's layers stay on disk until the script's garbage-collect runs; while they do, the
exact image can be restored by re-pushing its manifest from a node that still has it cached
(`sudo ctr -n k8s.io content get <manifest digest>` on the worker → `PUT /v2/lgr/manifests/<tag>`;
how `lgr-qa` was restored on 2026-09-25). Otherwise rebuild. Reverting the commit in
`lgr-deploy` works as well as `--tag` — auto-sync picks it up either way — with the same caveat.

## Verify

```bash
kubectl -n lgr get deploy -o custom-columns=NAME:.metadata.name,IMAGE:.spec.template.spec.containers[*].image
kubectl -n lgr get pods -o wide
kubectl -n argocd get application lgr -o jsonpath='{.status.sync.status}/{.status.health.status}{"\n"}'   # want Synced/Healthy
NODE=$(kubectl -n lgr get pod -l app=lgr -o jsonpath='{.items[0].status.hostIP}')
curl -s -o /dev/null -w '%{http_code}\n' http://$NODE:30040/
# the init step ran in the server's image (0 per pod), and the nightly job runs the workspace image
kubectl -n lgr get pod -l app=lgr -o jsonpath='{range .items[*]}{.status.initContainerStatuses[0].state.terminated.exitCode} {end}{"\n"}'
kubectl -n lgr get cronjob lgr-org-sync -o jsonpath='{.spec.jobTemplate.spec.template.spec.containers[0].image}{"\n"}'
# a deploy check that greps the built SPA, in the server's pod (the package's tree)
kubectl -n lgr exec deploy/lgr -c lgr -- sh -c 'grep -rlF "<a string your change touches>" /app/package/ui/web | head -3'
```

First request after a pod restart pays ~6s cold start (Bun JIT + Mongoose compile); ~70ms after.

## Gotchas

- **Blanket `sed s|newTag:.*|...|` breaks the OCR sidecar** — it rewrites BOTH image entries
  → `lgr-ocr` ImagePullBackOff. Worse, computing the old tag with `grep -A1 "name: lgr$"`
  returns empty (the block is 3 lines), and sed with an empty search string *prepends* the new
  tag to both lines → concatenated garbage tags and a rollout that times out (hit 2026-07-26).
  `deploy-prod.sh` edits the `newTag` inside the matching `- name:` block only, refuses unless
  exactly one line matched, and reverts + aborts if any `newTag` fails the `v<8 digits>-<12 hex>`
  shape before anything is pushed.
- **ArgoCD selfHeal reverts manual cluster edits** within ~60s. Git is the only deploy path.
- **Never re-push an existing tag with new content** — `imagePullPolicy: IfNotPresent` means
  nodes keep the cached layer and you deploy stale code. Every build gets a fresh tag.
- **The argocd CLI token on the host is expired** (`invalid session: Token is expired`), so
  `argocd app sync lgr` fails. Use the `kubectl -n argocd patch application` form, or re-login.
  Auto-sync reconciles within 60s anyway — the patch only skips the wait.
- **Prune before building, always.** The two images are ~0.8 GB (the server's) and ~1.7 GB (the
  workspace's), on the same base layers; builds once filled the disk mid-push
  and left a partial image in the registry. `prune-docker-tags.sh --apply` keeps the 2 newest
  local tags and TRIMS the builder cache to a budget (20 GB). ⚠ Until 2026-11 it emptied the
  cache instead, so every build was cold, here and for every other project on the host: never
  run `docker builder prune -af` there without `--keep-storage`.
- **Uncommitted tracked changes in `~/lgr` abort the script** (untracked files are ignored).
  **The image is built from a clean worktree of the commit, not from `~/lgr`'s files** (#926):
  the script checks HEAD out, detached, into a temp dir (`$TMPDIR/lgr-deploy-src.*/lgr`), reads
  the build context, the Dockerfile, both gates (`supto.json`, `build-kind.json`) and
  `prune-docker-tags.sh` from there, and removes it on every exit (success, failure, Ctrl-C).
  `git worktree prune` at the start forgets the record of a run that was killed outright. Until
  then the context was the working copy: two `invoice-lines-backup-*.json` files and a diagnostic
  script left there by one-off scripts were in every image until 2026-11-10, and 18 empty
  `packages/*` directories of moved packages (their ignored `node_modules`/`dist`) were in the
  2026-11-24 one. Still keep that checkout clean, and never write a script's output into it.
- **CLAUDE.md's "Sync policy is Manual" is outdated** — the live app is `automated` with
  `prune` + `selfHeal` on branch `master`, path `k8s/overlays/prod`.
- Cluster DNS is intermittently flaky (see Known Issues) → an ArgoCD sync can fail with
  `ComparisonError ... server misbehaving` on github.com and succeed on retry. If it stays
  stuck: `kubectl apply -k k8s/overlays/prod` from `~/lgr-deploy` converges live state with git.

## Querying the prod DB after a deploy

In the scripts pod, `deploy/lgr-ops`, never the server's (FR-20 B03): the server's image is the
package and has no sources, no `node_modules` and no `scripts/` to run, and a script's memory is
not the API's to spend. The scripts pod has the server's environment (it restarts with the server's
pods), a read-only root (write to `/tmp`) and the file store read-only.

Env var is `MONGODB_URI`; `mongoose` resolves only from `/app/packages/db`. Pipe a JS file via
stdin to dodge `$`-escaping:

```bash
cat /tmp/q.js | kubectl -n lgr exec -i deploy/lgr-ops -- sh -c 'cd /app/packages/db && bun -'
# a file with absolute imports of the sources, run from /app
kubectl -n lgr exec -i deploy/lgr-ops -- sh -c 'cat > /tmp/x.ts && cd /app && bun /tmp/x.ts' < x.ts
# a script of the repository, e.g. the backup destinations
kubectl -n lgr exec deploy/lgr-ops -- sh -c 'cd /app && bun scripts/configure-backup.ts --list'
```

A throwaway container of production's workspace on the build host is
`docker run --rm --entrypoint sh registry.roomler.ai/lgr-ops:<tag> -c '...'`; the same of
`lgr:<tag>` is the package, with nothing to import.

For scripts in `~/lgr` (seed/import/compare skills), port-forward instead:

```bash
kubectl -n lgr port-forward svc/mongodb 27017:27017 &
U=$(kubectl -n lgr get secret mongodb-secret -o jsonpath='{.data.MONGO_INITDB_ROOT_USERNAME}' | base64 -d)
P=$(kubectl -n lgr get secret mongodb-secret -o jsonpath='{.data.MONGO_INITDB_ROOT_PASSWORD}' | base64 -d)
export MONGODB_URI="mongodb://$U:$P@localhost:27017/lgr?authSource=admin&directConnection=true"
```
