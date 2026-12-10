---
paths:
  - "Dockerfile*"
  - "deploy/**"
  - "scripts/deploy-prod.sh"
  - "scripts/prune-docker-tags.sh"
  - "scripts/install-manifests.ts"
  - ".github/workflows/**"
  - "infra/ci-runner/**"
  - ".claude/skills/deploy-prod/**"
---

# Rules and traps: Deployment and the cluster

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/deployment.md`](../../docs/history/deployment.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## How long a deploy takes, and why (2026-11-11)

- ⚠ **The `web` stage is given only the packages the SPA is built from** (`web`, `config`, `ui-shared`, `ui-shell`; the modules are in `web/src/modules` since FR-24.31), so a backend commit reuses the built SPA *and its build id*: no open tab is told to reload for a deploy that changed no UI file (FR-24.14). A UI file importing from another package fails that build; `unit/image-layers.test.ts` says so in CI first.

- ⚠ **The `deps` layer is keyed on each `package.json` without its `exports`** (`scripts/install-manifests.ts`, which the Dockerfile's `src` stage runs on the copies the install is given; the image's own files are the repository's, whole). The install never reads that key, and a new module in `config` or a UI package is a new line in it. Copied whole, such a line made the 1.15 GB layer again: 15 of the 24 merges that changed a manifest from 2026-10-28 to 2026-11-11, and 256 s instead of ~40 s for two such lines on 2026-11-11. A key goes on that script's list only with proof that the install does not read it (`unit/install-manifests.test.ts`).

- **Every deploy log ends with `DEPLOY_TIMING`** (per phase, and `layers: os=… deps=… web=…`). ⚠ A `deps=rebuilt` or `os=rebuilt` that no lockfile change or new month explains means the build cache was lost: every deploy is back to five minutes until someone reads that line.

## Deployment

**Repos & remote checkouts:**
- **Source**: https://github.com/roomler/lgr — this repo; also checked out on the build host at `~/lgr` (used for image builds)
- **Deploy**: https://github.com/roomler/lgr-deploy — checked out on the build host at `~/lgr-deploy` (k8s cluster manifests)
- **tmux on mars** (`ssh mars`, the build host): sessions named `lgr` and `lgr-deploy` for working in the two checkouts
- **OAuth keys**: a file in the build host's home folder holds the OAuth providers' client IDs and secrets (not in git). Its path, the host's account and the cluster's internal addresses are kept out of this repository, in the maintainer's private notes (#1195)

Deployment configuration lives in a **separate repo**: https://github.com/roomler/lgr-deploy (typically cloned as a sibling folder `../lgr-deploy/`). This repo contains Kustomize manifests (`k8s/base/` + `k8s/overlays/prod/`), Ansible playbooks (host-level only), and legacy Docker Compose for local dev.

The production infrastructure runs on **Kubernetes**, managed via: https://github.com/gjovanov/k8s-cluster-multi. Cluster-wide infra (VMs, WireGuard, CNI, coturn) belongs here; per-app deploys belong in `lgr-deploy`.

**GitOps**: ArgoCD at [argocd.roomler.ai](https://argocd.roomler.ai) reconciles the `lgr` Application from `github.com/roomler/lgr-deploy @ master` path `k8s/overlays/prod`. Sync policy is **automated** (`prune` + `selfHeal`, 60s reconcile) — pushing the tag bump deploys it; `kubectl set image`/`kubectl edit` on the cluster is reverted by selfHeal.

**Image registry**: `registry.roomler.ai` (self-hosted Docker Registry v2 on mars). Pull secret `regcred` exists in the `lgr` namespace.

Secrets (`lgr-secret`, `mongodb-secret`, `mongodb-keyfile`) are sealed via Bitnami SealedSecrets and committed to git under `k8s/base/sealed/`.

## Deployment Workflow

The whole pipeline is scripted — see the **`deploy-prod` skill** (`.claude/skills/deploy-prod/`)
for the full runbook (backgrounded remote invocation, rollback, gotchas).

```bash
# 1. Code commit (the build host deploys what's on origin/master)
git push origin master

# 2. Build → push → gitops bump → ArgoCD → rollout wait → smoke check, on master-node
ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 mars   # the `mars` ssh-config key needs a passphrase
cd ~/lgr && git pull --ff-only origin master && ./scripts/deploy-prod.sh
#   --ocr / --ocr-only   also (or only) rebuild the lgr-ocr sidecar image
#   --tag <existing>     no build: redeploy or roll back to a tag already in the registry
#   --dry-run            print every mutating step, run none
```

Manual equivalent of step 2 (prune → build → tag → push → bump → sync) is in the skill.
⚠ The prod overlay lists **three** images, each with its own `newTag`: `lgr` (the server: the
Dockerfile's `runtime` target, the server package), `lgr-ops` (the workspace: its `ops` target,
built with it under the SAME tag; the nightly org sync and the scripts pod run from it) and
`registry.roomler.ai/lgr-ocr`. A blanket `sed -i "s|newTag:.*|...|"` clobbers them all and breaks
the OCR sidecar. Bump the `newTag` line inside the matching `- name:` block only, and verify every
line still matches `newTag: v[0-9]{8}-[0-9a-f]{12}$` before committing.
⚠ **A script against production runs in `deploy/lgr-ops`, never in `deploy/lgr`** (FR-20 B03): the
server's image has no sources, no `node_modules` and no `scripts/`
(`kubectl -n lgr exec -i deploy/lgr-ops -- sh -c 'cd /app/packages/db && bun -' < q.js`).
`docs/deployment.md` has the targets and the recipes.

### Disk hygiene: max 2 image tags retained locally

The server's image is ~0.8 GB and the workspace's ~1.7 GB (one image was ~7.5 GB before FR-24's one SPA); builds once accumulated to 50+ GB and exhausted the disk on the build host (mid-push), leaving the registry with a partial image. **Always run `./scripts/prune-docker-tags.sh --apply` before building.** It keeps the two most-recently-created versioned tags (current + previous for rollback), drops everything else (`build-*`, older `vYYYYMMDD-*`, `final`/`p2-p3`/named scratch tags), runs `docker image prune -f` for the dangling layers and trims the build cache to a budget (`docker builder prune -af --keep-storage`, 20 GB unless `LGR_BUILD_CACHE_KEEP` says otherwise). Dry-run by default; pass `--apply` to actually untag.

⚠ **Never `docker builder prune -af` without `--keep-storage` on the build host.** That was this script until 2026-11: it emptied the cache before every build, so nothing was ever reused, and it emptied every other project's cache on that host with it.

Note: First request after pod restart has ~6s cold start (Bun JIT + Mongoose compilation). Subsequent requests are ~70ms.
