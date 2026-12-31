# Installing LGR Server

LGR Server is the on-premises master (FR-20): the API and its apps, its database (MongoDB 7.0),
the PDF renderer and the link to lgrai.app, run by one OS service. It is released from
`.github/workflows/server-release.yml` as `server-v<version>` on GitHub, as a preview until the
updater and the field lanes have run it.

| OS | Asset | Installs to | Data |
|---|---|---|---|
| Windows 10/11, Server 2019+, x64 | `lgr-server-<v>-x86_64-pc-windows-msvc.msi` | `C:\Program Files\LGR Server` | `C:\ProgramData\LGR` |
| Ubuntu 22.04+, Debian 12, x64 | `lgr-server_<v>_amd64.deb` | `/opt/lgr-server` | `/var/lib/lgr` |
| other Linux, x64 | `lgr-server-<v>-x86_64-unknown-linux-gnu.tar.gz` | where you unpack it | `/var/lib/lgr` |
| macOS 13+, Apple silicon | `lgr-server-<v>-aarch64-apple-darwin.pkg` | `/opt/lgr-server` | `/Library/Application Support/LGR` |
| Docker Compose, Kubernetes (k3s), x64 | `ghcr.io/roomler/lgr-server:<v>`, or `lgr-server-<v>-image-amd64.tar.zst` with `lgr-server-<v>-compose.yaml` and `lgr-server-<v>-k8s.yaml` | the image | a volume at `/var/lib/lgr` |

Each asset has a `.sha256` and a `.asc`, and the release carries SLSA build provenance (the image
on GHCR too).

## What the machine needs (FR-20.13)

- **A Mac:** macOS 13 or later on Apple silicon (M1 and later; each release is tried on macOS 15 and 26, and built for 13), set up [to run all day](#a-mac-that-is-the-shops-server). There is no
  package for an Intel Mac.
- **CPU:** x86-64 with **AVX**, or ARMv8.2-A (every Apple silicon Mac has it): MongoDB 5.0 and later will not start without it. Old
  Celeron and Atom shop PCs, and the Raspberry Pi 4, do not have it.
- **Memory:** a machine with at least **4 GB** of RAM. The OS never reports all of it (firmware, an
  integrated GPU and the kernel keep some), so the check asks for 3.25 GB usable.
- **Disk:** **20 GB** free where the data goes, on a **local, fixed disk**: never a network share,
  a removable drive, a RAM disk, tmpfs, or a container's own layer (a container's data is a volume).

**The MSI, the .deb and the .pkg check before they install anything**, and on a machine that falls short they
install nothing and say why: the MSI in a message box (and in its log, `msiexec /l*v`), the .deb on
apt's output, the .pkg in `/var/log/install.log`. Only on a first install: an upgrade is never refused. The tarball does not check;
`lgr-server preflight` says what the machine has.

The service checks again at every start. It refuses to start only without AVX, without the VC++
runtime `mongod` links (Windows) or with its data on a share, tmpfs or overlayfs (a container's own
layer, or a live system's). Below the memory or disk floor
it starts, and warns: a master that has run for months is not stopped at a reboot because its disk
has 19 GB free.

**Thirty days of history (FR-20.15).** The database keeps at least the last thirty days of its
history (what the copy on lgrai.app and a move read), however much that is: the first 2 GB as
before, and past them whatever thirty days of writes take. Size the data's disk for:

- the orgs' data;
- thirty days of their writes, twice over: the history itself, and each document as it was before a
  change, kept as long as the history. An ordinary shop day is in the order of ten megabytes; the
  day an org moves onto the server writes its whole data once more, and a change to every product
  of a large catalogue about a hundred megabytes;
- the backups, which stand on the same disk: 14 nights, each about as large as the uploaded files and a tenth of the data. Fewer stay
  where there is no room for them, never fewer than the newest three (see [Room for the backups](#room-for-the-backups));
- and the floor below, which stays free.

Below **the larger of 10 GiB and a tenth of the disk** free, the server stops keeping the thirty days:
the history is cut back to its newest 2 GiB as it is next written, and Settings → This server says so,
on the line under "Database history". It keeps them again once **the larger of 20 GiB and a fifth of
the disk** is free (a GiB is 1024³ bytes: 10 GiB is about 10.7 GB). A cut gives no space back to the disk (the database reuses it): to keep the thirty
days, free space or give the data a larger disk. Nothing is resized by hand.

<a id="room-for-the-backups"></a>
**Room for the backups.** A backup never takes the last **2 GiB** of the disk (a tenth of a disk under 20 GiB): they stay for the
database, which stops when it finds none. When the next night does not fit, the oldest night goes. The backup page, Settings → This
server and the daily mail say for how many nights there is room; when that is fewer than you want, free space or give the data a larger
disk. When there is none for the next even so, the backup fails and says how much to free. `BACKUP_KEEP_PER_ORG`
sets how many nights stay.

**Room for an update.** A new version takes about 0.9 GB while it is installed, beside the two that are kept. The server asks for that room, and for the
backup it takes first, before it downloads anything: it may go down to **1 GiB** free for it, and old nights give way as above. Where
that is not enough, it is not updated, and the backup page, This server and the daily mail say how much to free; it then updates by itself. A server
that has to be updated before there is room takes it by hand, without a backup: `lgr-server update apply … --no-backup` (below).

The database always starts keeping the thirty days, at every start of the service and at every
restart of the database (after a crash, or `lgr-server restart mongod`): a restart of the database
must not cut the history before the server has looked at the disk. The server looks as soon as the
database answers, and again every 15 seconds. Under the floor it stops keeping them again at that
first look; with more than the floor free, a restart keeps them from then on. If the server cannot
read how much of the disk is free, it goes on keeping the thirty days for 15 minutes after its last
reading that left room, then stops, and the status page says the free space is not known. A server
that cannot read it from its start tries three times, five seconds apart, and then does not keep them. A server given a database of its own
(`MONGODB_URI` in `config/api.env`) runs no `mongod`, and leaves that database's history to whoever
runs it.

## Check what you downloaded

- **Windows:** the MSI and `lgr-server.exe` inside it are signed by **G ROX LTD** (roomler's
  identity). In PowerShell: `Get-AuthenticodeSignature .\lgr-server-<v>-x86_64-pc-windows-msvc.msi`
  says `Valid`, and its signer is `CN=G ROX LTD`.
- **macOS:** the `.pkg` is signed by **G ROX EOOD** (team `4TG7586MY5`) and notarised by Apple.
  `spctl --assess --type install --verbose=4 lgr-server-<v>-aarch64-apple-darwin.pkg` says `accepted` and
  `source=Notarized Developer ID`.
- **Any asset:** the `.asc` verifies against roomler's release key:
  ```bash
  curl -fsSL https://github.com/roomler/roomler-ai/releases/latest/download/roomler-release-pubkey.asc | gpg --import
  gpg --verify lgr-server_<v>_amd64.deb.asc lgr-server_<v>_amd64.deb
  ```
- **Provenance:** `gh attestation verify <asset> --repo roomler/lgr`.

## Windows

```powershell
msiexec /i lgr-server-<v>-x86_64-pc-windows-msvc.msi
```

The MSI:
- installs the version it carries into `C:\Program Files\LGR Server\versions\<v>\` (see
  [Versions](#versions-and-updates));
- registers the service **LGR Server** (`LGRServer`), automatic, as `NT SERVICE\LGRServer`, with
  restarts 5 seconds after every crash, and starts it;
- registers **LGR Server Update** (`LGRServerUpdate`), the update helper, as LocalSystem;
- carries poppler and tesseract (with Bulgarian), which the server reads PDFs with, offline, as separate
  programs: their licences, and the source of the GPL, LGPL and MPL parts, are in the version's
  `licences\pdf-tools\`;
- opens the firewall for the version's `lgr-server.exe` on the Domain, Private and Public
  profiles, from the local subnet only (Windows marks a new network Public);
- sets Windows' **active hours** to the hours outside the maintenance window (06:00–22:00 for the default
  `UPDATE_WINDOW`, 22:00–06:00) and turns off their adjustment by use, so that Windows restarts the
  machine for its own updates inside the window: see
  [A restart of the machine](#a-restart-of-the-machine-windows);
- refuses to downgrade. A newer MSI installs its version beside the running one and switches to it.

Uninstalling (Settings, or `msiexec /x`) removes both services, the firewall rule and every
version. Two things stay:
- **the data**;
- **Windows' active hours**, as they are then. They are yours to change in Windows' settings: Windows
  Update, Advanced options, Active hours.

Commands run through the installer's copy, which hands them to the version that runs:
`& "C:\Program Files\LGR Server\installer\lgr-server.exe" status`.

## Ubuntu and Debian

```bash
sudo apt install ./lgr-server_<v>_amd64.deb
sudo systemctl enable --now lgr-server
```

The package depends on the distribution's poppler-utils and tesseract-ocr (with Bulgarian), which
the server reads PDFs with, offline, and on fonts-dejavu-core and fonts-liberation, the faces its
printed documents use (Cyrillic included). It creates the `lgr` user and `/var/lib/lgr`, installs the version it carries into
`/opt/lgr-server/versions/<v>/` with `/opt/lgr-server/current` pointing at it (see
[Versions](#versions-and-updates)), and installs the units `lgr-server.service` and
`lgr-server-update.service` (the update helper) under `/usr/lib/systemd/system/`. ⚠ It never
starts, stops or restarts the service itself, on install or on upgrade (roomler's rule), so an
upgrade never interrupts a till in the middle of a sale: the new version runs from the service's
next start. Restart it when it suits the shop: `sudo systemctl restart lgr-server`. Until then
`lgr-server status` says `update   <new> is installed and waits for a restart: this is <old>, …`,
and the update helper watches the new version from that start, as it watches any update: if
the new version does not run cleanly, the helper goes back to the one before by itself. The server
never restarts itself into it: any start does (a reboot, your restart, or systemd's own restart
after the version before exits by itself), and no automatic update installs anything newer until it
has run.

⚠ **Upgrading from 0.1.15 or older: restart right after the install.** The update helper that
watches the switch is the version that ran before, and before 0.1.16 it cannot tell the new version
from the process still running. Left waiting, it can mark the new version good before it has ever
run, and if the new version then fails at its next start, nothing goes back to the one before. Until
that restart the version before still answers for the server, so `lgr-server status` does not say
the new version waits, and an automatic update can still install a newer one over it. The install
prints the same reminder when it applies.

`apt remove` stops the service and removes every version and **keeps the data**.

On Ubuntu 24.04 the package also installs an AppArmor profile for its PDF browser,
`/etc/apparmor.d/lgr-server-chrome` (roomler/lgr#901). The browser's sandbox needs a user namespace,
which 24.04 lets a program make only when a profile says it may, and without one the server sells
and books but prints no PDF. The profile goes in only where AppArmor 4 is (22.04 restricts nothing),
covers the browser of every version, confines nothing else, and `apt remove` takes it away. At every
start the server prints a test page with the browser, and `logs/lgr-server.log` says whether PDFs
print and, if not, why. ⚠ An update the helper installs runs no package script, so a master installed
from an older `.deb` gets the profile only with an `apt install` of a newer one; until then
`PDF_CHROME_NO_SANDBOX=1` in [`config/api.env`](#settings-configapienv) prints without the sandbox.

## macOS

```bash
sudo installer -pkg lgr-server-<v>-aarch64-apple-darwin.pkg -target /
sudo lgr-server service install
```

The first line can be a double click on the package. It never starts, stops or restarts the server, on install or on upgrade, as on
Linux; the second line is the first start, and from then on the server starts with the machine. The package:
- installs the version it carries into `/opt/lgr-server/versions/<v>/`, with `/opt/lgr-server/current` pointing at it (see
  [Versions](#versions-and-updates)), and the command `lgr-server`;
- creates the hidden account `_lgrserver`, and the data's folder `/Library/Application Support/LGR`;
- keeps a secret for the server's key in the System keychain, which only that account may read;
- registers the LaunchDaemons `ai.lgrai.server` and `ai.lgrai.server.update` (the update helper);
- installs DejaVu and Liberation, the faces the printed documents use, for the whole Mac, in `/Library/Fonts/LGR Server/`;
- carries poppler and tesseract (with Bulgarian), as on Windows.

Run it **before** `lgr-server setup-token`, which needs the account.

### A Mac that is the shop's server

It has to run all day and to come back by itself. While the server runs it **keeps the Mac awake**; the screen may still go dark. It
changes no setting of the Mac for that, so there is nothing to put back when it is stopped or removed. The rest is yours to set once:

1. **After a power cut the Mac stays off**, unless you turn on *Start up automatically after a power failure* (System Settings, Energy; Energy Saver on macOS 13),
   or run `sudo pmset -a autorestart 1`. A MacBook has no such setting: it runs on its battery, and is turned on by hand once that is empty.
2. **With FileVault on, the server does not start until a person types a password at the Mac's screen**, after every restart and every
   power cut. Until then the tills have no server. Turn FileVault off (System Settings, Privacy & Security) if the Mac has to come back
   with nobody there. Then a stolen Mac's disk is not protected by a password: keep the Mac locked away.
3. **Do not choose Sleep in the Apple menu, and leave a MacBook's lid open.** Both put the Mac to sleep whatever the server does.
4. **An update of macOS restarts the Mac.** Turn its automatic installing off (System Settings, General, Software Update) and install it
   when the shop is closed.

`sudo lgr-server status` says how this Mac stands: whether it is kept awake, what it does after a power cut, and FileVault.

### Updates on a Mac

**A server registered with lgrai.app updates itself at night**, [as on Windows and Linux](#versions-and-updates), to a release that
carries a build for a Mac. Releases up to 0.1.18 carry none. The first one that does is installed by hand, with its `.pkg`, and from
then on the server takes the later ones itself. When a newer release has no build for a Mac, `sudo lgr-server status` and lgrai.app's
Servers page say so, and the server stays on its version.

A release may also change how macOS starts the server. The server writes that down by itself, and it counts from the Mac's next restart.
When a release's notes ask for it sooner, run `sudo lgr-server service install` with the shop closed: it restarts the server at once.

**By hand**, and always so for a server that is not registered, which is not told that a new version is out: look at the releases,
download the newer `.pkg` and install it as the first one. It leaves the running server alone: the new version runs from the service's
next start. When it suits the shop:
`sudo launchctl kill SIGTERM system/ai.lgrai.server` (launchd starts it again at once). The update helper waits for that start,
watches it, and goes back to the version before if it does not run.

macOS removes no package by itself:

```bash
sudo /opt/lgr-server/installer/uninstall.sh            # keeps the data, and the account that owns it
sudo /opt/lgr-server/installer/uninstall.sh --purge    # deletes the data, the secret and the account too
```

It takes itself away too. To delete the data later, after a removal that kept it:

```bash
sudo rm -rf "/Library/Application Support/LGR"
sudo security delete-generic-password -s ai.lgrai.server.node-key /Library/Keychains/System.keychain
sudo dscl . -delete /Users/_lgrserver
sudo dscl . -delete /Groups/_lgrserver
```

When macOS refuses the last two, give the terminal Full Disk Access (System Settings, Privacy & Security) and run them again.

⚠ **When the install says that the secret is "bound to another user id"**, the account was deleted and made again under another
number. The server cannot open its key, so its link to lgrai.app stays down. If the data still belongs to the old number, the database
cannot open its files either and the server does not sell. As an administrator, with the server stopped:

1. `sudo chown -R _lgrserver:_lgrserver "/Library/Application Support/LGR"`
2. `sudo security delete-generic-password -s ai.lgrai.server.node-key /Library/Keychains/System.keychain`
3. `sudo mv "/Library/Application Support/LGR/keys/node.key" /var/root/`
4. `sudo lgr-server service install`, then register the server with lgrai.app again.

## The tarball

The tarball is the update bundle the .deb carries. Unpacked by hand, it is a home that runs where
it is, without versions or the update helper: let the supervisor register itself with systemd.

```bash
sudo tar xzf lgr-server-<v>-x86_64-unknown-linux-gnu.tar.gz -C /opt
sudo mv /opt/lgr-server-<v>-x86_64-unknown-linux-gnu /opt/lgr-server-home
sudo /opt/lgr-server-home/lgr-server service install
```

Its `mongod` is MongoDB's Ubuntu 22.04 build: it needs glibc 2.35, OpenSSL 3 and libcurl.

## Docker Compose and Kubernetes

The image is the .deb's own home (roomler/lgr#367): Ubuntu 24.04, `/opt/lgr-server/versions/<v>/`,
the supervisor as its main process with `mongod` and the API as its children, exactly as on a .deb,
all running as `lgr` (uid and gid **10001**, fixed from one image to the next). Everything the
server keeps is on **one volume at `/var/lib/lgr`**: the database, the keys, the backups and
`config/api.env`. It runs on the **host's network**: the setup console and `mongod` stay on the
host's loopback, the LAN ingress is the host's 4443, and the tills find the server by multicast
DNS-SD, which a bridge network does not carry.

The machine is checked where the container runs, at every start: the memory is the container's
limit when it has one (the server sizes `mongod`'s cache for it), and the data must be on a volume.
A server whose `/var/lib/lgr` is the container's own layer (overlayfs) refuses to start, because
that layer goes with the container.

### Compose

Put the release's `lgr-server-<v>-compose.yaml` in a folder of its own as `compose.yaml` (the one
in `packages/server/packaging/docker/` takes the version from `LGR_SERVER_VERSION` instead), then:

```bash
docker compose up -d
docker compose exec lgr-server lgr-server setup-token
```

and open the link it prints in a browser **on that machine**. Every command in this guide runs the
same way: `docker compose exec lgr-server lgr-server status`. The supervisor logs to `docker
compose logs`; the API's and `mongod`'s logs are in the volume, under `/var/lib/lgr/logs/`.

**Air-gapped:** check the image's `.asc` like any asset, then
`zstd -dc lgr-server-<v>-image-amd64.tar.zst | docker load`. Compose uses the image it finds and
pulls nothing.

### Kubernetes (k3s)

```bash
kubectl apply -f lgr-server-<v>-k8s.yaml
kubectl -n lgr-server exec deploy/lgr-server -- lgr-server setup-token
```

One pod (`Recreate`, never a rolling update) with `hostNetwork`, its data on a k3s `local-path`
volume, which keeps it on that node. The setup link opens on the node itself, or through
`ssh -L 4480:127.0.0.1:4480 <node>`. **Air-gapped:** put the release's `.tar.zst` in
`/var/lib/rancher/k3s/agent/images/` on the node before applying. The namespace is labelled for the
`privileged` Pod Security level, because `hostNetwork` is beyond `baseline`.

### Updates, settings and backups in a container

- **An image is updated by its tag.** `lgr-server update apply` refuses in a container: what it
  installed would run with nothing to watch it, and be gone with the container. Take a backup first
  (`lgr-server backup now`: the .deb's updater takes one before every switch, and here nobody else
  does), then the next release's compose or k8s file, or the next `LGR_SERVER_VERSION`, and
  `docker compose up -d`. A registered server's `lgr-server status` says when a version is offered
  (`update image <v> available`).
- **Security updates** to the image's own libraries come with the next image: every build takes
  Ubuntu's updates. Nothing replaces a library inside a running container, so the
  [night restart](#security-updates-on-ubuntu-and-debian) never has anything to do there; the host's
  own updates are the host's.
- **Settings** are `/var/lib/lgr/config/api.env` in the volume, as on any Linux master: edit it
  through `docker compose exec`, then `docker compose restart`.
- **`BACKUP_LOCAL_PATH`** must be another disk than the volume's, mounted into the container (for
  example `- /mnt/usb:/backup`, and `BACKUP_LOCAL_PATH=/backup`). A folder on the volume's own disk
  is refused like any other.
- `TZ` (in the compose and k8s files) is the shop's time zone, for the server's own maintenance
  times.
- **PDFs** print without the PDF browser's sandbox in a container, unless you grant it one: see
  [PDFs in a container](#pdfs-in-a-container-the-browsers-sandbox).

### PDFs in a container: the browser's sandbox

The server prints every PDF (an invoice, its e-mail attachment, the exports) with its own headless
Chrome. Chrome's sandbox needs a user namespace, and a container does not get one as it ships:
Docker's default seccomp profile refuses `clone`/`unshare` with `CLONE_NEWUSER` to a container
without `CAP_SYS_ADMIN`, and on an AppArmor host (Ubuntu 24.04) the container's AppArmor profile can
refuse it as well. With the sandbox the browser stops with `No usable sandbox!` and every PDF answers
503 (roomler/lgr#905).

So **the image runs the browser without its sandbox by default.** The supervisor gives the API
`PDF_CHROME_NO_SANDBOX=1` when it runs from the image and nobody set the variable, and its start
check prints its test page the same way. The container is then the boundary around the browser.
The .deb, Windows and the tarball are not affected: there the sandbox stays on unless you set the
variable yourself.

At every start `docker compose logs` (or `kubectl logs`) says how the browser printed:

```
INFO PDFs print with this browser, without its sandbox: the server image's default, the container being the boundary (…) sandbox=false
INFO PDFs print with this browser, with its sandbox: PDF_CHROME_NO_SANDBOX=0 in config/api.env sandbox=true
```

**What it costs.** The sandbox is what keeps a compromised renderer away from the rest of the
machine. Without it, a renderer that a crafted document compromised through a Chrome flaw would run
with the container's rights. Those rights include the database files, the server's keys and the
backups on the volume. The way in is narrow: every page is built from the server's own templates,
with what people typed printed as text, and it is printed with scripts off and every request the
page makes cancelled (`lockPage`). The browser also runs behind a proxy that does not exist, so it
reaches no network. Keep the image up to date, because each release carries a current Chrome. If
your policy wants the sandbox anyway, grant the container its namespace and set the variable back.

**Keeping the sandbox.** Two steps, both needed:

1. **Grant the container a user namespace**, without giving it anything more:
   - **Docker Compose, seccomp.** Make a copy of Docker's default seccomp profile for your Docker
     version (moby's `profiles/seccomp/default.json`). In the copy, allow `clone`, `clone3` and
     `unshare` for everyone, where the default allows them only with `CAP_SYS_ADMIN`. Put it beside
     the compose file and name it under the service:
     ```yaml
         security_opt:
           - seccomp=./lgr-server-seccomp.json
     ```
   - **An AppArmor host (Ubuntu 23.10 and later).** Load a profile on the host that allows `userns,`.
     A copy of `docker-default` with that one rule added will do. Name it as well:
     `- apparmor=lgr-server` under `security_opt`. The host loads it at every boot from
     `/etc/apparmor.d/`, and the image cannot bring it.
   - **Kubernetes.** Put the seccomp profile on every node that may run the pod
     (`/var/lib/kubelet/seccomp/profiles/lgr-server.json`), and name it in the pod's
     `securityContext`: `seccompProfile: {type: Localhost, localhostProfile: profiles/lgr-server.json}`.
     On AppArmor nodes, load the profile on each node and add
     `appArmorProfile: {type: Localhost, localhostProfile: lgr-server}` (Kubernetes 1.30 and later).
     `k8s.yaml` sets no `seccompProfile`, which is Unconfined unless the kubelet's default says
     otherwise, but containerd's AppArmor profile on a 24.04 node can still refuse the namespace.
     This was not measured.

   ⚠ Never `seccomp=unconfined`, `--privileged` or `CAP_SYS_ADMIN` for this. Each of them opens far
   more of the kernel to the whole container than the sandbox closes.
2. **Set the variable back**: `PDF_CHROME_NO_SANDBOX=0` in `config/api.env`, or in the compose
   file's `environment:` (a pod's `env:`) beside the profile. Then restart the container.
   - A value in `config/api.env` wins over the container's environment.
     When the two differ, the start log says the container's value is overruled, and which value
     applies.
   - Either one wins over the image's default.
   - `0` is a value, not "unset". An empty value counts as unset.
   - Only `1` turns the sandbox off. Any other value keeps it, and the start line names the value
     it read.

Then check the start line. `with its sandbox: PDF_CHROME_NO_SANDBOX=0 …` followed by `PDFs print`
means the sandbox works. `the PDF browser does not print … No usable sandbox!` means the container
still has no namespace: fix the profile, or remove the line, and the image prints without the sandbox
again.

A container master that set `PDF_CHROME_NO_SANDBOX=1` by hand before this needs nothing: the line
can stay or go.

### What never to do

- **Bridge networking or published ports.** Never publish 27118 (`mongod`) or 4480 (the setup
  console) beyond the machine.
- **Two containers on one volume**, or the image beside a .deb install on the same machine: two
  servers on one database corrupt it, and both want the same ports.
- **`docker compose down -v`**: `-v` deletes the volume, which is the whole server.
- **A bind mount the container cannot write**: a host folder for `/var/lib/lgr` must belong to
  10001:10001 (`sudo chown -R 10001:10001 <folder>`). A named volume needs nothing.
- **Dropping `NET_RAW`** (`cap_drop`, or Kubernetes' `restricted` Pod Security level). The
  address-conflict check (roomler/lgr#356) runs in the container as on a .deb install: the
  binary carries `CAP_NET_RAW` as a file capability, which Docker's and containerd's default
  capabilities let through. Without `NET_RAW` the server still runs, but nothing watches for
  another machine at its address. `lgr-server status` says so.

## Versions and updates

The packages install a version beside the others and point the service at it (FR-20.20):

| | Windows | Linux, macOS |
|---|---|---|
| a version | `C:\Program Files\LGR Server\versions\<v>\` | `/opt/lgr-server/versions/<v>/` |
| what the service runs | the service's image path | `/opt/lgr-server/current` |
| what the update helper runs | its image path: the last version known to work | `/opt/lgr-server/lkg` |
| the update state | `...\LGR Server\update\state.json` | `/opt/lgr-server/update/state.json` |

- **A switch is watched.** The update helper confirms a new version once the service has run
  cleanly for 5 minutes (the supervisor up that long, and the API serving that long by its own account), and switches back to the
  previous version by itself, from disk and offline, if it crash-loops (it dies and is started again
  3 times in 10 minutes), stays down, or never runs cleanly within 20 minutes. A version that failed
  is never switched to again, and an older one never at all.
  - A restart someone asks for is not a crash (an administrator's, say). It only delays the
    confirmation, which needs 5 clean minutes of one process.
  - Going back to a version from before the [thirty days of history](#what-the-machine-needs-fr-2013)
    gives them up: that version starts the database without them, and its first writes cut the
    history back to its first 2 GB.
- **Two versions stay on disk:** the one that runs and the one before it.
- `lgr-server update status`: what runs, what is known good, what failed and what is on disk.
- **Before every switch a backup is taken** of every org on the server, where its backups go. No
  backup, no switch. `lgr-server backup now` takes the same one by hand. Where the backup folder
  does not answer (a share that is down), the update is not made that night: the status page names
  the folder, and the next night tries again. Turn on the device it is on, or connect it again (on
  Linux a share mounted anew under the same path is used at once). To
  update without that backup: `lgr-server update apply … --no-backup`.
- **The database inside a version.** MongoDB keeps, in the data, the release that data is
  compatible with. A newer MongoDB opens the data of the release before it, and the server raises
  that version only once the new version is confirmed (the 5 clean minutes above): until then the
  switch back still works, because the older database still opens the data. The server's status
  page shows the database's version beside the data's compatibility version. Every version so far
  carries the same MongoDB (7.0), so nothing is raised and nothing below is refused today.
  - **A refused update** reads, on the status page, `1.2.0 fails to install: not switched to: its
    database is mongod 9.0.1, which opens data compatible with 8.0 and 9.0, and this server's data
    is compatible with 7.0: it is more than one release ahead ...`, and in `lgr-server status`,
    `update   failing 1.2.0 available (last attempt failed: not switched to: its database is mongod
    9.0.1, ...)`. The server skipped a release of the database. Nothing was changed: no backup was
    taken, and the server runs the version it ran. Install a version from in between by hand
    (`update apply`, below), wait until it is confirmed and the status page shows the newer
    compatibility version, and then the refused one installs.
  - **Where the reason is read.** For the automatic update: in the update line above, for as long
    as lgrai.app offers that version. For a version you installed yourself (a package, or `update
    apply`): the server's status page names the refused version, when it was refused and why, with
    or without internet. `update apply` also prints it and ends with an error. A Linux package
    prints it in apt's output and ends without one, because the package itself is installed: only
    the switch was refused. An MSI shows nothing of it and ends without an error as well. Either
    way the refused version stays on disk only until the update helper next runs, which removes
    every version the server does not keep.
  - The same refusal answers a version whose database is OLDER than the data: once the data was
    taken over by a newer MongoDB, no older one opens it.
  - A version with another release of MongoDB is switched to only while the server runs, because
    the running server is what says which release its data is compatible with.
    - `update apply --no-backup` on a stopped server, or a Linux package installed while the service
      is stopped, is told so and leaves the server on its version: start it, and install again.
    - **Windows:** an MSI can never ask, because Windows Installer stops the service before the
      package's own step runs. Such a version is not switched to, and the server starts again on
      the version it ran. It does not stay on disk either: the installer starts the update helper,
      which removes it within seconds. Switch to it while the server runs: the automatic update
      fetches it again in its next window, or run `lgr-server update apply` with its bundle by hand
      (below).
  - A server on a database of your own (`MONGODB_URI` in `config/api.env`) is not refused for this
    while it runs: it does not start the MongoDB inside a version, and its status page says that
    the database is your own. Stopped, it cannot say so, and a package is told to wait until the
    server runs, as on any server.
  - If the raise itself fails, the server keeps running on the newer MongoDB with the data as it
    was, says why on the status page, and tries again every minute. Nothing else is touched.
  - In a container nothing watches a switch, so the server never raises the version by itself
    there, and from the second day the status page says so. Going back to the previous image keeps
    working for as long as it is not raised.
- The helper's log is `update/helper.log` under the install, on both systems
  (`/opt/lgr-server/update/helper.log` on Linux). `journalctl -u lgr-server-update` shows only
  when systemd started and stopped it.
- **Automatic updates** (a server registered with lgrai.app; on a Mac [from the first release that carries a build for it](#updates-on-a-mac)): every night between 22:00 and 06:00,
  when no till has a session open and no receipt is printing, the server installs the version
  lgrai.app offers it, after checking both signatures against the keys it carries. In
  `config/api.env`:
  - `UPDATE_WINDOW=01:00-05:00`: another window, in the machine's local time;
  - `UPDATE_AUTO=off`: no automatic updates.

  If open tills keep an update out for 7 nights, `lgr-server status` and the Servers page on
  lgrai.app say so. Close the tills at night.

  If the helper's last attempt failed (the download was refused, the bundle did not verify, or no
  backup could be taken first), the update reads `failing`, never `installing`: `lgr-server status`
  shows `update   failing 0.1.913 available (last attempt failed: <why>, next try <when>)`, and so do
  the server's status page and its row on lgrai.app's Servers page. The helper's last attempt is
  `update/last-attempt.json`, and its whole story `update/helper.log`. It tries again an hour later
  in the window, or the next night. A failing update does not hold the
  [night's restart for libraries](#security-updates-on-ubuntu-and-debian).
- **By hand** (a server with no internet; on a Mac, [the package](#updates-on-a-mac) does it too): download the bundle and its `.sig` (and on Linux and a Mac its
  `.asc`) from the release, then as an administrator or root:
  ```
  lgr-server update apply lgr-server-<v>-x86_64-unknown-linux-gnu.tar.gz --sig <...>.tar.gz.sig --asc <...>.tar.gz.asc
  ```
  It refuses a bundle whose signatures do not check out, an older version, and a version that
  failed here before. While a backup or a restore is at work it says so and waits for it, half an hour
  at most; with `--no-wait` it does not wait, and the restart cuts that backup.
- ⚠ **Linux, 0.1.5 installed by 0.1.4** (`update apply` by hand, or 0.1.4's automatic update): its
  [address check](#another-machine-with-this-servers-address) stays off, because 0.1.4 does
  not know to give a new version its file capability. `lgr-server status` reads
  `address  not watched: this binary carries no CAP_NET_RAW file capability …`. To turn it on now,
  apply the same bundle again with the same command: 0.1.5's own `update apply` gives the version
  it finds installed its capability, and answers `0.1.5 is installed already, and current` without
  a switch or a restart. Then restart the service at a quiet moment (`sudo systemctl restart
  lgr-server`). Or leave it: the next update turns it on. A .deb upgrade (`apt install` of the
  0.1.5 package) runs 0.1.5's own install and is not affected.

### Security updates on Ubuntu and Debian

unattended-upgrades installs the distribution's security updates every morning, and needrestart
then restarts every service still running a library they replaced. The .deb tells needrestart to
leave the server alone (`/etc/needrestart/conf.d/lgr-server.conf`): it lists `lgr-server` and never
restarts it. A restart in the middle of a sale is the shop's to avoid, and a server that is switched
on at opening time runs those upgrades right then.

The server restarts itself instead, at night:
- Every 10 minutes it looks for a system library (under `/usr`, `/lib`, `/lib64`) that was replaced
  under one of its processes: itself, the database, the API, the PDF browser.
- Once one was, it restarts inside `UPDATE_WINDOW` (22:00–06:00 by default), when no till has a
  session open and no receipt is printing, at most once a night, and never while the update helper
  watches a new version.
- It restarts in place: its processes stop as on `systemctl stop` (the API finishes a receipt in
  flight) and start again under the same service process, so systemd counts no restart. The version
  that runs is the version that starts again: one a package installed meanwhile waits for the
  service's next start, where the update helper watches it.
- `lgr-server status` says what waits, for example
  `restart  pending: libssl.so.3 replaced; waits for the maintenance window, 22:00-06:00`.
- **If open tills keep it out for 7 nights** (a session open, a receipt printing, or an API that
  cannot say), the line ends `ALARM: kept out by open tills through 7 nights` (from 0.1.6). The log
  warns once, and the server's status page (Settings → Server status) and, for a linked server, its
  row on lgrai.app's Servers page say so too. The replaced libraries run until then: close every
  till one night, or restart the service at a quiet moment.
- `NIGHT_RESTART=off` in `config/api.env` turns it off. The new libraries then run from the next
  `sudo systemctl restart lgr-server`.
- To watch it happen without waiting for the night, set a window around now
  (`UPDATE_WINDOW=00:00-23:59`) and restart the service once. ⚠ That window lets an automatic
  update install at any hour too: put it back afterwards.

## A restart of the machine (Windows)

Windows takes some of its updates only when the machine restarts, and it restarts the machine by itself
outside its active hours. The server restarts nothing there: it keeps the active hours around
`UPDATE_WINDOW`, and says when a restart waits.

- **Who sets the hours:** the MSI, the first time it installs a version that does, and `lgr-server service install`. A newer MSI sets them
  again when `UPDATE_WINDOW` was changed since and they are still the ones the server set. Hours
  somebody changed on the machine stay as they are, and so do those of a policy of the machine.
- **Who may change them:** anybody who signs in to the machine, in Windows' settings. With *Automatically* chosen
  there Windows moves them by use, and the status says so.
- Windows wants at least six whole hours a day to restart in. With a shorter window it may also restart in
  the hours right after it, and the status says which.
- `lgr-server status` and the server's status page (Settings → Server status) say what waits, since when,
  and whether the active hours keep the restart in the window. Where they do not, or where Windows holds
  none, or two settings of them that differ, they name the hours to set in Windows' settings. Two differ
  after the MSI's first install on a machine whose own hours somebody had set before: set them once more there.
- **After 7 nights** of the window with a restart waiting, the page and, for a linked server, its row on
  lgrai.app's Servers page say so: restart the machine at a quiet hour. A restart or an update of the server
  begins no new count. A night the computer is off all through the window is not counted.
- `NIGHT_RESTART=off` in `config/api.env` leaves Windows' active hours alone.

## Setup (FR-20.18)

A new server has to be set up once, on the server itself. As an administrator (root on Linux), run

    lgr-server setup-token

and open the link it prints in a browser on that machine. It works only there (`127.0.0.1`), and
only until setup is complete. The page asks, in order:

1. **How the server links to lgrai.app.** Air-gapped (never connects), or registered at Control or
   Full with a code an admin of the organization mints on lgrai.app's Servers page. At Control no
   business data leaves the building on its own, with one exception: a server that lgrai.app's copy
   replaced, and that comes back, sends lgrai.app everything it holds of the organization.
2. **The organization.** Air-gapped: you create it here, with its first administrator, who is
   active at once (an air-gapped server has no mail to activate anyone with: holding the setup link
   is the proof). Linked: an admin moves the organization here from the Servers page on lgrai.app,
   and its people come with it.
3. **LAN access and the backup copy.** Whether the shop's tills may connect over the network
   (HTTPS on port 4443), and a folder on a USB drive or another disk for a copy of every backup.
   The server restarts its services to apply them (about half a minute).
4. **The first till** (optional, but do it): sign in as the administrator and make a pairing code,
   then enter it in LGR Desktop on the till.
5. **Finish.** The setup page closes for good: registering an organization is off, the server's
   owner becomes the one who may restore backups (`BACKUP_SYS_ADMINS`), and the server opens to its
   tills (and, when linked, to the organization's address on lgrai.app).

After setup, a till pairs from the Desktops page of a till already paired. To run setup again (a new
first till, another organization), an administrator runs `lgr-server setup reset`: it prints a new
link (the old one stops working) and reopens the page with what was chosen before.

## After installing

- `lgr-server status`: the supervisor, its children and its link.
- `lgr-server setup-token`: the link that opens the setup console.
- `lgr-server setup reset`: open setup again, with a new link.
- `lgr-server register --code XXXX-XXXX`: register with lgrai.app from the command line instead
  (the code comes from the org's Servers page). Its other form, `--key`, takes a reusable
  enrollment key and is for test lanes only: lgrai.app removes a server registered that way after
  24 hours without contact.
- `lgr-server licence import <file>`: an air-gapped server's licence.

## Another machine with this server's address

On Linux the server watches its LAN address (RFC 5227): now and then it asks the network who holds the
address, and it reads every ARP packet on that interface. If another machine answers for it,
`lgr-server status` says so:

```
  address  192.168.1.20 claimed by 52:54:00:ab:cd:ef since 2026-10-29T10:00:00Z (last 2026-10-29T10:05:00Z)
```

The log and `state/address-conflict.json` under the data directory say so too, and from 0.1.6 the
server's status page (Settings → Server status) shows it in red while it goes on. A linked server
also raises an alarm on its row of lgrai.app's Servers page. The tills then reach one machine or the
other.

- **The usual cause is a copy of this server's disk** on another PC. The copy keeps
  `/etc/machine-id`, the DHCP client id comes from it, and the router gives both machines one
  address. `PROBABLY A CLONE` at the end of the line means the machine that claims the address also
  announces itself as this server, from another start.
  - That announcement is read off the wire (from 0.1.6, roomler/lgr#380): it comes from this
    machine's own address, so the system drops it before any program could hear it.
  - A server that sees a new conflict announces itself again, so that each copy hears the other.
  - Until it is dealt with, both machines are homes of the same orgs and issue the same numbers.

  On the copy, as root:
  1. `rm /etc/machine-id && systemd-machine-id-setup`;
  2. reboot it;
  3. install it again as a new server.
- A copy at **another** address is the clone check's: it proves the copy holds this server's keys,
  and locks legal numbering. This watch proves nothing, so it warns and locks nothing.
- It needs `CAP_NET_RAW`, which the supervisor binary carries as a file capability
  (`getcap /opt/lgr-server/current/lgr-server` prints `cap_net_raw=p`).
  - Installing a version writes it: the package, an update, and `lgr-server service install`. The
    supervisor uses it to open its socket and drops it at once. The API, `mongod` and the PDF browser
    are other programs and never hold it.
  - Where it is missing or not honoured, the status line reads `address  not watched:` and says why.
    Possible causes:
    - a version installed by one from before this check (0.1.5 installed by 0.1.4): the next update
      or package install gives it one, or see [Versions and updates](#versions-and-updates) to turn
      it on now;
    - `NoNewPrivileges=` in a drop-in;
    - `/opt` mounted `nosuid`;
    - a container or unit that drops `CAP_NET_RAW`.

    The server runs either way.

### On Windows

Windows checks whether another machine already uses the server's address **when the computer starts, and when
the address is set or leased**. The server reads what Windows found, every 30 seconds, and says it in the same
places as on Linux: an address that was already in use then, since when, and the other machine's MAC where
Windows names it (it does for a fixed address). Windows does not use an address it found taken, so the tills do
not reach the server meanwhile, nor does the server reach lgrai.app by it.

- **A fixed address does not come back by itself**, not even once the other device has gone (from 0.1.18 the server
  says so):

  ```
    address  192.168.1.20 not in use: Windows found 52:54:00:ab:cd:ef at it (first seen 2026-12-27T01:10:00Z, still not in use 2026-12-27T07:30:00Z). Windows does not take it back by itself: turn the other device off or give it another address, then restart this computer
  ```

  1. Find the device with that MAC (a printer, a camera, a phone) and turn it off, or give it another address.
  2. Restart the server's computer.

  The last time in the line is when the address was last found not in use: the other device may be gone by then.
  Only a person at the server's own screen reads this. A till shows after two minutes that the shop server's
  computer is to be restarted if it is on. To keep it from happening again, reserve the address for the server in
  the router, outside the range it leases.
- **A leased address** Windows asks the router for again by itself, every few seconds, and has it back once the
  other device has gone.

A conflict that is solved stays on the page with when it was last seen, in red for 15 minutes more, as on Linux.

With nothing found, the status page says just that: Windows found no other machine at the address when the
computer started or the address was set. With the cable out it says that no LAN address is in use. When Windows'
answer cannot be read, the status line reads `address  not watched:` and says why. A Windows without the DHCP
client's log reads `address  not looked at:` for that part, and the rest is looked at.

A server with Wi-Fi and a cable whose cable address was already taken at the start says its Wi-Fi address and
no conflict.

A copy of a Windows disk on another PC has a MAC of its own, so a router gives it an address of its own,
and the clone check sees it there.

## Restored from a disk image or a snapshot

A server's database put back to an earlier state from outside LGR (a copy of its data folder, a
dump, a disk image, a VM snapshot) brings its counters back with it. The server would then give
again the invoice numbers, cash sales and УНП it already gave customers, and Н-18 wants each of them
once. So **legal numbering locks**: no invoice, cash sale or fiscal receipt gets a number until a
person records the last numbers issued at the shop. Everything else keeps working.

What the server catches by itself:
- **The database alone put back.** The server keeps a mark of the highest number of each legal
  series (sales documents, cash sales, each fiscal device's УНП) outside the database, in
  `state/legal-mark.json` under the data directory. It checks the database against it when it
  starts, before it serves, and every minute after. A series below its mark locks numbering, whether
  the server is linked to lgrai.app or not.
- **The whole system disk put back.** That mark goes back with the disk, so the server also keeps a
  copy on the backup drive (`BACKUP_LOCAL_PATH`), at `<path>/LGR/State/legal-mark-<server id>.json`.
  An image restored onto the system disk leaves the backup drive alone, and its copy locks numbering.
  Only a drive that is there, and is another disk than the data's, gets a copy. An older drive (last
  month's, back from off-site) locks nothing: its copy is brought up to date.
- **A server linked to lgrai.app** is also caught by lgrai.app's copy, which then holds more of its
  journal than the database does.

What it cannot see is the backup drive put back too, or a server with no backup drive whose whole
disk went back (a snapshot of the whole machine, drives and all). The mark is also up to a minute
old. So after **any** restore from outside LGR, open the server's status page (Settings → Server
status). If it does not already say numbering is locked, lock it yourself **before anyone sells**:
1. As an admin, press **Lock numbering** and say why. The reason is kept in the audit trail.
2. Read the last number of each series off the last printed documents (the last invoice or note,
   the last cash sale) and the fiscal device's daily report (the last receipt's УНП). The page shows
   what each fiscal device says beside them.
3. On the same page, enter them under "Record the last numbers issued at the site", tick the
   confirmation, and press **Resume numbering**.

Numbering resumes above the highest of three things: what you entered, what this server's mark says
it issued, and, when linked, lgrai.app's copy. A number you missed is skipped, never given twice.

If the backup drive does not answer, numbering stays locked and the page says so: try again in a minute.
If the drive is not there, or still does not answer, the page says what is missing, and you can go on
without its numbers by a second confirmation. Before you do, check the numbers against the last printed
documents: after a system disk that was put back, the drive may be the only place that knows the last
ones. The confirmation is kept in the audit trail.

The page asks for the same confirmation when the drive answers but cannot know more than this server: a new
drive, one that was away or full for a time, or one whose copy was damaged. It says since when the drive has kept
the numbers. Beside each number you see when it was noted: if you change backup drives in turn, and that date is
older than your last sales, the numbers after it are only on paper.

Two cases the server cannot see, so read the last printed documents each time you put a disk back:

- **The disk is put back a second time**, to a still earlier state. The drive's copy may then hold the numbers of
  the first time, and the page asks nothing.
- **A new year began** after the drive's copy was last written. The new year's series is not on the drive, so its
  row shows no number from it.

## After a crash or a power cut

A server that stops cleanly (`lgr-server stop`, an update, a shutdown) hands its background jobs to
the next start at once. One that does not (a crash, a killed process, a power cut) keeps holding
them for a while after it is back, and they wait until that hold lapses:
- sending to lgrai.app, mail and a move's steps: up to a minute;
- changes to people from lgrai.app: up to a minute and a half;
- the minute checks (the numbering mark, the copy's reconcile): up to three minutes;
- the slow jobs: up to three of their intervals (the seal key 30 minutes, retention 18 hours).

If the server's clock was ahead before it stopped, add how far ahead it was. `lgr-server status`
lists such a job under the API's schedulers, its `skippedLease` count rising. Nothing needs doing:
each job resumes by itself. The numbering check that matters runs when the server starts, before it
serves, so the wait never lets a number go out twice.

## Settings: `config/api.env`

The operator's settings are in `config/api.env` under the data directory
(`C:\ProgramData\LGR\config\api.env`, `/var/lib/lgr/config/api.env`, on a Mac `/Library/Application Support/LGR/config/api.env`), one
`NAME=value` per line.
The service reads them when it starts, so restart it after a change: `Restart-Service LGRServer`,
`sudo systemctl restart lgr-server`, `sudo launchctl kill SIGTERM system/ai.lgrai.server`, or `docker compose restart`.

What setup chose is kept apart, in `state/setup.json`, and this file **overrides** it: a line here
always wins, and setup never edits this file. Set something here only to change what setup chose.

| Setting | What it does |
|---|---|
| `LAN_INGRESS=on` | Opens the LAN ingress, HTTPS on `LAN_PORT`, so the shop's tills can pair and connect. **Off by default:** a server with no tills opens nothing on the LAN. Pairing codes then name this machine's address, from the server's Desktops page. |
| `LAN_PORT` | The LAN ingress's port, 4443 by default. |
| `LGR_LAN_NAMES` | Names the server answers to on the LAN besides the machine's own and `<machine>.local`, comma-separated. A request for any other name is refused; an IP address always works. |
| `SETUP_PORT` | The setup console's port on loopback, 4480 by default. |
| `BACKUP_LOCAL_PATH` | A second disk, a USB drive or a share, for a copy of every night's backup (`<path>/LGR/Backups/<org>/<kind>/`), and of the legal numbering's mark (`<path>/LGR/State/`, see [Restored from a disk image or a snapshot](#restored-from-a-disk-image-or-a-snapshot)). It must be **another disk** than the server's data. A folder on the same disk is refused, because a copy beside the database is no copy, and so is a drive that is not there (unplugged, or a share that is down). Mount the drive where the service can write. |
| `BACKUP_LOCAL_KEEP` | How many generations the local copy keeps. |
| `BACKUP_HOUR` | The hour of the nightly backup, 0 to 23, in each organisation's own time zone (default 3). The server backs up every organisation it holds each night, from 0.1.11 (roomler/lgr#581: before it, none was ever due). |
| `INVOICE_NUMBER_CHECK_HOUR` | The hour of the nightly check that every invoice's stored running number still matches its number, 0 to 23, Sofia time (default 2, before the backup). It covers every organisation homed on this server and only reads: one that does not match gets an error line in the API's log under `logs/` and an audit row under `invoice-number-check`, and nothing is repaired. Not in 0.1.14 or earlier (roomler/lgr#994). |
| `INVOICE_NUMBER_CHECK_INTERVAL_MS` | How often the server looks whether that check is due, in milliseconds (default 600000, ten minutes). `0` turns the check off. |
| `UPDATE_WINDOW`, `UPDATE_AUTO` | The nightly update window: see [Versions and updates](#versions-and-updates). |
| `NIGHT_RESTART` | Linux: `off` stops the server restarting itself at night for a library a security update replaced. See [Security updates](#security-updates-on-ubuntu-and-debian). Windows: `off` leaves Windows' active hours alone. See [A restart of the machine](#a-restart-of-the-machine-windows). |
| `PDF_CHROME_NO_SANDBOX` | `1` runs the PDF browser without its sandbox, for a machine that refuses it one: an Ubuntu 24.04 without the package's AppArmor profile (see [Ubuntu and Debian](#ubuntu-and-debian)). Set it only where the start check in `logs/lgr-server.log` says the browser does not print for its sandbox. Only `1` turns the sandbox off. **In the container image it is `1` unless set**, and `0` keeps the sandbox where the host grants the container a user namespace (see [PDFs in a container](#pdfs-in-a-container-the-browsers-sandbox)). |

## Behind a TLS-inspecting proxy

A proxy that inspects TLS signs every site with a CA of its own. If the machine's trust store holds
that CA (a corporate machine usually gets it by group policy), there is nothing to do: the server's
calls to lgrai.app, the API's and the update helper's, are verified against that store.

If it does not, name the CA (a PEM file) in the **server service's** environment as
`LGR_SERVER_EXTRA_CA`, as an administrator, then restart the service:

- **Linux:** `sudo systemctl edit lgr-server`, then
  ```
  [Service]
  Environment=LGR_SERVER_EXTRA_CA=/etc/ssl/certs/corp-proxy-ca.pem
  ```
  and `sudo systemctl restart lgr-server`. A line in an `EnvironmentFile=` of the unit works too.
- **Windows:** the service's `Environment` value, then `Restart-Service LGRServer`:
  ```
  reg add HKLM\SYSTEM\CurrentControlSet\Services\LGRServer /v Environment /t REG_MULTI_SZ /d "LGR_SERVER_EXTRA_CA=<the CA's PEM file>" /f
  ```
  ⚠ `reg add` replaces the whole value: keep any other line it holds, separated by `\0`.
- **In a container:** the compose or k8s file's environment. The image is updated by its tag.

The update helper reads the CA from the service's own configuration, so the one setting covers
updates as well (roomler/lgr#965: before it, the helper never saw the CA, and a server set up this
way ran but never updated).

- Keep the file where only administrators can write. Never put it under the data directory, which
  the service account may change.
- A file that holds no certificate is an error. The server runs but cannot reach lgrai.app, and
  `logs/lgr-server.log` says why. The helper's update attempt fails too: `lgr-server status` shows
  `failing` with the reason.

## What is inside a version

`HOME.json` says what the home is: its version, commit, target and the versions it carries, and
how many files and bytes it holds, which is how an install knows it is complete.
- `lgr-server`: the supervisor (Rust).
- `bin/`: Bun and `mongod`, each pinned by its vendor's sha256 in `packages/server/runtime.lock.json`.
  On Windows, also the VC++ runtime `mongod` links. No redistributable is installed system-wide,
  and the preflight's `vc-runtime` check looks here before System32.
- `chrome/`: `chrome-headless-shell`, pinned by `packages/server/pdf-browser.lock.json`.
- `tools/`: on Windows and macOS, poppler and tesseract, pinned by `packages/server/pdf-tools.lock.json` and
  `pdf-tools-macos.lock.json`. `fonts/`: on macOS, the faces the package installs, pinned by `fonts.lock.json`.
- `package/`: the API and its apps (`bun run build:server`).
- `licences/`: MongoDB Community Server's SSPL, its notices, and `SOURCE.txt` (the binaries are
  unmodified; their source is the `r<version>` tag of github.com/mongodb/mongo).
