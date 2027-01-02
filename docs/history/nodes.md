# History: Nodes: masters, the supervisor, the mirror, desktops

What was built in this area, release by release: FR-20: the server package, the supervisor (`lgr-server`), the API behind it, masters, uplink, mirror, moves, desktops.

Moved here whole from `CLAUDE.md` by FR-32.13 (#797), section by section and word for word, so "below" and
"above" in it speak of the file it came from. The traps and the never/always rules of these sections are also in
the rule file [`.claude/rules/nodes.md`](../../.claude/rules/nodes.md), which a session loads when it touches
this area's files. A new trap goes there (or in `CLAUDE.md` if it is not one area's); what was built goes here.

## The backup drive's copy: a wrong clock, the damaged copies, and the shop's own time (2026-12-31, FR-20.155, #1918)

Three small points that the review of the next section left open. None gave a wrong number.

- **A copy begun while the clock was ahead** kept that date for good: each restore asked for the yes until the date had passed, and the page said "kept
  since" a day still to come. A `begun`, `until` or `again` later than now, or that is no date, is now's, at the next minute; the page says so
  at once, on a drive that cannot be written too.
- **A clock put back while the server runs** must not turn that round: a copy begun in this run would look older than the start, and be believed. So the
  start moves back with the clock (`thisStart`, only ever earlier, which can only ask once more). It also closes a gap from before: a new drive put in
  after the clock was put back was begun "before" the start, and nothing was asked.
- **The damaged copies kept aside** (`….json.unreadable-<date>`) were never removed; a drive that spoils its copy each minute made one a minute. The first
  three and the newest stay, on the drive and beside the database, and the newest's name says how many there were (`-nr57`). Only files with
  exactly that name are removed: a person's own copy, another server's and a folder stay. It is done behind the minute's check, one call in the drive's turn
  at a time and within its ten seconds, so the start,
  the unlock and a backup wait for one such call at most before each of their own. On a drive that takes seconds a call, an unlock right after a damage is refused as
  silent, and answers a minute later.
- **The log** says when a damaged copy could not be kept aside, and why: the drive's is left as it is; the one beside the database is written over, as it
  always was, since a server without a mark sees nothing. Once, not each minute.
- **The times on the card of the last numbers** are in the organisation's zone, wherever the browser is, and in Bulgarian time where it names none, as the
  server counts its days. The other cards of the two pages still show the browser's.
- The file's format did not change.
- **Not solved:** a server that starts with its clock far behind (an empty clock battery) finds every date later than now, and the first moment is lost: the
  page then says "kept since" that wrong early day. The unlock asks no less for it: a copy written in that run is not before its start.

## The backup drive's copy of the numbers says since when it is kept (2026-12-31, FR-20.155, #1907)

**The requirement (FR-20.155):** while the numbering is locked, the numbers on the backup drive are taken as the last ones only where the copy can know
what this server's own disk may have forgotten. Everywhere else the unlock asks for the yes of FR-20.154, and says since when the copy is kept and
whether it was away meanwhile. The yes is always offered, and the drive's numbers count with it too. A server whose numbering is not locked is asked nothing.

- **Before**, the check at every start wrote the put-back numbers onto a drive that held none (new, damaged, another server's, an older copy, one without
  the organization), and the unlock then found a drive that answered: 200, and number 121 a second time, where the drive had once known 125.
- **What is taken as known:** the copy is higher than the database, and it was there, whole, before this start. A disk goes back while the server is
  stopped, so only such a copy can have seen what came after. A copy that agrees with the database shows nothing, however old it is: after two starts in
  a row it cannot be told from one that the first of them began. So a lock by hand, or a clone's, on a healthy server with a drive asks for the yes as well.
- `kept` on the drive's file, per organization: `begun`, the first moment, moved by no start, minute or day without the drive; `until` and `again`, where
  the drive missed numbers: its last write before, and when it was brought up. ⚠ Only on the drive: beside the database it would go back with the disk.
- Servers to 0.1.18 read the file as before (their own code was run against it) and leave `kept` out when they next write it. A copy without it is begun
  anew as this version first sees it, which can only ask once more.
- A damaged copy on the drive is kept aside under a dated name, as the one beside the database is. Where that fails it is not written over.
- The page shows when each number of the server's mark was noted.
- **What cannot be told:** an older copy (a rotated drive, one that was full for days) that is still above the database that went back. It cannot know that
  more was issued after it, nor can the server; nothing is asked, and only the date beside the number shows it. Nor a disk that is put back a second time, to a still earlier state: the first
  start wrote its numbers on a new drive, and they are now higher and from before this start. Nor a new year's series the drive never held, which has
  no date either. Both are older than this change (its review, 427 random histories). The runbook's step stays: read the last printed documents.

## The numbering is not unlocked without the backup drive's numbers unasked (2026-12-31, FR-20.154, #1891)

**The requirement (FR-20.154):** an administrator who records the last numbers on a server whose backup drive (`BACKUP_LOCAL_PATH`) is set, and
whose last numbers there could not be read, is refused, and nothing is changed. Where the drive did not answer, the page says so and to try again in
a minute. Where it is not there, or is still silent after that minute, the page says what is missing and that a number may be given twice, and
the administrator goes on only by a yes of its own. The server checks the yes, and the audit entry keeps it with who gave it. A drive that answers by
then counts, whatever was said. A server with no backup drive is asked nothing.

- **Before**, the unlock went on without the drive's numbers and said nothing. After a system disk that was put back they are the only ones that know
  what was issued since, so a number could be given twice. A share that is down did it, and a slow one (1.5 MB/s) in 6 of 29 looks during a copy.
- What is told apart, by the error: a folder that is not there (`ENOENT`, `ENOTDIR`), one on the server's own disk (what an unplugged drive leaves on
  Linux) and one with no numbers of this server are **missing**. No answer in ten seconds, a turn that a copy has and every other error are
  **silent**. Measured on Windows: an absent drive letter `ENOENT` at once; a share that is down `EUNKNOWN` after 3 to 21 s.
  On Ubuntu: a disk pulled out while mounted `EIO` at its numbers, one unmounted leaves the empty folder.
- The silence is counted by every look, the minute's check too: a share that has been down all morning is offered at the first try, and still never by
  the same click. One answer in between ends it.
- The refusal carries a `reason` (`no_answer`, `no_rights`, `not_found`, `no_numbers`), which the page says in the person's language; the server's English
  `detail` is for its log. Past the minute the page still says that a backup may be running: a healthy drive under a long copy is silent too.
- The card's request is made `quietly()`: the client says each answer of 500 and above over the page until it is closed, so the server's English
  "Nothing was changed" stood there after the yes too (the review of #1905). The card says every other failure itself, once.
- Reading the last numbers may take longer than 30 s as well: two pages open at a drive that is slow and alive were cut at 29 s, with no card and no word.
- Gone on without the drive, and it comes back with higher numbers: the next minute's check locks the numbering again, as it always did.
- Two administrators at once: the second is told that nothing waits. Before, both went through or one got a 500.
- Only the unlock changed. The start's and the minute's check count a silent drive as not there and lock by the mark beside the database; the page's
  numbers are shown without the drive's; a restore and the lock by hand read no mark; the console and the tray unlock nothing.
- **Not seen by this:** a new drive at the same place, once the minute's check has written this server's numbers on it: the next section (FR-20.155).

## A process told from the next one that is given its id (2026-12-31, FR-20.156, #1911)

**The requirement (FR-20.156):** the server and its update helper take two processes for one only when both the id and the moment the process
began are the same, and end a process only when it is still the one that is meant. Where the system does not say when one began, the id alone
tells, as before, and the log says so. A service or a child that hangs is ended in every case.

- **Before**, the id alone told, and Windows gives an id out again within seconds. Found by reading (#1904), never seen in the field.
- **A backup that died with its API** counted as one that ended by itself when the next API had the same id: the nights it had held were
  forgotten, so a backup that hangs anew each day could hold the update for a whole window again. No update went on without its own backup.
- **The helper's watch** counted one crash of the service too few, the exits of the API under a new supervisor too few, and gave a second stop the
  deadline of the first. On Windows a service seen stopped by a crash and then running is a new process, whatever its id.
- **The run judged after a failed return** (`SupervisorRun.born`) is kept in the update state with its process's start. Missing (a helper of 0.1.18 or
  before wrote the state), it is told as before.
- **The three endings:** the service's process on Windows is held open from before its stop is asked, and Windows gives its id to nobody while it
  is; the group of a child is left alone once its id is another process's; what a dead supervisor left on a Mac is looked at once more.

## The way back and the settle asked on lgrai.app (2026-12-30, FR-20.153, B48 step 2, #1279)

**The requirement (FR-20.153):** an administrator of an organization asks, on lgrai.app's Servers page, for the way back of the server that writes
the organization, or settles the version that runs on it. Only a person of the organization itself with `servers.manage` may, never the platform's
administrators for a customer's server. The page says what it does before the yes, whether the server has the ask, and what came of it. The ask is
kept with an audit entry on each side, is said again until the server has answered for it, is acted on once, may be taken back until the
server has begun, and ends after 60 minutes on both sides. A settle names the version and the ways back the server had told of: it is refused before the
confirmation, for another version, and after a way back made since, and so is a way back. Every way back, at whichever door it was asked, is an
alarm on lgrai.app. An ask whose person has lost the right ends before it is begun, with an audit entry, and another person can ask at once. A settle
that was made is in the audit log of every organization on the server, and its dialog says that it cannot be undone.

- The link is down for hours in some shops, and a server's clock may be wrong by as much. So the ask carries its age by lgrai.app's clock,
  and the server counts on from there by its own two clocks. One that ended is remembered by its name on both sides: a late copy ends the same way.
- The server's audit entry names the person by name, e-mail and lgrai.app's id, marked as asked from lgrai.app, whether or not the server has such a user.
- Once the server went back, the audit log of each organization on it says who asked, from which organization, why, and that it was asked on lgrai.app.
- An ask that reached the server and was not heard of again is never said to have changed nothing: the page says that what came of it is not known, and
  asks the server on until it tells.
- What passes by itself (a till in its turn, an update being installed) leaves the ask standing, and the page says what it waits for.
- A server of 0.1.18 or before ignores the message. The page tells it by what its health does not say, and names the command.
- The alarm is told by the versions, the one that runs being lower than the confirmed one before it, so a server gone back to a version that says
  nothing of its way back raises it too. A person's mark and the count of ways back tell it too: a version in a handover's watch is not confirmed.
- **The review of #1890 (2026-12-31):** an ask and its taking back judged at the same time left the ask alive (20 of 20): each now writes only
  if the other has not. "Was not made" was said of ones that had been made or may have been: the page takes the server's word only once it is
  final, and says "may have begun" of one nobody answered for. The health and the alarm were two writes. What came of an ask was forgotten
  with the next one.
- **The second review (2026-12-31, #1901):** an update that failed its watch raised "Went back to version X" until the next version ran, since the server
  counts its own return as a way back too. It now says whose the last one was (`lastBack`), and the alarm is for a person's alone. 0.1.17 and 0.1.18
  say no count, so nothing changes with them; a server that says the count and not whose it was raises the alarm for both, as before. Two people who
  took one ask back in the same moment made two audit entries (6 of 12 rounds). "It has not answered yet, and is asked on" was said
  where the server had answered that it waits, and once a new ask stood.

## A backup folder that does not answer (2026-12-30, FR-20.151, #1883)

**The requirement (FR-20.151):** a backup ends though the folder it is copied to (`BACKUP_LOCAL_PATH`, a share) no longer answers. The one before
an update has a limit: over it, the try fails, the update says which folder does not answer and what to do, in the reader's language, and the next
night tries again. No update is made without that backup but by a person (`update apply --no-backup`). A backup that hangs anew each day holds no
update for good. `update apply` never takes a look that was not answered for "no backup".

- **Before**, the copy to the share had no limit. The night's backup hung, and so did the one before the update: the helper gave up after two
  hours, each night, and the page said that the update fails and not why.
- **A visit to the folder is given up after five minutes with no step done** (`backup-folder.ts`), never by its whole time: a night's files are
  gigabytes. The night's backup is then complete with a copy it has not, as with an unplugged drive. A call that hangs in the kernel cannot be ended
  and keeps one thread of the API. Every call there is made in the folder's one turn, the minute's mark of the legal numbers too, so one thread is
  lost, not one a night; once it comes back its half copy goes and the folder is used again.
- **Bytes that flow are steps** (review of #1886). A share takes a file into the server's memory at once and the close waits for all of it: 4.2 GB at
  10 MB/s were given up at 408 s while they landed. A copy is now closed, and opened again, every 16 MB. A local disk is not slower for it: 1 GB
  on an NVMe disk took 3.7 to 4.2 s before, 1.9 to 2.6 s with a flush, and takes 1.5 to 2 s (Windows and Linux).
- **A share that dies in a copy does not stop the API** (second review). The first mend flushed each piece with the file open. A process that the API
  starts (Chrome for a PDF, `pdftotext`) closes its copies of the open files before it runs, on a dead share for good, and the API waits for that
  start: it answered nobody until the share was back. Before both, a file larger than the memory a share may fill did the same. What is left is the
  moment in which a piece goes into memory: in 30 shares that died while a process was started every few milliseconds, none stopped the API.
- **Mounted anew under the same path, the folder is used at once** (Linux, by `/proc/self/mountinfo`), though the call at the mount before never
  comes back; but never on the API's last thread. The API has at least 8 threads for files (`UV_THREADPOOL_SIZE`, `config.rs#file_threads`):
  with two processors it had two, and two hanging calls ended all file work and signing in.
- **The backup before an update answers within 110 minutes, whatever hangs**, and one given up that still runs is not joined by another. A
  folder that does not answer fails it, though the bundle lies on the server's own disk.
- **The night is over for that version** (`updates.rs#over_the_folder`): each try is a download. Its window counts, `inTheWay` says
  `backupFolder`, and the page shows what to do from the first night. The restart that follows a handover goes by the same.
- **A server that is off at night** ends a hanging backup each evening, so none grew old enough to be left out: 27 windows of 27, with the advice to
  move the backup. Now two nights that a backup held, with no open gate between them, are enough (`Deferrals::by_backup`): the second says that
  it hangs, and from the third on a backup is waited for half an hour at most, in the drain too. The nights are forgotten once a backup ended by itself
  (one of 40 minutes in each window is long, and is said to run, not to hang), once the version was made, and at an open gate with none at work.
- **A look at the backups with no answer** ended the wait of `update apply` in silence. It is asked again for half a minute, then said.
- **Known limits**: a task or a request that a person starts anew each day and that hangs (a backup made on the page) still shuts the restart's gate as a
  task, and holds a drain as a request on its way. The version that makes the first update to this one is the old one, without any of it.
- A folder named by a link (`/backup` to a mount) is not seen to be mounted anew: a restart of the server ends it, and the reason says so.
- **Seen by hand** on a real NFS share (`hard`) under WSL: slow, stopped, and mounted anew. Not seen: SMB, a USB disk, a Windows client.

## The way back asked on the server's own page (2026-12-30, FR-20.152, B48 step 1, #1279)

**The requirement (FR-20.152):** an administrator of an organization on a server asks, on that server's own status page and with no internet, for
the way back to the version before. It is the way back of `lgr-server update back`, judged, waited for, marked and watched by the same code.
Before the yes the page says from which version to which, that nothing is restored or lost, how long the shop stands still, and what an open till's
page meets; or why there is no way back. The ask is kept with its audit entry, stands until the update helper has taken it, and is acted on once.
A person may take it back until then, with an audit entry, and it ends by itself after 60 minutes: the page says so before the yes, while it stands
and after it ended. An ask that ended or was taken back is never acted on, whenever a helper comes back and whatever the clock says.

- Until now only an administrator of the computer could go back (FR-20.126), and the person who meets the fault in the shop is seldom that.
- The ask names itself and the version it goes back from (row 91 of `updates-without-a-gap.md`). The names the helper has taken stand in the update
  state since B47; the status file now says them, and by them alone the API ends its word. A copy after the way back, or after the
  return to the version left, changes nothing.
- The person at the command answers a second question when the API gives no answer. The page has nobody to ask, so nothing is done and the ask
  stands until the API answers. A till that began its turn since the press is waited for in the same way.
- An ask with no end would have been made by a helper that runs again days later, when nobody expects it. Its age is told by the clock and by the
  time since the computer's start; where the two part, it has ended. The helper takes it up right before its mark, and a taking back and
  that exclude each other, so that what the page says was taken back is not made.
- A receipt or a background task at work for a whole minute calls it off, as at the command: the page says so, and the person asks again.
- What came of the last ask stays on the page: made, not made and why, or made and returned from by itself.
- Inside the watch of a handover it is the handover in reverse. One that is not made is said; a restart instead is offered at the command alone.
- A server whose supervisor is from before this names the command in the button's place.
- **After its review** (2026-12-30): once the server went back, the audit log of every organization on it says who asked, from which organization
  and why; taking the ask back stays with the organization that asked. Before the yes the page says so, and that a restart may cut a backup, of which the
  night's is made again by itself. One that was begun and not heard of again is said to be that: the page had said "nothing was changed" of a way back
  that was made. What came of it is kept with the ask, so a clock set back does not turn a return into "went back". A till that takes its turn while
  the helper waits for a receipt holds the ask. A standby's status writes nothing. That an ask that ended is told as ended is held by a test at
  each link: the helper's pipe, and the real API's control socket.

## An update waits for a backup before it begins (2026-12-30, FR-20.150, B54, #1875)

**The requirement (FR-20.150):** a switch to a new version, by a handover or by a restart, and the restart that follows a handover, do not
begin while a backup or a restore is at work, and begin once it has ended, inside the window. One that hangs holds no update for good: once
it has held a whole window it is left out, and the page and the alarm say that it hangs. A window in which every try was called off counts
for the alarm, and the server's page says why. A backup never waits for an update. A person's `update apply` says what is at work and
waits for it, half an hour at most, or goes on with `--no-wait`. What puts a version that failed back asks no gate.

- **Before**, a nightly backup longer than the drain's 5 s called the handover off, and the next try came an hour after that wake. A
  short window at the backup's hour could pass so every night, and nobody was told: the gate was open at each look, so no window counted.
- The API says in its status for how long each backup at work has run (`backupsInWorkSecs`, `backups-in-work.ts`): the night's from its
  first organisation to its last as one, one that a person asked for (`lgr-server backup now` too), an upload, a restore and its
  inspection. Not the one the helper takes before an update: it would shut the gate on itself.
- Both gates are shut while one runs (`By::BackupRuns`), the handover's before memory is asked. The first look after it wakes the helper, at
  most five minutes later (`updates.rs#spent_on_a_backup`), once for each backup met. Whatever else called a try off keeps its hour.
- **The review found** (the first build counted backups without their age): one that hung held the update for good, 28 nights of 28, where
  a task of that age is left out; a restore was not counted but its name read as a backup, so a try was made at every look; a restart cut
  the night's backup; and a night whose try failed otherwise was not counted after one that a backup had held.
- One that hangs, begun in the first night's window, holds that window and the next one whole; the third night's update goes past it, in the
  drain too. From a day on it is said to hang (`By::BackupHangs`), with the one thing that ends it: a restart of the server.
- A try called off counts its window by what the state and the last attempt say (`updates.rs#called_off`), and the page says the nights
  beside "fails to install" too.
- **A way back beside a backup** (corrected with #1883; "waits for no backup" was not so): it is made at once where the version that failed answers
  nothing. While it still answers, the backup calls off each try of the handover in reverse, up to a minute and a half in all, and
  the restart after them waits up to 5 minutes for a backup that a person started.
- **Known limits**: a backup that begins after the last gate, in the seconds before a restart's stop or while the helper waits for a receipt
  after `update apply` marked its version, is cut. A package's install that switches at once (the MSI) asks for no backup at work, and neither does the
  night's restart for replaced libraries where no update owes one.
- **Not yet seen**: a real night on a guest, a share that hangs. The loop's look, the gate and the count are held by tests.

## A Mac that updates itself brings its definition along (2026-12-30, FR-20.149, B28, the lows of its review, #1067)

- **A changed LaunchDaemon reached no Mac that updates itself.** Only `service install` wrote it, which a package runs and an update does not.
  The known good version's update helper writes both now at the start of a run, as Linux's writes its drop-in. They count from the Mac's
  next start. The environment an administrator added stays. The Mac's lane takes a key out and sees it come back, with nothing restarted.
- **"No build for this Mac" was a failed attempt**: a helper started at a boot at night took an answer with no target for a broken one, and
  wrote it down as an error. It is a look that found nothing to try.
- The status's word for it is tested from lgrai.app's answer on. The Mac's install test is held to its prints by a test on any machine.
- Both signatures of an update are asked in one place (`signatures.rs#verified`), and nothing else installs one. A wrong one of either is
  refused by a test that a Linux and a Mac run. A real signed update on a Mac waits for the first two releases that carry its build.

## A Mac is offered its updates, and its lane takes them (2026-12-30, FR-20.149, B28, #1067)

**The requirement (FR-20.149):** lgrai.app offers each platform its own build of a release and none that the release does not carry. A
Mac's package is tried before it ships as the other two are: installed, started, printed with, updated, gone back from, removed.

- `SERVER_BUNDLE_TARGETS` knows the Mac's bundle. The offer had always listed every platform, and a server took its own. A Mac names its
  platform in its `User-Agent` now and gets its own alone; to all others, those of 0.1.17 and 0.1.18 too, not a byte changes.
- **A Mac would have read "up to date"** while a release was out that has no build for it, as every release up to 0.1.18. It is told, and
  says so on its status and on lgrai.app's Servers page.
- `macos-test` runs on macOS 15 and 26, the oldest and the newest GitHub has for Apple silicon. New in it: a page of Cyrillic printed by the
  installed browser and read back, an update from the very bundle a server downloads, and a broken version gone back from. A
  release carries the Mac's files only when both passed.
- **No PDF printed on macOS 15** (15.8.3): the service's browser ended with SIGTRAP at every start, and printed for a signed-in user and on
  macOS 26. In the system's session it reached the screen of the person signed in. AppKit read whose session that is (`SLSGetSessionUID`)
  and asked for that user's window manager, which `xpc_connection_set_target_uid` ends a program for when it is another user and not
  root. HOME, TMPDIR, the keychain, the GPU, the file limit and the sandbox made no difference: without its sandbox it ended the same. The
  LaunchDaemon has `SessionCreate` now: macOS lets the browser near no screen, and it prints, sandboxed. By the code it ends only beside
  another user's session at the screen; a Mac with nobody signed in was not tried.
- **Not yet seen**: a registered Mac that takes an update from lgrai.app by itself. It needs two releases that carry a Mac's build.

## A Mac that is a shop's server (2026-12-30, FR-20.148, B27, the mends of its review, #1066)

- **Nothing kept the Mac awake.** By its own settings a desktop Mac nobody touches goes to sleep, and the tills lose their server. The service
  holds a power assertion while it runs, which ends with it. `lgr-server status` says whether macOS lists it, and what only a person can
  set: the start after a power cut and FileVault, which holds the server back until a password is typed. The guide says each in plain words.
- **The guide promised a Mac automatic updates.** It has none until B28 (#1067): a newer package by hand, and nothing says that one is out.
- **A Mac that failed would have cost a release its Windows and Linux files**: `sign` asked for it. It waits for the Mac now, takes its package
  only when it was built, accepted and installed, and says on the run's page when it goes without. The jobs of the other two are the same bytes.
- `service install` enables what it starts, so the first start is one command. A removal ends the database that a supervisor ended by
  launchd left. The keychain's word says when such a server sells and when it does not.
- `signing-smoke.yml` looks at the installer certificate on a Linux, before a Mac needs it. A notary's log that is late ends no run.
- The lane also starts the server on the data a removal kept, and sees a machine with too little refused.

## The macOS server's package (2026-12-30, FR-20.148, B27, #1066)

**The requirement (FR-20.148):** a server release carries a package for Apple silicon beside those for Windows and Linux: every program
in it pinned by checksum, signed, and notarised by Apple. A Mac installs it with no override. It starts nothing by itself, and removing
it keeps the data unless a person asks otherwise.

- The home of a Mac by the scripts of the other two: Bun, `mongod` 7.0.30 and the PDF browser from their vendors, poppler and tesseract
  from conda-forge in the versions the Windows server has, and DejaVu and Liberation, which a .deb takes from its distribution.
- The tools' programs and libraries are read as they are fetched (`lib/macho.ts`): each library they load is there or the system's, and
  each runs on macOS 13. On conda's build machine they knew where their data was; `local-extract.ts#toolsEnv` tells them now.
- The first draft made the account, the folders and a LaunchDaemon in the package's script. The supervisor makes them since B26, so the
  script is three commands: disabled on a first install, the version installed, the service registered and not started.
- `macos` in `server-release.yml` builds, signs, notarises and staples. `macos-test`, on another Mac that knows no secret, installs the
  package with nothing started, starts it as the guide says, upgrades it under a server that runs with no update helper beside it,
  removes it with the data kept, and removes it with the data.
- The first run on a Mac found two things. The sources of five tools could be read by root alone. And a page without its Helvetica was
  painted with the Mac's own, in which tesseract read an invoice's number as two: the home's Liberation stands for it now.
- A release's dispatch can leave the Mac out (`macos` off): what the other two carry is then what it was.
- **Not yet seen**: a real signature and Apple's answer, which only the first rehearsal on master gives.

## systemd's bus away at a restart and in a watch, and the next run of a killed helper (2026-12-30, FR-20.146, B54, the last mends, #1285)

- **With the bus away the refused restart was asked for again every 15 seconds, with no gate** (nine times in 130 seconds on a bench, while
  the server served): one look had been mended, and the look before a start had not. Every look now goes by one rule: what cannot be
  asked is answered by the server itself, and with no answer either nothing is known and nothing is started. Asked for once.
- **A watch during those minutes would have failed the version that served** ("not running for 180 seconds"). It goes by what the
  supervisor says of itself, for every version that is watched. With no word from anyone the watch's own deadline decides.
- **A helper killed between its stop and its start** on Windows is started again a minute later by the service manager: its own restart is
  turned on before each stop, and stays on until the start is made. Before, a switch had none, and the server stayed down until a boot.
- A start is owed for a day: a server that is down later than that was stopped by a person.
- A till left open all night stays the cause of that night though the API gave no answer at one look. And an update that waits is not
  installed by a restart of the server: the words say that it comes by itself at night.

## What was in the way at night, and a start that a killed helper owes (2026-12-30, FR-20.146, B54, the mends of its review, #1285)

- **By day the alarm of an update that waits said "outside the maintenance window"**, after seven nights of open tills as after seven
  failed backups, and never what to do. What kept the last night is now kept with its count (`state/update-deferrals.json`,
  `inTheWay`: `by` and `why`), and `lgr-server status`, the server's own page and lgrai.app say it with the one thing the owner does:
  close the tills, update a till's desktop app, put the backup right, turn updates on, or restart the server. One rule for the offer
  and for its last step. An older server says none, and reads as before.
- A try that failed counts its night at once, and its error is said by day too.
- **A helper killed between its stop and its start** (Windows) left a stopped service. Its next run watched that for three minutes and
  failed a version that had run well. It writes `update/start-owed` before each stop or restart, and the next run starts the service.
- `update settle` on a lost state is refused while the version serves under another's supervisor.
- With systemd's bus away, a server that answers was still taken for stopped before a start: mended in the section above.
- A version that failed its watch says so, and windows from before a way back are not counted on when it is handed over to again.
- B26's requirement (launchd) is FR-20.147: 141 is B59's.

## The restart that follows a handover (2026-12-30, FR-20.146, B54 steps 1 and 2, #1285)

**The requirement (FR-20.146):** after a handover the update helper restarts the service once, at the first quiet gate and after a backup,
so that the whole of the new version runs, and the version is confirmed only when that has passed the watch. While it waits, the
server says so and why, and raises the alarm after seven windows.

After a handover the API is the new version's and the supervisor the version before's. Nothing asked for the restart that ends that, so
no supervisor said that it knew it, and every update was a restart.

- The supervisor says the word (`restartThatFollows`) and has two gates, so **the first update under it can be a handover**.
- Once the new version has served its clean minutes, the supervisor wakes the helper at the restart's gate, an hour apart. That gate asks for a
  till in its turn, up to 15 minutes from its install. The helper takes a backup, asks the gate and the supervisor again, and restarts.
- No mark is written for it: the attempt's stands since the handover, so a start by a power cut or by a person is watched the same.
- A restart refused or lost, and a backup that fails, are said in the status, and tried again an hour later in the window.
- The night's restart for replaced libraries is not made in place: the helper is asked for this one, at the same gate, once a night.
- A newer offer waits, and the desktop app it needs does not hold the gate.
- A window counts toward the alarm whatever shut the gate, not only a till: no newer version installs before this restart.
- With `UPDATE_AUTO=off` it does not come by itself. The status and `lgr-server status` say so and what to do; the alarm comes all the same.
- lgrai.app and the server's own page say "the last step of its update", in four languages (`update.lastStep`).
- The supervisor's own way back (row 72) is built on doubles: `by_handover.rs#back` leaves no such state yet.
- Under 0.1.17 and 0.1.18, which do not say the word, an update is the restart it was, to the byte of its state.
- **Not yet run on a real machine**: the lane is step 3, with those of the handover itself.

## The server under launchd (2026-12-29, FR-20.147, B26, #1065)

**The requirement (FR-20.147):** on macOS 13 or later on Apple silicon the server installs itself as a LaunchDaemon, runs its database
and its API as its own user, and switches versions and goes back by the same rules as under systemd and the Windows service manager.

Until now the crate compiled for a Mac and could write one LaunchDaemon. The helper ended at once there ("no systemd"), nothing
pointed at a version, and a started path was taken for the version's own folder, which on a Mac is a link that a switch moves.

- `launchd.rs`: launchd's answers in the words the helper already judges by. No rule of an update changed, and its tests run on all three.
- Measured on macOS 26.7 before it was written: `ExitTimeOut` is capped at 60 s, a crash after 5 s is started again at once,
  `kickstart` waits out the throttle, `bootout` returns before the process has ended. Each is in the module's head.
- A request held at a switch whose client goes is never sent on (FR-20.124): nothing watched the client on a Mac, which the first run
  of the crate's tests there showed. The connection's own state is asked there now.
- The node key is sealed with the System keychain (`keychain.rs`, FR-20.2). A plain key from before is sealed once, and one that does
  not open is a refusal, as on Windows. The lane asks for the secret as `nobody`, as the runner, as root, and as the service's user.
- After its review: the package sets the owner of what it made, not of all below it. A version installed and not started has a helper that
  waits for its start (launchd has no `Wants=`). A process names the version it was started as, also after the link moved. What a killed
  supervisor left ends the API first, then the database. The keychain's secret is made before a definition is written, and one bound to
  another user id is said at the install, with the way out.
- `.github/workflows/server-macos.yml`: the crate's lint and tests on a Mac, then `scripts/macos-service-lane.sh`: installed, a switch
  confirmed, a crashing version gone back from, a killed supervisor, removed with the data kept. A Mac starts once for each content of the crate.

## LGR Desktop opened again while its update installs (2026-12-28, FR-20.131, B58, #1752)

**The requirement (FR-20.131, a third part):** LGR Desktop opened again, once or many times, at any moment of its own install ends as one
till that sells and prints, on the new version or on the one before. The person sees that an update is made. An installer that hangs is
ended after 2 minutes and a till opens, or the person is told what to do.

- **The cause**, shown on the shop host and then with Tauri's own template around a stand-in: the installer closes the app, waits half a
  second and copies the new file. A shell started in that half second runs from that file. The copy fails and the installer asks "Abort,
  Retry, Ignore", which nobody answers; the shell waited for the installer. The silent installer of a crash loop's way back skipped the
  file instead, and ended as if it had installed: the crash-looping version started again, and the way back was spent.
- **The way back runs with a window** (`/P`, `rollback.rs#INSTALLER_ARGS`), as every update does, so that it asks and the keeper answers. The
  version gone back to may be 0.1.18, whose installer has no guard of its own.
- **The shell leaves** (`keeper.rs#leaves`), and a copy of it under another name stays: the keeper, with a small window in the four languages.
  It answers that question with Retry, and does not end before a till runs. A file that another program holds
  is tried again each second, and behind the word to the person every 10 seconds. The wait beside the installer (`await_installer`) is gone.
- **The installer guards the file** (`windows/installer-hooks.nsh`): from before it closes the app until its last step nobody can start
  it. That is what helps a till on 0.1.18, whose shell knows nothing of this. A file that something else holds for 15 seconds is left as it is, and the
  version before opens again. By hand it asks before it closes the app, as before, and guards the file from there.
- **A second start could end the first one**, in every release until this: it reached the first shell before `setup` had made its state, which
  panicked inside a window procedure. The first was gone, the second had left for it, and no till ran. Found by pressing on through the
  installer's restart of the app. What such a start brings waits for the state now (`main.rs#second_start`).
- Two shells started within the same moment could both run, as the single-instance plugin looks for the first one's window before it is
  made: they go one at a time now (`alone`).
- **The keeper is there before the installer** (1 January 2027, the lane's row `twice`): with its guard the installer closes the shell at once,
  and in one of two runs that was before the shell had begun the keeper. The update went through, but nobody was told of it, and an installer that
  hung would have had nobody to end it. Begun ahead (`begin_ahead`) it waits for the installer beside the open shell, for a minute at most.
- **The keeper's limits** (2 January 2027, the review of #1931): the installer's 2 minutes count from when the keeper first saw it, where one that came at
  50 seconds had 70. An installer that took longer than a minute to start had no keeper at all: it gets another one now (`settle`). A till that opens while
  the keeper is made has no installer started beside it, which was ended at once before. The way back of a crash loop keeps the word on the app's window
  before its installer, which may close the shell at once, and takes it back where none started. The log says when a keeper was called off.
- **The others, by reading.** Windows Installer (the machine-wide package) asks whoever runs it with its window, and else moves a file in use aside: the open till sells on
  with the version before until it is opened again. On macOS the app replaces itself, and a second opening shows the running one. On Linux
  the package manager replaces the file under a running program. None needed a change.

## A replaced server's documents always fit its export; what does not is said on both sides (2026-12-28, FR-20.84, #1690)

**The requirement (FR-20.84):** the export of a replaced server always carries every document. The files that do not fit stay on the server, and
their number and size are said once, on lgrai.app and on the server, and each of them is in a list to download there. An export lgrai.app does not take is said
the same way, and is not sent again. The import of the largest export ends within minutes, and the page says how many of its documents are done. A full disk, on
either side, refuses nothing and loses nothing: it is said on both pages, and tried again. The list says of each file what lgrai.app has of it (this version, an
older one, another one, none), where it lies on the server, and how it is brought over. A power cut never leaves an empty or a cut file that passes for a whole one.

- **Before.** An export over 4 GB was answered 422 `bad_size`: the server asked again every 10 seconds, for good, and no page said it. No server
  was that large: an organisation's files are counted in megabytes a night, so this is for later years.
- **Measured first**, a made export of 8 MB files, one run each, the process's memory at its highest and the import's time:

  | Files | Before | After |
  |---|---|---|
  | 1 GB | 2,103 MB, 69 s | 611 MB, 19 s |
  | 2 GB | 3,031 MB, 238 s | 547 MB, 33 s |

  The import held every file at once, and read the whole export again for each kind of document. It reads the files one at a time now.
- **The files are read once** (`fenced-files.ts`). Each pass of 45 s used to look for its files from the export's start. With 3.2 GB, which takes 65 s to read,
  and 3,153 files left out, a pass did one document: days. Now the first pass that needs them puts the files into a folder beside the export, in one reading
  no pass's time cuts, and every later pass takes them from there; the import's end removes the folder. An index of offsets was the other way: it needs a
  second format of the export, or an unpacked copy a third larger, and then writes each file a second time. A file in the folder is moved to its place.
  A kill during the reading leaves whole files, which the next reading keeps.
- **A left-out file is brought over by hand**: opened in Files on the old server, downloaded, uploaded in Files on lgrai.app. That upload was "identical, nothing
  to do", as the document there carries the file's checksum already, and the file stayed away. The same bytes now put a document's missing file back
  (`doc-store.service.ts#putMissingBack`). The document is found by those bytes: `scan-4711.pdf` is "unknown" by its name and an invoice since OCR read it, so a
  search by type and number made a second document of it. An attachment or an earlier version has no such way: the list says so, and where it lies.
- **What lgrai.app has of a left-out file** is read from its disk, never from a row: a row can be ahead of its file. "Something lies at that path" had said Yes of a
  document corrected on the server after the cutoff, whose old version was here. The list carries each file's sha256 (its row's, so no file is read for it) and
  its document's id and version, and the document is looked up by its id: one that OCR moved to its day is not missing.
- **The list is an Excel sheet** (`left-out-sheet.ts`), as every other list of LGR is. It was a CSV: on a Bulgarian PC whose list separator is a comma each row
  stood in one column, and a file named `x,=1+1,.pdf` ran its formula.
- **A power cut.** The files were renamed into the folder before their bytes were on the disk: 8 s after the unpacking a cut left 299 of 299 empty, marked whole, and
  the import called them brought in. Each file is synced before it has its name, the folder before its mark, and a file's place before its row. Each is checked
  against the size and hash the export says before it is put in its place; one that is not whole is unpacked again.
  Measured on ext4 with 2,000 files of 310 KB: 12 s more, 6 ms a file, so about one minute more for 10,000. The disk copied right after the mark: 300 of 300 files whole.
- **Room.** What an export carries (path, size, sha256) is kept beside it when it arrives, so the unpacking asks for the room of what is missing before it writes.
  It used to fill the disk to its end every ten minutes, and other organizations' uploads were refused meanwhile.
- **The server** puts the newest files into the export, up to 3 GB (`fencedLimits.files`), and all documents. When both are over 4 GB, no file goes.
- **A server from before this** sends every file. Over the limit it is answered `refused`, at which its version (0.1.17 too, read in its tag) stops asking. The
  Servers page says the size, and to update that server: it then makes the export again, and lgrai.app takes the smaller one in place of the
  refused one, of which it held nothing. The first export stays on the server (`….zst.whole`).
- **The check of a whole export** ran inside the last chunk's request. When that process died the export stayed at "arriving 100%" for good; the server's next ask starts the check again.
- **Left from its review** (2026-12-29, #1766).
  - Two uploads of one missing file at the same moment, the old bytes and a corrected version: the old one's rename came after the new one's write, and the
    corrected version's row stood over the old bytes (13 of 25 tries). An upload puts its file only where none stands now, under a name nobody else has
    until then (`doc-store.service.ts#placeNew`); what stands there goes among the earlier versions, and its rows follow. 800 of 800 tries agree. The same
    ends an older loss: a second `scan.pdf` had been written over the first one's file, where OCR had given the first its type and found no day in it.
  - A newer version of a document whose type OCR had read became a second document. The list of left-out files names it by id and sha256, so the upload is
    the next version of that document (`newerFromItsServer`), and the list no longer tells a person to remove the older one.
  - The bytes a full disk needs were those of the documents read until it was full. The export is read once more, only counting. A letter counts as its bytes.
  - The server's page said "Every document went" also of an export on its way or refused.
  - An organisation that moves to a server during such an import left the unpacked files on lgrai.app, and an English sentence on the page. The files go once
    it has moved (not while it only moves), the page has words of its own, and the import is tried every 10 minutes (`import.error: 'elsewhere'`).
  - The list on lgrai.app hashes the files it has, and was cut after 30 seconds. It has the 255 of the other long answers.

Proven by `fenced-export.flow`, `fenced-import.flow`, `doc-store.flow`, `old-copy-routes.flow` and `unit/fenced-exports-page.test.ts`.

## An import ends between two documents when its server stops (2026-12-28, FR-20.84, #1756)

The import books a sale in one transaction, which also holds the number of the next stock movement. A server that stopped inside those 0.1 to 0.6 s left the
transaction open in MongoDB until its limit of 60 s, and the shop's other sales waited 65 to 68 s (measured, 4 of 4).

**The requirement (FR-20.84):** a server that stops finishes the document an import has in hand, begins no other, and lets the import go at once. The next
process goes on after it, and each document comes in once. Nothing is said to have failed. Each reason on the server's page of what a re-seed kept is
said in the person's language.

- **The stop waits for the document in hand**, as it waits for an audit entry, inside the wait it has (25 s, 180 s on lgrai.app). There is no new step.
  An import's end, its sessions' entries, is stopped between two sessions, and the files of an export between two files.
- **Both imports**: of a replaced server's export, and of what a re-seed or lgrai.app's copy kept.
- **Not covered**: a process that is killed, or a power cut. The transaction then stays open until MongoDB's limit, as before.
- **The words**: `same_id` and `unique_conflict` stood in English in every language on the page of what a re-seed kept.

Proven by `fenced-import.flow`, `kept-import.flow` and `unit/kept-cloud.test.ts`.

## The import of a replaced server's export brings back nothing deleted here, and says whose business each document is (2026-12-28, FR-20.84, #1691, #1694)

**The requirement (FR-20.84):** a document lgrai.app held at the promotion and deleted since is not inserted by the import: it is listed, with
that reason, in four languages. A sale of the site is never taken for a deleted one. The result says four numbers apart (brought in, here
already, for a person, not booked), and every sale that needs a person is in the page's list, wherever it stands in the export.

- **What was deleted here.** The import inserted each document lgrai.app did not have, so a contact entered twice or a draft somebody had
  deleted came back. The ticket named two mends, and lgrai.app's own list was taken: the promotion keeps the ids of what it held
  (`promotion_held`, `move/promotion-held.service.ts`), written before the flip and declared whole by the flip itself (`OrgMove.held`), which
  makes the list again when a page arrived meanwhile. The other, the server saying which documents its journal has above the cutoff, needs a
  server newer than 0.1.17 and a whole journal, and an export of every document comes exactly when the journal is not.
- **A sale of the site.** lgrai.app deletes only what is not final: a draft, a sale without its number or its УНП, a movement that moved
  nothing. Each id is kept with whether it could still go then. What the site finished since comes in, whatever became of the unfinished one here.
- **What such a sale names comes back for it.** A customer or an article deleted here, and named by a document of the site that comes in, is
  brought in and said (`brought_back`). Without it the sale stayed behind as `missing_reference`.
- **A promotion from before this, or whose list could not be made** (it never waits for the list): sales and applied movements come in with what
  they name; everything else lgrai.app does not have is listed as new or deleted, it cannot tell which (`maybe_deleted_here`).
- **"Nobody changed it" was never true of a sale the server had sent.** The import compared field for field, and lgrai.app derives an
  invoice's running number for itself (`numberHead`, `numberSeq`, #929), which no export carries. It compares as a move back does (`homeLine`) now.
  Stock movements and the kinds it does not bring in are compared too; they were never "here already" before.
- **Nobody's** are stock of a sale that came in or is listed itself, entries of such documents, the stock's count and cost, the numbering, and a
  deletion of what lgrai.app does not hold. Stock that never arrived, of a sale that was here before the import, looks the same and is a person's
  (`stock_not_here`), for nothing makes it again.
- **The list** holds the last 5,000 sales, the earlier ones that were new or colliding when the export arrived (`summary.earlier`), and each one
  the import left, could not book or brought in beside another of its number. It opens on those that need a person, 25 a page. The other kinds
  stand below by kind and reason, with the first 20 names of each.
- **A pass cut in the middle, or two at once.** The import checked before it wrote, sale, stock and entries one after another, under a lease of two
  minutes nobody prolonged. A pass killed while it confirmed a movement left the draft held for ten minutes, and the next one recorded that for
  good; two processes booked the stock twice, and one could remove a sale whose goods the other had moved. A sale, its stock and the entries it owes
  are one transaction now, and it first writes the import's row under the name of the process that holds it (`import.holder`): whoever lost the
  import writes nothing. A document that is only inserted goes in with its row. An entry is owed in that transaction, as an issue's is (FR-29.15),
  and made after it. A sale whose entry failed was listed as "Not booked", though it is in the books: it says so now (`booked_in_part`).
- **A till session that was open when the server was lost** is here and changed on both sides, so the import leaves it. Its entry was counted among
  those lgrai.app makes itself, which nobody did: it is a person's, and the session says how many late sales came into it (`late_sales`).
- **A storno whose sale has no dispatch here** came in as "Brought in" and returned nothing, so the stock stayed short by the whole return. It still
  comes in, for the customer holds it, and is a person's (`return_not_booked`). So is a receipt or a refund nobody knows printed or not (`in_doubt`).
- **The numbers and the lists** have one answer (`fenced-judge.ts#sideOf`): the card said 0 for a person above a list of two.
- **An export of every document took hours**: each batch of 200 read it from its start. A pass keeps where it stood (`import.at`) and works for 45 s;
  what is here as the export has it is said 500 at a time. 219,201 documents,
  200 of them new sales: 99 s in three passes, where the batches took 2 s each at first and 19 s after 60,000 sales, about 1,000 of them.

Proven by `fenced-import.flow`, `fenced-export.flow`, `kept-import.flow`, `promote.flow` and `unit/fenced-exports-page.test.ts`. An import killed before each of
its 315 writes and run on ended as one that was never cut, and so did 12 with two processes that kept taking it from each other.

## A till's report never leaves the hub with an older word (2026-12-28, FR-20.131, B58, #1745)

**The requirement (FR-20.131, its words on reports):** of two reports made or taken at the same time, the hub and the till keep the same one,
the newer. A report that goes on failing is tried less and less often, within 5 minutes at most.

What the review of #1741 left. None of the three changed when an update installs, only what the Desktops page said for a while.

- **Two made at once:** `installing` drew its number outside the lock of the other reports. A window's report made in the same moments could be
  noted after it with a lower number: the hub kept "nothing waits", and the till believed that the wait was heard. Every report is made in
  `told.rs#compose` now. On an install that was then put off the page was without the wait until the next change or connection.
- **Two taken at once:** the hub wrote a report's number first, and what it said in a second write. One that stood still between them
  overwrote a newer one's wait, way back, version left and crash loop, with both answered 200. It is one write now (`takeReport`). This one is the hub's:
  it helps every till, of every version, once the server runs it. 3,000 reports in the shapes of 0.1.16 to 0.1.18 and of this shell, one
  after the other, leave the same row as before, field by field.
- **One that goes on failing** while the socket is up went every 30 seconds, 2,880 a day with a line in the till's log each. It waits as long
  again as they have failed, from 30 seconds to 5 minutes: about 290 a day. Something new is still said at once, and a new connection begins
  anew. A crash loop's report, which stops a rollout, rides on the same reports: 5 minutes is what it can wait for a hub that takes them again.

## That an update waits reaches the hub as it begins (2026-12-28, FR-20.131, B58, #1740)

**The requirement (FR-20.131):** a wait of a fetched version that begins, names another version, is kept for the next start or ends is
reported once, within a minute, with no new connection. A report that fails goes again with the next one, and holds neither the update
nor the till.

Found by a run of the lab with a till on lgrai.app's side: twelve minutes after the till was told to wait for its next start, the hub's row
said nothing of it. A wait that begins brought no report: it went with the next one made for another reason, as a rule at the next restart
of the till or of lgrai.app. The update itself was not touched.

- **One way to report** (`main.rs#report_to_hub`) for the connection, for a change and for a word of the turn. What each said is noted in
  `told.rs`, and the turn's reporter compares it with the till once a second.
- **The same fault, mended with it:** `wayBackTo`, told only at a connection or beside something else; the till's window and until when it is
  in use, told as they changed but once, so a report that failed was lost; the update report of a crash loop or a rollback, which the log
  promised "with the next report" and only the next connection sent; and a wait that `installing` had taken back on an install that then did
  not begin.
- **A report of a change has a thread of its own**, one at a time. Before, a hub that hung held the reporter up to a minute, and with it the
  look at the till's window and the words of the turn.
- **Two at once** are numbered in the order they looked at the till, so the hub, which keeps the higher number, keeps the newer look.
- At a start the window no longer brings a report of its own beside the connection's; without a connection it comes after 30 seconds.
- The hub needed no change: the report has the fields it had. The list of serial ports is still read only when a report is made.

## After a move, the Servers page says that the tills follow, and the setup page counts the ones that did (2026-12-28, FR-20.82, FR-20.80, #1738)

**The requirement (FR-20.82, FR-20.80, their words):** under a finished move and a finished move back, lgrai.app says what a till does: it
follows by itself, stands on its Overview until "Open LGR" is pressed, and is paired by a code only if it still says the organisation moved.

- Both lines still said, in four languages, that the tills are paired by hand, as before P3-6b. Read on the evening of a move they send a
  person to every till with a code nobody needs. The way back also says to leave the server on: it is the server that tells its tills.
- The server's setup page said "Tills paired with this server: 3" with no till there, since the rows came with the organisation, and its
  warning "No till is paired yet" never came. It counts the tills the server has heard from (`integration/setup-tills-heard.flow.test.ts`).

## A till that somebody else installs asks the hub before its installer goes on: the hub's side (2026-12-29, FR-20.141, B59, #1290)

**The requirement (FR-20.141):** before the installer of a per-machine till closes its shell, the hub has said yes to that
till's own question, given only while it does not sell and no receipt is open on its devices; from that yes until the till
says `started`, gives it back, or 2 minutes pass with no `installing`, nothing prints on its devices; and a till that says
nothing for 15 minutes after its `installing` is seen on the Desktops page, where an administrator releases its devices.
Built: the question, its words and the word that the till sells (`till-yes-alone.service.ts`, `websocket/desktop.ts`;
[the protocol](../architecture/the-turn-protocol.md), section 3). The Desktops page shows such a till from its `installing`; once it has
said nothing for 15 minutes, as silent, and an administrator releases its devices (`till-yes-end.ts`). While its yes stands no device is
moved onto it, and a late copy of an earlier question ends nothing (the shell's own numbers, 15 minutes past `installing`). **Not built yet:** the shell's end, the installer's own
action and the start guard's third way. No shell asks it, so nothing changes at a till.

## A till that moves to the per-machine build opens at sign-in again (2026-12-30, FR-14.7, FR-20.142, B59, #1290)

- **The sign-in entry** (`login_item.rs`): the per-user build's uninstaller removes it and leaves the settings, and the shell wrote it only when
  Settings were saved. So the till did not open at a sign-in any more, while its Settings showed that it would. A start writes it now where the
  settings ask for it and it is missing, never where Task Manager, Windows' Settings or a policy switched it off. Windows only. The guide has the step.
- **The word that a till runs the kept version** (`in_use.rs`) names the installed version that failed as well, by its length: it says nothing
  about a later one, and a till that goes back from that one too says so anew.
- `desktop-msi.yml` starts the real shell with the entry missing, and again with it switched off in Windows.

## The per-machine installer after its last review (2026-12-30, FR-20.142, FR-20.144, B59, #1290)

- **What an install left behind is that install's alone** (`keep.rs`): the marks in `previous\` carry the ProductCode of whoever made them (`.by`). A
  cut of the power between Y's registration and its commit left them for Z's installer, which then took X for "kept already": Z had no way back.
- **A file of zeros is no program** (`keep.rs#is_program`): it is never kept in X's place, an undo does not take it for the installed one, and at the
  next sign-in the kept version starts although such a file is there (`net.rs`). Y's own file is flushed right after it is written (`KeepWhole`).
- **From today's per-user build to the per-machine one:** the refusal said "uninstall that one first", and after that it refused again, as that
  uninstaller leaves its folder in the registry. The folder counts only while a program is in it now, and the words say what to press.
- The installer does not wait for a program that holds the shell's word in `%ProgramData%` (`in_use.rs#open`): that word is then read as none.
- The runner's test of a repair handed its property to nobody (`msiexec /f` takes none). It is an `/i … REINSTALL=ALL` now, by SYSTEM and by the
  till's user, and a package with other conditions shows that the test can be red.

## A per-machine till goes back by itself, and an installer that stands still shuts none for good (2026-12-30, FR-20.144, FR-20.145, B59, #1290)

**The requirement (FR-20.144):** an installer that was let on and changes nothing in 2 minutes loses its word, and the till sells; no till sells
while it changes files; and an install that was cut off, with no program left on the disk, leaves a till that starts at the next sign-in.
**The requirement (FR-20.145):** a per-machine till goes back to the version kept in `previous\` after a crash loop, a failed check, or a
person's or an administrator's word, and stays on it until a newer version is installed, with no installer and no question for rights.

- `ask.rs`: `begins` (the installer, right before its first change) and `take_back` (the shell) change one word by compare-and-swap, so either files
  are changed or the till sells. A shell that let no installer on takes the word back at once, or keeps the till shut while files change.
  After 10 minutes of changes the Overview says to start the PC again: the till stays shut, since an installer that stands may go on at any moment.
- `net.rs`: before its first change the installer writes one line to the machine's `Run` key: at a sign-in, start `previous\` if no program is
  installed. It goes with the install's end and with an uninstall. In `cmd`, as the X of the first update knows nothing of this.
- The package closes no program and starts no PC again (`MSIRESTARTMANAGERCONTROL`, `REBOOT`): the shell may sell again before the installer is over.
- `beside.rs`: one route for every way back, the start guard's. A shell that runs asks the hub as before, starts itself again and leaves; the guard
  proves the kept file (its version and its publisher) and starts it. A kept version that does not start is said to the hub, not asked for again.
- The login item names the installed program, also when `previous\` runs. The `lgr://` scheme is the installer's alone: nothing in the shell registers it.

## The shell of a per-machine till answers its installer, and starts what it left (2026-12-30, FR-20.143, B59, #1290)

**The requirement (FR-20.143):** a shell that runs answers the installer of another version by the hub's yes to its own question; from
that yes nothing prints on the till's devices until the shell that runs after the install has said how it ended, or the
install was called off; and the version a till went back to stays in `previous\`, whatever installer comes.

- `outside.rs`: the question is kept in `turn-state.json` as a turn is, before it is sent, so its hold, its word and its next start are the turn's
  own. The installer goes on only once the hub's acknowledgement of `installing` is on disk.
- SYSTEM's install does not end the shell, so the shell waits until the installer's object is gone and starts the program on the disk. It
  leaves only once that one runs, and that one waits for its end (`--after=<pid>`) before it opens anything. With nothing new on the disk, with
  the version it went back from there, or with a program that does not start, it carries commands on.
- `in_use.rs`: a till that went back runs X from `previous\` while the Y that failed is installed; the next installer would have kept Y. The
  shell writes to `%ProgramData%` that it runs from there, and the installer leaves `previous\` as it is, also with no shell to ask.

## The per-machine installer keeps the version it replaces, and asks a shell that runs (2026-12-29, FR-20.142, B59, #1290)

**The requirement (FR-20.142):** the installer of a per-machine Y keeps X in `previous\`, one version deep, before it removes X, and an
install that fails leaves X and `previous\` as they were. It changes nothing while the till sells, and never goes on by itself
once a shell has acknowledged its question: it goes on by that shell's word, or ends with "try later".

- `packages/desktop/installer`: a DLL and a WiX fragment beside Tauri's own template, not a template of ours. Windows Installer refuses a
  scripted action before `RemoveExistingProducts` (error 2613), unless an `InstallExecute` stands between them.
- **Shown on a hosted Windows runner, as SYSTEM** (`desktop-installer.yml`, `test-installers.ps1`): the plain order is refused with 2613; X is kept, then
  removed; a Y and a Z that fail after their files are rolled back, `previous\` with them; nothing is installed over a till that sells, or on a
  "no" 7 seconds after the acknowledgement; an uninstall leaves nothing. The till's side was a user with standard rights.
- **Found there:** an install by SYSTEM does not end a program of the user's session, though its log says "Successfully shut down all
  applications". Y's file is put in place beside the running one. So the shell itself has to end and start again once the installer's object is gone.
- The shell of a per-machine till holds its object while the hub says that the till sells, while a command is in flight and for 75 seconds after it.
- **In the release's build** (`tauri.conf.json`, `desktop-release.yml`): the DLL is built with a static C runtime and signed before the bundler
  takes it in, and `check-msi.ps1` refuses an MSI without the actions, in another order, or with a DLL that is not ours. The bundler leaves a
  fragment out without a word when no feature names it. The per-user installer is the same script and the same files with it and without it.
- **`desktop-msi.yml`** builds that MSI unsigned around two builds of the real shell and installs it as SYSTEM over the shell that runs, enrolled at
  the stub hub. **Found there:** the shell asked Windows for the version of the file it runs from, which answers from memory, so after a good install
  the old one found itself, said the install was called off and went on. It reads the file's bytes now (`rollback.rs#file_version`). The released
  0.1.18 is the older shell in it, and Y's start guard starts it from `previous\`. The till's user is the runner's own there: another one gets no window.
- **Where it goes** (2026-12-30): where X is, and only under Program Files (`folder.rs`); another folder is refused in words before anything is
  changed. As SYSTEM the installer writes nowhere else. A repair runs none of its actions, and an uninstall leaves the shell's own file in `%ProgramData%`.
- **An install that was cut off keeps X, whenever it was cut**: run again after Y's file was there, it copies nothing over X. The kept program and the
  line for the next sign-in are on the disk before X is removed, and Y's file before that line goes. The runner ends `msiexec`; no power was cut.
- **A double click cannot update a till**: Windows gives the look the rights of who clicked. The refusal says how it is done, from a command prompt
  opened as an administrator or by a management tool. A first install takes a double click.

## A late copy of "the way back was not made" ends no later way back (2026-12-28, FR-20.139, B57, #1724)

**The requirement (FR-20.139):** a till's word that its way back was not made ends the yes it answers and no later one; a word that
answers the yes that stands always ends it, also after the shell's report counter began again.

A till's own turn keeps one name through several ways back. A press called off, then a second press or a failed check: a copy of the
first `back_not_made`, held up on the line, came after the second yes was sealed. The hub ended that yes and let the till print, while
its shell was about to close the port for the installer. Found by the verifier of B57 on the hub's real route; the chance was low, and
no second till took the version by it.

- The hub places the word by its report: late is one numbered below the second question of the yes that stands, and made before that
  yes by the till's clock. It is acknowledged, and nothing is done. No shell changes.
- The number alone was not enough. The shell keeps it in `turn-state.json`: on a disk that takes nothing the question and the word get
  the same number, and without that file, or with an earlier one after a power cut, it is lower than a question already asked. Such
  a word, taken as late, would leave a till that prints nothing, so in every doubt it counts.
- A second question said again gives the yes its own number, a lower one too.
- Held by `integration/till-turn-late-not-made.flow.test.ts`, and by a test of the shell's counter in `update.rs`.

## The runbook of a shop's move, and a synthetic shop of its size (2026-12-27, FR-20 B19, #1050)

- **`docs/guides/shop-rollout.md`**: the prerequisites, the setup day, the evening of the move, the first trading days and the way back at each
  step. A step's hour is a booking; its "measured" cell stays empty until the rehearsal (`rehearsal-win11`, roomler/lgr-deploy) fills it.
  `shop-rollout-staff-bg.md` is the one page the shop's staff reads.
- **The preset `shop`** of `scripts/seed-fieldtest.ts` is the first shop as counted on 27 December 2026. Seven of ten of its rows were the
  books', which `regal` has none of: `shop` writes 32,500 journal entries and 79,800 VAT rows straight to the database, each entry balanced.
- An organisation with employees or payroll does not pass the move's check `personal_data_stays` (#1387). The runbook asks for it first,
  since where the payroll lives instead takes days to change, not an evening.
- **A backup opened on a spare PC** (2026-12-28): a linked server holds no organisation before the move, so its own backup is opened after
  it (evening, step 10), and the setup day opens one downloaded from lgrai.app. The spare must have finished setup, since the person who may
  restore is written only then; `lgr-server setup reset` gives it a page again. The rehearsal's piece `spare` walks it.
- **What a linked server's setup page can do, and when** (2026-12-28): with no organisation it stays at step 2, so LAN access and the
  backup folder are out of reach before the move, and Finish answers 409 `org_first`. The runbook opens the LAN on the setup day by
  `LAN_INGRESS=on` in `config/api.env`: the server's health then names its LAN address, and at the flip lgrai.app re-points every till by
  itself (FR-20.82). Finish is a step of the evening: until it the organisation's address answers `setup_incomplete`, and nobody may restore.
- **What the second review changed** (2026-12-28): a till that followed stands on its Overview, since it restarts at the same version
  (`reopen.rs`), so the step ends at "Open LGR", not at a window that opens. `no_till_open` is red all through the setup day, because the shop
  sells. Steps 5 to 8 have one latest hour, 23:00, and then "Move back"; how long that takes is not measured, and the runbook says so. The
  hours after 22:00 are the update window of the server and of Windows: both are looked at before closing.

## A Windows server that lost its fixed address says what brings it back (2026-12-27, FR-20.130, #1701)

**The requirement (FR-20.130, a second part):** a Windows server whose fixed address another device had when the computer started says that
Windows does not use the address and does not take it back by itself, and what to do: turn the other device off or give it another address,
then restart the computer. A till the shop's server does not answer says to restart the server's computer if it is on.

Shown on a Windows 11 guest: the address stayed `Duplicate` for the 3 minutes looked at after the other machine had gone, and was in use at
the first look after a restart. The status said "claimed by … (last …)", which went on and named no way out.

- **At the server:** `notUsed` in the status while the address is fixed and `Duplicate` (`arp_windows.rs`), in `lgr-server status`, in the
  log (once an hour, in place of "the tills reach one or the other", which is Linux's), on Settings → Server status in red and in four
  languages, and in the guide. The record's last time is said as the address's own, since the other device may be gone. A leased address,
  which Windows asks for again by itself, keeps its words.
- **At the till,** where the person stands: LGR Desktop's page for a shop server that does not answer says it after two minutes, beside the
  paper receipt book (`unreachable.html`). So does the page a till gets that is loaded again meanwhile, now in the shell's language
  (`proxy.rs#silent_page`), and in the web app the words of `server_unreachable`, on the sale page in the notice of a lost answer.
- An older shell sends the same code, so a newer server's page has the words with it. A newer shell sends an older page what it always did.
- **Not yet:** the server takes the address back by itself (step 2 of the ticket, after its proof on a guest). A till says which device has
  the address: #1670.

## A fenced server's export with the capture off, over a night, and as its reviewer reads it (2026-12-27, FR-20.61, FR-20.70, FR-20.84, #1681)

What the second review of the change below left, before the first shop moves.

- **With the capture off** (the link at Control, or switched off by hand) the export went at once, as the journal was: a sale made after the
  capture went off was not in it, and nothing said so. A replaced server registered again starts at Control, so it is the likely case. The export
  now takes every document, at once (`move/export-wait.ts`). It does not ask the journal: a clock that stood ahead while it captured, and
  was set right since, made the journal look read past the fence, and the sale was missing again.
- **What Control promises has one exception, and a person is told before they decide.** The setup page and `lgr-server register --help` said that
  no business data leaves the building at Control. A replaced server that comes back sends its export by itself, and at Control that is every
  document, file and audit entry of the organisation. The promise now names that exception wherever it is made
  (`unit/control-promise.test.ts` holds it), and the promotion's dialog on lgrai.app says it for a server linked at Control.
- **The review shows the last sales.** It listed the first 5,000 by id, so in an export of every document the oldest, and none of the new ones. It keeps
  the last 5,000 and says of how many. A sale that nobody changed reads "Already here", not "changed after the cutoff", and the import
  counts it as here already, not as left for a person.
- **The half an hour counts only while the server runs.** It was the clock's time since the first round that waited, so a server switched off in the
  evening gave up at its first round in the morning, before the capture had read anything. Each round adds the time since the one before,
  a minute at most (`waiting.waitedMs`). The banner still says since when it waits. A clock set back takes nothing off either.
- **The reviewer is told.** `everything` stood in the export's header, which lgrai.app dropped after reading. It is kept on the export's row
  (`fenced_exports.everything`), and the card on the Servers page says that every document was sent and that a deletion may be missing.
- **A failure noted before a stop** showed as an alarm for up to a minute after the next start, until the stream was read past it. A note counts for
  five minutes after it was last said (`capture.ts#failingNow`): a tailer that fails says it again at every tick, or when a transaction gives
  up after two minutes. One that fails again keeps its first `since`.

Proven by `replication-fence-arrival.flow`, `fenced-export.flow` and `unit/control-promise.test.ts`.

## The shell's own question opens on *Keep it open* (2026-12-27, #1683)

The question of a till that hangs (#1671, below) opened with the keyboard on *Close it all the same*. A barcode scanner ends each code
with Enter, so a scan in that moment closed the window with its cart.

- It opens on *Keep it open* now, which is the first button and was called *Go back*. Enter, Escape, Alt+F4, the question's X and a
  scanner's code keep the window. Closing takes the mouse, or Tab and Enter.
- It is still the system's own box, and not a small window of the shell's: it needs no web view, which can be what is gone, and it was
  less to change. The dialog plugin could not do it, for it gives Escape and the second button the same answer; the library under it can.
- The page's question and the shell's stood side by side in one order: the page hangs after it was asked to leave, *no* to the shell, the
  X again, the page wakes up. The second X joins the first one's asking now.
- *Open LGR* pressed twice while the server answers slowly tried to make a second window, and a close under way lost its window over it.
  The window is looked for once more after the server answered, and one is made at a time: a server that was stuck answers both
  presses together, and there were two windows, the second with an X that did nothing.

## An organisation whose first journaling is cut is journaled by the next tick (2026-12-27, FR-20.61, FR-20.70, #1681)

A server journals an organisation in two steps: its row in `repl_orgs`, then every document it has. Only the tick that had just made the
row did the second, so a stop, or one failed read or write, between the two or in the middle left the organisation without its journal
for good: no page of it, no copy on lgrai.app, and a job that looked healthy. Found in a rehearsal of the lane that cuts jobs, on 0.1.903.

**The requirement (FR-20.61, FR-20.70):** an organisation whose journal is not whole is seeded by the next tick, whoever made its row and
whatever cut it before, and ends with every document journaled once. One that was seeded at the current journal epoch never is again. One that
stays unseeded is said, with since when.

- The same fault stood in lost history: the tailer journaled every organisation again itself, once, and a stop in the middle left the rest
  "not ready" at the new epoch for good. The tick does it now (`capture.ts#enableOrgs`), and the tailer renews its lease meanwhile.
- A seeding that finished at an epoch that was over wrote that epoch over the new one. It does not now.
- **What is kept:** a row of the current epoch, whoever wrote it. A page carries the document as it is when the page is built, so a document
  changed between two attempts needs no other row; one deleted goes as gone; the tailer journals both.
- **The numbers:** a page of a seeding draws its seqs in the transaction that writes its rows, and only for rows that were not there.
  Before, it drew 500 whatever was there: a gap in the middle is read well by the pages and by lgrai.app, but one at the end was a head that
  no page reaches. Two processes that seed at once each write what the other has not.
- **`reconciledEpoch`:** no page is given before the seeding ends, so one that was cut had sent nothing. But the move leaves the organisation's
  documents on lgrai.app, and with history lost in the middle of the first seeding, one deleted here in that gap is in no row. So
  `reconciledEpoch` is the epoch at which the row was made, and the reconcile runs. An lgrai.app without a page yet is asked again.
- Nothing is seeded between lost history and the new starting point of the stream: a write there would be in neither.
- **Said:** the job fails and names the organisation (one that fails keeps no other from its journal); the control socket's status has
  `unseededSince`; the server's status page says since when the copy waits; the server tells lgrai.app (`/org-state`, `unseeded.since`),
  whose Servers and Nodes pages show an alarm after a quarter of an hour (`mirror_unseeded`), to that organisation only.
- A server from before it sends no such word, and an lgrai.app from before it drops it. The pages are as they were.

**The two ends of an organisation's time on a server** (found by the change's review):

- **Fenced right after lost history** (FR-20.84). The first tick after a start finds the loss, the first round of the moves fences, and the
  seeding, a tick later, passed a fenced organisation over: its export, built once, lacked what the shop wrote in the gap, sales too, and
  nothing said so. A fenced organisation is seeded now, and the export waits until its journal holds everything: it is whole, and the stream
  was read past the fence (`capture.ts#journalLacks`; `repl_engine.reachedAt`, written with each batch and each renewal of the lease). Whole
  alone is not enough: after a crash the old lease holds for 15 s, the loss is not found yet, and the old journal reads as whole.
- While it waits, the move's record says since when and for what, and the banner on that server says it (`home.fencedGathers`). After half an hour
  the export takes every document the organisation has, journaled or not (`everything` in its header), with an error in the log: a document
  deleted while no change was recorded may then be in no list. On a server not linked at Full it goes at once, as the journal is.
- **Arrived by a move** (FR-20.79). The row was made by the capture's next tick, after the organisation could be written, and the tailer drops the
  changes of one without a row: a document deleted in between stayed in lgrai.app's copy for good. `activate` makes the row first
  (`arriveOrg`). The stream's starting point is older than that wherever the server has captured before; where it has none yet, the row says the
  copy is still to be reconciled, and the reconcile runs at epoch 1 too.
- **A tailer that fails at every batch** only wrote a line in the log, and lgrai.app's copy read as current. The engine's row now says since when
  (`repl_engine.failing`), until a batch is journaled or the stream is read past the failure with nothing to journal. The job fails with it, and
  both pages say it with the words of a copy that waits (`unseededSince`, `mirror_unseeded`).

Proven by `replication-seed-cut.flow` (cut after the row, in the middle of the pages, after the last one, by an error; lost history the same),
`replication-fence-arrival.flow` (the two ends, and the tailer that fails), `mirror-reconcile.flow`, `unit/node-alarms`, `unit/home-wait`.

## A fetched version installs at the shell's start (2026-12-27, FR-20.131, B58, #1289)

Before it a till that was in use all day never took its update, and a till registered to lgrai.app took it only in a quiet moment of its own.

**The requirement (FR-20.131):** a version that is fetched, proven and kept with its way back installs when the shell next starts,
before the till's window and before any fiscal bridge opens. The hub's turn is asked with 2 seconds, `installing` is acknowledged in 2
more, or the turn is given back and the till opens. A start hands a version to its installer once. A version that three starts
could not ask for installs as before, once the till is free, and nothing opens beside an installer that a start began.

- The decisions are in `start_install.rs`, on doubles of the till and the hub; `main.rs#open_the_till` is the one place that opens the
  window and the bridges at a start.
- The proof comes before the question, and the file is held open from it until the installer runs: one proof, nothing loaded.
- A till in use never fetched at all: the download stood behind the free moment. A version that is put off is fetched while the till
  works now (`install.rs#fetch_ahead`), in the loop, never under a button.
- A yes that comes late is given back; what a person opens meanwhile (the window, an enrolment) waits for the end of the start.
- On lgrai.app a till that installs at its start says so with every ask (`startInstall`), and gets its turn there alone. Pressed Install
  is answered with "at its next start", and how to have it now.
- A till that stays in use is not left waiting for good: at the eighth attempt, about 70 minutes after the first, the version installs though
  a command ran in the last 10 minutes, never while one runs (`update.rs#MAX_DEFERRALS`, as before this change). On lgrai.app that holds
  only once the till's starts take that version no more: until then the start is its one moment.
- The hub's side of the turn was there and needed no change; its tests now have two tills that start in the same second, and a sale, a
  storno and a receipt of before the restart.
- Its review's mends. A till on lgrai.app that missed at every start (no network yet at logon, a slow proof) got no update, for good:
  the starts that miss are counted on disk. A shell opened again beside the installer of its last start opened the serial port, which
  that installer then closed: it waits for it. A damaged kept installer failed every start and every press: it is thrown away and
  fetched once more. A version that could not be stored was downloaded again every 15 seconds: it waits 15 minutes, an hour, 4 hours.
  The start had no bound where its disk or an antivirus held it: 22 seconds. The Desktops page and the Overview said that such a till
  waits for a free moment: they say that it waits for a restart, and how to make one.

## The mail switch governs a server's invitations too (2026-12-27, FR-20.132, #1674)

**The requirement (FR-20.132):** with an organization's mail through lgrai.app off for a server, lgrai.app mails none of that
server's invitations. A new person's invitation is made all the same, and whoever invites gets its link to hand over; a member's
(B40) is refused. Either way they are told why, and that an administrator of the organization turns mail on, on lgrai.app's
Servers page.

- **Before,** route 1 of the invitation relay asked only for the server's mail budget, so with *Mail* off the invoices stopped
  and the invitations still went.
- **Why the link and not a refusal.** An invitation is the only way a linked server gets a new person ("Add user" is refused there,
  `invite_only`), and mail is off by default at Control. Refused outright, such a shop could take on no cashier. The link was
  already shown when the mail had failed, so nothing new is given to anybody.
- **Why not a switch of its own.** It would leave *Mail* saying less than it does, which was the fault.
- **A member's invitation** is refused `relay_disabled` and recorded nowhere: whoever opens its link takes the membership, so the link is
  shown to nobody (B40). The member goes on working at the server as before, and is invited again once mail is on.
- **On the wire** the answer keeps `mail: not_sent` and has `mailReason: relay_disabled` beside it. A server from before this shows
  what it shows for a mail that failed, with the link; for a member's refusal its general sentence, that nothing was sent. A
  cloud from before it names no reason, and the server shows the same.
- **The same proposal again** is answered as it was first, whichever way the switch went since: the row holds `mailOutcome:
  relay_disabled` from its insert. One that waited on the server while the switch went off is decided when it arrives.
- **The budget** (100 an hour, 500 a day) counts an invitation that was not mailed as it counted one whose mail failed.
- The Servers page says it under the switch, and the words of an invitation that waits say that the list shows whether its email went.

## The X of LGR Desktop asks before a cart is lost (2026-12-27, #1671)

The X on the LGR window destroyed it, and the X on the shell's own window destroyed it too as it went to the tray: a cart was gone with
no question, where a browser asks. The tray's *Quit* did the same.

- The page is asked to leave, as a browser asks it (#1669's way for a way back). A cart brings the page's own question: *stay* leaves
  the page, the cart and the bridge as they were, *leave* closes. A form asks nothing and keeps its edits under Pending changes, as when
  a browser's tab is closed. The forms that do not keep them there lose them with no word, as in a browser: the organisation's
  settings, an analytic account, the dialogs that record a payment or add a contact. With nothing in hand the window is gone in about 30 ms, measured on Windows.
- A page that does not answer (it hangs, its process is gone, an error page) keeps nobody: after 5 seconds the shell asks by itself, in
  the four languages, and yes closes. Whoever reads the page's question for a minute is not asked a second time: WebView2 disables the
  LGR window while its question stands, and the shell reads that.
- The shell's question belongs to its window. If that goes by another way meanwhile (the way back's *Close the LGR window*, *Set up*
  anew), the question goes too, what the person wished is carried out, and an answer never reaches a window opened since. An update
  ends the process, and the question with it.
  If the page wakes up and asks after all, its question takes the place of the shell's.
- Pressed again while a question stands: that question comes to the front, and the widest wish counts (the X, then *Quit*: it quits).
  Pressed right after *stay*: it asks again.
- During a sale's printing the cart still holds its lines, so the page asks. The X ends no printing: the bridge lives in the shell,
  which stays in the tray. *Quit* waits up to 10 seconds for a command in flight, as before.
- What ends without a person asks nobody, as before: an update or a way back that has its turn, a re-point, the end of the Windows
  session.
- **A word of the turn the server does not know.** A server that went back to 0.1.17 refuses `back_not_made`, and with it the whole
  report, and the shell said it again every 15 seconds. It is dropped now, said in the log, and the report goes again without it. A
  refusal for any other reason keeps the word, as before.

## *Release again* lets one other till with a printer try the version (2026-12-27, FR-20.128, #1672)

In a shop where every till has a fiscal printer, the first till took a version and went back, perhaps only because the power
went. An administrator pressed *Release again*, and nothing happened for good: the till that went back refuses the version, and
every other one waited for a printer proven under it, which no till could give. Only a newer version ended it, and the page
did not say so. Found by the review of the lab lane `till-check`.

- *Release again* begins the order afresh: one other till with a printer is the first, its way back kept; the rest wait for its
  turn, then for its printer. It goes back too: stopped again, and the next press lets the next one try.
- Never two unproven at once: a till that still runs the version, or began to install it and was not heard from since, holds the
  others after the press as before it. The record keeps the turns taken before the press, and loses none of them.
- A shell from before the turn, on a till with a printer, was given the version by its manifest whatever the others waited for.
  It waits as they do now.
- A first till named that failed is the first no more after the press: the others waited for it.
- The Desktops page says which till holds the others and what ends it, and which tills went back and do not take the version
  again by themselves, in the four languages.
- *Go on without it*, on a till silent at `started`, changes nothing here: that till runs the version, unproven.
- Its review's mends. The new first may be a till with a shell from before the turn, which says nothing when it installs: switched off
  before it reported, it held nobody after 20 minutes, and two tills could run the version unproven. Its hold counts now as an install
  begun. The same for a till whose turn was ended and that connects before it reports: its socket no longer counts as its report. A
  till below the oldest version accepted that went back holds the others no more. The page names a till that keeps no way back
  (`way_back_needed`), no longer names one that runs a newer version since, and says when to press *Release again*.

## A Windows server says who takes its address, and that a restart waits (2026-12-26, FR-20.130, B34, #1103)

**The requirement (FR-20.130):** a Windows server says that another machine had its LAN address when the computer started or the
address was set, as Windows' own check finds it, and that a fix to the system waits for a restart. Windows restarts the machine at night, inside the maintenance window, and the
server restarts nothing. What the server cannot read it says it cannot read.

- **The address watch** (`arp_windows.rs`) reads Windows' own detection every 30 s: the server's LAN address in the state
  Duplicate, and the conflict events of the System log and of the DHCP client's log since the boot. A look that hangs holds no
  stop of the service, and one that is overdue is said with when it began. A leased address that comes and goes while another
  machine holds it is one conflict, at the server's address throughout. It fills the same `state/address-conflict.json`, status, health frame and alarm as
  the Linux watch, and looks for an advert that makes the other machine a probable copy (`lan_clone::at_my_address`).
- **The night restart** (`night_restart_windows.rs`) says that a restart waits while Windows Update's or the servicing stack's key
  exists, since when, and whether the active hours Windows holds keep it in the window. Seven nights raise the alarm. A
  start that finds the machine restarted since records when, and whether that was in the window (`last`).
- **The MSI's first install and `lgr-server service install` write Windows' active hours** as the hours outside `UPDATE_WINDOW`, 18 at most, and turn off
  Windows' moving of them by use, as the Settings page's *Manually* does. A later MSI writes them anew when the window changed and they are still the server's own.
  Where Windows holds two settings of them that differ, the status says that it is not certain which it follows. Never over a policy; `NIGHT_RESTART=off` leaves them alone. On a server that runs already
  it no longer ends in an error.
- The Server status page, the Servers page and the Nodes page say it in words of their own on Windows, in the four languages. The
  Server status page and `lgr-server status` say that the address is not watched beside an old conflict too, and "another
  machine" where Windows names no MAC (`server-lines.ts`, `arp::status_line`).
- The Server status page says on Windows what Windows looked for and when, never that the address is watched
  (`serverStatus.addressByWindows`, `addressCheck.byWindows`): a claim of an address the server already holds is recorded
  nowhere on Windows, as a Windows 11 guest showed on 2026-12-26. A till that finds another device at the server's address is a
  ticket of its own, on LGR Desktop.
- After the second review: a virtual card's address taken at a start gives way to the conflict; with no address in use the page says
  only that; the hours to set are named where Windows holds none; the count of nights outlives a start of the server; a missing
  DHCP client's log is said as the one part not looked at; "since" of a conflict without a MAC begins anew after 15 minutes without it.
- Off Windows nothing changed.

## A way back that somebody asks, the hub's side (2026-12-26, FR-20.128, B57 step 3, #1288)

**The requirement (FR-20.128, its third part):** a till goes back to the version before because a person at it, or an administrator on the
Desktops page, asks for it, and so does a till whose printer failed its check after its turn was given back. It takes a turn as an
install does, one till at a time and never one that sells, and its rollout stops in the shop with the words of who asked. Built in
`till-turn-back.service.ts`; the wire is [the turn's protocol](../architecture/the-turn-protocol.md), "A way back that is asked".

- The turn is given at `asked`, not at `failed` as after a failed check: a `no` ends it, so of three tills sent back together one that
  begins to sell does not hold up the other two.
- The administrator's ask lies on the rollout's record of the version it goes back from, in the write that stops it, and not on the
  till's row: the ask and the stop can never come apart, and it stays on the server whose tills it is for.
- The page offers it only where the shell says what it can go back to (`wayBackTo`), as the shell's side does (below): a till with a
  shell from before that is offered nothing.
- A till that ran an older version again without a word (its server did not answer, and a person sent it back alone) was heard as
  nothing: it stayed among those that passed, and the next till took the version. So was `verdict: back` of a turn that an administrator
  had ended meanwhile. Both stop the rollout now.
- The hub cannot see a till go back alone from a version that never reached it, to a shell from before the turn.

**After its review (the same day):**

- "Go back" pressed during the till's own check, then *Not now*, left its turn at `failed` for ever: the check's pass was dropped, and
  no other till took any version until an administrator ended the turn. Such a turn keeps that its check has not failed.
- An ask could be neither withdrawn nor made again, and stopped a released rollout a week later. It can be withdrawn, and *Release
  again* ends it, with a dialog that says so.
- A way back whose installer never ran kept the till's printer refused until an administrator came: it says `back_not_made`, and sells.
- One press stopped the rollout again each time it was given its turn. It stops it once; the page says at which till and when.
- A turn to go back that ran out left the till's check unacknowledged for ever; a process that stopped between the report and what it
  meant lost the stop; a report that came late, of a shell that numbers none, made one; a press given up waited on the page for ever.
- After its second review: *Release again* between a way back not made and the check that passed left every other till with a printer
  waiting; a verdict said while a yes was being made was acknowledged and lost; a till whose org had moved to another server heard
  `busy` for ever; the page showed the shell's codes. A turn an administrator ended at `started`, its check passed later, still counts
  for nobody, as ruled in #1476.

## The hub hears the check after an update (2026-12-26, FR-20.128, B57, #1288)

**The requirement (FR-20.128):** after its update a till's shell checks its page, its device's link and its printer, and says
what it found; the hub keeps it, shows it on the Desktops page with its reasons, and lets the next till go, or not, by it. This
is the hub's side; a till whose shell is from before its own side of it (below) is served as before but for the third point.

- `updateCheck` on the shell's report, acknowledged by its id once stored: `proven`, `back` (a check failed: the rollout stops),
  `printer_owed` (the turn passes on; a till with a device waits until a printer in the shop answers under the version) and `held` (the check could
  not be made: no till takes the version until that check passes, or an admin chooses *Go on without it*).
- The Desktops page says for each till what its check found and why, and which till holds the rollout, in the four languages.
- **A till updated from a shell from before the turn no longer passes at its first report**, but by its check, or 5 minutes
  later where its version makes none. The report proved only that the version starts: the next till could take a
  version whose check then failed. A till that says its check is under way (`updateTrial`) is waited for 16 minutes at most.
- **A check that never comes holds the rollout** (mend 1): a till that said `updateTrial` and gave no verdict in its 16 minutes
  counted as passed, though a version that cuts the till off from its server never says one. The page says `silent`, with *Go on
  without it* and *Stop*.
- **A way back to a shell from before the turn ends by its report** (mend 1). It says no word of its turn, so its devices stayed
  refused, and the other tills at `turn_held`, until an admin ended the turn and released the devices. A shell that numbers
  its reports gets 2 minutes first: it may be silent because its installer still runs.
- ***Go on without it* lets the next till with a printer go too** (mend 1): in a shop where every till has one, the till gone on
  without kept the others at `printer_unproven` for good, and no button changed it.
- A till with several devices says its check of each by its name.
- Left for the changes after it: the shell's own checks, the hub's status read after every registration ([built](fiscal.md), for an Eltrade alone), and
  the way back asked by an admin or a person at the till.

## What the turn's review found: held devices, a move on its way, lgrai.app (2026-12-25, FR-20 B56, #1287)

A reviewer in a fresh session looked for a path on which the turn's rules break, and showed each by a test.

- **A device taken off a till stayed on its bridge**, and the hub's yes asked only about the devices the till is assigned. So a
  till could install in the middle of a receipt on a printer just given to another, and a sale after the yes still printed
  through it. The yes, and "does this till sell", now count what the till's bridges hold (`till-bridges.service.ts`), and the
  bridge is let go, at once or as soon as the receipt or the command on it has ended (`fiscal-bridge-device.ts#letGoNotOurs`,
  the rule of a moved organisation, #1222). The admin is answered at once; the Desktops page says that the device is still
  connected there. The next till's shell is told it is in use, and tries again until it gets it. A shell reads which devices
  it carries at its start, as before: one that was just given a device opens it after its next start, and the Desktops page
  says so where devices are assigned.
- **A device taken off a till and given back** (the second review): the bridge was let go with `device_not_assigned`, on which
  every shell (0.1.17, 0.1.18) gives the device up until LGR Desktop is started again, so the till had no printer. It is told
  `device_taken_off` now, which no shell knows and each tries again: after 2 to 32 s, then once a minute. Until its shell is
  started again such a till costs the hub some 1 440 tries a day, each 5 reads and one write of a used credential, and one line in the log.
  Mended in the hub alone. A till's revocation is final as before.
- **A sale while the bridge is on its way out** was told that the device is "connected to another server process". It reads
  that the printer is being taken off this till or its connection is changing (`fiscal_device_changing`), in the four languages.
- **An organisation freezing for a move vanished from the gate** of the server's own update, with its open sessions and its
  till in its turn, though its tills sell and install there until the move is done. The gate's reads go by `hubScope` now, which
  asks for both states in one query.
- **lgrai.app told a till to install by itself while its organisation lived on its own server**, so a till there and a till on
  the server could install at once, and a version stopped on the server was still handed out (#1507's second point). It is
  told `home_elsewhere` now, which every shell of the turn takes as "not now", and an older shell gets nothing to install.
- **The night's restart for libraries asks for a till in its turn** as the update's gate does (`night_restart.rs#decide`).
- Ruled known limits, in the design page's rows 71 and 84: a new version put on by a shell from before the turn that dies
  before its window comes up, and a server clock that steps forward in the minutes of an install; and an install that lasts
  longer than a whole move of its organisation.
- No desktop release and no migration is needed. Tests: `integration/till-turn-bridges.flow`; `night_restart.rs`'s own.

## No till's update yes between a document's door and its print (#1545)

The door looked at the turn, then the document was written, then the print took the device's turn and looked again. A yes
given between the two refused the print: a sale 200, paid, with no receipt; an invoice issued and unpaid. The door marks
the device as having a document on its way (`fiscal/device-turn.ts#documentOnItsWay`) until the request's end, and the
second question is answered `receipt_open` meanwhile. `till-turn-gap.flow.test.ts` asks it in that gap on each of the
eight paths that owe a receipt. A browser's till sends its printer the same commands and gets the same answers.

**The question's own note refused it too** (2026-12-30, #1845). The hub writes on its record that it asks before it asks the process that
holds the device, so that nothing new begins there. A sale past its door that reached its print in that tenth of a second met the note: paid,
its receipt refused as "the till is updating", and the question answered `receipt_open` because of that very sale. 17 of 150 rounds aimed at
the moment did it with the question of a till with no turn, 20 of 150 with a turn's; 0 of 300 each since. The document now waits in the device's
turn until the question is over (20 seconds at most, `ASKING_WAIT_MS`) and prints when nothing refuses. It does not print over the question,
because with more than one API process that question may still become a yes (a bridge away for a moment): then it is refused, as before.
A part of a question that is over, left in the process that holds the device, holds it back the same way and refuses it no more.

**And the shell of 0.1.18 hears later than the record** (2026-12-30, #1845). That shell carries no command from the moment it sends its second
question until it hears the answer (later ones do, #1540); the receipt went out within 50 ms of the record being free. The "0 of 300" above
holds for the later shells. With a simulated shell of 0.1.18, on the eight paths that owe a receipt, receipts printed of 8, in two runs:

| The answer reaches the shell after | 0 ms | 40 ms | 150 ms | 400 ms | 2 s |
|---|---|---|---|---|---|
| before | 8, 5 | 8, 8 | 3, 4 | 0, 0 | 0, 0 |
| now | 8, 8 | 8, 8 | 8, 8 | 8, 8 | 8, 8 |

Its refusal is the fact that says it has not heard: `till_updating`, answered before anything reaches the port (`desktop-v0.1.18`,
`bridge.rs#relay`; no other place in it says so). The same frame goes out again every 50 ms until the shell takes it, for a document its door let
through and inside the turn's one wait of 20 seconds (`throughTill`), also between two commands of a receipt that had begun when the question was
sent. After any other failure nothing is repeated that was not before. The device's row is not marked "error" by it, which was so for sales and
stornos. A day with no update reads and waits nothing more. What it costs: at a 0.1.18 whose printer stays shut while the hub refuses nothing, the
cashier is told after 20 seconds, not at once.

## The till's printer and the hub's sale never disagree (#1540), a turn that installed nothing asks for no proof (#1541)

Found by the two-till field run `b56j` (2026-12-22, server 0.1.17). A till had its yes, installed nothing, and its
`give_back` was lost. The hub took the turn back after 2 minutes and sold; the shell kept its printer shut until that word
was answered. The sale was booked with no receipt, and the page blamed the line's speed. Now a sealed yes refuses the
till's devices until the till is heard (`till-turn-shut.ts`), the shell opens its printer before it says its word, and by
itself 105 seconds after the yes, and `give_back` goes on the bridge's ping too, the link the receipts take. The same run
left every till with a device at `printer_unproven`: `deviceTillTook` stayed set by an install that never ran. The record
now keeps who began (`deviceTook`), and a turn given back takes itself off.

A fresh review of it found three more. The shell refused every new command while its second question was asked, so a receipt
begun in the notice lost the rest of its commands: it refuses nothing then now, the hub's yes does. A yes the shell never
heard, then a restart with automatic updates off, left the till refused for good: the turn is on disk at `asked` before the
question goes. A late copy of the first question freed a yes that was heard: the questions are numbered. And past the 2
minutes the cashier reads what to do, in the four languages, instead of "try again in a minute" for ever.

A second one found two more yeses nobody keeps: a word decided on Saturday was dropped by its age on Monday, before it was
said once (no age ends a word now), and a first question answered `not_offered` left its own turn at `asked`, which a late
second question then sealed. A till stuck at `installing` reads what to do past the 2 minutes too.

## The server package (FR-20.25/FR-20.26, plan step P0b-9)

What a master runs: `bun run build && bun run build:server && bun run check:package` →
`dist/lgr-server/` = `server-manifest.json` (commit, Bun, every file's sha256, no build clock) +
`app/server.js` + `app/migrate.js` + `app/scripts/<name>.js` (`SCRIPT_ALLOW_LIST`) + `ui/<module>/`.
Run it with `LGR_UI_ROOT=<package>/ui`. Shared definitions: `scripts/lib/server-package.ts`. CI builds,
checks, boots (`integration/server-package.flow.test.ts` with `LGR_SERVER_PACKAGE`) and rebuilds it
(identical manifest). `check-package.ts` refuses an unlisted/changed file, an ignored path, `.secrets/`,
a seal key, `.env*`, a cloud secret name (in a bundle: one given a VALUE), another origin in a built
SPA (AC 66), a packaged script whose import graph touches `Invoice`/`POSTransaction`/`CashOrder`
(AC 67), and a bundle with NODE_ENV inlined.
- ⚠ **`Bun.build` inlines `process.env.NODE_ENV` as "development"**, even with `env: 'disable'`: every
  production guard compiles to false (the bundle STARTED with no `JWT_SECRET`). Server code is only ever
  bundled through `serverBuildOptions()`, which defines it to itself.
- ⚠ **A bundle has nothing beside the source.** An asset is IMPORTED: CSS/text `with { type: 'text' }`,
  a binary `with { type: 'file' }` resolved against `import.meta.dir` (relative once bundled), data as a
  JSON import. Never `readFileSync(new URL('../x', import.meta.url))` or `createRequire().resolve()`:
  every PDF failed with ENOENT on `assets/markdown.css`. One file cannot be imported as text AND as code
  in one bundle ("No matching export").
- **lgrai.app's analytics tag is added by the server** to the portal shell, on `global` only
  (`spa-fallback.ts#portalShellFor`); `portal-ui/index.html` carries no origin, so no build does. Swagger
  (its page loads Scalar from a CDN) is served on `global` only. Both are AC 66: a master serves no
  third-party script. (Since S-11, 2026-11-23, global serves it in production only with
  `SWAGGER_ENABLED=true`: `api/src/api-docs.ts`.)
- The static plugins are **awaited** before `listen`: unawaited, every asset answered 404 for ~180 ms
  after `/api/health` said ready.
- `bun build --compile --target=bun-windows-x64-baseline` (2026-10-24 spike): one 127 MB executable,
  booted from an empty directory, served the SPAs, signed in and printed an invoice. Chrome and the
  fonts are not in the package yet (P1).
- The same spike on Linux (2026-12-06, `scripts/compile-spike.ts`, run by
  `.github/workflows/compile-spike.yml` on Ubuntu 22.04 with Bun 1.4.4), this time beside the
  package under the runner's Bun (the release the package pins; a package carries the x64 baseline
  build of it), both asked the same questions from the same database, web app and PDF browser. The
  first of two runs:

  | | the package, under the runner's Bun | `--compile --target=bun-linux-x64-baseline` |
  |---|---|---|
  | Size | 107.3 MB runtime + 13.1 MB server entry | one executable, 122.3 MB |
  | Refuses production without its signing secret | yes | yes |
  | Health route answers after (3 starts) | 1047, 1085, 1078 ms | 1006, 948, 1003 ms |
  | Serves the web app, signs in, prints an invoice | yes | yes |

  It compiled in 1.4 s. Started from an empty directory, it boots, serves the web app, signs in and
  prints an invoice as a plain API with its migrations off; a master's own start (the supervisor
  starts the API with the master role and its migrations on) was not asked. Server against server
  there is no saving: the executable carries the server entry only and weighs 122.3 MB (122.4 MB in
  the next run) against 107.3 + 13.1 MB of runtime and server entry, and the migrate entry and the
  scripts would still stand beside it. The mean of its starts was 84 ms lower in that run (986 ms
  against the package's 1070) and 41 ms lower in the next (719 against 760 ms). **Not adopted: the
  decision of P1-7 stands**, a pinned runtime beside an allow-listed bundle. It does not make a
  master one file: the web app, mongod and the PDF browser stand beside the executable either way.
  What it costs is the check a package gets today. `server-manifest.json` names every file with its
  sha256, `check:package` reads each of them, and CI rebuilds the package and compares the
  manifests; an executable is one file that none of those checks can look into. The spike stays
  runnable (a dispatch of its workflow, which fails when either form stops short) for the day one
  of those two sides changes.
- The Linux package DEPENDS on `fonts-dejavu-core` and `fonts-liberation` since 2026-12-06 (they
  were recommended). What that changed is smaller than it sounds, and the release job's install
  test was written twice to find out, then a third time to hold it.
  ⚠ A test that only prints a Cyrillic page passes without the font dependencies: fontconfig brings
  DejaVu Sans by itself, first in its own list of alternative fonts, so a clean 22.04 or 24.04
  installed without recommended packages still printed the page in the right face. What such an
  install lacked was Liberation, and a machine that already holds another font of fontconfig's list
  (FreeFont, URW, Noto) keeps that one and prints the documents in its face. Asking for both
  packages by name after the install does not settle it either: that `dpkg -s` loop cannot fail for
  DejaVu (the run without the fix found it installed on 22.04 and stopped at Liberation). So each
  check of the install test holds one thing. The package's control data, read with `dpkg-deb -f`
  before the install, holds both names: Depends names each as a package of its own, and there is no
  Recommends. The `dpkg -s` loop after the install holds Liberation in these containers. The page
  read-back holds that a Cyrillic page prints with its text, in an embedded DejaVu Sans or
  Liberation Sans.

## The two-node harness (FR-20 plan Part F.2, step T-1)

`packages/tests/src/two-node/harness.ts` boots a `global` and a `master`, each its own process on its
own `MongoMemoryReplSet` with its own keys and no schedulers. Between them sit `chaos-proxy.ts`
(`drop` · `blackhole` · `down`/`up` · `delay` · `throttle` · `flapAt`, raw TCP) and `tls-front.ts`
(TLS/WSS terminator; a test CA minted per run by `openssl`, so no key is ever committed). The
master's side reaches global at `uplinkUrl` with the run's CA. With `LGR_SERVER_PACKAGE` both nodes
run the package. `two-node.test.ts` runs only with `LGR_TWO_NODE=1` (CI, after the package is built).
- ⚠ WebSocket close codes 1005/1006/1015 are only ever REPORTED: passing one to `close()` throws, and
  in the front's close handler that broke the next upgrade. `tls-front.ts#sendable` maps them.
- ⚠ Lifting a blackhole closes the connections that went silent, or a client's pooled connection
  hangs its next request: a blackholed TCP connection is dead to its client.

## The synthetic field-test org (FR-20.112/113, plan step T-2)

A throwaway instance gets its data from `scripts/seed-fieldtest.ts` and nothing else (AC 45):
`bun run scripts/seed-fieldtest.ts --org lgr-fieldtest-<name> --seed <n> --preset small|regal --server <url> --execute`.
- It writes only into `lgr-fieldtest` / `lgr-fieldtest-<name>` (exit 2 otherwise), nothing without
  `--execute`, and over an existing org only with `--replace`. The admin is `admin` with
  `FIELDTEST_ADMIN_PASSWORD`, or a generated password in `.secrets/fieldtest-<org>.password`.
- Phase 1 (MONGODB_URI): the org through `register()`, then warehouse, categories, tags, products and
  contacts in bulk, ids from the seed (`scripts/lib/fieldtest-data.ts`, import-pure). Phase 2
  (`--server`): receipts confirmed, then invoices issued, through the API, so numbering, stock and
  dispatch are the server's. Phase 3: the server's own invoice PDFs and Excel exports, uploaded.
- `regal` is regal-pz's shape: 23k Cyrillic fastener products tagged as `assign-din-tags` tags them,
  2k contacts, 350 receipts + 550 invoices (900 movements), 1.5k files. `small` takes ~11 s.
- ⚠ Nothing real: names from word lists, ЕИКs with a deliberately WRONG check digit, every e-mail
  under `.invalid`. A new org has no accounting defaults (`settings.accounting`), so the event
  handlers journal nothing: no entries, as for an org that only invoices.
- `scripts/data-scan.ts`: `--export` against production (native driver, so no index builds) lists
  every org but the synthetic ones (field-test, `acme-corp`, `beta-inc`); `--denylist <file>` against
  a throwaway refuses on any of their ids (as ObjectIds or inside strings) or slugs (as words).
  ⚠ The DEMO seed creates an org with the slug `regal`, a real customer's: never run it on a
  throwaway, the scan rightly flags it.

## The API behind the supervisor (FR-20 plan step P1-3)

On a master the API answers the supervisor alone (`api/src/front/`). The supervisor sets
`LGR_FRONT_SECRET` (per boot, ≥ 32 characters), `LGR_FRONT_HOSTS` and `LGR_CONTROL_SOCKET`. With no
secret (global, a developer's machine, the tests) the front checks are off, and no `X-LGR-*` header
is ever read as a stamp.
- **`frontRefusal`** runs in the root app's `onRequest`: before routing, and for WebSocket upgrades
  too (Elysia 1.4.30 refuses an upgrade from there). In order:
  - the front secret (`x-lgr-front`, constant time), else 403;
  - `Host` on the list, else 403. Any IP literal and `localhost` are on it, since DNS rebinding
    always arrives under a name;
  - the source stamp, `x-lgr-source` ∈ `lan | tunnel | console`, else 403.
- **On EVERY master, front or not:**
  - `/internal/*` and `/api/setup/*` answer 404 over HTTP, matched on the normalized path (decoded,
    lowercased, single slashes, no trailing slash);
  - the three routes that create an org (`POST /api/auth/register`, `POST /api/auth/orgs`,
    `POST /api/oauth/pending/register`) answer 404 unless `source=console` (FR-20.18).
  - ⚠ A registration stamped `console` on a master makes the founder ACTIVE, with no activation
    mail (FR-20.17, #350). The console exists only during setup, on loopback, behind the one-time
    token. An invite through it still needs the email. Gated on `nodeRole() === 'master'` AND
    `frontSource()`, which is `undefined` with no front, so a forged header on global does nothing.
- **Setup is the supervisor's** (`packages/server/src/setup.rs`, its page `setup_page.html`, served
  at `/__lgr/setup/app` on the console, never by the API). It chooses the link level, opens the LAN,
  sets the backup copy, then writes `state/setup-complete`, which closes the console and opens the
  tunnel. Its choices live in `state/setup.json`, UNDER `config/api.env` (the operator's line wins,
  and setup never edits that file). It applies them by restarting the supervisor IN ITS OWN PROCESS
  (`supervisor::RELOAD`), so the service manager counts no restart (#369). The control socket's
  `GET /setup` tells it which orgs are homed here (their owners become `BACKUP_SYS_ADMINS`) and how
  many desktops are paired. `lgr-server setup reset` reopens it with a new token.
  - ⚠ A console session is derived from the token (`front::setup_session`) so that it survives
    that restart. Never the token itself in the cookie.
  - ⚠ Never run `cargo fmt` in `packages/server`. There is no rustfmt config, CI runs only clippy,
    and the crate is written in long lines: fmt rewrites all 36 files.
- **`source=lan` needs a paired desktop:** `X-LGR-Desktop-Token`, verified and then re-read through
  `loadActiveDesktop`, so a revocation takes effect at once.
  - Exempt: `GET /api/health` and `POST /api/desktop/v1/{enroll,token}`, matched EXACTLY. A variant
    such as `/api/health/` is gated: an exemption fails closed.
  - ⚠ This is the one `X-LGR-*` header the LAN ingress carries over from the client. It is a
    credential the API verifies, never a stamp it trusts.
- **`clientIp()` behind the front** returns `x-lgr-client-ip` only. There is no nginx in front of a
  master, so `X-Real-IP` and `X-Forwarded-For` are the client's own text.
- **Every audit entry says where it came from (FR-20.48)**, so an auditor can tell a till from a
  remote session. The field is `AuditLog.via`:
  - `lan:<desktopId>`: a till, by its credential;
  - `lan`: the shop's network without a credential;
  - `tunnel`: the org's address;
  - `loopback`: the console, and the server's own work (a tick, or a job outside any request).

  How it is set:
  - `requestVia` (`front-guard.ts`) derives it, and `api.ts`'s synchronous `onTransform` puts it
    in the request context.
  - `auditDoc` stamps it on every entry, so none of the ~240 call sites changed.
  - A socket's own event has no request context, so it passes `via` itself (the fiscal bridge's
    takeover).
  - lgrai.app records none.
  - The audit page names the till (`viaDesktop`; strings `admin.via.*` ×4).
- **The control socket** (`control-socket.ts`): HTTP over AF_UNIX (`Bun.serve({ unix })`), and every
  request carries the front secret.
  - `GET /status`: schedulers, `fiscalInFlight`, `posOpen`, requests and sockets in flight.
  - `GET /setup`: the orgs homed here with owner and admins (addresses and an active flag only), and
    the paired desktops. For setup's console.
  - `POST /stop`.
  - ⚠ Bun 1.4.4 on Windows serves HTTP on an AF_UNIX path, but not on a named pipe (ENOENT). A
    path longer than 108 bytes fails with ENAMETOOLONG.
- **One graceful stop** (`graceful-stop.ts`), for SIGTERM, SIGINT and the socket alike:
  1. stop listening, but keep the open WebSockets (a receipt printing through a bridge needs its
     socket);
  2. halt the schedulers;
  3. wait up to `LGR_STOP_WAIT_MS` (25 s) for the fiscal operations and the requests in flight;
  4. disconnect the devices;
  5. exit 0.

  ⚠ On Windows, CTRL_BREAK ends Bun at once with `0xC000013A` and runs no handler. Under the
  supervisor, the socket is the only graceful stop.
- **Fiscal in flight** (`fiscal/in-flight.ts`):
  - `getPrinter()` hands out a counted view of the printer: one per printer, stable across calls,
    and NOT the object that was registered;
  - a POS sale's and a storno's whole print sequence is one `fiscalOperation`, so a stop never lands
    between "open receipt" and "close receipt".

## The supervisor, `lgr-server` (FR-20 plan step P1-1)

`packages/server` (Rust, own `Cargo.lock`, toolchain 1.98) is what a master runs: it starts the
API from the server package (`<home>/package/app/server.js` under `<home>/bin/bun` or `bun`), keeps it
up, and answers a local control channel. `lgr-server run` (foreground) · `service install|uninstall|run`
· `status [--json]` · `restart <child>` · `stop` · `diagnostics` · `run-script <name>` (only what the
package manifest's `scripts` lists) · `setup-token`. `backup now` and `update-helper` answer "not
yet" (exit 2) until P1-9 / P1-8.
- **Backoff** (`backoff.rs`, roomler's numbers): 2 s doubling to 60 s, reset after 30 s up. Exit
  **7** (configuration) and **8** (refused on purpose) are never retried, by it or by systemd
  (`RestartPreventExitStatus=7 8`); a clean `0` is a failure like any other.
- ⚠ **The API's port is its own, and is looked at before each start** (#1642, `supervisor.rs#take_a_free_port`): the handover tests
  went red once (#1639, two supervisors on one runner), a sale answered 403 `front_required`. Both had picked one port, and Elysia opens
  a port to be shared unless it is told `reusePort: false`: both APIs started, and each got a part of the requests (40 split 22 to 18). The
  same on Windows. Now an API that finds its port taken exits 1, and its keeper looks before each start: a port that another program
  has is left for a free one, said to who serves and to the ingresses' way, or the ladder would try the same one for ever.
  port-RV14 found that Windows says "permission denied" of a port held on every address, which the look took for free; that a look that
  listens lets a waiting request in; and that the program on the port before can have read the secret, so a moved API has another. An exclusive
  port is free again at once after an API is killed with requests under way (60 of 60, both systems).
- **The API's environment is built, never inherited** (`config.rs`): OS basics, then `HOST`/`PORT`
  /`UPLOAD_DIR` defaults, then `<data>/config/api.env`, then the API's own keys
  (`<data>/keys/api-secrets.env`, made on first boot, never rotated here), then what nobody
  overrides: `NODE_ENV=production`, `LGR_NODE_ROLE=master`, `LGR_UI_ROOT`. A master never gets the
  cloud's secrets (D-12).
- **Children run in a Job Object (Windows) / their own session (Unix)**, so Chrome's helpers die with
  the API. ⚠ A test child must die of an ordinary stop: `ping` takes Ctrl+Break as "print
  statistics" and carries on (the tests re-run their own binary as `child_sleeps`).
- **Stopping (FR-20.23):** the ingresses close first, then the children stop in REVERSE start order,
  each fully before the next — the API while its database still answers, `mongod` last. Each says
  how it is asked (`child::Stop`) and how long it has (`ChildSpec::grace`):
  - the API through its control socket (`POST /stop`, P1-3), with its own `LGR_STOP_WAIT_MS` + 15 s,
    since it waits for a receipt in flight;
  - `mongod` through its own `shutdown` command as its administrator, with 30 s for its last
    checkpoint.

  Both are clean on every OS, console or not, and a signal is the fallback. ⚠ Under the SCM there is
  no console, so CTRL_BREAK cannot be sent and that fallback is the job, at once. Stopping
  everything at once let `mongod` go first, under the API's last writes.
- **Control channel** (`ipc.rs`): NDJSON over `\\.\pipe\lgr-server` (a pool of 4, the first
  `first_pipe_instance`, so a squatter or a second supervisor stops it: exit 8) or
  `/run/lgr-server/control.sock` (0600; systemd's `RuntimeDirectory=`). Admins and the service only.
- **Data** (FR-20.14): `%ProgramData%\LGR`, `/var/lib/lgr`, `/Library/Application Support/LGR`,
  readable by the service and administrators only (Windows: inheritance removed, the service,
  SYSTEM and Administrators granted by SID). Windows service: `LGRServer` as `NT SERVICE\LGRServer`,
  recovery 5/30/60 s, 24 h reset. Linux: `lgr-server.service`, `User=lgr`. macOS: LaunchDaemon
  `ai.lgrai.server` as `_lgrserver` (P1-7 creates the user).
- **State survives a power cut** (`config::write_durable`, 2026-10-28): every file the supervisor
  keeps in `state/` and `keys/` is written as `<name>.tmp`, given its mode, flushed, renamed over,
  and on Unix the directory flushed too. `write_private` is that with 0600.
  - ⚠ A bare tmp + rename survives a crash, not a power cut. ext4 (delayed allocation) and NTFS put
    the rename on disk before the data, so a cut seconds after a first start left an empty
    `node.json` or a half `api-secrets.env`, and either is exit 7 for good.
  - New state goes through `write_durable`.
- **Another machine with this server's address** (#356, `arp.rs`, Linux): RFC 5227 probes for
  `certs::lan_ip`, plus every ARP packet on its interface. A sender MAC that is none of this
  machine's, naming this address, is a conflict.
  - It goes in `state/address-conflict.json` and the status, NEVER `clone.json`. That one locks legal
    numbering, and only the TLS proof may write it.
  - Detection only: the supervisor never announces the address.
  - ⚠ **A copy at THIS address is read off the wire** (#380, `mdns_wire.rs`).
    - Its mDNS comes from this machine's own address, which the kernel drops as a martian
      (`accept_local=0`) before any socket of the IP stack. `advert::browse` can never hear it.
    - A second packet socket reads it: IPv4 UDP to 5353, with a BPF filter attached BEFORE the bind.
      An advert is kept only from the MAC that claims the address over ARP, and naming this node from
      another start, it makes the conflict `probableClone`.
    - A new conflict makes the DNS-SD advert announce again (`advert::announce_again`, mdns-sd's
      re-`register`). A copy never hears a query from here (martian both ways), so only an
      announcement tells it who this server is.
    - ⚠ The veth tests need `lo` up in the far namespace. mdns-sd binds its signal socket on
      127.0.0.1, and does not start without it.
  - The conflict rides in the health frame (`address`). lgrai.app raises `address_conflict` while it
    was seen in the last 15 minutes (`node-alarms.ts`, `detail: probable_clone`), and the master's own
    status page shows it.
  - ⚠ `CAP_NET_RAW` is a FILE capability of the binary, never the unit's. Root writes it as it
    installs a version or a home (`arp::grant_file_capability`, in `install_bundle_checked` and
    `service install`).
    - ⚠ The INSTALLING version writes it. A 0.1.5 installed by 0.1.4's `update apply` or helper has
      none. Applying the same bundle again with its own `update apply` writes it
      (`Installed::Already`, no switch, no restart), and the watch comes on at the next start.
    - Children are other files and inherit nothing, and a rollback to a version from before it runs
      no watch rather than a wider one.
    - ⚠ It is `cap_net_raw=p`, NEVER `+ep`: with the effective flag the kernel refuses to EXECUTE the
      binary wherever the bounding set lacks `CAP_NET_RAW` (a pod that drops ALL, `--cap-drop
      NET_RAW`), so the server would not start at all.
    - The supervisor raises it, opens the socket once per process (a `OnceLock`, for every start in
      the process), and drops it at the top of `run_supervisor_blocking`, before the runtime has a
      thread.
    - `NoNewPrivileges=`, or a directive that implies it, turns it off: the unit test refuses those.
- **The update helper watches a switch for CRASHES, never restarts** (`helper.rs` `Watch`, #369, 0.1.4).
  - Linux counts systemd's `NRestarts`. A `systemctl restart` (an administrator's, or needrestart's after
    every library unattended-upgrades installs on Ubuntu) never moves it.
  - Windows counts a process only when it was seen STOPPED with an error, which the SCM's recovery
    (5/30/60 s) holds long enough for a once-a-second look. Never "an orderly stop was seen": our stop
    lasts about a second and is easy to miss.
  - Before #369 any new PID counted. The first update lane lost a good 0.1.3 to needrestart, and it
    was then never switched to again on that machine.
  - ⚠ The helper runs the LAST KNOWN GOOD version, never the one it watches. A fix to the helper
    guards only switches made after it is the last known good version: the lanes proved #369 with a
    test-only 0.1.5 over 0.1.4.
- **"Clean" is the API SERVING, by its own account** (`helper.rs` `health_from`, 0.1.4).
  - It reads `api.ok` and `api.uptimeSecs` from the API's `/status` over its control socket, which
    exists only once the API serves. It never reads whether the API child's process runs.
  - The first 0.1.4 rollback lane's helper reported "the previous version runs" while that API sat
    behind a migration lock, alive and serving nothing. A version whose API never answers is now
    never confirmed: it reaches the 20-minute deadline instead.
- **A library a security update replaced runs from a restart IN PLACE, at night** (`night_restart.rs`, #370).
  - The .deb's conffile `/etc/needrestart/conf.d/lgr-server.conf` tells needrestart never to restart
    lgr-server.
  - Instead, the supervisor finds deleted executable mappings under `/usr`, `/lib` and `/lib64` in itself and
    every process under it. Inside `UPDATE_WINDOW` (no till session, no fiscal command, no watched switch,
    once a night) it stops its children as a service stop does and execs itself.
  - ⚠ It execs `/proc/self/exe`, NEVER `current`. A version a package switched to must run from the
    service's next START, where the update helper watches it.
  - The main PID stays, so `NRestarts` never moves. The unit's user `lgr` may not `systemctl restart`
    anything.
  - **Seven nights kept out by open tills raise an alarm** (#373, `Blocked`, the update gate's
    `ALARM_WINDOWS`).
    - Only a till, a fiscal command or an API that cannot say (`Decision::Busy`) counts its night.
    - It shows as `blockedNights`/`alarm` in the status, in the health frame (`nightRestart`), on the
      master's status page and on the server's row on lgrai.app, plus one WARN.
- **`mongod` (P1-2, FR-20.15, `mongod.rs`):** started first, on 127.0.0.1 only (port 27118, never
  27017, which another MongoDB may own), `--replSet rs0`, `--keyFile keys/mongo.keyfile`, cache
  0.5/1/2 GB by RAM (<8 / <16 / more GB), oplog 2 GB. The API is listed `pending` until the
  bootstrap returns its URI. `MONGODB_URI` in `config/api.env` means "my own database": no `mongod`.
  - ⚠ The bootstrap is idempotent and crash-safe: the passwords go into `keys/mongo.env` BEFORE the
    users exist, then `replSetInitiate` + the admin user via the localhost exception, then the API's
    user as admin. Users that `keys/mongo.env` does not open (keys lost or replaced) are a REFUSAL,
    exit 8, never a reset: only restoring the keys brings the data back.
  - ⚠ mongod exits 1 at once, saying so only on its console, when its `--logpath` directory is
    missing. Its console goes to `logs/mongod.console.log`.
- **Preflight (FR-20.13, `preflight.rs`, `lgr-server preflight`):** AVX (or ARMv8.2-A, `dpb`), ≥ 4 GB
  RAM, ≥ 20 GB free, a local fixed disk (no UNC, mapped share, removable, RAM disk, NFS/SMB/FUSE,
  tmpfs, roaming profile), and on Windows the VC++ runtime. The supervisor runs it before starting
  anything: a failure is exit 7, with each reason in words.
- **The front (P1-3b, FR-20.16, `front.rs`), made at every boot:**
  - the front secret, kept in memory and given to the API in its environment;
  - the API's loopback port, picked free;
  - the control socket, `<data>/run/api.sock`. AF_UNIX on every OS, so a data path that makes it
    longer than 100 bytes is exit 7;
  - the names `Host` may carry: the machine's, `<machine>.local` and `LGR_LAN_NAMES`.

  The API's `HOST` (127.0.0.1) and `PORT` are forced: the API answers the supervisor alone (see "The
  API behind the supervisor"). `control.rs` talks HTTP over the socket, through `uds_windows` on
  Windows, where tokio has no AF_UNIX client.
- **Ingresses (`ingress.rs`, hyper 1):**
  - each strips the client's `X-LGR-*`, its hop-by-hop headers and the forwarding headers a client
    can write (`X-Real-IP`, `X-Forwarded-*`, `Forwarded`);
  - each stamps the secret, the source, the peer's address and `X-Forwarded-Proto`;
  - the only client header carried over is the LAN's `X-LGR-Desktop-Token`;
  - a WebSocket upgrade becomes a byte pipe after the API's 101, and an API that is down is 502.
- **The setup console (FR-20.18):** `127.0.0.1:SETUP_PORT` (4480), only until `state/setup-complete`
  exists, then it closes itself. It answers its own address in `Host` only.
  - `lgr-server setup-token` prints `http://127.0.0.1:4480/__lgr/setup#<token>`
    (`keys/setup-token`). It is made on first use, so it works before the first start.
  - The page trades the fragment's token for an `HttpOnly; SameSite=Strict` cookie `lgr_setup`,
    which is stripped before the API sees the request.
  - ⚠ Cookies ignore ports: any other server on 127.0.0.1 receives `lgr_setup` too. That is
    acceptable for a session that only opens setup on loopback, never for a longer-lived credential.
- **The LAN ingress (P1-3c, FR-20.30, `certs.rs`):** HTTPS on `0.0.0.0:LAN_PORT` (4443), only with
  `LAN_INGRESS=on`: a master with no desktops opens nothing on the LAN.
  - It serves the master's own certificate: a CA made once at first start, ECDSA P-256 for 20 years
    (`keys/lan-ca.*`, what desktops pin, so never replaced here), signing a server certificate for
    397 days (`keys/lan-server.*`).
  - The server certificate names the machine, `<machine>.local`, `LGR_LAN_NAMES`, every LAN
    address, `localhost`, 127.0.0.1 and ::1. Every 60 s it is re-issued if those names changed
    (DHCP), and 30 days before it expires; the next handshake serves the new one.
  - The CA's name derives from its own key (the digest's first 6 bytes, hex), so later certificates
    are signed from the key alone. rcgen, rustls and ring throughout: never aws-lc-rs, which needs cmake.
  - ⚠ A port the bind cannot get is a loud error, never a fatal one: the console and the API stay
    up for whoever fixes it. On Windows, PID 4 (System, http.sys reservations) can hold a port.
- **Pairing (P1-6a, FR-20.29) is FR-14's enrollment, against the master.** The fingerprint has ONE
  written form, `sha256:<base64url of the CA SPKI's SHA-256>`, everywhere.
  - With the LAN ingress open, the API is given `LGR_LAN_URL` and `LGR_LAN_CA_FINGERPRINT`.
    `LGR_LAN_URL` is the default route's source address (`certs::default_route_v4`, a UDP `connect`
    that sends nothing). ⚠ Not the first private address: here a Hyper-V switch, 192.168.128.1,
    sorts before the real LAN.
  - A code minted there names that address, whatever address the admin is on (the console is
    127.0.0.1). Its link carries `&fp=…`, and it comes with six words for a code typed by hand: the
    first 66 bits of the digest, 11 a word, from BIP-39 English
    (`services/biz/desktop/fingerprint-words.txt`, MIT, sha256 `2f5eed53…`, kept LF by
    `.gitattributes`). The desktop shell reads the same file.
  - `GET /__lgr/ca.pem` on the LAN ingress answers the CA itself, never the API, with no desktop
    credential. A pairing desktop fetches it untrusted, checks it against `fp` (or a person checks the
    words), then trusts that CA alone.
- **The shell trusts a master by its pin (P1-6b, FR-20.31, `desktop/src-tauri/src/trust.rs`):** one
  client per server for everything the shell sends (enrollment, tokens, `/self`, the manifest,
  presence, the bridge, the updater).
  - lgrai.app: native-tls, the OS store and the system proxy, as before. A paired master: rustls
    with a root store holding only its CA, never a proxy, and `X-LGR-Desktop-Token` on every request
    and WebSocket upgrade.
  - The pin is `settings.master` (`origin`, `caPem`, `fingerprint`), written by enrollment only:
    `save_settings` keeps it whatever the page sends. Enrollment fetches the CA again itself and
    checks it against the fingerprint the page names (`trust::confirm`).
  - ⚠ **A pin applies only to a name no public CA can certify** (`trust::may_pin`): a private,
    loopback, link-local or shared (100.64/10) address, a single label, `.local`, `.home.arpa`,
    `.internal`, `.localhost`. A deep link is attacker-controlled, and
    `server=https://lgrai.app&fp=<theirs>` plus someone in the middle of the shop's network would
    otherwise pin the cloud's own name to their CA, while the window still showed the real site.
  - ⚠ `tungstenite`'s `MaybeTlsStream` is `non_exhaustive`, so every match on it needs one arm per
    transport. The bridge's read-timeout match fell to `_ => {}` for rustls: a loop blocked in `read`
    for ever, past `stop` and past revocation.
  - The updater plugin builds its own reqwest 0.13 client: the pin goes in through
    `configure_client`, which needs the plugin's `rustls-tls` feature (ring). native-tls stays the
    default backend when both are on, for reqwest 0.12 and 0.13 alike.
  - The Rust and TypeScript server-URL rules answer to one table,
    `desktop-ui/src/server-url.cases.json`; they disagreed about `[::1]` and the rest of 127/8.
- **The window reaches a master through a loopback proxy (P1-6c, FR-20.32,
  `desktop/src-tauri/src/proxy.rs`):** `lgr-web` loads `http://127.0.0.1:<settings.proxyPort>`, and
  the proxy forwards to the master over the pinned TLS with `X-LGR-Desktop-Token` (minted by the
  shell, kept 10 minutes, minted again when the master answers a `desktop_*` 401).
  - Only the window gets in. `Host` must be exactly `127.0.0.1:<port>`, `Origin` (when sent) the
    proxy's, and a per-launch secret must ride in the `HttpOnly; SameSite=Strict` cookie
    `lgr_launch`. The window gets it from `/__lgr/boot#<secret>`: the page posts the fragment and
    drops it from the address. ⚠ It is never forwarded and never logged (`web::loggable` strips it
    from the "opened url=" line).
  - `Host`, `Origin` and `Referer` move to the master's origin, and a `Location` back to the proxy's.
    One upstream connection per request: no keep-alive the master closed while idle can swallow a
    POST.
  - The port is the installation's, so the SPAs' per-origin storage survives a restart.
    `settings.webServer` records whose session that storage holds; a window opened for another
    server clears it first. ⚠ An empty value (every install before this) clears nothing: wiping it
    on an update would sign out every till at once.
  - A master never opens in the system browser: a browser would send the launch cookie to every
    server on 127.0.0.1 (cookies ignore ports).
  - Measured in Chrome: `__Host-auth` (`Secure`) is kept on `http://127.0.0.1`, so the master's
    cookies need no rewriting.
  - ⚠ Found on the way: the unreachable page's Retry and Diagnostics were refused on Windows, whose
    bundle is `http://tauri.localhost` (read as a remote page). `act_on_shell_request` now asks
    `is_bundled_host`.
- **Finding a master (P1-6d, FR-20.28):** the supervisor advertises its LAN ingress as
  `_lgr-server._tcp` (`server/src/advert.rs`), with `v`, `node`, `fp` (the CA desktops pin), `name`
  and `ip` in TXT. It is re-registered when DHCP moves the address. The shell browses it
  (`desktop/src-tauri/src/discovery.rs`): the onboarding's "On this network" list, and a paired
  desktop that has stopped reaching its master.
  - On Windows both sides use the OS's own DNS-SD (`DnsServiceRegister` / `DnsServiceBrowse` +
    `DnsServiceResolve`): a per-user app cannot open the firewall for its own multicast listener.
    `mdns-sd` elsewhere.
  - ⚠ Windows answers address queries for the machine's own name ONLY: an advert pointing at a
    name of its own never resolves (the resolve waits until cancelled, status 1223). And it answers
    that name with whichever interface the query came in on: measured, the WireGuard overlay's
    100.65.0.5, not the LAN's 192.168.8.115. Hence `ip` in TXT, which the shell prefers.
  - ⚠ An advert proves nothing. A chosen server is probed and pinned as a typed one is. A server
    whose certificate is not the one its advert claimed is refused, with no tick to override it.
  - **"By identity, not by address":** after three unreachable presence attempts in a row (at most
    every two minutes), the shell looks for its pin's fingerprint (`discovery::locate`). It moves
    only to an address the pinned TLS proves, and moves everything with it: settings, pin,
    `webServer` (the same master's session is not cleared), the proxy via `Running::retarget`
    (same port, so the window keeps its sessions), and presence. The bridge needs a restart, as on
    any re-point.
- **The egress (P1-3d, FR-20.53, `egress.rs`):** on a master the API makes no direct internet call.
  Bun's `fetch` has its own CA bundle and no PAC. The API is given:
  - `HTTPS_PROXY` / `HTTP_PROXY`: `http://lgr:<per-boot secret>@127.0.0.1:<port>`. Any process can
    reach a loopback port; only the API knows the credential. Without it the answer is 407;
  - `NO_PROXY`: loopback;
  - `NODE_EXTRA_CA_CERTS`: the OS's trusted roots, exported at each start (`run/os-roots.pem`,
    rustls-native-certs), so a TLS-inspecting middlebox whose root came by GPO is trusted, plus the
    CA the service's `LGR_SERVER_EXTRA_CA` names: ⚠ the API calls global ITSELF (the feeds, the
    outbox, a move), so a root only the supervisor trusted left the API's calls failing.

  Bun 1.4.4 honours all four, credentials included (measured). Upstream, per CONNECT:
  1. `EGRESS_PROXY` (+ `EGRESS_PROXY_AUTH` for Basic);
  2. on Windows, WinHTTP's machine setting, then WPAD/PAC (`EGRESS_PAC`), cached 5 min, "no WPAD"
     10 min;
  3. direct. `EGRESS_BYPASS` and WinHTTP's bypass list go direct.

  CONNECT only: plain HTTP is a 501, never sent direct behind its back. The egress stops LAST, after
  the API, which may still need it while it finishes. ⚠ Not yet: Negotiate (Kerberos/NTLM) proxy
  authentication, and PAC off Windows.
- **`status`** carries `front` (port, socket, names, console, `lan` with the CA's SPKI fingerprint,
  `egress`; never a secret), and `api`, the API's own `/status`: schedulers, `fiscalInFlight`,
  `posOpen`.
- CI: clippy + `cargo test` on Linux, and the real-`mongod` bootstrap test runs wherever
  `LGR_SERVER_TEST_MONGOD` names a binary (mongodb-memory-server's cache has one). ⚠ Since the
  driver (rustls → `ring`) needs a C compiler for its target, clippy with `--target` from Windows no
  longer works: Linux is checked by CI natively. Installing the service for real is a vmtest cell
  (T-3), not CI.

## Desktop: local mode retired (2026-09-29, FR-14.34)

The desktop is being rebuilt as a **server-mode client** — it opens the LGR cloud app in its own
window, and that is its only mode. `docs/architecture/desktop.md` is the current picture; the spec
is `docs/fr/FR-14-lgr-desktop-app-server-mode.md` (issue #57).

**Deleted, not deprecated:** `packages/desktop-api` (the Bun sidecar), `packages/sync` (imported by
nothing), `packages/dal-sqlite`, the shell's `sidecar.rs` + `archive.rs` and its ten unused
`invoke` commands, `desktop-ui`'s ~50 routes into six other UI packages, `OFFLINE-MODE-PLAN.md`,
and the prototype's five docs.

- ⚠ **`packages/dal` and `packages/dal-mongo` stay.** `DalBackend` is now the single member
  `'mongo'`, and `packages/tests/src/dal/` keeps all 70 repository test bodies — they exercise the
  `dal` INTERFACE, not `dal-mongo`, which is why they are not redundant with the integration
  suites. The directory was renamed **`dal/parity/` → `dal/repos/`** (`*.parity.test.ts` →
  `*.repo.test.ts`): with one backend, "parity" named nothing.
- ⚠ **`desktop-ui` is now in `bun run build`.** That is the point: it was NOT built before and
  bit-rotted unnoticed — a deleted view broke it from 2026-08-22 to 2026-08-26. Its five views are
  placeholders until FR-14.30–14.33.
- The sidecar's `admin` / `admin123` default account and its `'lgr-dev-secret'` token signing are
  gone, along with the release-notes line that published the password. ⚠ `lgr-dev-secret` still
  exists in `packages/config` as the **dev-only** JWT fallback that is fatal in production (S-02) —
  that is a different thing and stays.
- Gone from the scripts: `dev:desktop`, `dev:desktop-api`, `start:desktop`. `dev:desktop-ui`,
  `build:desktop`, `tauri:dev` and `tauri:build` remain.
- ⚠ The `SQLite Type` columns in `docs/models/**` are **historical** and nothing implements them.
  The per-entity `## SQLite Schema` sections, which cited deleted files, were removed; the table
  columns were left alone rather than risk mangling 49 reference docs by script.

## A master's own backups (2026-10-25, FR-20.21, plan step P1-9)

A master has no mars: nothing like the Layer-1 rsync of the uploads PV backs its files up, and
its database is on the same disk as everything else.

- **The nightly run is `full` on a master** (`nodeRole() === 'master'` and no variant asked
  for). Its files sidecar is ORG-ROOTED: the whole `<UPLOAD_DIR>/<orgId>/` tree, `backups/`
  aside, in format `lgr-backup-files-2`.
  - ⚠ A format of its own, so a reader that only knows `-1` (paths under `docs/`) refuses it
    rather than putting files where they never lived.
  - The restore anchors at whichever root the header names, and never writes into `backups/`:
    a crafted entry there could otherwise overwrite the bundles a later restore needs.
    `restoreTarget` judges every path, on the RESOLVED form (`./backups/x` passed a check of
    the raw string, and on Windows so did `Backups/x` and `backups./x`).
  - The cloud's `full` is unchanged (`docs/` only, `-1`).
- **Every sidecar is read back before the run is called complete** (`verifyFilesSidecar`, the
  files' `verifyBundle`): each entry decoded and checksummed, each path one the restore accepts,
  the count the writer recorded, and the bytes on disk hashed in the same streamed pass. A
  sidecar that fails fails the run. On a master it is the only copy of the uploads.
  - ⚠ **Read sidecar lines through `splitLines`, never `chunk.toString()` per chunk.** A chunk
    boundary inside a Cyrillic character turned it into U+FFFD, and the restore wrote the file
    under a name nothing points at: 3 of 3000 `фактура-*.pdf` paths on a real zstd stream (16 KB
    and 8 KB chunks). The checksum covers the content, not the name, so nothing said so.
- **`BACKUP_LOCAL_PATH`:** a second disk, a USB drive or a NAS path. Each night's bundle and its
  sidecar are copied to `<path>/LGR/Backups/<org>/<kind>/`.
  - **Streamed** in and out: the sidecar is projected at gigabytes.
  - **Read back and re-hashed every night**, then pruned to `BACKUP_LOCAL_KEEP` generations
    (default `BACKUP_KEEP_PER_ORG`), touching only files it wrote.
  - **Not sealed:** FR-20.21 seals what goes off-site, and this stays in the shop.
  - ⚠ A location that is not there is a `failed` destination, never a failed run, and it is
    never created: a "copy" made on the master's own disk would be no copy at all.
  - ⚠ **And on a master, a location on the disk the uploads are on is `failed` too**
    (`localDisk.sameAsData`, `stat().dev`; the volume on Windows). On Linux an unplugged drive
    leaves its mount point behind, an empty folder on the system disk, and "is it there?" passed
    it: the copy landed beside the database, read back fine and said `reached` every night.
    Tests whose folders all share one disk stand a second disk in through that seam (`freshLocal`).
- **Off-site only to Bulgaria or the EU** (FR-20.97, Н-18 чл. 52з(14), 52к(1)). On a master:
  - object storage must be NAMED EU (`s3InEu`: an `eu`/`eu-*` label, or a Hetzner, Scaleway or
    OVH EU site) or attested (`BACKUP_S3_EU=true`);
  - Drive needs `BACKUP_GOOGLE_DRIVE_EU=true` (a Workspace data region; a personal Drive cannot
    choose one).
  - Otherwise the destination is `skipped`, before any network call.
  - ⚠ The region alone proves little: `us-east-1` is SigV4's default answer.
  - ⚠ **The cloud is told, not stopped.** FR-20.97 binds its copies too (§2.8). Enforcing it the
    day this deployed would have stopped production's off-site backups until someone attested a
    region, which is the owner's decision. It logs a warning once a process.
- The cloud vault sealed with the org's own key pair is P2's.

## Till PINs on a master (2026-10-25, FR-20.40, plan step P1-5)

An operator signs in at a till with **operator code + PIN** (6–12 digits, `pinRuleViolation`
refuses runs and repeats). Routes are under `/api/auth/local`, and **every one answers 404 off a
master**, but the `/methods` probe, which says no (`api/src/controllers/local-auth.controller.ts`).
- **Where.** Only a paired desktop on the LAN ingress (`x-lgr-source: lan` plus its token: the
  desktop's org is the org signed in to), or the console. ⚠ Never the tunnel. `frontSource` is the
  supervisor's stamp, and a master with no front offers no PIN at all.
- **Stored** in `local_credentials` (`identityId`, `kind`, argon2id `verifier`, `tvAtSet`): node
  state, no `orgId`, never in a bundle. ⚠ Never on `Identity`, which travels in every bundle of
  the person's orgs.
- **Set by its person** with their password (`PUT /pin`); a PIN session may not. A
  `tokenVersion` bump (a password change, a sign-out everywhere) invalidates it: `pin_not_set`.
- **Backs off, never locks** (trap 32): 3 free tries, then 1 s doubling to 60 s, per person
  (persisted) and per desktop (in memory). During the wait the answer is 429 with `Retry-After`,
  and the PIN is not checked. Every attempt costs one argon2 verify, decoy included, as `login()`
  does.
- ⚠ **A PIN session (`amr: ['pin']`, 12 h) reaches the till only** (`pinScopeRefusal`, first in
  `accessRefusal`, so the Administrator too): the POS routes, the shell's `me`/`logout`, and the PIN pad
  itself (the next operator signs in over the last one's session). Inside them the role still
  counts, so a manager's PIN authorises a storno. A new route the POS terminal calls must be added
  to `PIN_SCOPE_ORG`, or a till breaks on it. ⚠ Keep `/auth/switch` out: it would mint a FULL
  session from a PIN session.
- **The UI** (P1-5b) appears only where `GET /auth/local/methods` says `pin: true`:
  - The till's `/invoicing/pin` (`PosPinView`) opens when a tab has no session on one of the till's
    pages, and from the menu ("Switch operator");
  - a "Till PIN" card under the portal's account (`TillPinCard`, hidden on a 404).
  - ⚠ Those calls use plain `fetch` (`web/src/modules/invoicing/pos/composables/useTillPin.ts`), never the shared
    HTTP client. They run with no session, or with the last operator's, and the client's 401
    recovery would sign the tab out or send it to the portal.
- ⚠ **A master's PASSWORD sign-in backs off too.** There the password is the person's local
  credential, so `/auth/login`'s S-08 throttle uses the PIN's curve once a counter reaches its
  limit, never the cloud's 15-minute lock. A lock would let anyone at a till lock the admin out
  for an outage. Password-reset requests still lock: that only stops a mail flood. The cloud is
  unchanged.
- Not yet: local passwords delivered from lgrai.app, and refusing person edits on a linked master
  (P2, with the link).

## The LAN CA rotates with a week's notice (2026-10-25, FR-20.30, plan step P1-4)

Desktops pin a master's own CA (FR-20.31), so it is never replaced silently.
`lgr-server ca rotate` (`--in <seconds>`, a week by default) announces the change:
- **The next CA is made at once and served beside the current one** at `/__lgr/ca.json`, on the LAN
  ingress. A paired desktop reads it hourly through the TLS it already trusts (`trust::follow`),
  adds the next CA to its pin and saves it (`settings.master.next*`). The window's proxy re-trusts
  in place (`Running::retrust`), so the switch drops nobody who came by during the week.
- **At the switch** (`switch_if_due`, checked each minute) the next CA signs a new server
  certificate and becomes the current one. Desktops then promote it and drop the old one. A
  desktop that never came by pairs again.
- ⚠ **The switch is resumable.** `lan-ca-rotation.json` is marked `switching` before a file moves,
  and `ensure` finishes a started switch BEFORE it reads the CA. Cut off between the two CA files,
  they belong to different CAs until it does.
- ⚠ **A next CA is only ever taken from `ca.json` read through the pinned TLS.** Unpinned, the same
  document proves nothing, since anyone on the LAN could serve one. `follow` returns `Unknown` for
  a current CA the pin has never heard of.
- **`state/lan.json`** (`LGR_LAN_STATE_FILE`) is what a pairing code names and pins, kept current
  by the supervisor. The API reads it (`currentLan`), so a rotation or a DHCP move needs no
  restart; the environment's values are only the fallback. A new address used to leave codes
  naming the old one until the API restarted.
- A connection kept from before the switch, or a TLS session resumed from one, still carries the
  old certificate, legitimately: only that master holds the session. A probe of the old CA must
  make a full handshake (a fresh client) to see it refused.

## A master prints with its own Chrome (2026-10-25, FR-20.25)

A master renders its PDFs with **`chrome-headless-shell`**, at the build the repo's puppeteer pins.
`bun scripts/fetch-pdf-browser.ts --platform <win64|linux|mac|mac_arm> --out <home>` puts it in
`<home>/chrome/`, and `lgr-server` hands it to the API as `PUPPETEER_EXECUTABLE_PATH`.
- **Override:** `LGR_SERVER_CHROME`, or `PUPPETEER_EXECUTABLE_PATH` in `api.env`. The second is how a
  Linux ARM master names its distribution's Chromium, since Chrome for Testing publishes no Linux ARM
  build.
- **Without one the master starts, warns, and prints nothing** (503). It never falls back to another
  Chrome.
- ⚠ **Never the machine's Edge or Chrome.** A Windows browser with an update pending
  (`new_msedge.exe` beside it, which is how an update waits while anyone has the browser open)
  swaps and RELAUNCHES itself on start. Puppeteer sees "Failed to launch the browser process:
  Code: 0", and the relaunched headless browser runs on with nobody to close it, three per PDF.
  74 were left behind by a handful of test renders on 2026-10-25.
- ⚠ **`packages/server/pdf-browser.lock.json` pins the unpacked TREE** of each platform (every
  path and its sha256), not the archive, and the fetch refuses anything else. After a puppeteer
  bump, `unit/pdf-browser.test.ts` fails until `--update-lock` is run and its four digests
  reviewed.
- CI's package boot prints its invoice with the Linux build. A Linux master still needs the
  libraries the tree's `deb.deps` lists, and fonts with Cyrillic (P1-7's packages).
- **Its sandbox (#901, #905).** Chrome's sandbox needs a user namespace. Ubuntu 24.04 grants one to a
  program only when an AppArmor profile names it, so the .deb ships `lgr-server-chrome` (#904). A
  container gets none from Docker's default seccomp profile, so since 2026-11-23 the supervisor gives
  the API `PDF_CHROME_NO_SANDBOX=1` when it runs from the image (`LGR_SERVER_IMAGE`) and nobody set
  the variable (`config.rs#PdfSandbox`), the container being the boundary. The start check prints its
  test page the same way and names the mode it printed in. Outside the image nothing is added. The
  trade-off and how to keep the sandbox are in `docs/guides/server-install.md`, "PDFs in a container".
- ⚠ **In the image an explicit `PDF_CHROME_NO_SANDBOX` always wins over the default, `0` included**
  (`config/api.env` first, then the container's own environment, read only in the image). `0` is how an
  operator whose host grants the namespace keeps the sandbox, so never fold it into "unset"; an empty
  value is unset. `chromeArgs()` turns the sandbox off for `1` only, and as root whatever is set.

## Masters registered with global (2026-10-25, FR-20.2, plan step P2-1)

Global keeps a registry of the masters that link to it: `ServerNode` (`nodes`, keyed by the master's
own `master-<16 base32>` id) and `NodeEnrollment*` / `NodeAssertion`. The model is
`docs/architecture/nodes.md`.
- **The Servers page** (`/settings/servers`, `admin.settings`) mints a 10-minute code. The master
  redeems it at `POST /api/node/v1/enroll`, together with a `proof` signed by the key it registers,
  then trades assertions at `/api/node/v1/token` for 15-minute tokens. `NodeAuth` denies by default
  and re-reads the row on every request.
- ⚠ **Every node route is 404 on a master**, and `NODE_TOKEN_SECRET` is required in production on
  global only. It is sealed in `lgr-secret` (lgr-deploy 7d7d29a). Without it global refuses to
  start.
- ⚠ **Revocation is per org.** `POST /org/:orgId/nodes/:id/revoke` takes only that org off. The node
  is revoked with its last org (an ephemeral one is deleted), and each step is conditional on the
  row as read.
- ⚠ **`GLOBAL_STATE_WRITES` (route-class.ts) is the home gate's one exception**: routes under
  `/org/:orgId/` that write global's registry, never org data, so they work while the org's home is
  the master being revoked. The models carry no tenant plugin. They are node state, never bundled.
- Reusable keys for the field lanes need `Org.settings.node.ephemeralKeysEnabled`. Their nodes are
  reaped after 24 h of silence (`NODE_REAPER_INTERVAL_MS`, 0 in tests), and never a permanent node.
- **A master registers itself** with `lgr-server register --code XXXX-XXXX` (P2-1b).
  - The running service does the work; the command only passes the code.
  - Its key is `keys/node.key`: DPAPI at machine scope on Windows, a `0600` file elsewhere.
    ⚠ A key that does not open is a refusal, never a new key, since a new key would leave the master
    registered with one it no longer holds.
  - Global is reached through the machine's proxy rules and the OS trust store (`https.rs`).
  - What global answered is kept in `state/registration.json` and shown by `lgr-server status`.

## The uplink, global's side (2026-10-25, FR-20.52, plan step P2-2a)

`/api/node/v1/uplink?ch=interactive|bulk` (`api/src/websocket/uplink.ts`) is a registered
master's socket to global. It is mounted on global only. The protocol is in
`docs/architecture/nodes.md`.
- **Authentication:** the first frame is `hello` (a node token, the channel, a `bootNonce`), within
  10 s. Global answers `welcome`.
- **Liveness and revocation:** pings every 30 s; the node row is re-read every 30 s (4403 revoked,
  4401 a new key); 75 s of silence closes the socket (4408).
- ⚠ **`node_presence` (unique per node and channel) is the clone check.**
  - The same `bootNonce` is the same supervisor reconnecting, and takes its place back (4409 to the
    old socket).
  - A second LIVE connection with another `bootNonce` raises `clone-alarm` on both sockets and on
    the node (`ServerNode.cloneAlarm`). That stands until an admin re-registers the node.
- Pages and tunnel traffic (P3) must check `isTrusted(ws)` AND that the org is in the node's
  `orgIds`.
- **The supervisor holds both sockets** (`packages/server/src/uplink.rs`, P2-2b), one task per
  channel.
  - It is woken by `lgr-server register`.
  - The socket rides the TLS stream `https.rs` makes, through the machine's proxy rules and the OS
    trust store.
  - ⚠ 4403 stops the uplink until the master registers again. It never stops the shop: the
    supervisor and the API keep running.
  - `lgr-server status` shows each channel's state, and `CLONE ALARM`.
- **Control (P2-3a).**
  - The master sends `health` every 60 s on the interactive socket.
  - Global keeps it sanitised on `ServerNode.health`. ⚠ Only known fields, bounded, with undefined
    dropped: a Mixed field would store each undefined as null. At most one per 20 s.
  - `master_outdated` answers a master below `NODE_MIN_MASTER_VERSION`, or naming no version. It
    stays connected for its update; nothing else trusts it.
  - `/api/admin/nodes` (the "All servers" page) lists every master across orgs, for the
    `BACKUP_SYS_ADMINS` allow-list only. The licence waits on Q4.
- ⚠ `ServerNode.cloneAlarm` is a single nested subdocument with `default: undefined`. As a nested
  path holding an array it defaulted to `{bootNonces: []}` on every node, and every hello read as an
  alarm.

## Desktop updates through the master (2026-10-25, FR-20.56, plan step P2-7)

A master keeps its tills' desktop release (`docs/architecture/nodes.md`).
- The supervisor (`desktop_releases.rs`, every 6 h) reads `/api/node/v1/desktop-release` with its node
  token. That is global's configured version, its files and the updater signatures. The bytes come
  from the public download endpoint into `<data>/desktop-releases/`.
- The master's API serves `/update`, `latest-release` and the downloads from there, on its LAN address.
- ⚠ `current.json` names a version only once every file is whole, at its listed size.
  `release-cache.ts` serves only listed release files at their recorded size, inside the
  directory. A part-file or a leftover is never served.
- On global the route is 204 until a release can be served: `DESKTOP_RELEASE_VERSION` set and
  `DESKTOP_RELEASE_GITHUB_TOKEN` sealed.

## Licences on a master (2026-10-25, FR-20.55, plan step P2-3b)

An org on its own server runs under a licence global signs (`docs/architecture/nodes.md#licences-fr-2055`).
- Global: `services/biz/licence/licence-issue.service.ts` (who is entitled: a paid Enterprise
  subscription or a sys-admin's pilot, `OrgLicence`) signs with `LICENCE_SIGNING_KEY` (sealed). The
  uplink sends it in `welcome` and in `entitlements` frames. Sys-admins: `/admin/licences` (pilots,
  and a licence FILE for an air-gapped master).
- The keys a master accepts are `packages/config/src/licence-keys.json`, read by the API AND the
  supervisor (`include_str!`). ⚠ A production master accepts those and nothing else; outside
  production a process also accepts the key it signs with (`allowInDevelopment`).
- The master: the supervisor keeps `state/licences/<orgId>.jws` (`licence.rs`;
  `lgr-server licence import <file>`), and the API verifies it again on every change
  (`master-licence.service.ts`). It must name this org AND this master.
- **What it stops**, from the local midnight after paid-through + 30 days (or after a 30-day
  evaluation when there is no licence): a new till sale, a new invoice / proforma / cash sale, a new
  client order, and the three converts (`licence-gate.ts`, 402 `licence_expired`). Nothing else.
- ⚠ **A session still opens** (FR-23, owner 2026-11-01). Where LGR prints, a payment on a document
  needs a session, so refusing one refused the payment the gate promises to leave alone. The sale is
  what stops: `/transaction` answers 402 in a session opened on or after `restrictedFrom`, and one
  opened before keeps selling (`licenceGate`'s `started`). A receipt for a document started since is
  refused too (`prepareReceipt`): only a debit note can be one, and its lines are whatever it was given.
- ⚠ **The auth plugins never read a body** for this: naming `body` in a shared Elysia hook makes
  every route parse its body, and the Stripe webhook needs its raw one. `POST /invoices`, which
  decides on its body (credit notes go through), asks `licenceGate` in its handler.
- `OrgLicence` is NODE STATE (`home/node-state.ts`): never in an org's bundle.

## Mail through lgrai.app (2026-10-25, FR-20.59/86, plan step P2-6)

A master's mail is sent by global on its behalf (`docs/architecture/nodes.md#mail-through-lgraiapp-fr-2059-fr-2086`).
- On a master `sendEmail` QUEUES (`Outbox`, node state) and answers `{ok: true, queued: true}`.
  ⚠ Callers must say "queued", never "sent": the invoice email route answers 202, the digest run
  says `queued`, and an invoice's `emailedTo` changes only when the mail has gone.
- `relay/outbox-worker.ts` drains it to `POST /api/node/v1/relay/mail` with the supervisor's node
  token (`state/node-token.json`, `LGR_NODE_TOKEN_FILE`). `OUTBOX_INTERVAL_MS=0` disables it.
- Global (`relay/mail-relay.service.ts`) relays only what the org's admin turned on for that server
  (`ServerNode.relays[]`, per org; unset = on at Full, off at Control), with fixed caps and a
  7-day receipt per outbox id (`RelayReceipt`).

## Sign in with LGR (2026-10-25, FR-20.39, plan step P2-4)

A master signs its people in with their lgrai.app identity (`docs/architecture/nodes.md#sign-in-with-lgr-fr-2039`).
- Global: `services/biz/idp/idp.service.ts` (`/api/idp/client`, `/api/idp/authorize`; identity-only
  sessions may use them) issues 60-second single-use codes (`IdpCode`, node state) bound to the
  server, the redirect and an S256 challenge; `POST /api/node/v1/idp/redeem` turns one into a
  5-minute assertion signed with `IDP_SIGNING_KEY` (sealed, lgr-deploy 0a22ec0).
- The master: `/api/auth/idp/config` and `/api/auth/idp/redeem` (public, 404 on global) redeem
  with the supervisor's node token (`state/node-token.json`) and verify with the BUILT-IN keys
  (`config/src/idp-keys.json`, kid `S6iuZQxKWBBlip1p`), then `enterOrg(…, 'lgr')`.
- ⚠ The identity keys are not the licence keys, and the JWS types differ (`lgr-idp+jws`): an
  assertion can never pass for a licence. Both use `services/biz/crypto/ed-jws.ts`.
- UI: `views/idp/IdpAuthorizeView.vue` (lgrai.app), `views/auth/IdpCallbackView.vue` and the button on
  `LoginView` (a master). The verifier stays in the tab (`views/auth/idp.ts`).
- Not yet: the desktop's `lgr://login` path for a master, local credentials set on lgrai.app and
  their delivery (`cred-sync`), and the identity feed (P2-5).

## The identity feed (2026-10-25, FR-20.43/44, plan step P2-5)

A master pulls its people's changes from lgrai.app (`docs/architecture/nodes.md#the-identity-feed-fr-2043-fr-2044`).
- `services/biz/identity/identity-feed.service.ts`: global's `identityChangesFor` behind
  `GET /api/node/v1/identity-changes` (members of the node's orgs, by an `updatedAt|_id` cursor), and
  the master's `identityFeedTick` (every 30 s, `IDENTITY_FEED_INTERVAL_MS=0` disables it) applying
  them with `forgetIdentity`, so a password change or a deactivation ends the person's sessions there.
- ⚠ The payload is email, names, `tokenVersion` and active, nothing else (FR-20.44). A new field
  there needs the same care: `identity-feed.flow` scans for hash and token shapes.
- `NodeState` (`node_state`): a master's own small records by name. No `orgId`, so never bundled.

## The server packages (2026-10-25, FR-20.10, plan step P1-7)

`.github/workflows/server-release.yml` builds what a shop installs (`docs/guides/server-install.md`):
a signed per-machine **MSI** (`packages/server/wix/main.wxs`), a **.deb** (`packaging/nfpm.yaml`) and a
**tarball**, from a home `scripts/assemble-server-home.ts` lays out. Signed like roomlerd: roomler's
`sign-windows` (G ROX LTD) on `lgr-server.exe` BEFORE the MSI is built and on the MSI after; roomler's
release GPG key on every asset; SLSA provenance. A `server-v*` tag publishes (a prerelease for now);
a pull request touching it builds unsigned and installs.
- Bun and `mongod` are pinned by their vendors' sha256 (`packages/server/runtime.lock.json`, mongod =
  global's 7.0.30); Chrome by `pdf-browser.lock.json`. On Windows the VC++ runtime ships app-local,
  for `mongod`, inside the version.
- ⚠ **`lgr-server.exe` is built with a static CRT** (`RUSTFLAGS=-C target-feature=+crt-static`), and a
  release step refuses an EXE that names the C runtime. The MSI runs the installer's own copy
  (`update install-bundle`) BEFORE any version, with its app-local runtime, is unpacked. server-v0.1.0
  linked it dynamically: the first field lane (vmtest T-3, a clean Win11) failed the install with 1603,
  STATUS_DLL_NOT_FOUND. The release runner has the runtime installed, so CI's own MSI install passed.
- ⚠ **The preflight looks for that runtime where `mongod` loads it** (`preflight::vc_runtime_in`): the
  version's `bin\` first, then System32, DLL by DLL. It used to look in System32 alone, so on a clean
  Windows the supervisor refused every start (exit 7, which the event log renders as "The storage
  control blocks were destroyed") while all three DLLs sat in `bin\`. Found by the same lane, on
  0.1.1's first build. `install::runtime_bin` answers for `installer\lgr-server.exe`, which has no
  `bin\`.
- **The installers refuse a machine below FR-20.13's floor, and install nothing** (AC 14, 0.1.2). The
  MSI runs `Preflight` from `lgr_server_msi.dll` (`src/msi.rs`, the package's `[lib]` cdylib, which
  compiles `preflight.rs` in as it is) as an IMMEDIATE action before InstallInitialize: the reason
  goes through `MsiProcessMessage` (a message box with a UI, the log either way). The .deb's
  `packaging/linux/preinst` mirrors the checks in shell, held equal by
  `preflight::tests::the_preinst_mirrors_the_checks`. A first install only, never an upgrade.
  - ⚠ `preflight.rs` must stay a LEAF (no `crate::`): `msi.rs` compiles it on its own.
  - ⚠ An EXE custom action could not say why: its failure is the installer's generic "a program run
    as part of the setup did not finish as expected".
- ⚠ **Memory is measured against `MIN_USABLE_RAM` (3.25 GiB), never 4 GiB.** A 4096 MB VM reads
  3.8 GB, so the old `>= 4 GiB` refused every 4 GB machine; the `master-ubuntu-4gb` lane found it.
- ⚠ **At start, the supervisor refuses only what makes running impossible or unsafe**
  (`preflight::blocks_start`: cpu, location, vc-runtime). Below the memory or disk floor it starts and
  warns. It used to refuse any failed check, so a master whose disk dropped under 20 GB free would
  have stopped at its next reboot.
- ⚠ The MSI creates the service with a deferred custom action, `service install --no-start`, and
  starts it with ServiceControl. `install` is idempotent (an upgrade runs it again).
- ⚠ The .deb's postinst never starts, stops or enables anything. `packaging/linux/lgr-server.service`
  must equal `service::systemd_unit` (a Rust test holds it).
- CI installs each one before it ships: the MSI on the runner (service account, files, firewall rule,
  the API up, a clean uninstall that keeps the data), the .deb in Ubuntu 22.04 and 24.04 containers
  (every library resolves; the supervisor runs as lgr).

## The mirror: capture, pages, the apply (2026-10-25, FR-20.61–20.67, plan steps P3-1, P3-2a, P3-2b)

A master journals its own writes and sends them to lgrai.app's mirror of the org as pages
(`services/biz/replication/`). What replicates is each model's `replicate()` decision (P3-1a).
- **Capture** (`capture.ts`, `engine.ts`, P3-1b): one change stream → `repl_journal`, one row per
  document (its latest seq), in one transaction per batch with the resume token. Lost history raises
  the journal epoch and journals everything again. Masters only, and it follows the link: on while the
  supervisor's registration (`LGR_REGISTRATION_FILE`) says Full, stopped when it goes down (the
  journal stays); `LGR_REPLICATION=on|off` overrides.
- **Pages** (`pages.ts`): the rows above global's watermark, each document as it is NOW (one snapshot
  read), or a tombstone. Split documents carry their home's parts only (`project.ts#homePart`). BSON
  per document inside the page, zstd around it, at most 1,000 documents or 4 MB.
  - ⚠ Documents are read and decoded with `promoteValues: false`. A JavaScript round trip turns an
    integral `Double` into an `Int32` and a `Long` into a number: the hash would not match, and the
    mirror would hold other types than the home.
  - ⚠ A page is built only once the org's seeding at the current journal epoch has finished
    (`ReplOrg.seededEpoch`): seeding handed out seqs outside the tailer's transactions, so before it
    ended a lower seq could appear below a page already sent (in a transaction since #1681).
  - ⚠ The master continues only from a page it built itself (`ReplOrg.pages`, the last 32). Global
    may tell it the chain hash it holds, but only to pick among those: a restored, reverted or cloned
    master that adopted global's hash would pass for the one whose history it lost (FR-20.51).
- **The apply** (`apply.ts`, on global): refused whole, with an alarm in `mirror_state.alarms`,
  unless the hash matches, the sender is registered for the org (not revoked, no clone alarm, linked
  at Full: FR-20.54's Control sends no business data, and global enforces it) and its home at the
  page's epoch, and every row is a replicated collection of that org with stored file
  paths under it. Then ONE transaction of raw driver writes, the watermark and chain last.
  - ⚠ A refusal is recorded on the org's mirror (its refused count, `lastRefusal`, an alarm) only for a
    sender registered and active for that org; any other sender's is counted on its own registry row
    (`nodes.pagesRefused`, the count and the last one, shown on the Nodes page), and the log line names
    both (#1262). Recorded on the org's mirror, one page from another org's node overwrote the went-back
    reason that the re-seed and the server's own lock read, twenty pushed out every alarm, and an org id
    that does not exist got a row of its own. Such a sender is refused before its page joins the org's
    queue and before the page's hash is computed, and its file chunk before it joins the file's queue,
    or it could make the org's own pages and files wait behind its own; each is checked again in its turn,
    so a node taken off the org or revoked while its page or chunk waits writes nothing. On the mirror a went-back reason stays the last refusal until a page of the org applies, whatever
    refusal of another reason comes after it (a forged page of the org's own node would hide it), and
    `org_missing` makes no row for the org it says is missing (its sender's row counts it).
  - ⚠ A split document is written with ONE `$replaceWith` pipeline (`mirrorPipeline`): the page's
    home parts plus the mirror's own parts as they are on the server. A `$set` of the home's fields
    would keep a field the home removed (`User.deactivatedAt` after a reactivation), and a
    read-then-write would lose a Stripe webhook's write in between.
  - ⚠ A duplicate key ABORTS a MongoDB transaction, so a collision is resolved by trying again with
    the stale same-org document deleted first, and `resend {coll, ids}` asks the master for it again
    (`rejournal`). A key or `_id` another org holds is never written over or deleted: that
    document is SET ASIDE (below).
  - **One document never stops the org** (P3-2c, FR-20.65; `replication/dead-letters.ts`,
    `mirror_dead_letters`, node state): a document whose `_id` another org holds (found before the
    first attempt, one `$in` a collection, not one retry each), whose unique key another org holds,
    or that the database refuses (a server code that is the document's: not 11000, not a
    transient/server-state code, no `TransientTransactionError` label) is left out of the next
    attempt and recorded `open`, with a `dead_letter` alarm the first time; the rest of the page
    applies. More than `DEAD_MAX` (100) in one page fail it (`page-error`). An open one rides the
    org's next acknowledgement as `resend` once its `retryAt` comes (5 min, doubling to a day),
    and the page that writes it resolves it, so a conflict someone removes heals by itself. The
    Servers page's "Files on lgrai.app" card lists them (×4), and the move back waits on them
    (`mirror_whole`): a set-aside document would keep its digest from ever matching.
    The isolation refusals (another org's row, a collection that does not replicate, a file outside
    the org) still refuse the whole page: those are not one document's trouble.
  - ⚠ A stale SPLIT document is parked (its key set to `~stale~<id>`), never deleted: its global
    and node fields travel in no page, so a resent membership would come back with no person and,
    looking new, without its sanctioned link.
  - ⚠ The chain hash proves a page whole, not who sent it: authorship is the node token, the
    registry and the home check. Never trust a page's own `nodeId`.
  - A `User` naming a person the mirror's copy does not already name is applied WITHOUT `identityId`
    (FR-20.63), with an alarm. A membership new to the mirror gets inert person fields
    (`<id>@inert.invalid`), because `email` and the names are global's and `{email, orgId}` is unique.
- **The transport** (P3-2b: `control.ts`, `websocket/uplink.ts`, the supervisor's `replication.rs`):
  the supervisor asks the API's control socket for a page (`POST /replication/page {orgId, after,
  afterHash}` → the bytes, 204, or 409 with the reason) and sends it as ONE binary frame on the bulk
  socket. Global answers `page-ack` / `page-refused` / `page-error`; a `resend`'s ids travel as EJSON
  to `POST /replication/resend`. The bulk `welcome` says where each mirror stands (FR-20.67). One page
  in flight per org; `behind`/`gap` start again from global's watermark; another history, an older
  epoch or an unknown chain STOPS that org (a re-seed is P3-7's, and a person's call); the rest waits
  10 minutes. A NEWER journal epoch that continues the chain is applied and reconciled (P3-7f, below).
  - ⚠ The supervisor never reads a page, and global takes the node from the token, never the page.
  - ⚠ A page is read at the snapshot (majority-committed) point, which can trail a `local` read by
    the batch that just committed: "nothing to send" then is not "caught up". The pump looks again
    after 2 s; a test waits for the journal's head (`replication-pages.flow`'s end-to-end case).
  - **Paced on the shop's upstream** (FR-20.52, FR-20.68, P3-2c; `packages/server/src/pacing.rs`). Two
    sockets keep a catch-up from queueing in front of a click inside the supervisor, not on the LINE:
    behind a router with a deep buffer every bulk byte waits in front of the interactive socket's. So:
    while bulk has work the interactive socket pings every 2 s, one at a time, NUMBERED (global echoes
    `n` in its pong; an older global's unnumbered pong times only a ping alone in flight; one
    unanswered for 10 s is a 10 s sample already); its round trip less the least of ten minutes is the
    line's queue. Over 150 ms the bulk rate falls by a fifth (by half past 600 ms), at most once a
    round trip or two; under it, it grows by a quarter only if bulk used two fifths of what the rate
    allowed (an idle line is no evidence); floor 8 KB/s (the mirror never stops). At the floor two
    minutes with the delay unmoved, the queue is a slower route, not ours: the base starts again from
    the last minute. Pages (`maxBytes`) and chunks (`length`) are asked for in a quarter of a second
    of the rate (16 KB to 1 MB; an older API ignores both), spaced by a token bucket in the pump's own
    task (the socket loop never waits on it). `lgr-server status` shows `bulk.pacing`;
    `LGR_BULK_PACING=off` turns it off. ⚠ The real-process proof is `mirror-e2e`'s shared-uplink
    section, the chaos proxy's `uplink(Bps)` (ONE unbounded FIFO for every connection, a bloated
    router): a click through the same 64 KB/s line during a 3,000-document + 2 MB catch-up went from
    p50 4.7 s / p95 over 60 s (timeouts) unpaced to p50 223 ms / p95 559 ms, the catch-up 50 → 59 s.
    A per-connection `throttle` cannot show it: nothing queues behind anything there.
- `mirror_state` (global) and `node_instance` (master) are node state, never in a bundle.
- Tests: `replication-capture.flow`, `replication-pages.flow` (two databases on one replica set: the
  master's and the mirror), `replication-transport.flow` (the control socket, the bulk socket),
  `unit/replication-meta`, `unit/replication-project`, and Rust `replication::tests` + the uplink's bulk
  session test. The whole path with a real supervisor, a cut link and a slow one:
  `bun packages/tests/src/two-node/mirror-e2e.script.ts` (after `cargo build`, `bun run build`,
  `bun run build:server`). ⚠ That script runs T-1's TLS front and chaos proxy IN its own process:
  never `Bun.spawnSync` the CLI there, or the blocked event loop forwards nothing and every supervisor
  call to global times out (it looks like a slow WinHTTP proxy lookup, and is not).

## Moving an org to its master (2026-10-25, FR-20.79, plan step P3-6a)

The Servers page's "Move here" (server at Full) → `/api/org/:orgId/moves` (`move.controller.ts`:
`preflight`, start, `current`, `:id/abort`; `admin.settings`, global only). lgrai.app runs it
(`services/biz/move/move.service.ts`, `org_moves`, node state: freezing → copying → verifying → done
| aborted); the master takes it (`move-worker.service.ts`, every 10 s on `GET /api/node/v1/moves`,
then `…/:id/bundle`, `…/files`, `POST …/copied {digests, people, credentials}` or `…/failed`).
Operator page: `docs/architecture/nodes.md#moving-an-org-to-its-master-fr-2079`.
- **Freeze**: `OrgHome.state: 'freezing'`; the copy waits 2 × `HOME_CACHE_MS` (10 s), then revokes the
  desktop enrollment codes/keys and builds `move-bundle.ts`'s copy (+ the org-rooted files sidecar).
- ⚠ **The copy carries the org's PEOPLE** (`$people`, `PEOPLE_FIELDS`: who they are, never a password,
  OAuth link or other org) **and their local credentials sealed to the master's seal key**
  (`$credentials`, `sealedCredentialsForMove`). A master's sign-in needs its own `Identity` row, and
  BOTH feeds skip people a master does not hold and move their cursors past them: without these
  sections nobody signs in at the site, and the credentials would wait for the next daily full pass.
  After the import `forgetFeedCursors()` makes both feeds run from the start once.
- ⚠ Canonical EJSON per document read with `promoteValues: false` (the mirror's type rule), and the
  digests are a function of the DATABASE (`collectionDigests`), computed by both sides over the same
  projection; the flip waits for them and for the people/credential counts.
- **Flip** (one transaction): `OrgHome {home: node, epoch+1, active}`, `Org.homeEpochHighWater`, the
  org's `mirror_state` deleted (the master's first pages re-send the copy, idempotent, on a new chain);
  then `rewelcomeNode()` closes the node's bulk socket (4410 `home_changed`; other pods notice in their
  30 s tick) because the pump pages only the orgs its welcome named.
- ⚠ **The audit trail is org data**, refused like any other write once the org is frozen or gone: the
  start's entry is AWAITED before the freeze (`recordAuditEntry`, so it is in the copy), an abort's
  after the unfreeze, and the master writes the arrival once the org is home there.
- **Global's own audit entries** (2026-11-23, FR-29.21, found by the FR-20 field lanes): what global
  did about an org homed on a server (a sign-in on lgrai.app, a change on the Servers page) was refused
  by the write guard and only counted as an audit write failure. Global keeps such an entry now in
  `GlobalAuditEntry` (`global_audit_entries`, node state, class `N`), with where the home was
  (`home`, `homeState`, `homeEpoch`); the audit page, its filters and a correlation read it beside
  the trail on global. Not in the trail: the move back compares the trail with the server's
  (`homeDigests`). `recordAuditEntry` keeps one only with `keepOnGlobal` (the sign-in and the hold
  settle ask for it). Test: `integration/audit-kept-on-global.flow`.
- ⚠ **Global's own org-scoped records are refused by the write guard during the freeze too**
  (`DesktopEnrollmentCode/Key` carry `tenantPlugin`): those revocations, `homeEpochHighWater` and
  `mirror_state` are raw writes, listed in `home-write-guard.flow`'s `RAW_WRITE_SITES`.
- **The master**: frozen at the new epoch, then an import into an EMPTY org only (refuses data already
  there, or a person whose email another holds); a person it holds already keeps their record, with
  `tokenVersion` only raised; the people it adds are recorded in `node_state` (`move:<id>`) BEFORE
  they are inserted, so an abort removes exactly those still unreferenced. A lost `copied` report is
  sent again without importing again; only global's answer moves the move on.
- A flip is claimed INSIDE its transaction: a report sent again after a crash between `verifying` and
  the flip finishes it, one after the flip is answered done, and a late second flip changes nothing
  (it would otherwise delete the mirror's new chain).
- The desktops follow (P3-6b, below), the org can move back (P3-6c, below), a lost server's copy
  can be promoted (P3-6d, below), and a fenced server's work reaches lgrai.app and is brought into
  the books (P3-6e, below). A number issued twice is kept and corrected (AC 51, below).
  - ⚠ `collectionDigests` hashes canonical EJSON in STORED field order, and the mirror's apply
    reorders a split document (`$mergeObjects: [home, kept]` puts global's fields last). So the move
    back compares with `homeDigests` instead, which is order-insensitive.
- Tests: `move.flow` (12: the copy's types and contents, tampering and a forged password refused,
  preflight, freeze → copy → flip with the bulk re-welcome, mismatch and abort, a flip cut short, the
  master's import, activation, a lost report, the abort's people rule, the refusals, and the routes) and
  `bun packages/tests/src/two-node/move-e2e.script.ts` (real processes, as `mirror-e2e`: 18 checks
  from preflight through the flip to the mirror equal again).

## Desktops follow their org's home (2026-10-26, FR-20.82, plan step P3-6b)

After a move to a master, global tells each of the org's desktops where the master answers and which
CA to pin there; the desktop keeps its id and its key (its registry row moved with the org, FR-20.63),
so nothing is re-enrolled. Global's half: `services/biz/desktop/repoint.service.ts#movedFor`.
- **Alarms (FR-20.101, P3-8a; `services/biz/node/node-alarms.ts`).** The health frame also carries
  `disk.totalBytes`, `oplogWindowSecs` (the supervisor reads `local.oplog.rs` as the
  administrator, `mongod::OplogWindow`: the API's user cannot; ⚠ ONLY once the oplog is 90 % of its
  max size: until it wraps its first entry is just the server's first day, and a new install would
  read as a short window for a week), `clock` (global keeps `clockSkewSecs`, master minus global at
  receipt) and the API's `lastBackupAt` / `fenced` / `outboxQueued`
  (`services/biz/node/master-health.ts`, through the control socket's status). `nodeAlarms`: the
  mirror over an hour behind while bulk is up (the master's reported head past the watermark AND
  no page for an hour; caught up is never lag), a backup over 26 h (none at all only a day after
  enrolment, and only for a server that writes an org), disk under 10 %, oplog under 7 days, fenced,
  clock over ±2 min. ⚠ A health frame older than ten minutes raises nothing: away is the
  connection's to say. `alarmsOfNodes` batches presence, homes and mirrors; the org's Servers
  list carries `alarms` (a lag only that org's) and `/admin/nodes` everyone's, with link and last
  backup (`useNodeAlarms` formats both, durations through `Intl`, ×4), and `supto_waiting` (P3-8c, below).
- **A SUPTO version travels only once declared (FR-20.50, P3-8c).** `packages/config/src/supto.json`
  holds this source's SUPTO version and the versions declared to НАП (a JSON file so the build host
  reads it with `jq` and the supervisor with `include_str!`; `config/supto` is its reading for the
  code). ⚠ Bump `version` by hand in the commit that changes Прил. 29 functionality or the database
  structure (чл. 52в(3), (3а)); add to `declared` in the commit that records the declaration.
  - **Not enforced while `declared` is empty** — LGR is not on НАП's list yet, and nothing waits.
    Once it is not: a declared version travels, so does a build within the running version, and
    anything else waits. A release naming no version waits too (it cannot be shown declared).
  - **Masters:** the release publishes `lgr-server-<v>.supto` and the home's `HOME.json` carries
    `supto`; global's offer adds `supto {version, declared, enforced}`, declared-ness computed at
    read time against global's own build (a declaration needs no new release). The supervisor does not
    wake the helper for a waiting one (`update.suptoWaiting`, the `supto_waiting` alarm); the
    helper asks the same rule, and after the download checks the bundle's `HOME.json` against the
    offer's claim — the signed bytes, not the offer, decide.
  - **lgrai.app's own deploys:** `deploy-prod.sh`'s `supto_gate` reads the checkout's file and the
    pod's own copy (`kubectl exec … cat`; `SUPTO_RUNNING=<v>` when the pod cannot say) and refuses a
    build of an undeclared new version. A `--tag` redeploy builds nothing and is not gated.
  - The master's status page shows the SUPTO version that runs, and Прил. 32 lists it.
- **Home records fail closed on lgrai.app (FR-20.3, AC 55, P3-8d; `services/biz/home/home-hold.service.ts`).**
  `homeOf` already DERIVES a hold from the record (a missing row after a move, a row that disagrees
  with `homeEpochHighWater`); these are the holds global TAKES, stored as `OrgHome.hold {reason,
  since, from, claim?}`:
  - **`higher_epoch`**: a master registered for the org reports, in its minute org-state report
    (now with `epoch` + `state` per org), a newer home record than global's — global's database is
    older than the org's last move. ⚠ Only an `active` row is a claim: during a move the master
    writes its row at the NEW epoch as `frozen` before global flips (move-worker), and holding then
    would break the move's own flip precondition. Not from a revoked server, nor for an org it is not
    registered for.
  - **`dr_restore`**: the runbook's step right after a Layer-1 restore (lgr-deploy
    `docs/BACKUP-RUNBOOK.md` §4 step 2b): every org with a server, or a high-water mark, or a row.
    Released by its home server reporting the SAME record; an org homed on global, or a newer record,
    waits for a sys-admin.
  - Settled on the sys-admin Nodes page ("Organizations on hold", `/admin/nodes/held`): **release**
    (global's record stands; the high-water mark is made to agree) or **adopt** (the server's claimed
    record becomes global's, only from a server still registered). ⚠ The routes take `:id`, never
    `:orgId`: the tenant guard and the home gate key on that name and would refuse a sys-admin
    settling an org on hold. Global's audit log cannot take it (the org is on hold): the row keeps
    `released`, and the log line says who. The Nodes page raises `home_hold` per server.
    Since 2026-11-23 (FR-29.21) it can, and the route records the settle (`release` / `adopt`,
    `entityType: 'org_home'`): in the trail when the org is home on global after it, otherwise in
    `GlobalAuditEntry` (above, beside the move's audit trail).
- **An org's address on the internet (FR-20.72, P3-4a; `services/biz/address/org-address.service.ts`).**
  `OrgAddress {label, orgId, state: requested | active | refused | retired}`, global's record about the
  org: node state, never in a bundle, no `tenantPlugin` (so the write guard does not see it).
  - **The label is the org's slug WHEN REQUESTED**; a rename does not move it. It must be a DNS label of
    at most 63 characters, with no punycode, and not reserved (the built-in list plus
    `ORG_ADDRESS_RESERVED`).
  - At approval the label must also have **no record of its own in the zone**: no CNAME, MX or TXT,
    and no A record that differs from a random label's (that one is the wildcard).
  - **The org's licence must include on-prem** (`entitlementsOf`).
  - **The flow.** The org admin asks on the Servers page (`POST /org/:orgId/address`). That route is
    in `GLOBAL_STATE_WRITES`, because the org is usually homed on its server. A sys-admin then
    approves, refuses or retires it on the Nodes page (`/admin/addresses/:id/…`, `:id` never
    `:orgId`). A refusal needs a reason and frees the label.
  - ⚠ **A label is issued once.** The unique index covers requested, active and retired. A retired
    address answers with a notice for 12 months and is never issued again.
  - **"Sign in with LGR"** now returns a person only to an ACTIVE address of the server's orgs
    (`activeLabelsOf`), no longer to any slug.
  - **The edge** (mars' Docker nginx, `gjovanov/nginx`; P3-4e, lgr-deploy#27, live since 2026-10-27)
    holds a ZeroSSL certificate for `*.lgrai.app`, and the zone a wildcard A record beside the
    server block `org-addresses.lgrai.app.conf`. ⚠ A name with its own record (`qa`) wins over
    the wildcard. `harvex` was retired the same day: its record and vhost are gone, so the name now
    reaches LGR and answers the unknown-label 404.
- **The tunnel, lgrai.app's side (FR-20.72–20.74, FR-20.78, P3-4b; `api/src/tunnel/`).** A
  global-only `onRequest`, registered FIRST in `unified.ts`, handles every `Host` of the form
  `<label>.<ORG_ADDRESS_APEX>` whose label is not reserved. Such a request belongs to the org's
  server, never to lgrai.app: once a hook returns a `Response`, none of lgrai.app's later hooks,
  headers or cookies run (measured).
  - **Routing** (cached 10 s):
    - an ACTIVE address of an org homed on a master REGISTERED for it tunnels;
    - a requested or refused address, no address, or an org homed on lgrai.app answers exactly like
      an unknown label: 404 (a page, or JSON for an API client);
    - a retired address answers 410 for its 12 months;
    - a server that is not connected gets a 503 static notice, never a sign-in page (FR-20.75).
  - **The edge** (FR-20.78). A credential is a non-empty bearer token or a non-empty `__Host-`
    cookie; global checks only that one is present, and the master validates it. Without one, only
    these pass: GETs outside `/api/`, `/api/auth/idp/*`, and WebSocket upgrades. Anything else is
    401. Anonymous requests are limited per address (600/min) and per client (120/min), counted per pod.
  - **The wire** (`services/biz/tunnel/tunnel-frame.ts`; the supervisor mirrors it). It runs on the
    INTERACTIVE uplink, and only over a socket `isTrusted` accepts.
    - Frames: JSON control frames `tun-open`, `tun-credit`, `tun-cancel`, `tun-head`, `tun-error`,
      `tun-ws-open` and `tun-ws-close`; binary `LGRT` data frames of at most 64 KB.
    - Each stream gets a 256 KB credit window in each direction, used whole and never exceeded.
    - An HTTP stream idle for 150 s (120 s until #1758) is closed (504); WebSockets are not timed.
    - A link drop fails its streams. A GET or HEAD with no answer yet is retried once, on the server's
      next socket.
    - Headers: request headers cross without hop-by-hop headers, `X-LGR-*`, forwarding headers or
      the WebSocket handshake's own. A response's `Set-Cookie` loses any `Domain`.
  - ⚠ **Elysia's WebSocket wrapper turns anything but a Buffer into text.** Binary goes out through
    `raw.sendBinary`.
  - ⚠ **The browser's WebSocket is upgraded inside `onRequest`**, with `server.upgrade(req, {data:
    handlers})` (Elysia dispatches to `ws.data.*`), and the hook returns a 101.
  - **Across pods** (P3-4d; `forward.ts`, `hop.ts`, `pod.ts`). A request may land on a pod that does
    not hold the server's interactive socket. That pod forwards it to the pod that does, found by the
    uplink's presence row, which now records `podAddr`.
    - `podAddr` is `LGR_POD_ADDR`, else `http://<POD_IP or the first non-internal IPv4>:<PORT>`.
    - The row must be fresh (75 s), must not be under a clone alarm, and must name another pod.
    - HTTP is streamed both ways, byte for byte (`decompress: false`). A WebSocket is accepted here
      and opened there.
    - The forward is a HOP: `X-LGR-Hop: <ts>.<HMAC>` over the time, the method, the `Host`, the path
      and `X-LGR-Hop-Client`, keyed from `JWT_SECRET` and valid for 30 s.
    - A hop has passed the edge already and keeps the browser's address. ⚠ It is NEVER forwarded
      again: a socket gone from both pods answers offline instead of bouncing.
    - A hop that does not verify is the client's own request, so the edge applies. Every `X-LGR-*`
      is dropped before the server either way.
    - The other pod unreachable: offline. Only an `offline` failure forwards, since nothing of the
      request was sent; a link lost mid-request never does.
- **The tunnel, the server's side (FR-20.73, P3-4c; `packages/server/src/tunnel.rs`).** The supervisor
  carries the streams on its INTERACTIVE uplink only, and not while that socket is suspended or
  outdated. A clone alarm ends the tunnel along with every stream in it.
  - **One task per stream.** An HTTP stream goes to the API's loopback port. The request body is
    passed on as global sends it, and credit goes back as the API takes each chunk. The answer goes
    out only within the credit global grants. A WebSocket stream opens its own socket to the API and
    carries whole messages, up to 1 MB each.
  - **Stamped exactly like a LAN request** (`ingress::stamp`, `Source::Tunnel`):
    - the client's `X-LGR-*` and forwarding headers are dropped (global drops them too);
    - the front secret, the source and the client's address are stamped;
    - the org's address is the `Host`.
  - ⚠ **The API answers `<label>.<ORG_ADDRESS_APEX>` ONLY for the `tunnel` source**
    (`front-guard.ts#isOrgAddressHost`). The same name from the LAN is 403 `host_not_allowed`. The
    tunnel source is never held to the LAN's desktop-credential rule, and creating an org stays the
    console's.
  - ⚠ The session loop drains the socket's outbound channel, so nothing in it may wait on that
    channel. An immediate answer goes out through a spawned send.
  - Proven end to end in `two-node/move-e2e.script.ts`: a master-signed session, a write, a bundle
    larger than one window, a WebSocket, a forged stamp dropped, and a 404 once the org has moved back.
- **A master's own status page (FR-20.98, FR-20.50, P3-8b; `/settings/server`).** The supervisor
  writes its status every 30 s to `state/status.json` (`status_file.rs`: atomic, with the volume and
  the oplog's reach beside it; nothing secret is in a supervisor status), beside the node token, so
  the API finds it at `dirname(LGR_NODE_TOKEN_FILE)`. `services/biz/node/server-status.ts` joins it to
  what this database holds of the org (home, journal head, last backup, outbox, fiscal devices,
  desktops online) and to lgrai.app's last `/self` (`lastSelfAnswer`, kept by the link-alarm tick:
  the mirror's watermark), and adds the Прил. 32 fields ready to copy (т. 5, 7, 10–13: re-filed
  within 7 days of a change, чл. 52з(1)). `GET /org/:orgId/server/status`: admin or
  `admin.settings`, **404 on lgrai.app**; `GET …/server/here` answers any member whether to show
  the nav entry, 200 either way. ⚠ One server may hold several orgs: the licence is projected to
  THIS org's (plan, paid through, grace, error), never the supervisor's whole list. A file older than
  two minutes says the supervisor is not writing.
- **Where an inspector reaches the server (FR-20.47, P3-8e; `node/inspection.service.ts`).** Н-18
  чл. 52и(1): every device of the СУПТО, servers included, reachable "незабавно".
  - **The declaration**, per org (`NodeState` `inspection:<orgId>`, node state, never mirrored or
    bundled): the server stands in the shop (inspected there, no path asked), or off the premises.
    Off the premises it needs a path:
    - `tunnel`, the org's address, refused (409) without the Full link (`link_not_full`) or without
      an issued address (`no_address`);
    - `overlay`, the roomler overlay, with the address an inspector uses;
    - `vpn`, the company's VPN, with the address an inspector uses.
  - `PUT /org/:orgId/server/inspection`: admin or `admin.settings`, on the server only (404 on
    lgrai.app, and the home gate's 409 before that for an org written on a server). The change is
    audited (`entityType: 'server'`).
  - **lgrai.app's `/self` now names each org's address** (`orgs[].address`), which is how the server
    knows the tunnel's.
  - **The status page's Прил. 32 panel** shows the path, and a hint while it is undeclared, missing,
    or broken (e.g. the link went down to Control). An admin declares it there.
  - `docs/supto/FUNCTIONAL-DESCRIPTION.md` §13 is the on-prem variant the spec asks for.
- **The digest's on-prem lines (FR-20.100, P3-8b; `buildServerSection`).** An org's digest is built
  on its home (FR-20.85), so on a master it gains a `server` section: lgrai.app's copy (behind by how
  much, the last page's age, from `lastSelfAnswer`), the last backup there, and what waits in the
  outbox, each red past FR-20.101's threshold (`ALARM_AT`): `unheard` (no `/self` for an hour, or
  never by an API up that long; ⚠ never just after a start, when the first tick has not run),
  `mirror_lag`, `backup_stale` / `backup_none` (only once the org's home is 26 h old),
  `queued_old`. Any alarm keeps the day off "all clear". `settings.dailyDigest.sections.server`
  (default on); never built on lgrai.app.
- **Where the master answers**: the supervisor's health frame carries `lan {url, caFingerprint}` from
  `state/lan.json` (only while the LAN ingress is on); `sanitizeHealth` keeps it only in the shape a
  desktop takes (`LAN_URL`, `CA_PIN` in `repoint-token.ts`).
- **A re-point** (`desktop:repoint {instruction, node, name}` on `/ws/desktop`): an EdDSA JWS, typ
  `lgr-repoint+jws`, for ONE desktop (`sub`), its org, the master and the move's epoch, the
  master's LAN URL and CA pin; 30 days. Signed with `REPOINT_SIGNING_KEY` (sealed in lgr-secret),
  verified by the desktop against `config/src/repoint-keys.json` built into it. ⚠ The signature is
  the point: a till reaches lgrai.app through the machine's trust store, so a TLS-inspecting middlebox
  it trusts could otherwise send it to a server of its own, pinned from then on.
- **`desktop:moved {node, name}`** instead when global cannot say where (no `health.lan`, the node
  removed, no key): the shell says the org moved and offers to pair.
- **When**: at the flip (`repointOrgDesktops`, after `copied`), at every later authentication, and
  on the heartbeat (a flip on another process), each followed by `desktop:error {code: 'org_moved'}`
  and a close: a shell older than P3-6b takes that as any refusal. ⚠ Nothing of a moved org's desktop
  is written on global (`lastSeenAt` would be refused: the rows are the mirror's now).
- A moved org's desktop on the fiscal bridge is refused `org_moved` before its device is marked
  online, and a write a desktop route makes (`PUT /desktop/v1/self`) answers the home gate's 409
  (`spaErrorHandler` maps `HomeElsewhereError`, which was a 500).
- Global only: the move back (P3-6c) is the master's to announce.
- **The shell** (`packages/desktop/src-tauri/src/repoint.rs`, `main.rs#follow_repoint`): believes
  an instruction only under a key built into it (`include_str!` of `repoint-keys.json`), for its
  own desktop id and org (`registration.json`), above `settings.homeEpoch` (a replay cannot send
  it back), with a LAN origin `trust::may_pin` allows and the dates within a day of its CORRECTED
  clock; then `trust::confirm`s the master's CA against the pin, saves server + pin + epoch, and
  RESTARTS (`prepare_exit` + `app.restart()` from a thread: Tauri then runs `RunEvent::Exit`, where
  the single-instance plugin releases its mutex before the relaunch). Not followed: `status.orgMoved`
  and the Overview's `org-moved` banner; the next connection brings the instruction again.
  ⚠ `save_settings` keeps the on-disk `homeEpoch`, as it keeps `master`.
- ⚠ The shell and global verify ONE vector (`desktop/src-tauri/src/repoint-vector.json`, signed by
  global's own signer with a throwaway key): change either verifier and the other's test says so.
- Tests: `desktop-repoint.flow` (9), Rust `repoint::tests` + `presence::tests`, `uplink::tests`
  (the lan in health). ⚠ Not yet walked with a real shell: this PC holds a real enrolled desktop
  (a second shell hands off to it), so the walk is owed to the VM lane before the next desktop release.

## Moving an org back to lgrai.app (2026-10-27, FR-20.80, plan step P3-6c)

The org admin starts it on lgrai.app's Servers page ("Move back to lgrai.app" on the org's home
server; `POST /api/org/:orgId/moves/preflight` and `POST /moves/` with `{ to: 'global' }`). The
org's data never travels as a copy: global's mirror already holds it, and the move waits until the
mirror holds ALL of it. Global: `services/biz/move/move-back.service.ts`; the master:
`move-worker.service.ts#moveBack`. `org_moves` with `kind: 'to_global'`, `from` the master.
- **Preflight**, every check at once:
  - the org's home is one of its servers, which is registered, at Full, with no clone alarm,
    connected on both sockets and healthy;
  - no till open and no fiscal command in flight there (its health frame's `posOpen` and
    `fiscalInFlight`; unknown is not 0) and no open session among the mirrored rows;
  - a live mirror (no reconcile running: `mirror_state.reconcile` done, or none), and a whole one
    (no document set aside, `mirror_whole`, P3-2c);
  - every file the mirror's rows name is on lgrai.app or on its way. A file the server cannot send
    blocks the move unless the admin leaves it behind (`allowMissingFiles`).
- **Asked** (`freezing`): global records the move and re-welcomes the master, so a records-only
  org's files travel now (`movingBack`). The master's worker (every 10 s) refuses while a till is
  open, a fiscal command prints or a job runs (`failed`). Otherwise it writes the move into the
  org's audit trail (here, the org's home) and freezes the org: `OrgHome.state: 'freezing'` at the
  same epoch. ⚠ The capture never disables an org, so a frozen org's last pages and files still go.
- **Drained** (`copying`). From `DRAIN_AFTER_MS` after the freeze (twice the home cache, plus a
  capture round), the master reports its journal head (`POST /api/node/v1/moves/:id/drained`) on
  every tick. Global answers what it still waits for:
  - `pages`: the mirror's watermark below the head;
  - `files`: `mirrorFilesStatus` not complete;
  - then `need: 'digests'`: the master sends `homeDigests` (at most once a minute);
  - `wait: 'digests'` with the collections that differ, until they are equal.
  - ⚠ A mismatch WAITS (a page may still be on its way); only the timeouts abort: 30 min to freeze,
    6 h to drain.
- **Verified** (`verifying`). Global's move-back tick puts every file back where its row says
  (`placeFilesBack`: from the content store, a file already there with the right bytes stays, one
  with other bytes is replaced; idempotent), because global reads an org homed here BY PATH. Then
  the flip.
- **The flip**, in one transaction that first claims the move:
  - the epoch up by one, the home global, `homeEpochHighWater`;
  - the org's `mirror_state` deleted.

  After it, the content store (`dropMirrorBlobs`) goes, and the master is re-welcomed.
- **The master** hears `done` (from `drained` or its moves) and sets its home record to
  `{home: 'global', epoch}`. It keeps a read-only copy (its home gate refuses writes). ⚠ A later move
  to that master needs the copy removed first: the import refuses an org with data.
- **Its desktops follow** (FR-20.82, the second step):
  - `drained`'s `done` answer carries one CLOUD re-point per active desktop of the org
    (`cloudRepointsFor`): the same JWS as P3-6b's, signed afresh on every answer with
    `REPOINT_SIGNING_KEY`, but with `node: 'global'`, `server` = global's own public https origin
    (`OAUTH_BASE_URL`) and NO `fp`;
  - the master keeps them (`keepCloudRepoints`, `NodeState cloud-repoint:<org>`), asking global
    again if the answer was lost;
  - its `movedFor` hands each desktop its own instruction (`desktop:repoint`), or `desktop:moved`
    for one global signed nothing for;
  - the shell (`repoint.rs`) believes a pinless one ONLY for the cloud built into it (`CLOUD`, `https://lgrai.app` unless
    `LGR_CLOUD_URL` at build time): anything else is `not_our_cloud`, and a cloud one carrying a pin
    is `bad_claims`. Followed, it drops the master's pin, saves the cloud and the epoch, and restarts.
    ⚠ Without that rule a pinless instruction would send the till wherever its signer said, trusted
    through the OS store.
  - ⚠ Both verifiers test the cloud cases against the one vector (`repoint-vector.json`, regenerated
    with a new throwaway key: `jwsParts`, `cloudJwsParts`, `cloudOtherJwsParts`,
    `cloudPinnedJwsParts`).
  - Until a desktop release carries the shell's half, the desktops show the org-moved banner and
    re-pair by hand.
- **An abort** (the admin, a refusal, a timeout) leaves the home where it was; the master unfreezes on
  its next report. Global writes no audit entry for it: the org's trail lives on its master.
- `homeDigests` (`move/home-digest.ts`): per collection, over `homePart` (what pages carry, never
  global's or a node's own parts), canonical EJSON with keys sorted at every level (arrays keep their
  order), type-exact (`promoteValues: false`).
- Tests:
  - `move-back.flow` (7): the digest, the preflight, the drain from pages to files to digests, the
    placement and flip, a wrong file replaced, abort and timeouts, and the master's freeze, report,
    leave, refusals and unfreeze;
  - `two-node/move-e2e.script.ts`: the forward move, then BACK with a real `lgr-server` (a file the
    shop made comes home by content and lands at its stored path; global writes the org again).

## Promoting lgrai.app's copy of a lost server (2026-10-27, FR-20.81, plan step P3-6d)

When an org's server is gone for good, the org admin makes lgrai.app's mirror its home: "Promote
lgrai.app's copy" on the Servers page, on the home server's row while it is not connected
(`POST /api/org/:orgId/moves/promote/preflight`, `POST /moves/promote`). Global:
`services/biz/move/promote.service.ts`; `org_moves` with `kind: 'promote'`.
- ⚠ **The danger is not lost data, it is a server that is only cut off**: still issuing invoices in
  the shop above the mirror's counters, while lgrai.app issues the same numbers to other customers.
  So a promotion takes EVIDENCE, and freezes the legal series after it:
  - preflight: the home is one of the org's servers, no other move, the server connected on neither
    socket (one that answers is moved back instead), and a mirror to promote;
  - the attestation: the server is off or destroyed, its tills are disconnected, and the slug typed;
  - 24 h of silence (`SILENCE_MS`, from `ServerNode.lastSeenAt`) unless destroyed is attested
    (`not_silent_long_enough`);
  - the dialog states the loss window (`lossFrom` = `mirror_state.lastPageAt`) AND the
    duplicate-number risk, and how many files lgrai.app lacks.
- **The flip** is the move back's. The move is created `verifying` (no copy, no drain; it takes
  whatever files global holds, `allowMissingFiles`), and `moveBackTick` places the files and flips in
  one transaction: epoch + 1, home global, `homeEpochHighWater`, `mirror_state` deleted, and
  `OrgHome.seriesFrozen {since, reason: 'promoted', moveId}`. Then the content store goes, and the
  org's audit trail (here from now on) records the promotion and its evidence.
- **The legal series** (`LEGAL_SERIES`: `SALES_DOC`, `CASH_SALE`, and every `UNP-<device>`, in
  `sequence.service.ts`) stay frozen until a person records the last number the site issued in each,
  read off the last printed documents and the fiscal device's daily report (`GET`/`POST
  /api/org/:orgId/numbering/last-numbers`, on every node since P3-7; the Servers page's card).
  - Every series lgrai.app knows must be given, so none opens by omission (`series_missing`).
  - Each resumes above the higher of the site's number and the mirror's (`ensureSequenceAtLeast`,
    never lowered). Then `seriesFrozen` is unset, and the change audited.
  - `getNextNumber` (legal prefixes) and `generateUNP` refuse while frozen (`SeriesFrozenError` →
    409 `series_frozen`, in `spaErrorHandler`). Drafts, proformas, bills, orders and journal entries
    go on.
  - ⚠ **Every issuing path refuses BEFORE it moves anything** (`issuableRefusal`):
    - `/send` before its claim and its dispatch;
    - `insertRegisterDocument` before the insert (a storno gives its claim back);
    - an invoice for a cash sale before its placeholder;
    - an import's conversion before its number (one carrying its own number goes on).

    Refused at the allocation alone, a `/send` would leave a draft that had already dispatched.
- **The old server, if it comes back**, learns of the move from its moves (`movesForNode` lists a
  promotion of an org it was home of) and FENCES itself (`move-worker.service.ts#fenceHere`): home
  global at the new epoch, `state: 'fenced'`, `fenceCutoff` = the mirror's watermark at the
  promotion. It writes nothing more of the org and never resumes on its own; what it captured above
  the cutoff is exported to lgrai.app for review (FR-20.84, P3-6e, below). Global's welcome names the
  org `home: 'global'`, so the pump sends nothing of it.
  - ⚠ A done promotion stays in `movesForNode` however old (the others drop out after 30 days): a
    server back after a month must still fence.
  - ⚠ A REVOKED server is never told: its token is refused, and it goes on selling at the site. Revoke
    a server that was stolen, never one that may come back on its own.
- **Replacing a dead server** is a promotion followed by a move to the new machine (FR-20.79): a new
  node with new keys, its desktops paired again (a dead server re-points nothing). ⚠ A till session
  the lost server left open is in the copy, and the move's `no_till_open` refuses until it is closed
  (an admin closes it without the fiscal device: `closeWithoutFiscal`).
- Banners (P3-5): `home.seriesFrozen` on lgrai.app while frozen, `home.fenced` on the old server.
- Tests: `promote.flow` (4: the evidence; the flip, the freeze and the last numbers; the old
  server fencing itself; every issuing path refused before it moves anything) and
  `bun packages/tests/src/two-node/move-e2e.script.ts --promote` (real processes, 32 checks: the move
  to a real `lgr-server`, a file the shop made, the supervisor stopped, the promotion, numbering frozen
  then resumed above the site's number, and the restarted server fenced at exactly the cutoff).

## A master whose database went back locks its legal series (2026-10-27, FR-20.51, plan step P3-7, first slice)

A restore, a reverted snapshot or a clone can make a master issue a legal number the site already
gave a customer. So, on a master, for an org written there, the legal series LOCK
(`OrgHome.seriesFrozen`, the lock a promotion sets) until a person records the last numbers.
`services/biz/home/series-lock.service.ts`; `assertSeriesOpen` and the issuing paths' early refusals
(P3-6d) enforce it.
- **What locks them** (reason `restored` | `went_back` | `clone`, with a detail):
  - an in-app **Replace** restore (`applyRestore`), right before its first write, and only on a
    server lgrai.app never knew (below): a restore refused by a check locks nothing, one that fails
    mid-way stays locked. A **Merge** locks nothing: it only inserts what is missing and clamps every
    counter upwards;
  - the journal below its own high-water mark (`journalHwmTick`): the per-org `repl_orgs.seq` only
    grows in a database never rewound, and the mark lives OUTSIDE it, in `journal-hwm.json` beside
    the node token. Checked at the API's start, BEFORE it serves, and every minute
    (`series-lock-tick`, masters, its first run at start). ⚠ Only where the master CAPTURES: on an
    Air-gapped one `seq` never grows and it sees nothing (#549);
  - **the legal counters below their own mark** (`home/legal-mark.service.ts`, `legalMarkTick`,
    #549, capture or not): per org and legal series (`legalCounters`, the filter `legalSeriesOf`
    uses), the highest counter seen, in `state/legal-mark.json` AND copied to the backup drive
    (`<BACKUP_LOCAL_PATH>/LGR/State/legal-mark-<node>.json`), which a restored system-disk image
    leaves alone. The mark is the max of the two copies; never lowered; an older drive copy is
    brought up, never a lock. Start (before serving) + `series-lock-tick`.
    ⚠ Traps:
    - Only orgs home here AND `active`: a move in (or a re-seed) imports while `frozen`, with the
      counters empty meanwhile, and an earlier stay's mark would lock the org arriving whole.
    - The drive copy follows `pushBundleToLocalPath`'s rule: there, and NOT on the data's disk
      (`localDisk.sameAsData`). The base path is never created.
    - **The drive is BOUNDED** (`onDrive`: 10 s, one operation at a time). `BACKUP_LOCAL_PATH` may
      be a share, and a share whose server went away blocks a `stat` for good (NFS `hard`, CIFS) or a
      minute (UNC), while the API's start and the minute's other detectors wait on this tick. Past
      the bound, or while an earlier request still hangs, the drive is "not there". The local mark
      and the counters are checked regardless, and no blocked thread piles up each minute.
    - A copy naming another node is ignored.
    - **Damage ≠ an I/O error.** No JSON or no mark: renamed `.unreadable-<date>`, never
      overwritten, and a new mark starts. Not READ (an AV or a backup tool holding it, a
      permission): left as it is and not written that minute, with the drive's copy still compared.
      The unlock refuses 503 `mark_unreadable` meanwhile, before it writes anything.
    - Entries past a real counter's range (УНП > 9 999 999) are damage, dropped, never a floor;
  - the journal below **lgrai.app's watermark** (`linkAlarmsTick`; `/self`'s `mirrors`): the other
    mark kept outside, by global. A healthy master is never behind the pages it sent. ⚠ This is the
    one that catches a reverted VM snapshot: its own mark went back with the disk;
  - lgrai.app holding pages of the org **past the newest this database ever built** (`buildPage`,
    when the pump asks: `chain_unknown` with `wentBack`): a restored database whose chain the
    master can no longer continue. ⚠ Its pump stops that org WITHOUT telling global, so this is the
    master's own finding; global never records a refusal for it. Below the newest page built here an
    unknown chain concludes nothing (global may be the one restored);
  - what lgrai.app says of the master (`linkAlarmsTick`, every minute): a clone alarm, or its pages
    refused as a history that went back (`instance_changed`, `stale_journal`, `diverged`) more
    recently than its last applied page. `GET /api/node/v1/self` carries `cloneAlarm`, `wentBack`
    and `mirrors` (per org with a chain: `watermark`, `lastPageAt`);
  - **a clone on the shop's network** (AC 50; `packages/server/src/lan_clone.rs` →
    `state/clone.json` → `lanCloneTick`, at the API's start and every minute). The LAN advert
    carries this start's nonce (`boot`, the uplink's `bootNonce`); every 5 minutes the supervisor
    browses `_lgr-server._tcp` for this node from ANOTHER start at ANOTHER address, and PROBES it: a
    TLS handshake with its LAN ingress that trusts only this server's own LAN CA and checks no name.
    ⚠ The probe is what makes it evidence: an advert is anyone's to send, and a crash leaves this
    machine's own TXT record in caches for up to 75 minutes (RFC 6762), after a DHCP change at another
    address; only a copy of this disk completes that handshake (a clone re-issues its certificate for
    its own address, under the same CA). The record's `at` is renewed at every sighting, so a clone
    still answering after the unlock locks again. Only while the LAN ingress is on (nothing advertises
    otherwise).
    - ⚠ **Every resolve is cancelled, the answered ones too** (#784, `advert.rs`). On Windows a
      `DnsServiceResolve` that has answered goes on running until `DnsServiceResolveCancel`, with
      thread-pool workers, handles and memory of its own. Each round resolved this master's own advert
      and left it running: on the soak the supervisor's threads rose after each round, higher each
      time (16 after 8 h, 86 after 44 h), and its private memory about 0.15 MB an hour. The sampler,
      every 300 s against a round of about 303 s (3 s of browse, then 300 s), saw it only in bursts
      every 8.5 hours.
- ⚠ **A history that went back is RECORDED once** (`noteWentBack`, `repl_orgs.wentBack {at, reason,
  detail}`; reason `mirror_ahead` or the mirror's refusal), and numbering locks with the record,
  never with the sign. The pump sends the refused history again on every new session and lgrai.app
  dates each refusal anew, so a sign seen again after a person recorded the numbers must find the
  record and change nothing. The re-seed from the mirror is what clears it.
- **The anchor is never evicted** (`buildPage`): `repl_orgs.pages` keeps the 32 newest pages AND
  the one global last said it stands on, and a page built again with the same rows is recorded once.
  ⚠ Before, 32 retries while global could not apply (it errs every 5 s) pushed the anchor out, and
  the org stopped for good on `chain_unknown`, which now would also read as a database gone back.
- **lgrai.app is told** (`reportOrgState`, every minute, `POST /api/node/v1/org-state` →
  `recordOrgState` → `ServerNode.orgState`): per org written there, the journal's head, the
  went-back record and the numbering lock with its reason. Kept for the orgs the server is registered
  for only, known reasons only, text cut short, no date after now; `orgStateFor` puts ONE org's on the
  Servers page (chips "Database went back", "Numbering locked" with the reason as a tooltip, ×4).
  The master's word, shown to the admin: nothing on lgrai.app decides on it.
- ⚠ **A Replace restore is REFUSED on a master lgrai.app knows** (`replaceRefusedHere`, before
  anything is read or written, no `RestoreRun` row): registered at any link level, capturing, or with
  pages of the org built. Its deletes and rewrites are journaled like any other write, so its pages
  would carry the backup's state to the mirror and delete there what the backup lacks (AC 36's "cannot
  overwrite the mirror"). The way back to a backup is a move to lgrai.app and a restore there; Merge
  stays available.
- **The unlock** (`numbering.controller.ts`, `GET`/`POST /api/org/:orgId/numbering/last-numbers`,
  admin, every node; the card on the Servers page, with the reason):
  - each series resumes above the person's reading and, on a master that can ask, the mirror's
    numbers (`GET /api/node/v1/legal-series?orgId=`, `mirrorLegalSeries`; ⚠ a query parameter: a
    path with `:orgId` is a user's org route to the tenant guard); with the link down,
    the person's reading stands alone;
  - and, on a master, above its own legal mark (#549, `legalMarkOf`), with an audit change per
    series the mark raised past the reading; the GET returns it as `mark`;
  - it records `seriesUnlockedAt` and resets the journal's mark (never the legal mark).
- **Locked by hand** (#549, the runbook after a revert nothing sees, server-install.md):
  `POST /api/org/:orgId/numbering/lock {note?}`, admin, master only (404 on lgrai.app), reason
  `restored`, detail `locked by <name>: <note>`, audited once, idempotent. The UI is
  `web/src/modules/portal/views/settings/LastNumbersCard.vue`, shared by the Servers page (lgrai.app, after a
  promotion) and the master's status page (`on-server`: the lock button, and the record card a
  master never had: its Servers page shows only "not here").
  - ⚠ A sign seen again does not lock again: replication stays refused until a re-seed, and the
    journal may stay below its marks a while. The went-back record decides that (above); a clone
    alarm counts only when it is newer than `seriesUnlockedAt`.
- ⚠ An org arriving by a move resets the mark (`activate`): an org that left and came back starts a
  new journal, which its old mark would read as a rewind.
- **The fiscal device as a witness** (AC 49; `home/device-witness.service.ts`). While numbering
  waits, `GET /numbering/last-numbers` asks each active device of the org for its last document
  (`getLastReceiptNumber`, 5 s). Beside it is the last fiscal receipt this database recorded on the
  device (`register.fiscalReceiptNumber` by `register.fiscalDeviceNumber`), and how many documents
  the device printed since. The `POST` reads them again and keeps them in its audit entry
  (`fiscal device <number>: last document`, the database's receipt → the device's word).
  - ⚠ **Evidence, never a lock or a floor.** An Eltrade's 71h counts every document: receipts,
    stornos, text receipts, X and Z reports, and the keyboard's. So a device ahead is normal after a
    Z-report, and no LGR series steps with it. Locking on it wants the device: what its counter
    counts, and whether it moves when the device sells on its own.
  - States: `read`; `unsupported` (Tremol); `not_connected` (no bridge here: another pod or
    process); `error` (including no answer in 5 s). Nothing asks a device while numbering is open.
  - Tests: `device-witness.flow` (3).
- Bringing a re-seed's kept sales into the books is P3-7g (below).
- Tests: `legal-mark.flow` (11: written and raised by issuing, УНП included; an Air-gapped
  database-only rollback locked where `journalHwmTick` sees nothing; a whole-disk revert caught by
  the drive copy; no/unplugged/same-disk drive; an older or foreign drive copy; the unlock's floor
  and its audit; not a master / not home / a move still frozen; non-counters and a damaged mark; a
  write that fails; the lock by hand over HTTP, 403/409/404). `series-lock.flow` (7: the mark and the unlock; global's alarms, the mirror's floor, no
  re-lock, a refusal dated anew after the unlock locking nothing; the journal below global's
  watermark, no re-lock until the record is cleared; `nodeSelf`; a Replace locking before its first
  write where lgrai.app never knew the server, a refused one or a Merge locking nothing; a Replace
  refused where it knows the server; the report and what lgrai.app keeps of it; a clone on the LAN
  locking, not again after the unlock, again while it goes on answering); `lan_clone.rs` (4: what is a
  candidate; what is recorded; a real handshake: a copy of this disk completes it with a certificate
  re-issued for its own address, another CA and nothing listening do not);
  `replication-pages.flow` (+2: the anchor through 40 rebuilds and the chain going on from it, a
  mirror past every page built here; `pageFor` recording and locking once).

## Re-seeding a server from lgrai.app's copy (2026-10-27, FR-20.71, AC 36, plan step P3-7)

A server whose database went back underneath the mirror (above) can no longer continue its chain,
and its numbering is locked. The mirror is the newest complete copy there is and knows every delete
made since the backup, so the org admin re-seeds the server FROM it: its copy of the org is REPLACED,
never merged ("only what it lacks or holds older" would bring back what was deleted since).
`org_moves {kind: 'reseed'}`, home and epoch unchanged. Global: `services/biz/move/reseed.service.ts`;
the server: `move-worker.service.ts#reseedHere`.
- **Preflight** (`POST /api/org/:orgId/moves/reseed/preflight`, admin): home the server, active; no
  other move; registered at Full, no clone alarm (decide which machine is real first), its seal key;
  both sockets, healthy, room, no till open, no fiscal command; the mirror has a chain; and the
  server's database WENT BACK: its org-state report says so, or the mirror refused its history since
  its last page. ⚠ Re-seeding a server that did not go back replaces newer data with older.
  ⚠ Both routes are for an org written ELSEWHERE, so the home gate must let them through: the
  preflight is in `READ_ONLY_WRITES`, the start in `GLOBAL_STATE_WRITES` (`route-class.ts`). Missing,
  both answered 409 `org_home_elsewhere`; only the real-process e2e saw it, the services-level tests
  call past the gate (`reseed.flow` has an HTTP test for it now).
- **Start** (`POST /moves/reseed {slug}`): created `copying` with `buildingAt: new Date(0)`, so
  `moveTick` takes it at once as "a build that died long ago"; it builds the move bundle of global's
  MIRROR (credentials sealed to the server's key) and `buildMirrorFilesSidecar` (every file the
  mirror's rows name, read from the content store by hash, at its row's path; `buildFilesSidecar` now
  takes explicit `entries`). Nothing freezes on global, and global writes none of the org's trail.
- **The server**, whatever global's preflight said, re-seeds only if `repl_orgs.wentBack` is set;
  else it reports `failed`. Then: the org `frozen` (same epoch) and `repl_orgs.pages` cleared, so
  no page continues the old chain; after 2 × `HOME_CACHE_MS`, everything the org holds is KEPT ONCE,
  for good, at `<org>/docs/reseed/<move>.ndjson.zst` (under `docs/`, so its backups carry it: what
  the server wrote that lgrai.app never received exists only there and on paper), with what the copy
  lacks (`notInCopy`: documents only there, issued sales and their numbers); then
  `discardMoveImport` + `importMoveBundle` + the files + `forgetFeedCursors`, and `copied` with
  `replaced`. A failed round is tried again; the org stays frozen.
- **The flip** (`reseedCopied`): the server's digests are compared with the COPY's (`m.digests`),
  never with the mirror's as it is now (global's own fields of a split document may change
  meanwhile); equal, one transaction claims the move and deletes `mirror_state`, and the server's
  bulk socket is welcomed again. Its pages start a new chain from 0: what the mirror holds, re-sent
  unchanged, and tombstones only for what it never held, so nothing on the mirror is deleted.
- **Done** on the server: unfrozen, the went-back record cleared, the mark reset, the re-seed in the
  org's trail. ⚠ Legal numbering STAYS LOCKED: what the server issued between its last page and the
  failure is on paper and in the fiscal device only, so a person still records the last numbers.
- **Aborted**: the server puts back what it replaced from the kept copy, then unfreezes (a rollback
  that fails leaves it frozen, loudly). An abort before anything was replaced only unfreezes.
- The Servers page offers "Re-seed from lgrai.app's copy" on the home server's row while it is
  connected and says its database went back; the dialog runs the preflight, says what is replaced and
  kept, and wants the slug. The move banner says, when done, how many documents were kept and the
  issued sales among those lgrai.app lacked (×4).
- **The kept sales into the books (P3-7g; `move/kept-import.service.ts`).** On the server's status
  page an org's admin asks once (`GET /org/:orgId/server/kept`, `POST …/kept/:moveId/import`: admin
  or `admin.settings`, on the server only, for a re-seed that FINISHED, i.e. phase `active`). The
  server's `kept-import-tick` then runs the kept file under the fenced import's own rules: the
  shared `Ctx` now carries `runId` and `source`, and `importedFrom.kind` is `reseed_kept`.
  - **The candidates.** The file is read once. Its documents are checked against the org as it is
    now, in batches of 1,000 ids. Only those it holds no longer are candidates, plus this run's own
    earlier imports, so a run cut short finishes and records them.
  - **Brought in:**
    - every NON-DRAFT invoice, booked here (stock below zero if need be, the journal entry, the
      payments' entries);
    - the till sessions they name, journaled at the end once all their sales are in;
    - movements of their own that moved stock;
    - the contacts, products, categories and stores these NAME.
  - ⚠ **Master data only when named.** Nothing in the app hard-deletes it, so a named one is new
    work. An unnamed one might be something a raw script deleted after the restore point, so it is
    counted in `keptOnly` and never resurrected.
  - **Left for a person:** drafts (`kept_draft`), and what names something neither copy holds. A
    number the copy gave to another document comes in flagged (AC 51, below).
  - **Never touched:** what the copy holds.
  - **Bookkeeping.** Rows in `fenced_import_items` with the re-seed's id as the run, state in
    `NodeState` `kept-import:<moveId>` (lease 10 min), audited. Numbering continues above every
    number brought in (no lock check: it is a raw counter bump, never an issue).
- Tests: `reseed.flow` (7: the preflight and its went-back evidence; the copy of the mirror with its
  files and the flip, the mirror losing nothing; the routes through the home gate over HTTP; a
  differing copy aborted; the server freezing, keeping, replacing and unfreezing with numbering
  still locked; a server that did not go back refusing; an abort rolling back from the kept copy);
  real-process `two-node/move-e2e.script.ts --reseed` (a real master's documents, journal and
  outside mark taken back to a snapshot, the mirror ahead: found by the master itself, recorded,
  locked, told; re-seeded; what was made since back, what was deleted since gone, the mirror
  untouched, a new chain caught up).

## Reconciling lgrai.app's copy after a master lost the record of its changes (2026-10-27, FR-20.70, plan step P3-7f)

Lost history (FR-20.61: the oplog no longer reaches the saved resume token, a token that no longer
parses, an invalidate, a captured collection DROPPED) raises the master's journal epoch, and the
tailer journals every document it HAS again (`seedOrg(…, 'upsert')`). What it DELETED in the gap is
in no row. Until P3-7f global refused the new epoch (`reconcile_required`) and the pump stopped the
org: the mirror stalled for good. Now (`services/biz/replication/reconcile.ts`, `apply.ts`):
- **Global applies the epoch's first page if it continues the chain** from the watermark
  (`decide` → `reconcile`): the master still holds the page global stands on, so its database did
  not go back under the mirror (that is the re-seed's, above). `mirror_state.reconcile
  {journalEpoch, since, deleted, kept[], head?, doneAt?}` follows it.
- **The master drives the id pass** (`mirrorReconcileTick`, every minute, master only, at Full): for
  an org written there whose journal is whole at an epoch above `repl_orgs.reconciledEpoch` (set at
  the FIRST seeding; absent means 1), it asks `GET /api/node/v1/reconcile/ids?orgId=&coll=&after=`
  (EJSON, the ids keep their types; 1,000 a page, 50 pages a tick) and journals each id again
  (`rejournal`: as it is here, or as GONE). Where it stands is `repl_orgs.reconcile`, so a cut tick
  goes on from there. With every id asked it reports `POST /reconcile/done {orgId, journalEpoch,
  head, asked}` and marks the epoch reconciled; global sets `doneAt` once its watermark reaches
  `head` (checked against the watermark as it is NOW: a page applied meanwhile read no head).
- ⚠ Global answers only the org's home, registered for it at Full, with no clone alarm, and only the
  ids of ITS copy of that org (FR-20.66). The org's own document is never asked.
- ⚠ **No page deletes an issued sale** (FR-20.51; `issued-sales.ts`: an invoice with a number that
  is not a draft, any till transaction): a tombstone for one the copy holds is not applied, the copy
  keeps it, with a `sale_kept` alarm and on the reconcile's `kept` list. Nothing on a home deletes
  one (a draft only), so a home without it lost it, and the copy may be its only record.
- Numbering is NOT locked: the master lost a record of its changes, not its data. The move back
  waits while a reconcile runs (`mirror_live`). The Servers page's "Files on lgrai.app" card says
  the copy is being made equal to the server again, then when it was, how many documents went, and
  the issued sales it kept (×4).
- Not yet: the reconcile on demand, and after the journal's tombstones are pruned (nothing prunes them).
  ⚠ A kept sale also holds a move back (the copy then differs from the server, and P3-6c waits on a
  mismatch): bringing it back onto the server is the same audited import the re-seed's kept sales
  wait for.
- Tests: `mirror-reconcile.flow` (7: the copy made equal, what the gap deleted gone, what it changed
  come, an issued sale kept; only a chain-continuing page raises the epoch; the master's word before
  the first page; no page deletes an issued sale; the ids to the org's home only, page by page; a
  first seeding needs none; a cut tick goes on); real-process `two-node/move-e2e.script.ts --reconcile`
  (a captured collection dropped on a real master and an issued sale deleted unseen: a new epoch,
  taken by lgrai.app, the copy made equal but for the sale it keeps, numbering open).

## What a fenced server did after the cutoff (2026-10-27, FR-20.84, plan step P3-6e)

A server that comes back after a promotion fences itself (above), then EXPORTS everything its
journal captured above the cutoff and sends it to lgrai.app, where a person reviews it and brings it
into the books through the audited import (second half, below). Nothing is imported on its own. `services/biz/move/fenced-export.service.ts`; the master's half is
`fenced-send.ts#exportFenced`.
- **What it holds** (`lgr-fenced/1`, one zstd stream):
  - every document behind a `repl_journal` row above `fenceCutoff`, as a move carries it
    (`moveProjection`);
  - ⚠ also every row of another journal epoch than the cutoff's (`OrgMove.fenceJournalEpoch`, from
    the mirror at the promotion): a lost history journaled them again, and whether global saw them
    is unknown;
  - a document gone since, as a deletion;
  - the bytes of the files those rows name (`DocFile.currentPath`, a local `File.storagePath`),
    inline, so the evidence is one artifact; a file not on disk is counted (`missingFiles`);
  - a header (org, node, promotion, cutoff, epoch, journal head) and a trailer with every section's
    count and sha256.
- **Built once and kept** under the org's `docs/fenced/fenced-<moveId>.ndjson.zst`, on the master and
  on global alike, so both sides' backups carry it. ⚠ Never discarded, whatever its state: it is the
  evidence the audited import keeps (Прил. 42: full, unchanged, with source and time).
- **Sent in chunks** of at most 4 MB (`PUT /api/node/v1/moves/:id/fenced-export?offset=&size=&sha256=`,
  `GET` the same for where global stands), 16 a tick. A chunk anywhere but where global stands is
  answered 409 `offset` with that offset, so a cut link resumes.
  - The first chunk fixes size and sha256 for good: another is 409 `export_changed`.
  - Global writes at the offset and NEVER truncates: a slow retry of an earlier chunk must not cut off
    the ones after it.
- **Checked when whole**: the sha256 against the announced one, then `readFencedExport`, every section
  against the trailer. Either failing makes it `refused`, kept on both sides (`fenced_exports`, node
  state, records its arrival).
  - ⚠ One org's (AC 38): a document of another org, a collection a move does not carry, or a file path
    outside the org's tree refuses the bundle.
- **The review** (`GET /api/org/:orgId/moves/fenced-exports`, admin; a card per export on the Servers
  page): counts per collection, deletions, files, and the sales and invoices by number, each checked
  against lgrai.app NOW:
  - `absent`: new here;
  - `same_id`: made before the cutoff, changed after;
  - `collision`: lgrai.app gave its number to another document, which the import will resolve by a
    credit note and a re-issue (FR-20.51), never by an edit.
- Tests:
  - `fenced-export.flow` (6): what it holds, AC 38, the chunked receipt, refused and kept, the
    review's three cases, and the worker exporting once and sending until global has it, across a
    cut link;
  - `move-e2e.script.ts --promote` (43): the shop's link CUT by the chaos proxy, two sales made while
    cut, the promotion, and on the link's return the fence, the export with exactly those sales and
    their customer, the same bytes on both sides, the review naming the collision, and the import.

### The audited import (second half)

"Bring into the books" on the review card (`POST /api/org/:orgId/moves/fenced-exports/:id/import`,
admin, asked once) sets `FencedExport.import`. Global's `fenced-import-tick` (every 10 s) runs it in
batches of 200 under a 2-minute lease, phase by phase:
- what a sale names (contacts, product categories, products, warehouses, tags);
- till sessions;
- sales;
- stock movements;
- documents and their files;
- the site's audit trail.

`services/biz/move/fenced-import.service.ts`.
- **Kept as it was** (Прил. 42): a document new to lgrai.app is inserted with its own `_id`, number,
  dates and content. A sale gets `Invoice.importedFrom` {kind, exportId, moveId, nodeId, at, by}. What
  it points at that stays behind is dropped: `journalEntryId`, each payment's `journalEntryId`,
  `register.movementId`.
- **Booked here as lgrai.app would have** (`bookSale`):
  - an issued sale: `createInvoiceStockMovement` with `allowNegative` (the goods left), its entry
    (`postInvoiceJournal`), each payment's entry (`postPaymentJournal`, on THAT payment), and
    `syncOrderForInvoice`;
  - an invoice for a cash sale books nothing of its own (#171);
  - a bill: its receipt and its orders, no entry (as `/receive`);
  - a till sale: its stock, `register.movementId` set to it. Its entry is its session's: an imported
    closed session drops the site's `journalEntryId` and is posted at the end
    (`postPosSessionJournal`), only if EVERY sale of it came in;
  - a stock movement of its own (a delivery, a transfer, a write-off) that the site applied
    (`completed`/`confirmed`): inserted as a draft, then `confirmMovement`. A movement number lgrai.app
    has since used gets the next one (`importedFrom.number` keeps the site's).
- **All or nothing per document**: a sale whose stock cannot be booked is taken out again (`failed`).
- **Left for a person, each with why** (`fenced_import_items`, node state, one row per document):
  - `same_id`: changed here as well;
  - `number_taken`: only before migration 0010, or a third document for a number already
    issued twice (since AC 51 a second one comes in flagged, `imported:number_clash`);
  - `missing_reference`: a sale naming a product, warehouse or customer lgrai.app does not hold;
  - `made_by_its_sale`: a movement its sale's import makes again;
  - `unique_conflict`;
  - `deletion` (never applied);
  - `not_imported_kind`: everything else, journal entries and payment/cash orders included.
  - A draft's number is no legal number: a taken one gets the next draft number.
- **Numbering continues above** every number imported (`ensureSequenceAtLeast`), the УНП of each
  device included.
- **Resumable**: a document already ours (`importedFrom.exportId`) is booked on, never inserted
  again, and every booking checks what it would create first: a stock movement for the sale, its
  `journalEntryId`, each payment's, the session's.
- ⚠ `postInvoiceJournal`/`postPosSessionJournal` are the event handlers' bodies, exported unchanged
  (refactor only). `invoice.posted` itself is NOT idempotent: the import checks `journalEntryId` first.
- ⚠ The repository's invoice carries its payments WITHOUT their `_id`s or entries:
  `postPaymentJournal` reads the invoice raw and stamps the one payment with a positional `$set`.
- ⚠ `confirmMovement` leaves `completed`, not `confirmed`: test for both.
- The review shows, per sale, what the import did; the server's name comes with the export, so a
  removed server shows its name, not its id. Count labels are plural-free ("Files: 1") in all four
  languages.
- **A legal number issued twice (AC 51, FR-20.51; `services/biz/number-clash.service.ts`).** Both
  documents are on paper, so both are in the books under the number. The second to reach the database
  carries `numberClash {withId, withNumber, source, at}`.
  - ⚠ **The unique key is `{orgId, invoiceNumber, numberClash.withId}`** (`INVOICE_NUMBER_KEY`,
    migration `0010-invoice-number-clash`, which replaced `orgId_1_invoiceNumber_1`). Every
    ordinary invoice has no `numberClash` and the key reads it as null, so `(org, number)` stays
    exactly as unique for them. The pair's second fits; a third never does.
  - ⚠ **`numberClash` is a SINGLE NESTED SUBDOCUMENT**, like `cashSaleRef`. A nested-path object
    would be materialised on every invoice (as `stockSource` is), and the key would no longer read
    null for ordinary documents.
  - ⚠ **A partial index cannot do this:** `partialFilterExpression` takes no `$exists: false`.
  - **Remedy** (spec §5.5, ЗДДС чл. 116): the LATER of the pair is annulled by a credit note and
    re-issued under a new number, never edited or deleted. "Prepare the correction"
    (`POST /org/:orgId/invoicing/number-clashes/:id/prepare`, `invoicing.write`; listed by
    `GET …/number-clashes`) makes two DRAFTS for a person to issue:
    - a credit note (`relatedInvoiceId` = the later document) and its re-issue;
    - both carry `stockSource.marker` `number_clash:<id>`, so neither moves stock;
    - neither copies the lines' `orderRef`;
    - payments stay on the annulled document, for a person to allocate.
  - Only an outgoing invoice is prepared. A cash sale's legal number is its УНП, so a cash-sale pair
    is corrected by a person.
  - The Sales invoices list shows the banner and the dialog (`NumberClashBanner.vue`, ×4).
  - Rollout: `bun run migrate` on prod after the deploy. Until it runs, the old key refuses the
    pair and the imports leave it `number_taken`, as before.
- Tests: `number-clash.flow` (5: the key; the migration twice; the correction, of either
  document, stock-free and once; a cash sale refused; the routes), and the fenced and kept imports'
  flags.
- Tests: `fenced-import.flow` (3: the real export of a second database playing the site, imported to
  the end and checked against the books; a crash repeating nothing; the refusals).

## Read-only where the org is not written (2026-10-27, FR-20.75, plan step P3-5, first half)

Above every page of every app, `ui-shell/HomeBanner.vue` says when the org is not written here. It
reads `GET /api/org/:orgId/home` (`services/biz/home/home-status.service.ts`, `home.controller.ts`):
any member of the org may, nothing in it is secret, and it is in the PIN scope too.
- **On lgrai.app, an org homed on one of its servers** (`home: 'master'`) is a read-only copy:
  - the server's name, and whether it holds both sockets now;
  - while it does not, since when (`lastSeenAt`);
  - as of when the copy holds (`mirror_state.lastPageAt`).
  - Online it is an info banner; offline, a warning.
- **On a master, an org that went back to lgrai.app** (`home: 'global'`): the read-only copy it keeps.
- **A move under way** (`moving`: the home record not `active`, or a live `org_moves` row): nothing can
  be written until it ends.
- **After a promotion** (P3-6d): `seriesFrozen` on `home: 'here'`, a warning until the site's last
  numbers are recorded; and `state: 'fenced'` on the server it replaced, which is no move (`moving`
  leaves it out) but a server that writes nothing more of the org.
- An org written here: nothing shows (`home: 'here'`).
- Polled every two minutes, so a server going offline, or coming back, shows without a reload.
  The page that changes where the org is written says so at once (`ui-shared/useHomeChanged`:
  the Servers page when a move starts or ends, and when a promotion's last numbers are saved), or
  the banner went on saying "numbering waits" under "numbering resumes" for up to two minutes.
- **A refused write says why, in the reader's language.**
  - `setRefusalTranslator` (`ui-shared/useHttpClient`): the shell registers its words for a 409 the
    server names by code, and the interceptor rewrites `data.message`, which is what every view already
    shows. The client itself has no i18n.
  - `org_home_elsewhere` → `home.writeRefused`, `series_frozen` → `home.seriesFrozen`. Strings:
    `home.*`, ×4.
- The org's own address (P3-4) shows a static notice while its server is offline, never a sign-in
  (`api/src/tunnel/notice.ts`).
- Tests: `home-status.flow` (4).

## The mirror's files (2026-10-27, FR-20.66, FR-20.69, plan step P3-3)

An org homed on a master sends its files to lgrai.app's mirror behind its documents, on the bulk
socket. Global stores and reads them BY CONTENT, per org: `<UPLOAD_DIR>/<orgId>/blobs/<sha256>`,
recorded in `mirror_blobs` (`MirrorBlob`, node state). ⚠ Never where a mirrored row says: the
row's path is the master's to choose.
- **Who asks for what** (`services/biz/replication/mirror-blobs.ts#wantBlobs`): once an org's pages
  are caught up, the supervisor sends `blob-sync {orgId}`. Global answers `blob-want {want: [{sha256,
  offset, size}], more, files}`: the contents ITS rows of that org name and it does not hold
  (`DocFile.currentChecksum` of a document not in an archive, `File.sha256` of local rows, and
  `ArchiveUnit.sha256`), 64 at a time.
  - ⚠ Computed per org and from nothing the master lists. A store shared across orgs, or an answer
    from the master's own list, would tell any master whether another org holds some file (AC 52).
    Two orgs with the same bytes hold two rows and two files.
  - This replaces the plan's `blob-have {sha256[]}`: the master lists nothing.
- **Chunks** (`blob-frame.ts`): `LGRB` + version + a JSON header `{orgId, sha256, offset, size}`
  + at most 1 MB. The magic is not zstd's, so a chunk is never taken for a page.
  - The master's API reads them (`blob-source.ts#blobFor`, `POST /replication/blob` on the control
    socket): the org's rows with that hash (current documents, versions, deleted ones, imports,
    archive units), and only if the org is homed here at Full. At offset 0 it hashes the whole file
    first, so bytes that are not what their row says never leave (`hash_mismatch`).
  - Global (`acceptChunk`) takes a chunk only from the org's home (registered, Full, no clone
    alarm), only for a content it asked for, and only at its own offset. Anything else is answered
    with where to resume. The file grows as `<sha256>.part` and is named `<sha256>` once whole AND
    hashing to its name. A bad file is dropped and asked for again after a growing wait (10 min,
    doubling, at most a day).
  - `blob-unavailable`: the master holds no readable bytes for a content global asked for. Asked
    again after 6 h, and counted as **missing on the master**, which there is lost data.
- **The supervisor** (`replication.rs`): pages first, then a page is asked for before every chunk.
  While files wait, every other turn is theirs, so a busy shop's pages cannot starve them. It asks
  again after pages brought rows (at most every 10 s), and every 10 minutes regardless.
  - Files only where the welcome says `files: 'all'`. A global older than P3-3 says nothing, and
    gets nothing.
  - ⚠ `not_ready`, `not_full` and `not_home` from the API wait 10 s, never the 10 minutes of other
    refusals (`LAGGING`). The API reads the link level and the home through 5-second caches, so right
    after a registration at Full it may still say `not_full`. That stalled a fresh master's first pages
    for ten minutes; the mirror e2e caught it.
  - `lgr-server status` shows `bulk.replication.<org>.files`.
- **Global's own copy from before a move** is taken, never asked for. A file at a mirrored row's
  stored path, under the org and outside `blobs/`, that hashes to the row's content is COPIED into
  the store (a reflink where the filesystem has them, never a hard link: the original stays global's
  own). Bounded per ask (200 files / 512 MB). The same happens on read, one file at a time, so such a
  file opens even for an org that mirrors its records only.
- **Read by content** (`readsByContent`: on global, an org whose home is not global):
  - `resolveDownload`: the current file by `currentChecksum`; `?version=` by the version's `File`
    row; an archived document out of its unit's blob, checked against the row's checksum, and NEVER
    written back.
  - `getVersions` from the `File` rows, never `readdir`.
  - The compare dump is refused: it is made where the org lives.
  - A file not there answers 404 `file_not_mirrored`, or `files_not_mirrored` for a records-only
    org. The Files app says either in words (`mirror.*`, ×4).
- **Records only** (the metadata-only option): `Org.settings.node.mirrorFiles: false`, global's own
  part of the org, which no page overwrites. Set on the Servers page ("Files on lgrai.app", shown
  while a server is the org's home) through `GET/PUT /api/org/:orgId/nodes/mirror` (admin.settings,
  `GLOBAL_STATE_WRITES`). The PUT re-welcomes the master (`rewelcomeNode`), whose pump reads the
  choice from its welcome. Files already on the mirror stay and keep opening.
- **`mirrorFilesStatus`**: referenced, held, arriving, waiting, missing on the master, failing, and
  `complete`, which is what a move back (P3-6c, FR-20.80) must wait for.
- `MIRROR_FILES_MAX_GB` (50 by default) caps one org's files on the mirror. Past it, global asks for
  no more and raises an alarm: a master could otherwise fill the disk every org shares.
- Indexes: `File {orgId, sha256}` (partial), `DocFile {orgId, currentChecksum}`.
- ⚠ The mirror's own writes on a GET (taking a pre-move copy, re-asking for a file the disk lost) are
  global's node state (`mirror_blobs` and `blobs/`), never the org's data.
- ⚠ Global writing its own part of a mirrored org passes `{ timestamps: false }`. Mongoose would
  otherwise set `updatedAt`, which is the home's field, and the mirror would differ from the home
  until the master next sends the org. The e2e's digest caught it.
- Not yet:
  - removing blobs no row names any more;
  - pacing against the interactive socket (P3-2c);
  - putting blobs back at their stored paths when an org comes home to global (P3-6c, P3-6d).
- Tests:
  - `mirror-files.flow` (9): the lane, isolation, records only, pre-move copies, reads by content
    (AC 63), and an end to end through `blobFor` and the uplink;
  - Rust `replication::tests` (6 new);
  - `two-node/mirror-e2e.script.ts`, with a real supervisor: two files, one in three chunks, reach
    global and open there; records only stops a new file, and switching back sends it.

## Moving to the same server again, and what holds a move back (2026-12-08, FR-20.80, B31)

- A second move to a server the org was moved back from takes over the read-only copy that move back
  left (`move/take-over.service.ts`). lgrai.app's record of the move back (`org_moves.verified`: the
  digests, the line's version, `serverReleaseWhenLeft`) decides the preflight's `take_over` line or
  an `old_copy_<code>` refusal. The server proves its old copy against those digests, downloads
  lgrai.app's copy, proves it, records its licence (`removing`) and only then replaces the copy.
  `TAKE_OVER_MASTER_VERSION` (0.1.17) is the first release that keeps the record; its cut confirms it.
- A move back does not start while the server's legal numbering is locked (`numbering_open`).
- The kept sale: at the last comparison lgrai.app asks the server for the ids of its issued sales in
  the collections that differ (`need: 'sales'`) and names the sales its copy holds that the server
  does not (`org_moves.salesOnlyHere`). Every answer that says to wait carries since when and the
  latest detail; the Servers page shows them, and the server keeps them in its `draining` phase for
  its banner (`home.movingBack`), from the move back that froze the org now.
- The server's move round acts on each move inside one catch (`oneMove`): a failure ends only that
  move's round.
- Not yet:
  - bringing a kept sale into the server's books;
  - an administrator removing an old copy at the server.
- Tests:
  - `move.flow`, `move-back.flow`, `home-status.flow`, unit `home-wait` and `move-back-wait`;
  - `two-node/move-e2e.script.ts --second-move` with a real supervisor: there, back, the same server
    again through the take-over, back once more, and a copy changed by hand refused by name;
    `--reconcile` also starts a move back that waits on the kept sale, then cancels it. The script
    completes the server's setup through the supervisor's own setup calls after the first move,
    because setup cannot finish before an org lives on the server. With `--second-move` it prints one
    line saying which version its front reports to lgrai.app in the binary's place.

## A VAT number through lgrai.app (2026-12-08, FR-20.59/86, B37)

- A server with no key of its own asks lgrai.app to check an EU VAT number
  (`relay/vat-relay.service.ts`, `lookupThroughCloud`, 15 s), and only when the supervisor's
  `status.json` puts its link at Full. A Bulgarian EIK or BG VAT number stays at the server
  (`takesEuCheck`).
- lgrai.app answers at `POST /api/node/v1/relay/vat-lookup` (`relayVatLookup`) with the lookup its
  own clerk runs, field by field. It refuses a clone alarm, an org not on the server, a link not at
  Full (403 `relay_disabled`) and a number that does not take the EU check (422 `not_eu_vat`), in
  that order, and answers 503 `lookup_unavailable` when the service could not check.
- The service's 401, 403, 429 or 5xx, and a call that throws, now read as unavailable and never as
  "not found", for lgrai.app's own clerk too.
- The server's 503 `lookup_unavailable` carries a `reason` (`not_linked`, `link_not_full`,
  `cloud_unreachable`, `cloud_too_old`, `cloud_lookup_unavailable`) with a sentence in en, bg, de
  and mk (`invoicing.vatLookupUnavailable.*`). The contact form, the contact picker's create dialog
  and the shell's refusal translator (`HomeBanner.vue`) say it, and a clerk reads it once.
- `VERIFYVAT_URL` (`config.companyLookup.verifyVatUrl`) names where lgrai.app sends the check;
  unset, it is the service's own address. `.env.example` lists it beside `VERIFYVAT_TOKEN`.
- The route is not in `ROUTE_CARRIES`, so its traffic counts as `unknown`.
- Tests:
  - `vat-lookup-relay.flow` (16): the refusals in their order, the Full gate on both sides, each
    reason, the service's failures read as unavailable, and the setting;
  - `node-vat-lookup.spec` (3), in the `node` project's stack with a stand-in for the service: a
    known number fills the form, a failure shows the sentence of `cloud_lookup_unavailable`, and an
    unknown number shows "Company not found".

## Kept sales reach their server: lgrai.app's half (2026-12-08, FR-20.51, FR-20.80, B41)

- `POST /api/node/v1/reconcile/kept-sales` (`move/kept-sales.service.ts`) answers the org's home the
  issued sales of one collection that lgrai.app's copy holds and the server's ids lack, whole and in
  canonical EJSON, with the documents they name that the copy holds: at most 100 sales and about
  4 MiB in one answer, never a document of another org. It answers only through `mayReconcile`, and
  409 `reconciling` until the copy's reconcile is done.
- When the server's complete ids show sales only the copy holds, the move back ends at once with the
  action `import_kept_sales` (`KEPT_SALES_ACTION`, `KEPT_SALES_WORDS` in `move/move-back.service.ts`)
  and is aborted with the same words; the server's next report is answered `ok: false`. A list that
  is `over`, or absent, keeps the six-hour wait.
- A reconcile keeps a contact, an article, a till session and a store that an issued invoice in the
  copy names, each with a `named_kept` alarm (`replication/named-by-sales.ts`, the delete branch of
  `replication/apply.ts`). The first three are one indexed lookup each; a store is one read of the
  org's issued invoices for a page that deletes a store (`storesNamedBySales`), and none for a page
  that deletes no store. A product category, and what only a till sale names, are not kept.
- Not yet: the server's import of these sales into its own books.
- Tests: `move-back.flow` (36), among them the route's refusals and pages, the end at once and the
  wait it keeps, what a reconcile keeps, and one read of the stores for a page that deletes four.

## A store's server refuses personal data at the move's borders (2026-12-19, FR-20.79, FR-25 §3.11, #1387 S1)

- A move's preflight gains `personal_data_stays`: an org of any mode holding a `PersonalDataKey` row or any document
  of the models that seal a person's data (`personal-data/sealed-paths.ts`) stays on lgrai.app, as a books org does.
- ⚠ **A move's first import into the server refuses a copy that carries personal data, whatever lgrai.app's
  preflight said** (`move-bundle.ts#PersonalDataStaysError`, code `personal_data_stays`). It stops on the first such
  document, so what it wrote before goes as any failed import's does (`removeHalfImport`).
- The second round (the review): the border is one list, `PERSONAL_DATA_MODELS` (the key row, §3.11's models,
  `LeaveBalance` and `Timesheet` among them), read by the preflight, the first import and a restore on a master. The
  preflight's detail says what in words. The server reports `code: 'personal_data_stays'` with the failure
  (`move-worker.service.ts#failureCode`, a take-over's too); lgrai.app's node route takes an optional `code`, keeps the
  ones it words on the move (`OrgMove.errorCode`, `MOVE_FAILURE_CODES`), the move's view carries it, and the Servers
  page says it in four languages.
- ⚠ **A re-seed and its rollback never refuse**: only `importCopy` asks for the refusal
  (`ImportOptions.refusePersonalData`, off by default). A re-seed puts back what the server held; refused, it would
  have left the org frozen, half replaced.
- Tests: `integration/personal-data-on-master.flow.test.ts` (the end-to-end refused move: nothing of the org left on
  the server in any collection the copy carried, lgrai.app aborted and unfrozen, the code kept and read back),
  `integration/reseed.flow.test.ts` (a re-seed and an aborted one of an org whose copy holds an employee).

## Settled: the way back stays open for days (2026-12-19, FR-20.123, B46)

A confirmed version used to be final at once: within seconds the supervisor released the contract steps and the
compatibility routine raised the database, so a fault seen in the next morning's trade met a version that could not
be left. The owner ruled seven days (2026-12-15). `UpdateState.confirmation` now says since when the known good
version is confirmed, the dates it ran on and whether it is settled; the helper counts a date when the supervisor
wakes it and the API of that version serves, and settles it on the seventh, or on `lgr-server update settle`. While
the way back is open the contract steps stay held, the compatibility version is not raised, a unique index that
waits is not built, and no newer version is switched to; the status's `update.wayBack` and its `reason` say until
when, and ride in the health frame. Every new unique index is declared as one of three
(`packages/db/src/indexes/unique-indexes.ts`), against the 106 the models declared before.

The review closed every edge the same way, failing closed while the way back is open: every start of the API is
held then, whatever version starts; `install::plan` lets no other version in over a damaged current home, and a
first install is settled only where the state names no known good version; a `state.json` missing beside a version
on disk holds as an unreadable one does, until `lgr-server update settle` writes a settled record for the version
that serves; a migration that builds a unique index is a contract step or declared
(`unit/migration-unique-indexes.test.ts`, with 0010 and 0025 as the settled baseline); and a unique index's id keys
on the options that change what is unique (`partialFilterExpression`, `collation`, `sparse`).

The second review found that `update settle` on a missing state could settle a version no watch had confirmed, even
while its watch ran. It now refuses, writing nothing, while another update holds the update lock or a run of the
helper holds its own mark (`update/helper-run.lock`, held from the run's start to its end, its watch outside the
update lock included; the command waits 30 s for either to end), and on a missing state until the version that
serves has run clean by the watch's own test (`helper.rs#ran_clean`: its supervisor and its API each the watch's
clean seconds) and the service's pointer can be read and names it. What it writes is marked `unproven`, which the
status says. Every settle records and logs who asked, as `settledBy: "person:<OS user>"` (the uid and its name or
sudo's user on Linux, the account on Windows). The normal settle also refuses while the API that serves is not the
state's `current`. A first install cut after its rename and before its save is installed again by the same package
(its version found whole is excluded from the disk check as a new one is), while a master that updated keeps
`previous` on disk and still reads `StateMissing`. `uniqueIndexId` reads `sparse: false` as absent. The loop's look
is one function (`updates.rs#held_look`), so its hold and its choice of a missing state's way back are tested.

The coordinator granted B46 these lines outside its paths, each for the reason named:
- `packages/server/src/config.rs` and `packages/server/src/stop_limit.rs`: one `..Default::default()` in each one's
  `UpdateState` test literal, which lists every field;
- `packages/server/src/main.rs`: the `UpdateAction::Settle` variant and its dispatch beside `Commit`
  (`lgr-server update settle`);
- `.github/workflows/server-release.yml`: `update settle` right after `confirmed $v2`, in the Windows MSI step
  (`& $exe update settle`, with its `Fail` guard) and in the Linux .deb step
  (`sudo $root/installer/lgr-server update settle || fail ...`), because the lane installs a newer version next,
  which B46 refuses until the way back is settled;
- `packages/tests/src/integration/reference-feed.flow.test.ts` (the census): `unique-indexes.ts` counted once in
  the catalogue list, since its baseline names the DIN catalogue's model, a name and no row;
- `plan/fr-20/owners.toml`: B46's own new files on its list (`unique-indexes.ts` and the three tests);
- `packages/tests/src/unit/migration-unique-indexes.test.ts`: the ratchet over `packages/migrations/src/migrations`,
  with its baseline list, no released migration touched;
- `docs/architecture/updates-without-a-gap.md`: one sentence in row 66, the exception of a settle from a missing
  state;
- `.claude/rules/nodes/lan-ca.md`: the section on the LAN CA's rotation, moved whole out of `nodes/supervisor.md`
  to keep that part under 40 000 characters, with its row in `nodes.md`. The held-out question of
  `docs/tools/docs-find-heldout.tsv` that names it still names `nodes/supervisor.md`.
- **A version gone back from that starts again** (2026-12-28, FR-20.140, found by B53's review). The helper marks its own way back, waits
  for what is in flight, and only then stops the service. A power cut in between started the failed version by its own service, and
  its contract steps ran, since nothing was attempted any more: the version before would then have met data it cannot read. They are held now.

## A request waits for the API (2026-12-19, FR-20.124, B49)

- Every way into a master reaches the API through one `ingress::Way` per round (`Upstream::way`): `forward` for the
  shop's network and the console, and the tunnel's `http_stream` and `ws_stream`, which dialled the API's port
  themselves. A request enters the way's count before its first connect (`Way::enter`), and its budget runs from
  there. It goes on at once when no hold is on and the port takes it (`Held::now`), its body streamed as before.
  Otherwise it is held: on the LAN and the console its body is read whole into memory (`Held::read_whole`, at most
  `HOLD_BODY_MAX`, 256 KiB), then it waits (`Held::wait`), unsent, the port tried again every 100 ms, each connect
  bounded by `CONNECT_BOUND` (250 ms), up to `HOLD_BUDGET` (10 s). At the end of the budget, at once over `HOLD_CAP`
  (256, every ingress counted together, the tunnel at most `HOLD_CAP_TUNNEL`, 192) or over the body's bound,
  `not_sent`: 503, `Retry-After: 5`, `no-store`, through the tunnel as `tun-head` 503 and the words as its body. A
  WebSocket upgrade waits as a request does; the tunnel keeps what global sends before the upgrade and sends it after
  `tun-ws-open`.
- A request the API's port took keeps today's 502 (`api_down` through the tunnel): its outcome is unknown (the design's
  rows 34 and 51).
- `Way::hold`, `release` and `send_to` (another port and front secret) are for the handover (B52), which calls them;
  until then a restart of the API alone is held by the refusal of its port. `stamp` takes the secret of the place the
  request goes to, read after the hold.
- ⚠ **Every connect to the API's port is bounded (`ingress::CONNECT_BOUND`, 250 ms: longer is a refusal), and a
  request is counted against the cap before its first connect (`Way::enter`)**: on Windows a refused connect to
  loopback takes about 2 s, and a request counted only after it let a full cap answer 2 s late.
- ⚠ **The way is found by the API's first port and secret** (`ingress::ways`), never kept in `Upstream`: `main.rs`
  builds one `Upstream` for the LAN and the console and another for the tunnel, so only a shared key gives them one
  hold and one cap. Read where a request goes from `way().place()`, never from `Upstream.port` or `.secret`.
- ⚠ **A held request's body is read whole on the LAN and the console (`Held::read_whole`, at most 256 KiB, within the
  budget), or a client that goes is not seen**: hyper (1.12) watches a connection for its client's close only once it
  has reached the end of the request's body, and it reads a body only as it is taken (one piece in its body channel
  after a first read of 8 KB; a chunked body's last chunk and an `Expect: 100-continue` body not at all). Left unread,
  a held sale of about 12 KB whose page closed could go to the API after the hold (measured before the fix: 6 of a
  declared 100 000 bytes sent, and 300 000 of 400 000, each went on cut short). Read whole, the close ends the
  connection (`half_close(false)`) and the request waiting in it. A body over 256 KiB is answered 503 at once, one
  that does not end within the budget 503 at its end, neither sent. `Expect: 100-continue` is let continue during the
  hold, so the client is seen as any other. A request that is not held (the API there, no hold on) streams its body
  as before.
  While it is collected a held body takes about twice its size in memory: about 2 × 256 KiB at most, per request.
- **A known limit of B49, closed by #1404 (the section "The ingress watches a held request's client"): a client that
  sent anything after a held request's body was not watched: its close was seen only when the request was sent.**
  hyper (1.12, `conn.rs` `mid_message_detect_eof`) looks for the close only while its read buffer is empty, and a
  pipelined request or a stray CRLF stays in it, so the held request went to the API at the release. Left so in B49:
  no LGR client pipelines (browsers do not, the desktop's proxy is a hyper client), and the sale's `Idempotency-Key`
  backs the rest. `ingress.rs#pipelined_client_close_is_not_seen_known_limit` pinned it.
- ⚠ **The log line the node lane reads is `ingress::DROPPED_WORDS`, at info**: "a held request was dropped, never
  sent: its client went". `ingress.rs#the_log_says_at_info_that_a_held_request_was_dropped_never_sent` pins both;
  change neither without the lane. ⚠ It is logged for more than a client gone: for a chunked body that is malformed,
  and for every request still held when a round ends (`Connections::close` ends their connections). The lane reads
  it only from a window that excludes a round's end.
- Through the tunnel the body waits unread (global sends no more than the stream's window), global's `tun-cancel`
  aborts the stream's task, and a `tun-ws-close` read while an upgrade is held (`tunnel.rs#gone`) ends it. A held
  WebSocket answered 503 reaches the browser as a close with code 1011: lgrai.app answered its upgrade 101 already.
- Tests: `cargo test ingress:: tunnel::` (the hold's 17 in `ingress.rs`, 7 in `tunnel.rs`, each with its mutation in
  the pull request).

## The way back at the server (2026-12-20, FR-20.126, B47)

A person in trouble goes back to the version before with one command at the server, `lgr-server update back`, after
the confirmation and while the way back is open, by a restart as built, and loses nothing written. It says before the
yes from which version to which, since when it is confirmed, that nothing is restored and nothing written is lost,
and that a till's open page meets the older API until it reloads (row 82). It waits up to 60 seconds for fiscal work
and background tasks and is called off saying which; with no answer from the API in 5 seconds it says so, and goes on
after a second yes. The way back is marked in the update state before it is made (the version left, the version gone
back to, who and why, the ask it answers), the version left on the failed list and still the known good one, whose
helper watches the version gone back to. When that version fails the watch's numbers the helper returns to the
version left, once, takes it off the failed list and says loudly that the way back failed; the first start after the
return applies the version left's steps again. A run ended inside that watch leaves the mark, and the supervisor wakes
the helper while a mark stands, so the next run takes it up (row 21). The state counts its ways back and keeps the
names of the asks it took (row 91), for the shop's page and the cloud (B48).

A release's signed `HOME.json` carries five lines (its API knows standby, the oldest supervisor its API runs under,
the oldest API its supervisor starts, the oldest version that reads what it writes, the oldest desktop app it needs),
the last two from `packages/server/release.json`. A person's way back to a version older than the fourth is refused,
confirmed or not, and the update says before it installs that it cannot be gone back from. The gate holds an update
while a till registered to the server and not revoked runs below the fifth (the API's `desktopApps`), counting each
window toward the alarm with the till named, and `update apply` refuses naming the till, or switches with no API to
ask. A Replace from the backup taken before an update is refused while anything in it is newer.

The mend round of #1410, after a fresh review: a person's way back is watched by the update's full numbers through the
whole ten-minute crash window, not two clean minutes, so a version before that crashes at minute 6 is still returned
from while the version left is on disk. A return whose own watch never ends (a restart of the machine inside it, the
helper ended, a failure after its save) no longer applies its steps again at every start: the supervisor records the
first start whose API served with them applied (`state/steps-again.json`). The supervisor wakes the helper whatever
the update settings, and also for a return saved and not made. The restore counts from the time the backup began
(`startedAt` in the manifest), knows a backup before an update by its manifest's `reason`, counts the audit trail but
the restore's own entries (round 2 also counted an import's items by `at`, a model no bundle has, which round 3
dropped). An unreadable `HOME.json` refuses rather than reading as a
release that says nothing, and the API's `misread` leaves out the steps of the version that runs. Promoting a release
whose `oldestDesktop` is set waits, by a written gate, until every master runs B47 or later.

The second fresh review (mend 3): the return to the version left could be cut for good. Its restart, refused while
systemd's bus was away (#1062) or lost, left the version that had failed running, with the pointer already moved, so
every later run found nothing to do, and `steps_again` was cleared all the same. A return is now judged by its own
watch: every run takes up a return not yet judged, restarts the service for it when another version answers or none
runs (five times at most, a minute doubled between them, the count saved first) and judges it failed after that;
only its confirmation ends `steps_again`. When the return fails too, `update status` and the API's status say both
failed and that a person must act, and the supervisor no longer wakes the helper for it. The wake is spawned before
the database's bootstrap, which a mongod that never comes up kept it behind. The restore counts a transaction's
lifetime (60 s) before `startedAt`, since a document is stamped before its transaction commits. The gate's own read of
the fifth line closes, as busy, on an unreadable `HOME.json`. The written gate became two checks: lgr-deploy's promote
script reads the line from the signed bundles and refuses it while `NODE_MIN_MASTER_VERSION` is below 0.1.16
(roomler/lgr-deploy#217), and global offers such a release only to a master whose `lgr-server/<version>` is 0.1.16 or
later, since an outdated master stays connected for updates and still asks for the offer.

The third fresh review (mend 4): a return could be judged failed without ever being started. `reconcile` moves the
pointer and restarts only a service that runs, but the run passed "moved" on as "restarted": a return saved, cut
before its pointer, and found with nothing running was pointed, never started, judged failed with no restart, and
nothing woke the helper again. A run now passes on only a restart it made, and starts the version returned to at once
when nothing runs. The cap of five restarts counted restarts refused or lost, and after about half an hour said "no
version serves" while the version gone back to served: a refused or lost restart now never judges a return, it is
tried again sixteen minutes apart at most with no end, the status saying what runs (`Returned.seen`), and with nothing
running and the restart refused the run itself waits and tries again. Only the version left's own start failing its
watch judges it failed. The return's record and its alarm never ended: now they end (`Returned.ended`, kept as
history) when a later version is confirmed, or when after a failed verdict the version left serves again, a person
having restarted it. `update settle` and `update back` are refused while a return is not judged. Global reads a
master's `lgr-server/0.1.17-rc.1` by its base version; it had refused it.

The fourth fresh review (mend 5): a return saved, its helper ended before the stop, and the version gone back to's
supervisor still running made the next run's `reconcile` stop it, point the service and have its restart refused;
the `?` then ended the run with nothing running and no supervisor to wake another (the review's probe). After a stop
nothing ends a run now: the pointer is tried twice, the restart starts what it names, and a refused restart goes to
the return's or the way back's watch, which starts the service and waits to try again; `update back` whose start is
refused says that the service is stopped and how to start it, starts the helper all the same, and the helper starts
the service before it watches. Mend 4's end of the alarm read "the version returned to serves" as a person's restart,
while the supervisor judged runs on with its API restarted forever: an API that never served woke the helper every
minute, and a crash loop ended the alarm in a window it served. The verdict now records that supervisor's run (its
process and start), and only a later start, watched by the full numbers, ends the record. The run that waits with
nothing running ends with the helper's unit on Linux; the status now says until when, and that the service's next
start takes it up after. A person's stop during a watch is still judged a failure: stated, not built.

The fifth fresh review (mend 6) found "after the stop" handled path by path, each a little differently: a pointing
that kept failing restarted the service every minute on the same version, `back_watch`'s lost restart refused on
Windows ended the run with nothing running, a failed update's way back or a switch whose restart was refused left
nothing running or the failed version serving, `update back` said THE SERVICE IS STOPPED on Linux where a refused
restart stops nothing, and a day was counted while a return said a person must act. One step now follows every stop
or restart of the helper's own, `ensure_serving`: it starts what the pointer names when nothing runs, restarts
another version only when the pointer names the state's, counts a refused start and a failed pointing on the state
(said by `update status`, retried at doubled waits to 16 minutes, never an error that ends the run) and judges a
service down only when it stays down. The restore's count of what is newer than a backup taken before an update
counts notifications by when they were made and read, and refuses a section whose model says not when it wrote.

The sixth fresh review (mend 7) found that every stop the helper made went through `ensure_serving`, and that the
person's own command still stopped the service itself: on Windows `update back` waited up to half an hour for the
stop, silently, and a console closed, a Ctrl-C or a dropped session in that wait left the service stopped with no
helper and no supervisor to start it, until a reboot. The coordinator ruled that the command never stops the service:
`update back` asks and waits as before, writes the mark, starts the helper and then only follows it, read only,
saying each step and that the window may be closed; the helper makes the way back by the path that already took up a
mark, and the version left's supervisor wakes it while the mark stands. `update apply` does the same while the
service runs. A restart that `systemctl` accepted and then lost, after the helper's own way back, left the failed
version serving while the wake started a helper every minute that did nothing: such a restart is now owed and made
again at doubled waits, and the wake waits for it. A pointing fault outlived its cause after a package or `update
apply` pointed the service, holding an attempt's watch for up to 16 minutes and making the status say the server ran
another version: it now ends once the service names the state's version, and the firewall rule that failed after a
pointing is said and retried as what it is. A state that cannot be read or saved never keeps a start from being made.
The server's version went to 0.1.17 in this pull request, and the fifth line is trusted from 0.1.17 on (global's
`offeredTo` and lgr-deploy's promote check): master had said 0.1.16 since #1073, before B47.

Before the 0.1.17 cut (#1414), the seventh review's follow-ups. The field runs 0.1.14, so every way back from 0.1.17
goes to a version whose supervisor never wakes the helper: a helper killed inside that watch, while 0.1.14's API
crash-looped under a supervisor that kept running, left the return unmade until the service restarted, and the words
before the yes promised a return "by itself". The helper now keeps itself alive while the state marks what a run must
take up: at each turn it turns on its own service manager's restart after an abnormal end (a systemd drop-in with
`Restart=on-failure` a minute later, from systemd 244 where a oneshot may have it; the SCM's failure actions), and
turns it off once nothing is marked. A restart was chosen over a timer or a scheduled task because both service
managers have it, it starts the same program the helper's pointer names, it needs no unit of its own, and it never
undoes a person's stop; the words before the yes now say, for a version before 0.1.17, that only the helper's run makes
the return and that a person's stop of it leaves it unmade. A start of the helper asked while a run was ending started
nothing, and `update back` and `update apply` said the helper made the switch: the command now checks that a run holds
its mark or took the mark up, starts it once more if not, and otherwise says that nothing makes it yet and what will,
ending in 3. The supervisor wakes the helper for `update apply`'s switch while the service still names the version
before, never once the switch is made. `update install-bundle --start` no longer stops the service itself: while it
runs the switch is handed to the helper, and with nothing running it is started through `ensure_serving`.

A fresh review of that change (#1414's follow-up) found two gaps, mended before the cut. The three checks of whether a
start was taken up (`update back`, `update apply`, `install-bundle --start`) never ran under a test, because the
tests' machine ignored them; it now runs a scripted helper run and answers by each command's own check, and a test per
command proves the check reads what the run did. On Windows a person's `Stop-Service` of the helper, followed by an
error later in its run (a lock wait that ran out, a save that failed), ended the service with an error, and the failure
actions the helper had set restarted it a minute later; the service now reports success whenever a stop was asked.
`update apply` also lets its update lock go before it starts the helper, as `update back` does, so the helper's run
takes the switch up at once instead of waiting for the command. Two limits are written down rather than fixed: a run
that fails at once is restarted a minute apart while the mark stands, and a reinstall of the same version with
`--start` restarts nothing, on purpose.

## The people a linked server made before invitations get their person (2026-12-20, FR-20.42, A.6.8, B40)

Before B29 a linked server made people itself ("Add user"). Such a person lived only on the server; the cloud's copy
of their membership named no person (the mirror dropped the link, with a `membership_unsanctioned` alarm), and the
ways to change a password answered `edit_on_lgrai` for someone the cloud had no account of.
- The Users page of a linked server has a row action, "Invite to lgrai.app" (`UsersView.vue#inviteMember`), which sends
  `POST /org/:orgId/invite { memberId }` (`invite.controller.ts`, `invite-proposal.service.ts#proposeForMember`): an
  `invite` item under the membership's id, flagged `existingMember`, at the member's own address.
- The cloud (`invite-relay.service.ts#memberIdRefusal`) lifts `member_id_taken` only for such a proposal and a copy of
  that org that names no person; one that names a person is `already_member`. The proposal names the membership's
  person (`memberIid`), and one the cloud knows is `member_person_known`, whatever the copy says: the copy can name no
  person while the server's membership names a known one (made for a known person outside a join), and accepting would
  have given that person's membership to whoever held the address invited.
- The route holds the inviter to the member's role (`assertAssignable`), as a plain invitation: a membership with no
  person keeps its own address, which `users.edit` changes whatever role the member holds.
- The server's round adopts the join (`member-join-take.service.ts#adopt`) only as it was invited
  (`member-join-verdict.ts#adoptionRefusal`): the membership's person is local (no credential the cloud delivered, no
  join taken for them), at the address the item invited, which is the join's, and holds no other membership here.
  Otherwise `member_changed`, or `member_shared` for a person with another membership, which no inviter of that
  organisation saw. An item whose membership is gone is `member_changed`, never taken. The cloud's person is written
  as a take writes one, the one membership points at it, and the local person and their local credentials go when it
  was their last. A duplicate key in the transaction is a refusal (`already_member`, `address_held`), never a failure
  every round repeats. The audit entry names the local person replaced and the cloud's person (`identityId`). The
  acknowledgement links the cloud's copy in place (`apply.ts#linkHeld`), and a page that brings the link first gives
  the copy the person's address and names (`apply.ts#membership`).
- A verifier found the first version gave a known person's membership, and every membership of the local person in
  other orgs, to whoever accepted; the mend round (same PR) added the checks above.
- Mend round 3 (a second fresh review): an inviter could take a local member's membership with an account of their own
  at the member's address ("Add user" in an org of theirs on lgrai.app makes an active account with no proven mailbox,
  and the inviter saw the invitation's link). Now the cloud accepts such an invitation only from a person whose address
  is proven (`emailVerified`, `address_unproven`), route 3 carries `addressProven`, the server adopts only on it (an
  older cloud's silence adopts nothing), and the link is never shown to the inviter on either side. A refused, expired
  or withdrawn member invitation can be sent again: the server frees its spent item, and the cloud lets the new
  proposal take the id from its spent row (`replacedProposalId`), never from a live one. Also: a replayed join gives
  back no role an administrator took (`present`), and the mirror's person write on a newly linked copy is counted among
  the raw write sites (`apply.ts`, 6).
- Mend round 4 (the coordinator's ruling, after a third review rebuilt the takeover a third way: the code in the cloud's
  own invitation list, and a reset link that proved an address the person no longer had): a stored `emailVerified`
  plus a secret code is the wrong anchor for an act that deletes a person. **Possession of the invited mailbox is
  proven at the moment of acceptance**: accepting a member's invitation mails a fresh one-time code to the invitation's
  address (`member-confirmation.service.ts`; 8 characters, 15 minutes, used once, 5 tries, at most 3 mailed in 15
  minutes, bound to the invitation, the person and the address, void when any of them changes), the join is recorded
  only when it comes back (`POST /invite/:code/confirm`, `account.service.ts#confirmJoinByInvite`), and only such a join
  carries `addressProven: true` (`join.addressProvenAt`). The acceptance's `address_unproven` check is gone. Defence in
  depth: no cloud list, person's list or backup bundle carries a member invitation's code; a person's address change
  ends their open reset, activation and confirmation tokens and their memberships' activation links
  (`address-tokens.ts`), and a reset or an activation verifies only the address it was mailed to (`email` on the
  token); the server frees a refused item only once the cloud took the refusal (`join.ackedAt`), and a member's join
  refused here stays refused; a re-invitation is checked before the spent item is freed; and the cloud refuses a
  member's proposal without `memberIid` when the server's pages named a person (`MirrorState.unlinkedMembers`,
  `member_person_untold`).
- Mend round 5 (a fourth review): the admin of another organisation still held the account's credentials while a
  member's join waited (Ana's "Add user" at Lena's address in her own org; Lena reset the password, confirmed the
  code; until the adoption Ana's org was Lena's only membership, so Ana could set the password and later sign in as
  Lena). Now a recorded join of any state but `refused` counts as a membership elsewhere
  (`identity.service.ts#JOIN_STATES_HELD`), so the admin edit refuses `identity_shared` from the record on and the
  users list marks the person; the record and the admin's edit each write the person in a transaction, so one of
  two at once gives way; and a person whose password an admin set confirms only after setting their own. A member's
  invitation is refused at accept and confirm once the org lives on lgrai.app, and both home flips end the open ones
  (`member-join.service.ts#endMemberInvitations`). A raw duplicate key at a cloud acceptance is `already_member`. The
  code is an HMAC under a key of the server's secret, neither mail is in the mail log, and the mail limit is one
  conditional update of the invitation, which also names the one code that is tried (`confirmationSeq`). The copy
  is linked only for a join with the proof (`apply.ts#linkHeld`). Left, by design: the invited address is the
  server's, never proven to be the member's (whoever reads it takes the membership), and a person-activation link
  mailed before mend 4 answers "bad link".
- Mend round 6 (a fifth review: a credential set BEFORE the confirmation survived it: Ana's "Add user" at Lena's
  address, Ana made its password her own, Lena signed in with Google, which linked the provider and kept Ana's password
  and sessions, then accepted and confirmed). The coordinator's ruling: **the confirmation is reset-grade**. The form
  asks the code and a new password, and the record of the join, in one transaction, makes that password the account's
  only credential: provider links removed, `tokenVersion` moved, refresh families revoked, on-prem credentials
  tombstoned, open reset, activation and confirmation tokens ended, legacy copies set; the confirming browser gets a
  fresh session. **And, for every account on lgrai.app, a provider's first proof of an address ends what was set
  before it** (`provenByProvider`, from `signInWithOAuth`, `linkProviderToIdentity` and so the OAuth invite and org
  paths): the password goes, sessions and refresh families end, on-prem credentials and unconfirmed links go, then
  `emailVerified`. How a normal sign-in changes: only an account whose address was never verified (an administrator's
  "Add user", a registration not yet activated, a migrated person) loses a password set before its first provider
  sign-in; a person who verified their address by mail keeps their password when they add Google. Also: a `joined`
  join holds the person shared only while the cloud's copy of the membership is active, an `ended` one only inside the
  join window or while that copy names no person; a test orders the race the admin edit's re-check decides; a page
  links a member's copy only with the proof; `register()` and the OAuth invite path refuse a member's invitation.
- Tests: `linked-invite.flow.test.ts`, the B40 describes, among them the journey across a cloud and a server in one
  test (`twoSides`: each side's database waits in memory while the other acts).

## B40's limits taken up: a person of several organisations, a renewal under a revoke, the code used with its record (2026-12-21, #1412)

- **A local person with memberships of several organisations on one server** (each org's invitation was refused
  `member_shared` before) is adopted in all of them at once (`member-join-take.service.ts#decideTogether`): the round
  takes every such join whose verdict would adopt but for the person's other memberships, groups them by the local
  person, and adopts only when EVERY membership the person holds on the server has its own invitation's join in that
  round, all accepted by the same person of lgrai.app; then one transaction (`adopt`, now over a group) moves them all
  and the local person goes with their credentials. Until then each join waits `member_others`, recorded on its item and
  decided again in every round (the cloud lists an accepted join until it is taken or its 30 days end); joins of
  different people are all refused `member_shared`, so its words changed (four languages, both on the server's
  invitation list and on the newcomer's page). Fail-closed as before: no organisation's membership moves alone, and no
  inviter's consent stands for another's. A withdrawn invitation refuses its own join (`withdrawn`); the others wait on
  until that organisation invites the member again and the invitation is accepted. A membership made meanwhile ends
  the transaction (`the member's memberships changed meanwhile`), and the next round decides again.
- The server's invitation list says what such a join waits for (`invite-items.service.ts#waitsForOf`): the other
  organisations still to accept, by name only where the viewer is an active member (FR-27: a person sees only the
  orgs they belong to, `/auth/orgs`), the rest as a count. An administrator of one tenant learns no other tenant's
  name from a member they share, only that the member's other memberships must agree, without which the wait cannot be
  understood.
- **A member's invitation the cloud may still hold is renewable** (`invite-proposal.service.ts#renewMemberItem`):
  withdrawn while its revoke is owed or was never answered, or never answered itself. Old and new share the id (the
  membership's) and a revoke names that id, so order keeps them apart: the item keeps the new invitation (`renewal`),
  the revoke goes first (one never answered is asked again, its 45 days counted from `revoke.armedAt`), and only once
  the cloud says nothing live is left does the new invitation take the item's place (`renewSpent`, in `outboxTick`
  after the revokes, and at once in the request when lgrai.app answers). The owed revoke can never follow the new
  proposal, so it never cancels it. The route answers 202 `revoke_first` meanwhile; the list marks the withdrawn row
  (`renewal`); withdrawing again drops the renewal.
- **The confirmation code is used with its record** (`member-join.service.ts#spendProof`): `redeemMemberConfirmation`
  checks it (tries, expiry, bounds) and no longer uses it; `acceptNodeInvite` uses it inside its transaction, after the
  claim and before the reset ends every open code, and the address's proof (`confirmAddressByInvite`) inside
  `provenByMail`'s. A credential changed at that moment aborts the record and leaves the code open for the next try.
  A confirmation that lost the claim to another is refused `confirmation_spent`, never handed a session.
- Release order: either. The adoption together and the renewal are the server's (a server release): the new wait
  (`member_others`) is never sent, no join refusal is new, and the renewal only puts message 2 before message 1, which
  every cloud since B40 mend 3 takes (a revoked row is spent). The code used with its record is the cloud's alone
  (deploy on merge), as are the newcomer page's new words for `member_shared`.
- Tests: `linked-invite.flow.test.ts`, the describes "B40 follow-ups (#1412)" and the changed B40 ones (the shared
  person now waits; a refusal that stays refused is now `member_changed`; the credential race keeps its code);
  `unit/invite-admin-view.test.ts` (the waits, the names and counts, the renewal's lines).
- **Mend 1 (review 1).** (F1) A revoke answered `already_accepted` confirms no withdrawal: the person accepted the old
  invitation and the cloud lists that join until this server refuses it. A withdrawn member's item is spent only when
  the revoke was CONFIRMED (`revoked`, or `unknown_proposal`: `invite-proposal.service.ts#revokeConfirmed`), or when its
  join was refused and the cloud took the refusal; until then a re-invitation, plain or a renewal, is kept and waits
  (202 `accepted_first`, the list's `renewalReason`), and the old join, listed later, is refused `withdrawn`, never
  adopted. Before, the renewal went at once, the cloud answered it as a repeat of its accepted row, and the next round
  adopted the old acceptance. (F2) A recorded wait older than the cloud's `JOIN_WAIT_MS` counts as ended
  (`waitEnded`): the item is spent and renewable, the list shows it `ended` with no `waitsFor`, and the cloud settles
  such a join before it judges the row spent (`invite-relay.service.ts#spentToReplace`). (N2) `waitsFor.others` counts
  the other ACTIVE memberships the viewer is no member of, accepted or not: a constant of that set, which never tells
  another tenant's acceptance; only the viewer's own organisations still to accept are named. An inactive membership
  still holds the wait (fail closed, `decideTogether` counts every membership) and is flagged (`waitsFor.inactive`,
  shown without a number: `waitsForOtherMemberships`); only with nothing left does the list say so (`waitsForNone`). (N3) A join's outcome is recorded only on the item as the round read it
  (`member-join-take.service.ts#asRead`); one replaced meanwhile keeps none. (N4) The adoption's "withdrawn meanwhile"
  guard is tested alone and in a group. (N5) Joins of different lgrai.app accounts are refused with a code of their
  own, `member_accounts_differ`; `member_shared` keeps B40's words for the records it made. (N1) The 100-per-call
  page is a known limit in the rule, and so is N6: a renewal shares its `proposalId` with the invitation it replaces,
  so a revoke that timed out here but reaches the cloud after the renewal's proposal could cancel it (narrow: a renewal
  goes only after a revoke answered `revoked`); the fix, a per-invitation id on the wire, is roomler/lgr#1464. Release order: the cloud first (deploy on merge), as it must know
  `member_accounts_differ` before a server sends it (`ackProblem` refuses the whole acknowledgement otherwise).
- **Mend 2 (review 2).** (F1) A withdrawn item whose revoke was answered `already_accepted` and whose join this server
  never recorded (a server down, or a page of 100 older joins) was never freed: the cloud ended that join after its 30
  days (`not_taken`), no round ever listed it, and every re-invitation answered 202 `accepted_first` for ever. It is
  spent once that answer is `JOIN_GONE_MS` old (`JOIN_WAIT_MS` and a day, `invite-proposal.service.ts#acceptanceGone`):
  the acceptance came before the revoke, so by then the cloud has ended or refuses that join. The same holds for a
  join refused here whose acknowledgement was lost (`join.ackedAt` never set; the cloud acknowledges only joins it
  still lists): spent once the refusal is `JOIN_GONE_MS` old (`spentItem`'s refused branch). (N3) `waitEnded` counts
  with the same day, so a master's clock moved forward never ends a wait the cloud still lists. (N2) `joined` lands only
  on an item made at or before the join's acceptance, with 5 minutes for a master's clock ahead of the cloud's
  (`member-join-take.service.ts#recordJoined`, `JOIN_CLOCK_SKEW_MS`; the take's and the adoption's transaction): a renewal keeps the membership's id, and a listing read before the old item went (a second
  API process) adopted the old acceptance onto it. (4) `renewSpentItems` takes the oldest renewals first. (N4) A known
  limit in the rule: `waitsFor.inactive` and a changing `others` tell an administrator, as one bit and never a name,
  that something changed for the person in an organisation they are not in. (N1) The release order is a hard
  requirement (below).
- **For the release notes (owed; the coordinator posts them).** #1412 (mend 1, review 2's N1): the cloud MUST run
  #1412 before any server does. A server of #1412 refuses a join `member_accounts_differ`, a code an older cloud does
  not know, and such a cloud refuses the server's WHOLE acknowledgement (422 `invalid_ack`): no join of that server is
  acknowledged until the cloud is updated. The cloud deploys on merge, long before a server release, so the order holds
  by itself; a server must never be released from a build whose cloud is not live yet.
- Since #1407 (B40 mend 6), on lgrai.app, an account
  whose address was never verified (an administrator's "Add user", a registration not yet activated, a migrated
  person) loses at its FIRST provider sign-in (Google) the password set before it, its sessions and refresh tokens,
  and the credentials it held on a linked server (`identity.service.ts#provenByProvider`). Such a person signs in with
  the provider from then on, and sets a password by "Forgot password"; on a linked server they set their local password
  or PIN again once it is reset. A person who verified their address by mail keeps everything when they add Google.

## A revoke names the invitation it withdraws (2026-12-21, FR-20.42, B40, #1464)

- #1412's N6: every invitation of one membership is proposed under the membership's id (B40), so a revoke of the old
  one that timed out on the server but reached the cloud after the renewal's proposal found the renewal by that id and
  revoked it. Now each message 1 carries the invitation's own id, `offerId`, minted by the server
  (`invite-proposal.service.ts#messageOf`, a fresh ObjectId for each message, a renewal's too), and the revoke names
  the item's `payload.offerId` (`outbox-revoke.ts#invitationOf`, from `outbox-worker.ts#revokeOne` and
  `invite-items.service.ts#revokeRecorded`), never the waiting renewal's. Not `inviteId`: route 1 already answers the
  cloud row's `_id` under that name. Not the cloud's row id: the revoke must name an invitation whose answer never
  reached the server (`failed` unanswered is renewed too).
- The cloud stores it (`Invite.offerId`, class `G` with its model; a replaced row keeps it) and goes by it:
  `invite-relay.service.ts#revokeInvite` revokes only the named row (the conditional update names it too), answers an
  older row of the membership `revoked` (it was replaced only once spent), answers `unknown_proposal` for one it never
  held when nothing of the membership is live, and refuses one it never held while a live row holds the id, 409
  `invite_not_current` (words in four languages; the server's worker retries it as any refusal). Route 1 (`repeatOf`)
  answers a proposal by its invitation: the row holding its `offerId` under the membership, current or replaced, so a
  late retry of an old proposal never records it again; another invitation beside a live member's row is
  `already_invited`, beside a plain row `proposal_conflict`.
- A message without `offerId` (a server on 0.1.17 or older, or an item such a server queued) is handled exactly as
  before, and keeps the narrow limit; no migration (absent = legacy). An older cloud drops the field (Elysia keeps only
  what a body schema declares), so the server half has no version gate. The mirror's sanctioning, route 3, route 4 and
  the membership checks are unchanged: `proposalId` stays the membership's id. The design, with every wire site:
  `docs/architecture/nodes.md`, "One invitation of a membership, named on the wire".
- Release order: the cloud first (deploy on merge), the server half with the next server release. The other order
  refuses nothing but costs the fix for what it records: an older cloud drops `offerId` and records rows without it,
  which the cloud of #1464 then treats as legacy (mend 1, below), with the old limit, until they are spent.
- Mend 1, after a fresh review. **F1: a row with no `offerId` is legacy on both sides.** A server of #1464 on a cloud
  without it (the order broken, or a cloud image rolled back) left such a row, and the cloud of #1464 then refused a
  revoke naming it `invite_not_current` until the 45-day give-up (a plain row for good: it is never a spent member's)
  and a retry of its message 1 `proposal_conflict` or `already_invited`. Now `revokeInvite` and `repeatOf` match such a
  row by `proposalId` alone, as before, whatever the message names; the row is never given the named `offerId` (it may
  be a renewal the older cloud recorded, whose revoke would then be refused). **F2: a renewal names the invitation it
  renews, and heals a stray.** After B29's race (the revoke of X1 answered `unknown_proposal`, then the late X1
  recorded live as R1) the renewal X2 was refused `already_invited` and a revoke of X2 `invite_not_current`: R1 stayed
  live and the server had nothing to withdraw (master answered X2 as a repeat of R1). Now a member's message 1 after
  another carries `replacesOfferId` (`messageOf`; read in `renewMemberItem` from the item, in `memberItemFree` from the
  spent item it deletes, and for a refused item from what it renewed), and route 1 revokes and replaces the
  membership's current, untaken, live row holding that `offerId` (`strayToReplace`), never another's, an older one, an
  accepted one or a row with none. **F3:** a test holds the older-row check to its `offerId`. The `invite_not_current`
  words no longer say "of this member" (a plain invitation can be refused so too); no index (every new lookup names
  `orgId` or `proposalId`). What stays: a renewal whose own message never reached the cloud, withdrawn while a stray
  is live, is refused `invite_not_current` until that stray expires.
- Tests: `linked-invite.flow.test.ts`, the describes "#1464, the cloud", "#1464, the server" and "#1464, across a cloud
  and a server" (the lost revoke replayed after the re-invitation leaves it live; mend 1: the lost proposal replayed
  after its revoke, healed by the next invitation); the item's message 1 in `linked-master-invite-outbox.flow.test.ts`.
- **For the release notes (owed; the coordinator posts them).** #1464: a server release from this build names each
  invitation it proposes, and a late withdrawal of an older invitation of a member can no longer cancel the member's
  new one; and when an invitation reached lgrai.app only after it was withdrawn, inviting the member again now
  withdraws it there. Invitations queued before the update keep the old behaviour until they are spent.

## A withdrawn renewal revokes the stray it renews (2026-12-21, FR-20.42, B40, #1484)

- #1464 left two cases in which lgrai.app holds a member's invitation X1 live (B29's stray: its revoke answered
  `unknown_proposal`, then the late proposal recorded) while the server holds the renewal X2 that replaced it: X2's own
  message 1 never reached the cloud (mend 1's limit), or, after a cloud rollback, the older cloud answered X2 as a
  repeat of X1 (mend 2's limit, #1483 review 2). Withdrawing X2, the server's revoke named X2 alone and was refused
  `invite_not_current` until X1 expired, and X1 stayed acceptable meanwhile (a join by it refused `withdrawn` on the
  server).
- Now message 2 carries X2's `replacesOfferId` beside its `offerId` (`outbox-revoke.ts#invitationOf`, from the item's
  payload; both or neither), from the worker's revoke and the route's alike. The cloud (`revokeInvite`), when it never
  held X2, revokes the membership's current row if it is a member's, of the org, holds X1 and is untaken
  (`strayNamed`, the guards of route 1's F2, now shared; one update conditional on `strayStill`), and answers
  `revoked`. A miss is answered from the rows as they then stand, the named X2 first (its message 1 may have replaced
  X1 meanwhile). A used row, another membership's, another org's, a plain invitation or an older one is answered as
  before. No `inviteId` on route 2: the first case has no answer to take it from, and in the second the only row the
  older cloud can answer X2 with is X1's, which `replacesOfferId` already names (design: `docs/architecture/nodes.md`,
  "One invitation of a membership, named on the wire").
- Mend 1 (review of #1486). **F1: a renewal never sent passes on what it renews.** X1 a live stray, X2 made while the
  server could not send (its token expired) and withdrawn: no attempt, so no revoke owed, and the next invitation X3
  named X2, which the cloud never saw, so X1 was lost to every later revoke. Now an item withdrawn with no `revoke` and
  no `attempts` passes on its own `replacesOfferId`, as a refused one does (`invite-proposal.service.ts#renewedOf`);
  `attempts` is written before the message leaves (`outbox-worker.ts#claim`), so none means never sent. **F2: the named
  row is tried again whether or not a stray was found.** X2's message 1 landing between the first look for X2 and the
  look for the stray left no stray to find, and the retry sat inside that branch: the revoke was refused
  `invite_not_current` or answered `unknown_proposal` with X2 live. Now `revokeInvite` tries X2 once more in both cases.
- What stays: X2's message 1 arriving after that revoke is recorded live, B29's own case, healed by the next
  invitation (F2); a revoke landing between route 1's update of the stray and its insert is that case too. A server
  before #1484 names no `replacesOfferId` and keeps both limits; a cloud before #1484 drops it (inert). No migration,
  no version gate.
- Tests: `linked-invite.flow.test.ts`, five "#1484" tests in "#1464, the cloud" (the stray revoked; the rollback's
  repeat; the names that change nothing; a race with an acceptance, one wins; X2's message 1 landing mid-revoke), one
  in "#1464, the server" (the worker's revoke names both), and "#1484, across a cloud and a server" (both cases end to
  end). Mend 1: X2 landing at either read (two, "#1464, the cloud"); the attempt recorded before the post, and what each
  withdrawn item passes on (two, "#1464, the server"); X3 after a never-sent X2, lost, delivered and answered by an older
  cloud, two never-sent in a row, and one with no predecessor (five, "#1484, across a cloud and a server").
- **For the release notes (owed; the coordinator posts them).** #1484: with a server release from this build,
  withdrawing a member's renewed invitation also withdraws, on lgrai.app, an earlier one that reached it only after it
  was withdrawn, so nobody can still accept that one; and after a rollback of lgrai.app such a withdrawal is no longer
  refused. The cloud half deploys on merge.

## A revoke beside a spent legacy invitation tries the named one once more (2026-12-22, FR-20.42, B40, #1490)

- Left over from #1484's mend 1, found by reading. In `revokeInvite`'s legacy branch (the membership's current row has
  no `offerId`) the row, spent, could give the id up to the renewal X2, whose message 1 landed between the read of the
  current row and the legacy row's own update or read. The revoke that named X2 then answered `unknown_proposal` with X2
  live, and the server took that as confirmed. Nobody joined by it (B29's state: a join of X2 is refused `withdrawn`).
- Now a miss there tries the NAMED row once more, as F2 does beside a stray: X2 is revoked (`already_accepted` once
  used). Another invitation that landed is left live and the answer is `unknown_proposal`, as before; a revoke that names
  none is untouched. Cloud only: it deploys on merge, no wire change, no migration.
- Tests: five "#1490" in `linked-invite.flow.test.ts`, "#1464, the cloud": the landing forced at each of the two looks,
  for X2 and for another invitation, and X2 accepted meanwhile.

## The turn (2026-12-20, B56, #1287), the hub's side

The tills of a shop install one at a time, and never on a till that sells. The hub keeps a rollout's record for each
org and version (`DesktopRollout`, class N, written only on the org's home, left out of bundles): who holds the turn
and since when, its step, the yes that refuses the holder's printing, and which tills passed, failed, were gone on
without and wait. A shell asks for the turn (`POST /api/desktop/v1/turn`, `ask`) once its version is fetched and its
till is free, and asks again after the notice (`confirm`); its words in the turn (`installing`, `started`, the
verdict, the turn given back) go on its report (`PUT /api/desktop/v1/self`, `turn`). The protocol, for the shell's
builder, is in the pull request's section "The turn's protocol (for the shell)".

- The yes at the first question needs: no other till holds the turn, the rollout is not stopped, the order lets the
  till go (the admin's first till; a till below the manifest's minimum before the others, and still alone), the first
  till has its way back kept, a till with a device waits for a printer that answered under the version once a till
  with a device took it, the server is not on its own trial (`server-status.ts#serverOnTrial`, the supervisor's
  `apiWatch.underWatch`, B44; unknown is on trial), and the till does not sell (`tillSells`, B55).
- The yes at the second question asks each device's process for its part, given in the same step in which that
  device's turn shows no receipt open (`fiscal-hop/turn-yes`), then the record keeps it and the refusal begins.
- ⚠ From that yes until `started`, or until the turn comes back, nothing prints on the till's devices: at the device's
  turn, and sooner at the doors of a sale, a storno, a counter receipt and a counter refund, before anything is written,
  by the device and by the till's token (`till_updating`, 409).
- ⚠ A turn is taken back after 2 minutes without a word, only while `installing` is not acknowledged; `installing` is
  acknowledged only to the holder. A word of an earlier turn or of a version the turn has left is acknowledged and acted
  on in nothing; a verdict of one is kept under its version (row 90).
- A shell from before the turn is ordered by the manifest route: given the turn by its request, 204 while another till
  holds it, held 20 minutes at most from its last request answered with the version, passed 5 minutes after it reports
  it (row 71). On the cloud a till gets its turn only when its shell asks at its start; a shell that cannot install
  then is answered `no_turn`, and installs as built (row 40).
- The gate of the server's own update reads the API's `tillTurn` (`unified.ts`): it waits while a till holds the turn,
  15 minutes at most from that till's install, and stays shut when the API cannot say (`updates.rs`, row 84). A yes
  with no turn (B59's, B62's, kept in `yeses`) counts as a till that holds the turn.
- The Desktops page shows the rollout of the version offered (`GET /org/:orgId/desktops/rollout`): the holder and its
  step, the first till, who passed, failed and waits; *Go on without it*, *Stop*, *Release again*, and "Make it the
  first till" in a row's menu. A till whose shell says a version has waited a day for a free moment is marked, and after
  three days listed beside the crash loops with the advice to restart its shell at a quiet moment.

Left for later blocks: the shell's side (B56 step 2, its own pull request), the check after an update and the verdict
it sends (B57), an install at the shell's start (B58), a per-machine till's yes (B59), a page that holds a port (B62).

Mend 2 (review 1's findings, the coordinator's ruling: one turn per org, held where every process reads it, and every
action guarded on the server):

- **One turn per org, whatever its version.** The record stays per org and version, but at most one record of an org
  keeps a turn: the unique `one_turn_per_org` (partial on `turn.name`), and every way to take a turn refuses while
  another record keeps one not free, and clears a free one first. Before, a version that changed mid-rollout opened a
  second turn beside a till still installing. The Desktops page shows the record that keeps the turn whatever its
  version, in a card of its own.
- ***Go on without it* is refused (409) unless the holder is silent**: at `installing` or `going_back` 15 minutes from
  its install, at `started` 15 minutes from it; or the first till waits. Its write is conditioned on the turn's name
  and step. Only the turn passes on: a holder whose printing was refused stays refused (`silentRefused`) until it
  speaks again (`started`, its turn given back, or a verdict naming that turn).
- **A shell from before the turn**: its turn at `asked` has begun nothing, so the gate stays shut for its hold (20
  minutes at most), and is timed from its report of the version. A version that counts its reports (`seq`) ends that
  turn at its first report, as passed: a B56 shell never says the verdict with no turn, which is B57's.
- `installing` is written only while the turn is not taken back, by a clock read for the write. The reads that find
  the process holding a device for the yes have the hop's 3 s deadline (`maxTimeMS`).
- The protocol's section of the pull request now says what the code did: `sells`, `server_on_trial` and
  `receipt_open` at the second question end the turn, and the till asks again.
- The shell builder's questions (#1418), as the coordinator ruled: a verdict `back` from `installing` (a crash loop's
  way back that never reached `started`) or from `started` is kept, stops the rollout and ends the turn; `passed`
  without `printerAnswered` ends the turn; `desktop:update` says who asked (`by: admin | turn`, kept on the row as
  `updateRequestedBy`), so an admin's *Update now* installs where automatic updates are off; a refused bridge command
  answers `fiscal:response:error` with the text `till_updating`, which the hub takes as the command's error (it reads
  no code there); `updateWait` on every report, and a kept word given up by the shell after a day, are accepted.

Mend 3 (review 2's findings, the coordinator's rulings: fix the class, not the instance):

- **The yes is kept while every part of it is alive, or it is no yes.** A device's part lives 15 s by itself, and the
  confirm gathered the parts device by device (3 s reads and a 3 s hop each, with no bound on the whole) and then wrote
  the record with no deadline, so a part could run out before the record kept the yes and a sale enter between. Now
  the confirm notes the time before the first part, runs inside one budget of 7 s (`YES_BUDGET_MS`, inside the shell's 10 s wait for its answer), bounds each read,
  hop and the write by what is left of it, and ends a yes whose write came back late on its own confirm's name
  (`busy`, the till asks again from the first question). The yes is said only once a second write has sealed it, so a
  confirm repeated or racing answers yes only for a sealed turn. Each confirm's part is its own, by name, several per
  device: one confirm never gives back another's.
- ***Go on without it* waits while the holder is heard from**: a holder seen within 90 seconds (its report, heartbeat
  or socket) on the version it installs from is not silent, whatever the time since its install. A till heard under
  the new version without saying `started` (row 88) stays silent, and may be gone on without.
- **A till gone on without prints again once it works**: any word of a later turn of that till acted on frees it too
  (its `installing` acknowledged, its `started`), as do revoking it and moving a device off it (that device), and the
  Desktops page has "release its devices" for a till that will not speak again (an admin's, audited, refused when no
  rollout keeps one). The page shows every rollout that keeps a till refused, whatever its version.
- **A way back counts as an install**: at `going_back` the gate's 15 minutes and the silence run from the verdict that
  failed, not from the install.
- **A device held until just now by another process** (its row stale by less than twice the presence's window, 40 s)
  gets no part in the asking process: the yes is `busy`. A read or hop past its deadline is `busy` too; `receipt_open`
  only when the process that holds the device said no.
- Known limit: the record is class N, so after an org moves home its stopped rollouts and the tills kept refused stay
  on the home it left.

The follow-ups of the third review (#1425, the coordinator's rulings), before the shell's side ships in a desktop
release:

- **The confirm answers inside the shell's wait.** The yes's budget bounded the parts and the write, but the read
  before them, "does it sell" (a 3 s hop per device held elsewhere), the parts' own reads and the parts given back
  were not, and a compare-and-set that lost started the budget again: a shell that gave up at 10 s after the hub
  sealed was refused for up to 2 minutes and told `turn_held` by itself. Now one deadline (`CONFIRM_ANSWER_MS`, 8 s
  from the request's arrival, the window's word inside it) bounds every step, in the process (`within`) and on the
  server (`maxTimeMS`); past it the answer is `busy` at once, and the turn's end and the parts given back run on
  without it. The second question moved into `till-turn-confirm.service.ts`, the turn's service having passed 1 000
  lines.
- **A till's own turn on a re-ask.** A shell that timed out asks again from the first question: its own turn at
  `confirmed`, sealed or not, of any version (and its own of another version at `asked`), is ended by name, its parts
  given back, and a turn is given afresh through every check (mend 1 below; the first cut answered the same yes).
- **`started` only from a sealed yes**, as `installing`.
- **A device held by no process** is refused by the record while the confirm asks for the parts: the confirm keeps
  its part in `turn.parts` before it asks any process, and every door and device turn reads it. A bridge that comes
  back on another process in those seconds either wrote its presence row before the confirm looked (and that process
  is asked for its part) or reads the part before it prints.
- **No turn for the version the till runs** (`runs_version`), by the ask's own `runs` (mend 1).
- **No device is moved onto a till in its turn** (409 `till_updating`, in our own words); the move looks again after
  its write, and the confirm reads the till's devices again after its keeping write, so one of the two refuses.
- A part's life in its own process runs on the monotonic clock.
- Tests: `till-turn.flow` +12 (51 in all), the two the review asked for among them (a second confirm forced between
  the first's keeping write and its seal; a later turn given back at `asked` frees a till gone on without).

Mend 1 of #1427 (the fresh review blocked; the coordinator's rulings):

- **A yes the shell did not hear is never trusted.** The first cut answered a re-ask of a sealed own turn the same yes,
  and its confirm yes again, with no "does it sell": a till whose yes was lost and which then took a sale installed
  over the sale in hand. Now the re-ask ends the till's own `confirmed` turn, sealed or not, of any version, and gives
  a turn afresh through every check; a confirm that meets a kept yes ends it (`busy`). This also ends `turn_held` with
  itself as the holder across versions.
- **`busy` names its path** (`busyWait`): asked again at once (`retryAfterSec: 0`) only where the till's devices may
  stay refused until it asks (a deadline once the turn was read, a late keep, a kept yes met), else after 10 s (a
  device held elsewhere, a device moved, the yes ended meanwhile, out of tries, a deadline before the read), so a
  shell never loops its notice. A `busy` ends the turn wherever the confirm read it: on its name
  at `asked`, or on its own yes sealed or not, so a seal that lands after the deadline no longer leaves the turn
  sealed and refusing while the shell is told `busy`; a lost compare-and-set followed by a late read no longer leaves
  it at `asked`. A deadline before the record was read, or an end that does not land, is left to the till's next ask.
- **`runs`** in the ask: `runs_version` only when it equals the version asked (the row's `appVersion` lags the shell
  after a way back, and made the refusal permanent); `from` is taken from it too.
- **The token's check inside the deadline**: the guard notes the arrival before it, and bounds the row's read on the
  turn's route (`maxTimeMS`, `within`; 503 `busy` past it).
- Tests: `till-turn.flow` +8 (59 in all): the review's R1, R4 and R7 as tests, red before the fix; a lost
  compare-and-set then a late read; the token's check bounded; the wait per `busy` path, out of tries, a deadline
  before the read.

The second follow-ups of #1427's fresh review (#1434, the coordinator's rulings), before the shell's side (#1418)
aligns to the protocol:

- **A till's own turn answered by its name.** At `installing` and after, the ask answered `turn_held` with the asker
  as the holder, for the same version too: a shell whose install aborted and which lost the turn's name was refused
  for good (its printing refused, *Go on without it* `holder_not_silent` while it was heard on its old version,
  *Release its devices* `nothing_refused`). Now its ask, of any version and before `runs_version`, is answered
  `own_turn` with the turn's name, version and step, `retryAfterSec: 0`, and the shell ends it by its word
  (`give_back`, `verdict: back`, `started`, its verdict). An own legacy hold ends at an ask that says `runs` (passed
  when it runs that version); without `runs` it is answered `own_turn` with `legacy: true`, and its `give_back` now ends
  it.
- **The presence row read for a device registered here.** `holderElsewhere` and `receiptOpenOn` trusted a local
  registration without reading the row: one left behind after another process took the bridge over gave the yes's
  part, and counted the receipts, in a process that no longer held the device. Now the live row decides.
- **The turn's protocol in one page**, `docs/architecture/the-turn-protocol.md`: every question, answer, code, word and
  wait, and what a shell does on each. The design page's rows 39, 41 and 78 and its block step 2 agree with it (row 78
  still had the shell give the turn back after a second question it got no answer to).
- N1: a failed bounded step in the confirm (`MaxTimeMSExpired`, a network or server-selection error) is `busy`, no
  longer a 500. N2: `device_moved` and `out_of_tries` whose end of the turn may not have landed wait 0. N5: a device
  move refused after its write undoes all of it (the name, the start page, the devices moved off), not only the devices
  moved on. N6: the device turn's read of the record is bounded (`REFUSAL_READ_MS`, 3 s, `maxTimeMS` too), and a read
  that fails or runs past it prints nothing, in our own words (`DeviceRefusalUnreadError`, a `device_busy`).
- Tests: `till-turn.flow` +8: review 2's V4 as tests (red before the fix), the legacy hold, the row of another
  process, N1, N2, N5 and N6.

Its fresh review blocked on the protocol page: the shell is built to it. Mend 1, as the coordinator ruled:

- **F1, F2: the shell's word at its start, one rule.** The hub ends a turn on `give_back` or `verdict: back` at once,
  so a shell that said either while its installer could still run would let a second till install. The page's
  section 6 is now ONE rule for a kept turn name and an `own_turn` alike (step × the version it runs, row 42's case a
  `give_back`), and the shell says `give_back` or `verdict: back` for a turn at `installing` only once it knows that no
  installer of that turn runs or can still start (a lock the installer takes, or its process seen to end, by platform);
  until then it says nothing, and the hub keeps refusing (a test holds that).
- **F3:** an own legacy hold ends only at an ask whose `runs` is its version; any other ask is `own_turn` + `legacy`
  (it ended at any ask with `runs` before, and the gate opened while that install could still run).
- **F4:** the device move's undo restores the name and the start page only while they hold what the request wrote, and
  puts a device back only while no other till carries it. **F5:** a primary stepping down, a write concern not met, a
  client not connected answer `busy` in the confirm; the page says that any other HTTP answer to either question is no
  answer. **F6:** a way back refuses the till's printing, as an install does (the verdict `failed` sets `refusing`).
  **F7:** `REFUSAL_READ_MS` 10 s. **F8:** a test reads the record's `maxTimeMS`.
- **The page:** the ask's checks in the hub's order (`no_turn` first on the cloud; the till's own unheard yes now ended
  BEFORE the checks of the version, so `not_offered`, `runs_version`, `stopped` or `passed` no longer leave its printing
  refused for 2 minutes); every `ack: false`; `installing` said once per turn, and said again answered `ack: true,
  acted: false` with `installingAt` kept; `own_turn` carries `backTo`; the design page's line on a page that holds a
  port no longer says a shell gives back an unheard yes.
- Tests: `till-turn.flow` +9 (76 in all): PE, PG and PD of the review, P3, P7, F4, F5, F6, F8.

Its second review blocked on the page again (the hub held). Mend 2, as the coordinator ruled:

- **The way back asks the second question, as the design says** (ruling 1). Mend 1's F6 refused the till's printing
  from the verdict `failed`, with no look at whether the till sold: a sale in hand at that verdict was cut, and a
  second question then asked for the way back was answered `stale`. Now the verdict keeps the turn at a step of its
  own, `failed` (`failedAt`), refusing nothing, the gate held. When the till is free its shell asks the second question
  naming the turn; the hub makes an install's checks but the rollout's stop, and its sealed yes keeps `going_back`
  (`wayBackAt`) and refuses from then. A `no` there ends nothing (`backToFailed`); a sealed `going_back` asked again is
  yes again, nothing renewed (no `stale` there); `started` under the version before, or `verdict: back`, ends the turn
  from `failed` too.
- **A person's way out** (ruling 2): "End this till's turn" on the Desktops page, an Administrator's only, with a
  dialog that says the till may still be installing and a reason kept in the audit log, once the turn has had no word
  for 15 minutes (`till-turn-page.service.ts#endTillTurn`, `POST …/rollout/tills/:desktopId/end-turn`). The page says
  how a shell knows its installer has ended: it spawns the installer itself and keeps its process id and start time
  right after the spawn; between the kept acknowledgement and the kept id, a boot since, or no process from the
  installer's path nor one it started.
- Ruling 3: `verdict: back` from `started` only once no installer of a way back runs. Ruling 4: `own_turn` first, on
  the cloud too, before `no_turn` (a shell's ask at its next report got `no_turn` and would install as built). Ruling
  5: the page says the shell runs as a single instance, restores its own refusal at start from a kept step, that a way
  back a person or an admin asks for is not built, and the known limits.
- The Desktops page's part of `till-turn.service.ts` became `till-turn-page.service.ts` (the file neared 1 000
  lines); the rule file's "The turn" became the part `.claude/rules/nodes/the-turn.md` (40 000 characters).
- Tests: `till-turn.flow` +5 (81 in all): Q1 of review 2 as a test (red before the fix), a receipt open and an unsealed
  way back's yes, the words at `failed`, "End this till's turn" (refused to a seller and a manager, refused before 15
  minutes, audited, the next till's yes), `own_turn` first on the cloud.

Its third review blocked on a race (F1) and the page. Mend 3, as the coordinator ruled:

- **An undo never touches a sealed turn** (ruling 1). A way back's confirm whose seal landed but answered past its
  deadline (`busy` 0) left its undo running; the till, asking again at once, was answered `yes` (the seal stood) and
  went back, and then the late undo put the turn back at `failed`: the way back ran with nothing refused. Every undo of
  the confirm (`ours` for an install, `backToFailed` for a way back, the catch's and a met unsealed yes's alike) now
  matches only a yes of that confirm NOT sealed: a seal that landed stays, an install's until the till's ask ends it, a
  way back's answered `yes` again. This reverses #1427 mend 1's "sealed or not" for the undo; the ask still ends an
  unheard `confirmed`, sealed or not.
- **End this till's turn keeps a refused till's devices refused** (`silentRefused`, as *Go on without it*; ruling 2):
  the admin releases them with "Release the devices of …" after a look at the till. Dialog text in four languages.
- A device move onto a till at `failed` is taken (`liveTurnOf`; ruling 4): nothing is refused there and the way back's
  question reads the devices again. `started` said again at `started` is `acted: false` (ruling 5).
- The page: the `installing` row with the turn's version running says `started` only once no installer runs; the
  `going_back` row asks the second question again before it goes back; "A kept turn the hub has ended" (on `stale`, or
  `own_turn` no more: drop it, lift the shell's refusal only once no installer runs); no new sale from the second
  question to its answer; what the shell looks for before the installer's id is kept (its path and the app's
  uninstaller path, a re-launched copy elsewhere not found); the known limit of a till that sells at `failed`.
- Tests: `till-turn.flow` +5 (86 in all): review 3's Z1 and its install twin (red before the fix), a seal landing
  between a second confirm's read and its undo, a move at `failed`, `started` said again; End's test proves the
  refusal kept and released, and 404 for another org's till. #1425's late-seal test now holds the seal kept.

Its fourth review blocked: after End, the shell's next ask got a NEW turn, whose `installing` (through mend 3's
`heardInLaterTurn`) freed the refusal End had kept, while the ended turn's installer might still run. Mend 4, as the
coordinator ruled:

- **An ended turn is not replaced by a new one** (ruling 1, `till-turn.service.ts#endedTurnOf`). An ask, a second
  question or a legacy manifest from a till with its own `silentRefused` entry (its turn ended by End or *Go on
  without it* while it refused) is answered `turn_ended` naming that turn and its version (10 s), never a turn, on the
  cloud never `no_turn`, until a word naming THAT turn (`acted: false`) or the admin's release frees it.
  `heardInLaterTurn` is gone: a word of a later turn frees nothing. The page's section 6: the shell keeps the ended
  turn and its installer's identity, asks no turn while it holds one, and says that turn's word once no installer of
  it runs; sections 2, 3, 4, 5 and 9 say the same.
- **A way back's sealed yes said again moves `wayBackAt` forward** (ruling 2, `$max`): the gate's 15 minutes and the
  holder's silence run from the latest `yes` the till was told; the refusal is untouched.
- The rule file says that "an undo never touches a sealed turn" is the confirm's own undo; `kept_yes_met` still ends an
  install's sealed `confirmed` (ruling 3).
- Tests: `till-turn.flow` +5 (91 in all): review 4's Y2b as a test (red before the fix), `started` and the admin's
  release free it, a later turn's word frees nothing, the gate's clock moved by the repeat; mend 3's two tests of a
  later turn rewritten to `turn_ended`.

Its fifth review blocked: a way back's yes said again moved the gate's clock but not `lastWordAt`, so *End this till's
turn* counted its 15 minutes from the first yes, and an Administrator could end a way back the till had been told to
run a minute before. Mend 5:

- **The repeated yes is a word of the turn** (F1, `till-turn-confirm.service.ts#confirmTurn`): at a sealed `going_back`
  it moves `lastWordAt` with `wayBackAt` (`$max`), so End (`till-turn-page.service.ts#turnEndable`) counts from the
  latest yes, and an End that read the turn before it gets `turn_changed` (its write matches the `lastWordAt` it read).
- **The words** (F2): End's dialog (`desktops.rollout.endTurnWarning`) and the list of tills kept refused
  (`rollout.silentRefused`) say the till gets no new turn until it reports how that install ended; `rollout.silent`
  no longer says "heard from again"; en, bg, de, mk. The design page's row 41 names `turn_ended` and the kept refusal.
- **The page** (F3, F4): section 6, a shell that lost its disk state and learns the turn from `turn_ended` says
  `started` (it runs that version) or `give_back` (another), only once it knows no installer runs; section 5 and the
  waits table count the repeated yes as a word; section 8 and the known limits: a till with a kept ended-turn refusal
  is withheld on a legacy manifest (204), and since a shell from before the turn cannot name it, only the admin's
  release frees its devices.
- origin/master merged: `fiscal/device-turn.ts` keeps the bounded read (N6) inside #1448's `!opts.printsNothing` guard.
- Tests: `till-turn.flow` +1 (92 in all): review 5's W1 (End at 15 min 5 s from the seal, 65 s after the repeated yes:
  `turn_not_quiet`, the gate held; at 29 min 10 s: ended, the devices still refused); red with `lastWordAt` not moved.

## The ingress watches a held request's client (2026-12-20, FR-20.124, #1404)

B49's known limit is closed: a held request whose client went is dropped during the hold, never sent, even when the
client sent bytes after its body (a pipelined request, a stray CRLF, RFC 9112 §2.2) or reset the connection.

- Every connection the LAN and the console accept (`ingress::serve`, `serve_tls`, under the TLS too) gets a
  `ClientWatch` on its socket's OS handle, which `serve_connection` puts in each request's extensions. `forward` holds
  a `Watching` from the moment a request is held (before its body is read whole) until the API's port took it, and
  never longer: not on the way to the API, not a WebSocket's pipe. `ClientWatch::gone` ends when the peer has sent its
  FIN or reset while a request is held; `serve_connection` then drops the hyper connection, and the request in it with
  it: never sent, its place in the hold given back, `DROPPED_WORDS` logged by `Held`'s drop, and nothing pipelined
  behind it read or sent.
- ⚠ **A held request's client is watched below hyper (`ingress::ClientWatch`, #1404)**: hyper (1.12,
  `mid_message_detect_eof`) looks for the close only while its read buffer is empty, and a pipelined request or a
  stray CRLF stays in it. The socket is asked, never read, so no byte hyper has not read is taken:
  - Linux: a duplicate of the socket (`F_DUPFD_CLOEXEC`) on tokio's reactor (`AsyncFd`, its own epoll item,
    edge-triggered) wakes the watch at each event: data, the FIN, a reset. At each wake `poll(2)` is asked with no wait
    for `POLLRDHUP` (the FIN, even behind unread data), `POLLHUP` or `POLLERR` (a reset). Made when a hold begins,
    dropped (off the reactor, closed) when it ends.
  - Windows: `WSAPoll` with no wait every 50 ms, for `POLLHUP` (the FIN, behind unread data too) and `POLLERR` (a
    reset). Not on the reactor: AFD's poll under mio is level-triggered for data, so a watcher there would wake without
    end on bytes hyper left unread, and mio has no way to register a socket's duplicate beside it. 256 held requests
    looked at 20 times a second for 10 seconds is nothing.
  - Measured with a probe in the test of 48 KiB behind the sale: the FIN was seen with 41 132 bytes still unread in
    the socket, on both (Linux `POLLRDHUP`, Windows `POLLHUP`); a reset gave `POLLRDHUP | POLLHUP | POLLERR` on Linux
    and `POLLHUP | POLLERR` on Windows. A `peek` would have seen the data and never the FIN behind it.
  - Off Linux and Windows (no target of the server's) the client is not watched: hyper's own look is all.
  - A client that half-closes (`shutdown(SHUT_WR)`) while its request is held and still reads is taken for gone and
    gets nothing back, as hyper's own `half_close(false)` does when it sees the EOF itself; no LGR client half-closes
    (said in #1421).
- What the tunnel holds is not touched: global's `tun-cancel` and `tun-ws-close` end it, as in B49.
- The backstop stays: a sale, a cash-sale invoice and an order re-sent with their `Idempotency-Key` get the first
  answer (`pos-idempotency.flow.test.ts` "a retry after success returns the first response and does nothing new",
  `invoice-idempotency.flow.test.ts` "a retry returns the same document; a different body with the key is 422",
  `create-request-id.flow.test.ts` "the same id twice makes one document, and the second answer is the first
  document", for a supplier order and a customer order).
- Tests: `cargo test ingress::` (36). `pipelined_client_close_is_not_seen_known_limit` is now
  `a_held_request_with_another_pipelined_behind_it_whose_client_goes_is_never_sent`, beside the stray CRLF, the reset,
  48 KiB unread behind the FIN, the same over TLS, a client that sends more during the hold and stays (forwarded, both
  answered), and `the_client_s_socket_is_watched_only_while_a_request_of_it_is_held`.

## The #1404 watch's follow-ups (2026-12-20, FR-20.124, #1421)

- Said: a client that half-closes while its request is held is taken for gone (the B49 ⚠ of
  `.claude/rules/nodes/supervisor.md`, and the #1404 section above).
- Pinned where `forward` ends the watch:
  `a_client_that_half_closes_once_its_held_request_has_gone_on_still_reads_its_answer`. A client pipelines a GET
  behind a held sale; the hold ends and the stand-in API takes the sale and waits; the client half-closes and still
  reads the sale's 200. hyper does not see that half-close (the GET is in its read buffer), and the watch has stopped
  looking. Red when `forward` keeps its `Watching` past the API's port (`drop(watching)` →
  `std::mem::forget(watching)`), which all 36 tests of #1404 let pass.
- Headroom for the watch's descriptor: the systemd unit (`service::systemd_unit`, and
  `packaging/linux/lgr-server.service`, which must say the same) sets `LimitNOFILE=65536`
  (`service::UNIT_OPEN_FILES`). Each held request keeps a duplicate of its client's socket on Linux, about 256 more at
  a full LAN hold, against the soft default of 1024. `service.rs#the_unit_leaves_room_for_a_full_hold_s_descriptors`
  pins it. A unit reaches a master only with its package (B44's trap), so the drop-in the update helper writes at each
  of its starts (`service::stop_limit_dropin`, `/etc/systemd/system/lgr-server.service.d/stop-limit.conf`, B44's
  `TimeoutStopSec`) carries `LimitNOFILE` too, from the same constant, for a master updated by a bundle. Every
  drop-in written before says otherwise, so the helper writes it again once and runs `daemon-reload`
  (`service::keep_stop_limit`, which reloads after each write; at the service's start `stop_limit::run` wakes the
  helper for it, as for B44 W6). systemd applies the limit when it next starts the service (an update's switch, a
  restart, a reboot), never to the one that runs. `service.rs#the_drop_in_carries_the_units_limit_of_open_descriptors`
  pins it: the drop-in says what the unit says, and one from before #1421 is written again and reloaded.
- The flake of B49: `a_request_waits_for_an_api_that_is_away_and_reaches_it_once_it_is_back` and
  `a_request_held_to_the_end_of_its_budget_is_a_503_with_retry_after_and_never_sent` failed 2 runs in 25 of
  `cargo test ingress::` on Linux, and `a_hold_holds_every_request…` with them. Their API that is away was a port
  found free and let go (`free_port`), which a test running beside them was given for its stand-in API: it answered
  requests that were to be held, or held the port when the API came back. `away_api()` binds a socket and keeps it,
  not listening, so a connect is refused and no other test gets the port; `listen` on it is the API back. The
  tunnel's tests of the hold had the same `free_port` (`a_stream_waits_for_an_api_that_is_away_and_reaches_it_once_it_is_back`
  and `held_to_the_end_of_its_budget_a_stream_is_a_503_with_retry_after_and_never_sent` failed together in a whole
  `cargo test` on Linux): they take `tunnel.rs`'s own `away_api()`.
- The same race, the other way, in two tests of the console that close their port and then look at it again
  (`a_console_stopped_with_its_round_lets_go_of_its_port`, 2 runs in 50 once the first was fixed, and
  `the_console_opens_with_its_token_only_and_keeps_its_session_to_itself`): a test beside them was given the port
  within the 100 ms they wait. `listener_off_the_ephemeral_ports()` listens below the ports the OS hands out (Linux
  32768-60999, Windows and macOS 49152-65535), so no port 0 and no connect gets it once it is closed.
- With all of it: `cargo test ingress::` (37) passed 50 runs in 50 on Linux (WSL Ubuntu 24.04).

## An API that stands by (2026-12-20, FR-20.125, B51 steps 1 and 2, #1282)

A master's update with no gap starts the next version's API beside the one that serves, on the same database, and hands
over to it only once it has proven itself (`docs/architecture/updates-without-a-gap.md`, the handover's steps 3 to 5).
B51 builds the API's half; the supervisor's side is B52. Steps 1 and 2, built here:

**The three kinds of migration step** (`packages/migrations/src/registry.ts`). Every step is on one list: `CONTRACT`
(as built, #980: held until the version is settled), `BESIDE` (new: marked as safe beside the version before, run by a
standby and once more as it begins to serve) or `AT_A_RESTART` (new: every other; never run in a handover: one that
waits makes the update a restart at the quiet gate, row 7). Every step built before B51 is on `CONTRACT` or
`AT_A_RESTART`; `BESIDE` is empty. The runner's standby run (`runner.ts#RunOptions.standby`) runs only the marked steps:
one not applied over its whole collection, one applied again over only what was written since its last run began
(`MigrationContext.since`, the record's `ranFrom` less `WRITE_LAG_MS`, 60 s), and says what waits
(`RunResult.waiting`: the first step not marked, and every step after it). The second run, as the API begins to serve,
is the same run once more (`migrations/start.ts#runMarkedAgain`; its call on the control socket's serve is step 3).
Timed over 100 000 documents: the first run examined all of them in about 2 s, the second the 1 000 the version before
wrote since, in about 50 ms (`integration/migrations-standby.flow.test.ts`, which counts the documents the database
examined with its profiler: a second run that rescanned took 0.2 s there and examined 100 500).

**The standby** (`packages/api/src/front/standby.ts`, `unified.ts`). The supervisor's word is `LGR_API_MODE=standby`;
no word is the start as before, and a word this API does not know stands by too (said at error level). A standby
connects with `connectDB({ readOnly: true })` (no index, no collection), runs only the marked steps, checks no legal
series, starts no start-up task and no scheduler (so takes no lease and opens no fiscal device: the time sync is one of
them), and answers on its port only the supervisor's proof (`GET`/`HEAD` of `/`, `/index.html`, `/api/health`,
`/api/ready`, `/ui/*`), every other request and every socket's upgrade 503 `standby`, before routing. Its control socket
gives `status`, `fiscal`, `setup` and `stop`, and not `backup`, `replication` or `migrations/release` (404). Its status
carries `standby`: the word, since when, the version (`LGR_SERVER_VERSION`) and its check of itself, made again when
older than 10 s: the database answers, every model reads a document through its schema (5 s each), and no migration
step waits that is not marked. `integration/standby-start.flow.test.ts` starts a real master as a standby on a database
the version before left, and watches that database's change stream from before the start to after the stop: no write,
no collection, no index; no scheduler in the status; the proof answered and everything else refused.

What a standby writes, and why the version before can live with each:
- with no marked step to run (every release so far), nothing at all: its run reads `_migrations` and takes no lock;
- with one: a lock of the marked steps' own (`_migrations.__beside_lock__`, since the review of steps 1 and 2: as first
  built it took the migrations' lock, `__lock__`, and said that the version that serves takes that one only to release
  the contract steps it held, which was false: its runner takes it at EVERY start of its API, a respawn included, and
  would have waited behind a standby's run, not serving); and the record of each marked step, under an
  id the version before does not know, which its runner never reads (`migrationStatus` lists it as unknown) and its
  status lists only if this version later fails its confirmation (`misread-steps.ts`);
- the marked steps' own writes, which add and never change what the version before reads (the rule of `BESIDE`).

Its rules:
- ⚠ **Every migration step is on ONE of the three lists of `registry.ts`**: `CONTRACT`, `BESIDE` or `AT_A_RESTART`,
  put there when it is written. `unit/migration-kinds.test.ts` fails a step on none, on two, or a list naming a step
  that is not released. When in doubt, `AT_A_RESTART`: it costs a restart at the quiet gate, never a misread.
- ⚠ **A step marked `BESIDE` adds and never changes** what the version before reads, and its run again is bounded by
  `ctx.since`: it finds its documents by an index that holds the time field, never by a scan of the collection, and its
  own writes do not move that field (a raw driver write stamps no `updatedAt`). A step whose documents have no such
  index is not marked. `unit/migration-kinds.test.ts` fails a marked step whose file never reads `since`.
- ⚠ **A standby writes nothing at its start but what a marked step needs**: a new write at the start (a start-up
  task, a check that may lock, a scheduler, an index build) goes behind `standby` in `unified.ts`, or the serve's word
  (B51 step 3). `integration/standby-start.flow.test.ts` fails any write, collection or index a standby makes.
- ⚠ **A standby's run never re-records or accepts a checksum** (`runner.ts#checkSums`): the version that serves reads
  those records too. A changed one stops it as it stops any run.
- ⚠ **A standby's control socket has no handler that writes**: `backup`, `replication` and `migrations` are given only
  to an API that serves (`unified.ts#serving`). The handlers are read at each ask: the serve adds them to the same
  object.

## An API told to serve (2026-12-20, FR-20.125, B51 steps 3 and 4, #1282)

**What the review of steps 1 and 2 found, and its rulings.**
- *The lock.* A standby's run took the migrations' lock, which the version that serves takes at every start: a respawn
  of that API would have waited behind it. It takes a lock of its own now (`runner.ts#BESIDE_LOCK_ID`,
  `_migrations.__beside_lock__`), and a normal run of this version that runs a marked step takes that one too, after its
  own. A version that does not know it lists it in `--status` as a step it does not know while a run holds it, and
  after a run that was killed until its 10 minutes lapse (as first written: "only while a run holds it", corrected by
  #1435's mend 1; cosmetic, nothing reads it).
- *The finish mark.* A marked step applied long ago by a normal start ran again in every later standby, from its old
  `appliedAt`; and one a standby ran, whose handover was called off, was never filled by the restart that then switched
  to its version (the version before had written in the old shape meanwhile). A marked step is finished now only when
  an API carrying it begins to serve: after its word (`start.ts#finishMarkedSteps`, `runner.ts#finishMarked`), or at a
  normal run, whose API serves next. A record with `finishedAt` is never run again (but by #980's `failedVersions`); a
  record with `ranFrom` and no mark is taken again from `ranFrom` by ANY later run, normal or standby
  (`runner.ts#unfinished`); a record with neither is a normal run's, finished. And a standby with a step waiting that is
  not marked runs nothing at all, not the marked steps before it: the restart's run applies them all. A version from
  before B51 reads a record by its id, its checksum and `appVersion` alone, and never reads `ranFrom` or `finishedAt`.
- *The margin.* `WRITE_LAG_MS` (60 s) holds only when every write path of the version before stamps the field the step
  reads by, and no write outside a transaction outlasts it. `MigrationContext.sinceFilter(field)` adds the cheap guard:
  the field from `since`, or an `_id` built from `since` on, which catches an insert that stamped no time field.
- *The test of `since`.* `unit/migration-kinds.test.ts` matched the word anywhere; it matches `ctx.since`,
  `ctx.sinceFilter`, or either destructured from the context, with comments left out.
- *`LGR_API_MODE=serve`* is the start as before; any other word this API does not know still stands by.

**Step 3, "serve" on the control socket** (`front/standby.ts#serve`, `POST /serve`, `unified.ts`). In order: the
marked steps once more (`runMarkedAgain`; a step that still waits and is not marked refuses the serve, 500, and the API
stays a standby, having written nothing), each device the server held over TCP marked as lost (step 4; first built
before the marked steps, moved after their check by mend 1), the legal series' checks a normal start makes before it
serves, the indexes (`connection.ts#buildFromNowOn`, then `indexes/verify.ts#buildDeclaredIndexes`: a
standby's connection built none, and Mongoose builds a model's indexes once, at its `init()`, so turning the
connection's options back on afterwards builds nothing), the control socket's writers, and the word: its port answers
everything and takes the bridges. Only after the word, on the next turn of the loop: the finish mark of the marked
steps, the start-up tasks and the schedulers (their leases are taken by their first ticks; the API before gave them
back at its stop, and one an ended API kept lapses, row 81), and the devices. The answer says what the word found
started and opened (`atWord`: nothing). B46's leftover is done: `verifyIndexes({ settled: true })` runs once the
supervisor's release has run what the start held (`start.ts#StartOptions.afterRelease`), and once at a release that
found nothing held. `integration/standby-start.flow.test.ts` tells a real master that stands by to serve: it says that
it serves in about 3 s, with no scheduler started and no device open at its word; the printer it held is lost when it is
told and opened after; another home's printer is not touched; told with a step that waits, it stays a standby.

**Step 4, the devices the server holds over TCP** (`websocket/fiscal-server-holds.ts`, `controllers/fiscal-device.controller.ts`,
row 94). `FiscalDevice.serverHeldAt`, a field of the node (`meta.generated.ts`), so a move never carries it: written by a
Connect that opens a device over TCP; removed by a Disconnect, a Connect that fails (the printer off, an address
refused, another holder), another holder that takes it (`heartbeatServerHolds`), a deactivation by its route or an
edit, an edit off TCP, and an edit to another manufacturer while it is open (which now also frees its presence row).
The stop lets the device go and keeps the mark. On a master, the API told to serve marks each such device as lost once
no step waits (`markServerHeldLost`, `bridgeLostAt`), and `startTasksAndSchedulers` opens them (`reopenServerHeld`), so
after the word at a serve, and at a plain start: each with the Connect route's checks and one more (it is active, which
that route does not refuse), of the orgs whose home is here,
once no live presence row of another process holds it (20 s at most); one held still at the end is another's, its mark
removed; one that does not open keeps its mark and is not marked `error`. `integration/fiscal-server-held.flow.test.ts`.

Its rules:
- ⚠ **A marked step is finished only when an API carrying it begins to serve** (`finishedAt`, written after the word,
  `start.ts#finishMarkedSteps`, or by a normal run, whose API serves next). Any run takes a record with `ranFrom` and no
  `finishedAt` again from `ranFrom`, and none runs one with it. Never write the mark before the word: an API ended
  before it must leave the steps for the restart to fill what the version before wrote meanwhile.
- ⚠ **A standby's run takes the marked steps' own lock** (`__beside_lock__`), never the migrations' lock, which the
  version that serves takes at every start of its API. The lock is in `_migrations` while a run holds it, and after a
  run that was killed until its 10 minutes lapse: a version from before B51 lists it in `--status` meanwhile as a step
  it does not know (cosmetic: nothing reads it).
- ⚠ **A step is marked `BESIDE` only if every write path of the version before stamps the time field it reads by**
  with the time of the write, and no write of it outside a transaction lasts longer than `WRITE_LAG_MS` from its stamp
  to its commit. Its author checks each writer of the collection in the version before (a raw driver write stamps
  nothing; a `bulkWrite` stamps every document at its start), and reads by `ctx.sinceFilter(field)`, which catches an
  insert that stamped nothing by its `_id` only when that is an `ObjectId` built at the write (a string `_id` carries no
  time). An update that stamps nothing is caught by neither, and so is a write that carries an older stamp (a document
  replayed or replicated with the `updatedAt` or `_id` of where it was first written): such a collection is not marked.
- ⚠ **A standby's check fails on a declared index its serve would have to build**: one missing from a collection that
  holds documents, which no marked step built (`db/indexes/verify.ts#missingDeclaredIndexes`, the check's
  `indexes.missing`). The serve's `buildDeclaredIndexes` is bounded only by that check: over a shop's documents one
  build takes seconds to minutes, and the serve has 30 s (row 10). A new version's plain index on such a collection is
  built by a marked step, or that version is switched to by a restart (row 7).
- ⚠ **Nothing that writes, holds or opens runs before the serve's word, but what the serve itself needs**: no scheduler
  (no lease), no device opened, no bridge. A new part of the start that does goes after the word (`afterWord` in
  `unified.ts`), and the answer's `atWord` must stay `{ schedulers: 0, devicesOpen: 0 }`. A serve that is refused writes
  nothing of its own: the devices are marked lost (`markLost`) only after the marked steps' run found none waiting.
- ⚠ **A device the server held over TCP is opened again only from its mark** (`serverHeldAt`), and every path that ends
  the server's hold removes it: a start opens again only what a stop let go. A device that does not open keeps its mark
  and is never marked `error`. The open may come 20 s after the list was read: each device is read again once held
  (marked, active, over TCP, its org's home here, `reopenServerHeld`), and one changed meanwhile is let go (`gone`).
  The reopen checks more than the Connect route, which does not refuse an inactive device.

**The review of steps 3 and 4, and mend 1** (#1435). The review blocked the change on its first finding; each ruling and
what was done:
- *The reopen opened what had changed while it waited.* It read the marked devices once and opened each up to 20 s
  later, so a device deactivated, disconnected, edited off TCP, or of an org that moved, during the wait was opened all
  the same and written `online`. Once it holds a device it reads it again (`_id`, its org, marked, active, TCP, the home
  scope) and opens it with its address as it is now; one gone is let go and said `gone`
  (`websocket/fiscal-server-holds.ts#reopenServerHeld`). `integration/fiscal-server-held.flow.test.ts` deactivates one,
  moves one off TCP and moves the other org while the reopen waits: none opened, none `online`, the fourth opened.
- *The indexes at the serve had no bound.* `buildDeclaredIndexes` builds in the serve's 30 s every declared index the
  standby's connection did not, and one over 600 000 documents takes seconds to minutes (the review's probe D). The
  standby's check of itself now lists each declared index missing from a collection that holds documents
  (`db/indexes/verify.ts#missingDeclaredIndexes`, read after its run of the marked steps, so an index one of them built is
  there) and fails on any, so that version is switched to by a restart (row 7). `integration/standby-start.flow.test.ts`:
  an org the version before kept without `slug_1` fails the check, read only; the database the version before left with
  its indexes passes.
- *A refused serve wrote.* `markLost` ran before the marked steps' check, so a serve refused for a step that waits had
  marked the devices lost. It runs after that check now; the test of the refusal holds a marked printer of a home org,
  and the change stream sees no write.
- *The since-rule* says that the field is stamped with the time of the write, that `sinceFilter`'s `_id` half catches
  only an `ObjectId` (the review's probe C: a string `_id` inserted with no time field is missed), and that a write
  carrying an older stamp (replayed, replicated) is caught by neither.
- *Tests that each guard is there.* `markServerHeldLost` with an inactive and a serial device marked; the reopen's
  default wait, 20 s, timed against a row that lapses at 17 s and one that stays live; a Connect that opens a serial
  device (its open stood in for) writes no mark.
- The rule text said the Connect route checks that a device is active; it does not, the reopen does.
- The section of these rules moved whole from `.claude/rules/nodes.md`, at the size limit, into its part
  `.claude/rules/nodes/standby.md`, with the known limits: a standby's run killed mid-step leaves `__beside_lock__` until
  its 10 minutes lapse, and a normal run of that version waits for it holding the migrations' lock, so a respawn of the
  API that serves waits behind both; and a device another server process still holds after the 20 s (`kind: 'server'`,
  the API before not yet let go) is read as another's, its mark removed, and nobody opens it again until a person's
  Connect.

**The follow-ups of review 3** (#1448, 2026-12-21). Review 3 of #1435 probed three windows; each is closed:
- *A Disconnect or a deactivation while the reopen's open was in flight.* The route's close found no connection yet (a
  printer is registered only once its open ends), let the hold go and removed the mark; the open then ended and wrote
  `online` all the same (`b51-rv3-race`: open, `online`, deactivated). Now the reopen reads the device again, opens it
  and writes `online` in the device's turn (`deviceTurn`, with the new `printsNothing`: queued with the prints, refused
  by no till's update, no opener), and so do a person's Connect, Disconnect and deactivation (DELETE, and an edit that
  deactivates, moves off TCP or changes the manufacturer). And the `online` write is one `updateInOrg` whose filter is
  "still marked, active, over TCP, of a home org": when another process changed it, what was opened is closed and let go
  (`gone`). `integration/fiscal-server-held.flow.test.ts`: the open delayed 800 ms and the route at 300 ms, for a
  Disconnect and for DELETE (closed, not `online`, no mark, no row, no socket left open on the printer); the same with the
  route's own write delayed 1 s, the window only the turn closes; a raw write by "another process" of each of the four
  conditions during the open (`gone`, closed).
- *The index check compared keys only.* `vatregisterentries` and `possessions` declare one key twice (plain and
  unique-partial), so with `vat_row_frozen_unique` dropped the check listed nothing and the serve built a unique index
  over the VAT register inside its 30 s. A declared index is now there only by its name, its key and each option that
  changes what it enforces (`db/indexes/verify.ts#declaredIndexThere`), in the standby's check and in the verification;
  and the serve reads the check again itself (`indexCheck`) before `markLost`, refusing on any, since the supervisor's
  status may be 10 s old and the supervisor is not built yet. A refused serve writes nothing (it wrote `bridgeLostAt`
  when it was refused in its later parts). `integration/declared-indexes.flow.test.ts`: a database every model's
  declarations built lists nothing; the frozen-rows index dropped, rebuilt without `unique`, without its filter or with
  another, under another name, its name over another key, a TTL index with another expiry and a sparse one built dense
  are each listed. `integration/standby-start.flow.test.ts`: a real standby told to serve over an org without `slug_1`
  refuses (`took`: `migrate`, `indexCheck`), and its change stream sees no write.
- *A predecessor holding a device past the 20 s lost its mark.* The API before heartbeats its rows until its stop lets
  them go, after its wait for a fiscal operation (up to 1710 s), so the reopen read its row as another's and removed the
  mark. A holder of kind `server` is now waited for up to `SERVER_HOLDER_WAIT_MS` (1765 s) and the device opened once its
  row goes; past that it keeps its mark. A person's holder after 20 s is theirs, as before.
- *Operator visibility.* The verification's report carries `refuseHandover`, the declared indexes missing over
  documents, in the control socket's `/status` (`indexes`) and `GET /api/admin/nodes/health`: a unique index that cannot
  build sends every handover down the restart route, and both now say which. The verification itself matches as the
  check does, so such an index is in its `failures` too.
- The re-read test now changes each condition alone by a raw write (the mark, `isActive`, `connectionType`), adds a
  Disconnect and an address change during the wait, and counts the printer's connections, so dropping any of them from
  the read again fails it.
- `docs/agents/code-graph.md` written again: its nodes row lacked `nodes/standby.md`.

**Mend 1 of #1448** (2026-12-21, review 1 of #1450). The review blocked on the index check by name; four rulings more:
- *An index is there under any name.* `declaredIndexThere` asks whether ANY index has the declared key, every option in
  `ENFORCING` and a declared collation. MongoDB refuses the same key and options under another name (error 85,
  `IndexOptionsConflict`) and builds nothing, so the name compared made the check list an index that enforces what is
  declared and that no build would make: the serve refused for nothing, and again at each update (probe
  `rv1-samekey-othername`, Org's `slug` rebuilt as `renamed_slug`).
- *What is not there is said apart* (`declaredIndexGaps`): `wouldBuild`, its name free, the only case `createIndex`
  builds, is what the standby's check and the serve refuse on (`missingDeclaredIndexes` returns it); a `conflict`, its
  name held by an index of another key or other options, refuses nothing, since `createIndex` fails at once and builds
  nothing (probe `rv1-samename`: the presence TTL at 3600 s, the frozen-rows index built plain, both refused under
  their names). A conflict stays in the verification's `failures` ("needs an operator: drop it", with the index that
  holds the name) and in its `conflicts`; the report's `refuseHandover` is now `wouldBuild`. Both in `/status` and
  `GET /api/admin/nodes/health`.
- *A Connect refused by the API before keeps the mark.* A holder of kind `server` answers 409 and the mark stays: the
  Connect had removed it, so the reopen waiting for that API found the device `gone` once it let go, and nothing opened
  the printer. A person's holder still removes it.
- *The 409 `device_busy` path, tested*: a Connect, a Disconnect, DELETE and each edit that takes the turn (deactivate,
  off TCP, another manufacturer) behind a print wait, answer 409 and change nothing (the mark, `isActive`, the status,
  the type, the manufacturer, the connection, the presence row), and are done once the print ends; an edit of the name
  takes no turn. The route's 30 s are shortened in the test (`setOpenCloseTurnWait`).
- *A rule for the supervisor's block*: it asks the API before to stop within 20 s of this API's word, the one `DEAD_MS`
  that `SERVER_HOLDER_WAIT_MS` counts for it (`nodes/standby.md`).
- Tests: `integration/declared-indexes.flow.test.ts` (the two probes made real, each case of a conflict, the serve's
  build changing nothing); `integration/standby-start.flow.test.ts`, a real standby with an operator's plain `slug_1`
  passes its check and serves, the index left as it was; `integration/fiscal-server-held.flow.test.ts`, the Connect
  during the wait for the API before, and the 409 path.

**Mend 2 of #1448** (2026-12-21, review 2 of #1450). The review blocked on one case mend 1 left `wouldBuild`:
- *An index that differs only in its expiry is a conflict.* With the declared name free, an index under another name of
  the same key, `unique`, `sparse`, partial filter and collation, but another `expireAfterSeconds` (or one on one side
  only), is refused by MongoDB 7.0 as "an equivalent index already exists with a different name and options" (error
  85), which builds nothing (probe `rv2-options`). It was `wouldBuild`, so a presence TTL rebuilt by hand under another
  name refused every handover for an index no build makes. `declaredIndexGap` now answers a `conflict` (`by: 'expiry'`,
  `taken` that index) before `wouldBuild`; the verification's failure says "another index has its key and options but
  another expiry". Every other option that differs makes MongoDB build a second index: still `wouldBuild`.
- *What production would see.* Production's index list (171 collections, 759 indexes, mongod 7.0.30, read-only at
  04:03Z) loaded into an in-memory 7.0 with one document a collection, then a global start's verification: this branch
  and master both report no failure, no conflict and nothing to build, and the start built no index; a standby's
  check of this branch lists nothing either. A control run (one index left out, the presence TTL loaded under another
  name at 3600 s) showed both, and master's verification missed the second.
- *The wait at the routes, said in `fiscal/devices.md`*: a Connect, Disconnect or deactivation behind a print waits
  30 s, then 409; a Z or fiscal-memory report holds the turn up to `REPORT_MAX_MS` (≈ 990 s), so the 409 may come again
  and again, and its words say a document is printing and to try again once it has finished.
- Tests: `integration/declared-indexes.flow.test.ts`, each option difference against what MongoDB itself does (four
  conflicts it refuses with 85, ten second indexes it builds), and the presence TTL under another name: no serve
  refused, a conflict, the build changing nothing.

## The grace mail (2026-12-20, FR-20.55, B38, #1107)

FR-20.55 asks, beside the banner, for a daily mail to the admins in the 30 days of grace. lgrai.app sends it, never a
server: it signs a linked server's licence and holds the admins' addresses, so the mail goes while the server is
offline too. A server that never linked (a licence file from the start) has its banner only; one linked once and
air-gapped since keeps its `ServerNode`, and is mailed.
- `services/biz/licence/grace-mail.service.ts#graceMailTick`, the scheduler `licence-grace-mail` (every pod, every
  `LICENCE_GRACE_MAIL_INTERVAL_MS`, 30 minutes; 0 off, as `.env.test`; on global only). It takes every org whose
  HOME is a `ServerNode` (`org_homes.home`, a node of any status: mend 1), and mails its active Administrators
  (`administratorFilter`) in the org's language (`en`, `bg`, `de`, `mk`; any other reads English): the last paid
  day, the days of grace left, the date new till sales and sales documents stop and what keeps working, and a button
  to the org's billing (`/settings/billing?orgId=<id>` since #1447).
- **The days are the banner's** (`grace-mail.ts#graceMailDue` runs `licenceStatus`): from the paid-through instant to
  the day before `restrictedFrom`, on the org's clock (`zoneOrBulgarian`), from 09:00. So a pilot paid through
  1 March (UTC) is mailed 2 March to 1 April in Sofia, 31 mails, the last saying it is the last day.
- **The date:** the later of what global last signed for the org (`LicenceGrace.paidThrough`, written by
  `issueLicences` each time it signs) and what the org is entitled to now. Global signs nothing once the org stops
  being entitled (a subscription past due or cancelled, a pilot revoked), and the server keeps the licence it holds:
  the row is how global still knows the date. Entitled later (paid again while the server is offline): no mail.
- ⚠ **The org's `LicenceGrace` row (`_id` = the org's id) is the day's lock**: one conditional write claims the
  org-local day (`mailedDay` not that day, and no claim of that day younger than 30 minutes), so two processes, or one
  after a restart, never mail a day twice. A claim a dead process left is taken over after 30 minutes; a day every
  send of which the provider refused is given back for the next tick; a day with no admin or no mail key is settled
  without mail (`lastMail.reason`).
- ⚠ **The grace mail writes none of the org's data**: the org's home is a server. No `EmailLog` row (`log: false`); the
  row's `lastMail` is the trace. `LicenceGrace` is class `N`, which keeps it out of a move's bundle (its
  `orgPath: '_id'` would otherwise name the org's row); a backup bundle takes only models with an `orgId` path.
- **Mend 1 (2026-12-21, the first review).** Whose: the orgs whose HOME is a server (`org_homes.home` is a
  `ServerNode._id`, any status), not every org on a node's `orgIds`: an org moved back to global, or never moved, was
  mailed, and a server that only listed the org was named. A send with no answer (a network error, the 60-second
  timeout) settles the day `unclear` instead of giving it back (the mail may have gone); only an HTTP refusal gives
  it back (`SendEmailResult.httpStatus`, new), and an error after a send never does. The claim's `at` is read at the
  claim, not the tick's start. The mail names the last paid day in the org's zone (`lastPaidDay`), never "paid
  through" the first day of grace. Known limits: the admins at Control (#1445), an org with no zone read as Sofia
  against the server machine's zone, and the paid-through date as recorded at signing.
- **Follow-ups (2026-12-21, #1447, review 2).** *An overtaken send was sent twice*: the claim's time was stamped once,
  and the loop never checked it still held the claim, so a sender stalled 30 minutes in one send (3 admins) was taken
  over, and the takeover sent to all three again (6 mails). Now the claim names its owner (`claim.by`), and before each
  send one write matched by it refreshes `claim.at` and records the address (`claim.sent`); a lost claim stops the
  loop, and a takeover keeps `claim.sent` and skips those addresses (`lastMail` lists them `earlierClaim`). The record
  comes before the send: a process killed between them costs that one admin the day's mail, never a duplicate. *The pay
  link names the org*: `?orgId=`, which the web app's router follows before any page (`follow-org-link.ts`): an
  Administrator of the org (`/auth/orgs` now says `administrator` per org, from the role's `all`) is moved into it,
  anyone else stays and the billing page says the link was for another org. Not `?org=`, the old dev handoff's, which
  a return path drops. *Docs*: a linked-then-air-gapped server is still mailed; `LicenceGrace` is kept out of bundles
  by class `N`; known limit (4), paid again while the server stays offline. Tests: the probe's case (a send stalled
  31 minutes, three admins: three mails), a sender killed mid-list (the takeover mails only the rest), a slow live
  sender not taken over, a refused day given back whole, the link naming the org; `unit/org-link.test.ts`; the org
  list's `administrator` (`identity-session.flow.test.ts`).
- **The admins at Control (2026-12-21, #1445, ruling 2 of B38's first review).** Global's `User`, `Role` and `Org` rows
  of an org homed on a server are as old as the move below link level Full, the default, so the mail could reach a
  person no longer an Administrator, miss a new one, and speak the org's old language on its old clock. Now the
  server's API says, in its status, for each org homed on it (not fenced): the identity ids of its active
  Administrators (the role's `all`, an active membership, an identity linked), sorted, at most 50, and the org's name,
  language and time zone (`master-health.ts#orgAdminsOf`). The supervisor rebuilds that field by field into the
  `health` frame as `orgAdmins` (`uplink.rs#org_admins_of`), sent in a session's first frame, then when it changes and
  once an hour (`OrgAdminsSent`). Global keeps it on the org's `LicenceGrace` row as `fromHome` (`nodeId`, `at`,
  `identityIds`, `name`, `locale`, `timezone`) for an org on the node's list and homed on it, ids of existing
  identities only (`grace-admins.ts#recordHomeFacts`, from the uplink's `health` handler). The mail reads the home's
  `linkLevel`: Full, the `User` rows as before; otherwise the server's list through `Identity` (active ones); no list, or
  one naming nobody, the billing contact (the Stripe customer's email, 10 s; `billingContactEmail`), its last line
  saying so (`whyBilling`). `lastMail.source` and `listAt` say which; the zone, language and name are the server's when
  it sent them. A list older than 7 days still counts and is flagged on the licences page (`graceMailViews`, a column
  "Grace mail"): the server sends it hourly while linked, so a week means a week unlinked, and the flag leaves three of
  the grace's four weeks to ask the org. Both directions of the release: a cloud before it ignores `orgAdmins` (its
  `sanitizeHealth` keeps known fields), and a server before it sends none, so the billing contact. The server's half
  rides the next server release; the cloud's goes first. Tests: `licence-grace-mail.flow` (Control with a list, with
  none, with one naming nobody, no billing contact and a failed lookup, Full unchanged, the server's language and zone,
  a list from a former home, a stale list on the licences page), `node-uplink.flow` (what is kept and what is not, a
  frame without the list, the older cloud), `master-health.flow` (ids only, the cap), `uplink.rs` (the frame's
  entries, the hourly gate, a session's first frame).
- **Mend 1 of #1456 (2026-12-21, a fresh review held).** (1) A server could name any identity id and global kept it
  if the identity existed, so lgrai.app would mail a stranger in the org's name. Now `recordHomeFacts` keeps an id only
  when global sanctions that person as the org's by the mirror's own rule (`apply.ts#membership`, FR-20.63), moved into
  `replication/sanctioned.ts` and read by both: global's `User {orgId, identityId}`, or a join it recorded in a
  sanctioning state (`sanctioningJoin`, B29; B40's proof of the mailbox). Anyone else is dropped and logged as a count;
  a list that keeps nobody goes to the billing contact. The rule part says why the server's org name is still taken
  (its readers are the org's own people), beside B29's "no word of its own". (2) Tests for an org homed on the node but
  not on its `orgIds` (dropped) and a revoked node (keeps nothing). (3) `masterHealth` catches `orgAdminsOf` alone: the
  frame keeps the backup, fencing and outbox figures and leaves the list out. (4) The licences page translates the last
  mail's status (4 languages) and says no "no admins from its server yet" of a Full org (`GraceMailView.full`). Tests:
  `licence-grace-mail.flow` (a stranger and another org's people dropped and never mailed, a B29-joined and a moved
  admin kept, a refused join not; a list keeping nobody to the billing contact), `node-uplink.flow` (the unlisted org,
  the revoked node), `master-health.flow` (it fails alone). Mutations: the sanction filter, the `listed` filter and the
  `.catch` each removed turn their test red.
- **Follow-ups of #1453 (2026-12-21, #1455).** (1) *The banner after paying*: a server learns a renewed licence only
  over its link (the uplink's `welcome` and `entitlements` frames, re-checked every 10 minutes) or from a licence file;
  there is no other licence fetch. Linked, it receives the new licence within minutes of the payment, so the state
  "paid, licence waiting" exists only while it is offline, which is exactly when global cannot tell it. So no new
  state: the banner's words cover both (`licence.grace`: renewed on lgrai.app AND received by this server, over its
  link or as a file; "Renewed already? Link this server"), `licence.restricted` and the till's 402 say the same, and
  the grace mail tells the reader who pays that the server must be online and linked (`receive`, 4 languages). Known
  limit (4) reworded. (2) `follow-org-link.ts` takes its browser as a parameter (`OrgLinkDeps`), and
  `unit/follow-org-link.test.ts` walks every path: signed out, already there, each refusal, busy, a failed read or
  switch, the switch. (3) *An overtaken last send counted as sent*: the final settle and the give-back were written
  matched by the claim but never checked they matched, so a sender taken over during its LAST send logged "sent" and
  counted 1 while the row said `unclear`. Both now check `matchedCount`: not matched, the process logs that it was
  taken over and counts nothing. (4) `administratorMembers` (the org list's `administrator`) reads a role only in the
  membership's own org (`Role {_id, orgId, all}`), as `administratorFilter` does: a `roleId` naming another org's
  Administrator role made the person an Administrator there. (5) The billing page says why the link's org was not
  entered, one warning per reason (`settings.orgLinkRefused.*`, 4 languages). Tests: `licence-grace-mail.flow` (the
  last send overtaken, ok and refused), `identity-session.flow` (another org's Administrator role), `licence.flow`
  (the 402's words), `unit/licence-grace-mail` (the mail's line, the banner's words in 4 languages),
  `unit/follow-org-link`. Mutations: each match check removed, the role's org ignored, the mail's line, the banner's
  old words and the 402's old words each turn their test red.

## The turn, the shell's side (2026-12-20, FR-20 B56, #1287)

The shell asks the hub for its turn (#1416's route) before it installs, so a shop's tills install one at a time and
never on a till that sells.
- Fetch once and keep: the manifest asked with `turn=1`; the bytes kept as the candidate and, at a later attempt,
  verified again rather than downloaded (`install.rs#kept_fetch`).
- The first question, the notice over the till's window (10 seconds, *Not now*, the shell's own window brought
  forward, `desktop-ui` `App.vue`), the second question; the installer only on the acknowledgement of `installing`
  within 50 seconds (`update.rs#take_turn`).
- No install after a yes: the till carries commands again and keeps `give_back`; any `no` at the second question
  ends the turn (#1416 review 1, F5).
- The built wait as a look that holds (`bridge.rs#hold_when_idle`, `begin_command`): new commands answered
  `till_updating` until the install ends or is called off.
- `turn-state.json`: the report counter `seq` (every report, the start guard's too), the kept words (`started` at the
  new version's start, `verdict passed` at its UI, `back` and `started` of the version a crash loop went back to,
  `give_back`), said at once and every 15 seconds until acknowledged (`main.rs#start_turn_reporter`), and since when
  a version waits (`updateWait`).
- The window of `lgr-web`, open and since when, on the heartbeat, every report and both questions, and a report when
  it opens or closes; `desktop:update` starts the check now.
- Tests: `update::turn_tests` on doubles of the hub and the till, the bridge's hold, the heartbeat's window, the report's
  body; eight mutations, each caught.

**Align with #1416's mend 2** (the hub's protocol changed; the coordinator's rulings on the shell's questions):
- A no at confirm ends the turn, and `turn_held` (any version) waits as `UpdateAction::Wait`: already so, unchanged.
  A shell of the turn asks the manifest with `turn=1`, so the 204 of a turn held is never its answer.
- After *Go on without it*: `handing_over` is written before `installing` is said, so a shell that dies after its
  acknowledgement says `give_back` at its next start and its devices are freed; a kept word is forgotten on its
  acknowledgement, `acted: false` too (no deadlock).
- A crash loop's way back says `verdict: back` and then `started` with `backTo` (ruling 2), also when the new version
  crash-looped before it said `started` (`at_start` reads the start guard's `refused`), and at the start, not at the
  UI, when it had said it.
- `desktop:update`'s `by` (ruling 6): `admin` (or none) installs with automatic updates off too, as a press of
  Install; `turn` only wakes a promise that waits.
- `passed` without `printerAnswered`, a legacy turn ended at its first counted report, and `till_updating` as text: no
  change in the shell.
- Tests: four more `turn_tests` and the socket's `by`; mutations for the go-on (`acted` read, the handover after the
  word), the way back (`give_back` instead of `back`, the order swapped, no `backTo`, at the UI only) and `by` (admin
  follows the switch, no `by` read as `turn`, the promise not made the person's, a turn's notice over an admin's
  request, a turn's notice that checks), each caught.
- Left: `rollback.rs#Kept::settle` still discards, at the next start, a version fetched in a run (`rollback.rs` is
  B57's, B59's, B60's and B61's).

**Aligned to the protocol page at `1b0fdc81c`** (#1434's five mends, `docs/architecture/the-turn-protocol.md`, the
one text the shell is built to; align round 2):
- The shell keeps a TURN, not a queue of words (`HeldTurn` in `turn-state.json`): its name, version and step
  (`confirmed` before `installing`, `installing` once acknowledged and before the installer, `started`, `failed`,
  `going_back`), the installers it started, and whether the hub ended it. Section 6's table (`HeldTurn::next`) gives
  its word, for a kept turn at the start and for one the hub tells (`own_turn`, `turn_ended`) alike, and no turn is
  asked while one is kept.
- The ask says `runs`; `own_turn` and `turn_ended` are kept as told; `runs_version` withdraws the promise.
- From the second question to its answer no new fiscal command begins (`BridgeState::hold_now`). No answer, `busy` 0
  or any other HTTP answer asks the first question again at once (an install's) or the second again (a way back's),
  refusing until an answer.
- `installing` once per turn, never after a restart or for a told turn; a turn not installed after its yes stays at
  `confirmed` and says `give_back`. The shell's own refusal is restored at its start from a kept `confirmed`,
  `installing` or `going_back`, and lifted only on its word's acknowledgement.
- The shell starts every installer itself (Windows: the verified candidate, `/P /UPDATE /R`, then exits, in place of
  the plugin's launcher, which gives no process id; macOS: this process, which the plugin replaces in place), and keeps
  the installer's file before the spawn and its process id and start time after it, the crash loop's way back too. A
  word that ends a turn waits until the shell KNOWS no installer of it runs (`no_installer_runs`, `install::procs`:
  the process by id and start time and the ones it started; before an id, a boot since, or no process from the
  installer's file nor `uninstall.exe`).
- The way back after `failed` asks its own second question when the till is free (`take_way_back`), keeps
  `going_back` before it goes, and never goes back under a turn the hub ended.
- A crash loop's way back says only `verdict: back` (the page no longer has `started` after it). `by`, `seq`, the
  window and `till_updating` as built in round 1.
- The question's wait is the page's 10 s; a first question with no answer is asked again after 10 s.
- `shell_ready` keeps a newer candidate waiting for its turn instead of settling it (`main.rs`, B57's note), so fetch
  once holds across starts.
- Tests: `turn_tests` rewritten by section (32), `bridge` `hold_now`; mutations: `installing` said twice, a new turn
  asked while an ended one is held, the word (and so the refusal's end) decided before the installer is known ended,
  no refusal during the second question, each caught.

**Mend 1 after review** (#1418, the coordinator's eight rulings):
- Fail closed on the disk (ruling 1): `change_turn_at` says whether the state is on disk (written to a temporary file,
  `sync_all`, renamed, read back equal); `keep_turn`, `acknowledged` and `going_back` return a result, and no
  installer starts unless its step (and, before a spawn, its file) is on disk: a `confirmed` not kept is a yes not
  heard (the first question again after 10 s, still refusing), an `installing` not kept starts nothing and leaves the
  kept `confirmed` refusing. A `confirmed` with an installer's file or process kept on it is read as `installing`: its
  word waits for the look.
- A way back that cannot be made (row 44, ruling 2) still asks its second question, only to learn the turn's state:
  `turn_ended` or `stale` end the turn here (its word once no installer runs, then dropped), a yes keeps `going_back`,
  installs nothing and asks again at the next tick, so the admin's End and Release reach the shell. *Not now* on its
  notice sets `way_back_after`; "cannot be made" is logged once.
- After a yes in one go, a 404 to the first question is no answer (ruling 3), never "no turn".
- The boot rule (rulings 4, 6): the boot time is kept at each stamp of the turn (its step kept, an installer's file
  kept before a spawn, the start guard's too) and a boot since is a later boot past 60 s; it holds for a told turn and
  on every OS, and decides when a kept process cannot be read. A child of a kept installer counts only when created
  after it, and before a process that now holds its id.
- A told turn at `failed` / `going_back` also looks for its way back's installer, `last-good_<X>…` (ruling 5).
- The installer is given `/P /UPDATE /R /ARGS <the shell's arguments>`, escaped as the plugin did, and the candidate
  file is held open sharing reads only from its proof to its spawn (ruling 7).
- Tests: `turn_tests` +7 (the disk, a kept installer under `confirmed`, the way back that cannot be made, the 404,
  the told boot, the kept boot, the way back's installer) and `install::tests` +3 (the child's window, the arguments,
  the pinned file on Windows); mutations for rulings 1 (three), 2 (two), 3, 4, 5 and 6, each caught.

**Mend 2 after review** (2026-12-21, #1418, review 2 held it; the coordinator's five rulings):
- A way back that cannot run never asks its second question (ruling 1). Mend 1's repeat sent a yes every tick, and
  each yes moved the hub's `lastWordAt`, from which End counts its 15 minutes: End was refused (`turn_not_quiet`) for
  good, so neither End nor Release could free the till. Now a kept installer that cannot be made skips the notice and
  the second question at `failed` and `going_back`, and a yes that then did not start (`Failed`) or was not kept
  (`NotKept`) marks the turn stuck (`way_back_stuck`, on disk and in the process). Such a turn asks the FIRST question
  every 60 s (`learn_turn`) with the version it runs, which can never be a yes and moves nothing: `own_turn` = still
  held, nothing said; `turn_ended`, `runs_version` or `not_offered` = ended here through `hub_ended`. The `Failed`
  error is logged once. This replaces mend 1's ruling 2.
- A boot is proven by the uptime (ruling 2): each stamp keeps `uptime` (`GetTickCount64`, `/proc/uptime`, macOS
  `CLOCK_MONOTONIC`), and a boot since is an uptime now below it. Mend 1's boot time was `now − uptime`, which a
  step of the wall clock moved; no wall-clock rule is kept beside it.
- A turn of step `unknown` (or `failed`/`going_back` told without `backTo`) looks for any `last-good_*` and
  `candidate_*` installer by name (ruling 3, `procs::name_matches`).
- The macOS install fails closed: `keep_installer` returns a result and stamps the turn (its uptime), and the
  in-process install does not start when it is not on disk; on Windows an installer's id not kept after its spawn is
  logged once (ruling 4).
- `NotKept` at `failed` sets `way_back_after` (ruling 5).
- Tests: `turn_tests` +4, -2 (the way back that cannot run learns from the first question; a yes that cannot act is
  never asked again; End reached against a double that keeps `lastWordAt` by the hub's rule; the clock step) and
  `install::tests` +3 (any kept installer's name, the uptime's reading, `keep_installer`'s stamp and result);
  mutations for rulings 1 (two), 2, 3 and 5, each caught.

## A PIN set at a server goes up (2026-12-21, FR-20.40, B39, #1108)

FR-20.40 lets a person set their till PIN where they stand: on their lgrai.app account, or at the linked server signed
in with their password (P1-5). Until B39 a PIN set at the server stayed there (credentials travelled only down, as
`source: 'lgrai'`), so a replacement server never received it, and its owner could not sign in there at a till with
the link cut until they set one on lgrai.app. The open point of the ticket was taken at its recommendation: sent up as
a verifier sealed the way the ones sent down are, kept as one set on the account page, and a PIN set before B39 sent
up once.
- **lgrai.app's seal key.** An X25519 key derived from its identity key by HKDF (`cloudSealKey`), so every pod holds the
  same one and a new identity key makes a new one. `GET /node/v1/credential-seal` answers it in a statement of type
  `lgr-cloud-seal+jws` signed by the identity key for the asking server (`aud`); the server verifies it with the
  identity keys built into its package (`acceptedIdpKeys`), as it verifies a "Sign in with LGR" assertion, and asks no
  clock of it (a server's may be wrong; an old statement names only a key lgrai.app held).
- **The round** (`credentialUpPass`, on the identity feed's tick, before the credential feed so the feed brings the PIN
  back at once): every PIN set at the server whose `upAt` is not its `setAt`, for each org of the person whose home
  is the server, and every removal, sealed to that key with `upAad` (the server, the person, the org, the kind, the
  version, the time), one `POST /node/v1/credentials` of at most 400 items, one result per item.
- **lgrai.app** (`receiveCredentials`) writes the person's `OnpremCredential` as `setOnpremCredential` does, under
  the checks of the rule file, and refuses a clone-alarmed server whole (409 `clone_alarm`). The feed then seals it to
  each server of the org.
- ⚠ **A PIN set at a linked server goes UP sealed, never as the PIN or a verifier in the clear** (criterion 23):
  `onprem-credentials.service.ts#credentialUpPass`, run by the identity feed's tick before the credential feed, seals
  each to lgrai.app's seal key (`cloudSealKey`, derived from its identity key) and binds it to the server and every
  clear field of its item (`upAad`, apart from the feed's `credentialAad`). The server takes that key only from a
  statement an identity key built into its package signed for it (`CLOUD_SEAL_TYPE`, `cloudSealOf`): a
  TLS-inspecting proxy that answers with a key of its own gets `bad_seal`, and nothing goes up.
- ⚠ **Only a PIN goes up.** A local password on a linked server is lgrai.app's to set, and only its feed writes one:
  no route at the server sets one, the round sends none, and lgrai.app refuses one sent up (`password_from_cloud`).
- lgrai.app keeps it as its account page keeps one (`OnpremCredential`, one per org of the person on the server: the
  person's credential, node state, never the org's data), only from the org's HOME server (`org_not_on_node`), for an
  active person with an active membership (`person_unknown`, `not_a_member`), at the person's current
  `tokenVersion` (`stale`), and only an argon2id verifier within bounds (`not_a_verifier`). Newest wins against
  what it holds, a removal included; a date ahead of lgrai.app's clock counts as now. The credential feed then
  delivers it to every server of the org, so a replacement server receives it.
- ⚠ **The cloud's half is rolled before a server release carries the server's half.** A cloud without
  `GET /node/v1/credential-seal` and `POST /node/v1/credentials` answers 404: the server says so (`cloud_too_old`,
  logged once, and on the person's PIN card through `GET /auth/local/pin`'s `cloud`), and the PIN works on the server
  meanwhile. Neither route answers 404 of its own.
- A PIN set at the server goes up until lgrai.app answers for it (`LocalCredential.upAt` is its `setAt`; a PIN set
  before B39 has none, so it goes up once). One that did not open there goes again next round; one refused for good
  keeps `upRefused`, and a dead one (its person's version moved) is set aside unsent. The feed's delivery of the same
  PIN back (same `setAt`, version and verifier) makes it `source: 'lgrai'` and keeps its failure streak
  (`applyCredentialChanges`). A PIN removed at the server goes up as a removal (`sealed: null`, kept in `NodeState`
  `credential-up` until answered), or the daily full pass would deliver it back.
- Known limit: a PIN lgrai.app refuses for good (a person it does not know, a membership it does not hold) stays on
  its server until set again, and the card says `refused`.
- Tests: `onprem-credentials.flow.test.ts`, describe "B39": the PIN up sealed (no hash shape and no PIN on the wire,
  opened only by lgrai.app's key and only as sent), sent once and back as lgrai.app's with its streak kept; the link cut,
  a cloud without the route (`cloud_too_old` on the card) and the link back; a replacement server that receives it and
  signs in with the link cut, and the old server refused once it is no longer home; a local password neither sent nor
  taken, and no route at the server that sets one; what lgrai.app refuses (unsealed, sealed for another server or to the
  server's own key, stale, not a verifier, a clone alarm) and a removal that goes up; a forged seal statement.
  `local-signin.flow.test.ts`: an unlinked server says `not_linked`.

### Mend 1 (2026-12-21): a removed PIN never comes back

The first review blocked on a removed PIN coming back. Its probe showed two ways: the answer to a PIN sent up was lost
(lgrai.app took it, the server set no `upAt`), so `removePin` queued no removal and the next feed pass delivered the PIN
again; and the PIN's own item sent again after its removal was taken, because a removal's `removedAt` equalled the PIN's
`setAt` and a tie went to the set. The coordinator's rulings:
- **A removed PIN never comes back.** `removePin` queues a removal ALWAYS while linked (one lgrai.app never held costs it
  nothing, `kept_newer`); lgrai.app refuses a PIN item at or before a removal (`removed`, and `removedAt: { $lt: at }` in
  the upsert's filter); and while a removal waits to go up, `applyCredentialChanges` skips a delivered PIN of that person
  set at or before it, so the daily full pass cannot restore it.
- **One PIN for two orgs** is delivered once per org: the second item reset the failure streak and flipped `forOrgId`
  on every full pass. A held `lgrai` PIN with the same verifier is now held whatever `forOrgId` says.
- **Clock skew.** lgrai.app kept a PIN from a server whose clock ran ahead at its own now, and the server kept its own
  `setAt`, so the PIN delivered back was not the one held. Each result now carries the `at` kept, and the server adopts
  it before `upAt`; a `setAt` more than 5 minutes ahead is refused (`future_set_at`, `clock_ahead` on the card), where it
  was clamped.
- One answer, `not_a_member`, for an unknown person and a non-member; `cloud_newer` on the card when lgrai.app holds a
  newer PIN; the up round's comment says it runs before the credential feed's pass; no rate limit on
  `POST /node/v1/credentials`, as on the other node routes, said in the rule.
- Tests: `onprem-credentials.flow.test.ts`, "ruling 1a" to "ruling 6", and the one answer in the refusals test.
  Mutations, each caught: the removal queued only for a PIN known held (1a), the tie to the set (1b), the skip removed
  (1c), the streak reset (2), the clamp in place of the refusal (3).

### Mend 2 (2026-12-21): one PIN per server; the clocks both ways; the newest act wins

The second review blocked on a PIN removed on lgrai.app for one org that came back through another org's row on the
same server (P5), and found a server two minutes behind losing its newer PIN (P4) and a removal on lgrai.app that the
server ignored (P3). The coordinator's rulings:
- **One PIN per person per server** (P5). `removeOnpremCredential` removes the person's row of every org that shares
  a server with the org (`orgsSharingAServerWith`, what that server's feed delivers), so the daily full pass has no
  other row to bring it back through. A row of an org on no such server stays.
- **Clock skew both ways** (P4). The up request carries the server's `now` as it leaves; lgrai.app measures the offset,
  refuses a round beyond 5 minutes either way (409 `clock_skew`, `skew`; the card says `clock_ahead` or
  `clock_behind`, and the PINs go up by themselves once the clock is right), and shifts each item's `setAt` by it,
  never past its own now. The server adopts an `at` within 5 minutes of its `setAt`, either way. A removal now goes up
  with the time it was made (`UpRemoval.at`), so it is compared by the same shifted clock: the PIN's own `setAt`, from
  the server's clock or lgrai.app's as it happened to be, could not be shifted reliably.
- **The newest act wins** (P3). On `removed` the server deletes its PIN (only as read), ends its PIN families, and the
  card says `removed_on_lgrai` ("set a new one here or there", en, bg, de, mk; a new `SAID_FOR` entry).
- **`removePin` is atomic**: the PIN deleted and its removal queued in one transaction.
- **The removal queue keeps one entry per person**, the newest PIN's, in one pipeline update, and no `$slice` cap.
- **The feed reads the queue again** before it creates a PIN when none is held; a removal waiting to go up covers a
  delivered PIN up to the removed PIN's `setAt`, or the removal's time plus 5 minutes (`queuedRemovalsUntil`).
- **A code mailed for one org is refused for another org of the person**: a test, which fails with the org dropped from
  `forKey`.
- Tests: `onprem-credentials.flow.test.ts`, "mend 2, ruling 1" to "ruling 6" in "B39", "ruling 7" in "#1444". The
  review's probes P3 and P5 are real tests (rulings 3 and 1); P4's clock is the server's own `now` (`upBy`). Mutations,
  each caught (27 pass / 1 fail, the ruling's own test): only the org's own row removed (1), no shift by the offset (2),
  no `clock_skew` refusal (2), `removed` leaving the PIN (3), the capped push (5), no re-read (6), `forKey` without the
  org (7).

### Mend 3 (2026-12-21): one register per person per server, proven over every order

Three fresh reviews each blocked on a new ORDER of events in which a removed PIN worked at a till again (P1-P2, P3-P5,
P6 and P9), and each mend patched the order found. The cause: lgrai.app keeps a PIN per ORG row, a server one per
PERSON. The coordinator's rulings:
- **One register per person per server** (P6: a PIN set here, removed on lgrai.app for the one org that had a row, was
  taken through the other org, which had none). `personPinState` reads the person's rows of every org an ACTIVE server
  of the org holds; a PIN from a server is taken only when newer than the newest live PIN and the newest removal of all
  of them, a removal from a server or on the account page applies to all of them, and an act on the account page is the
  register's newest (`max(now, newest + 1 ms)`). `orgsSharingAServerWith` counts active nodes only.
- **A removal names the PIN it removes** (P9: a slow request kept the PIN 10 s later than the removal made while it was
  on the way). The removal item carries `pinSetAt` and `pinClock`; lgrai.app removes every live row at or before the
  later of the removal's shifted time and the PIN's (shifted, plus the 20 s deadline, when on the server's clock), and
  every row that is that PIN (`OnpremCredential.srcSetAt`, the server's own `setAt` of a PIN it took), so a clock set
  right in between changes nothing. The tombstone names it, and the PIN sent again or late is refused. The server: a
  `removed` answer wins over an org that took it.
- **A held-back item is not lost** (P7: a PIN set on lgrai.app a minute after a removal here waited for the daily full
  pass). A feed pass that held an item back forgets its cursor as it ends, and so does a round answered `kept_newer`.
- **Transit bias** (P8): the measured offset includes the one-way delay, at most the 20 s deadline; a known limit in the
  rule part, not an NTP.
- **The feed's window is closed by its write's filter, not a second read**: a PIN removed at a linked server stays a
  tombstone (`LocalCredential.removedAt`, `holdUntil`) until its removal is answered, written with the queue entry in
  one transaction and removed with it in one (`settleRemovals`); the feed's write matches only the row as read, so a
  removal between its read and its write is not undone. `queuedRemovalsUntil` and its re-read are gone.
- **Found by the order test, fixed**: a PIN set here and answered `kept_newer`, then the newer one removed on lgrai.app,
  stayed at the till (a tombstone now takes away a PIN that yields); and a PIN set here, not yet judged, is no longer
  replaced by one delivered within 5 min 20 s of it on another clock (the round decides first).
- Tests: `pin-register-orders.flow.test.ts` plays every order of a set and a removal at each place, the up round (its
  answer lost or not) and a feed pass, for one person in two orgs on one server, at 0 and plus or minus 2 minutes of
  server clock with a 10 s transit, then asserts that the newest act wins at the till and on lgrai.app (480 orders by
  default, 4 320 with `LGR_PIN_ORDERS=all`). `onprem-credentials.flow.test.ts`, "mend 3": the register (P6), active
  nodes only, the named removal (P9, and with the clock set right in between), the held-back PIN on the next pass (P7),
  `removePin`'s transaction, the feed's write filter.

### Mend 4 (2026-12-21): the register is the person's, with no topology

The fourth review blocked outside the order test's model: with one server every order held, but P11 put one org on two
active servers (S1 {A, B}, S2 {B, C}), and a removal on the account page for A left C's row, which S2's feed delivered
back. Mend 3's register was "the org and the orgs sharing an active server with it", a topology. The coordinator's
rulings:
- **The register is the PERSON's** (P11): every server-relevant row of the person and kind, the row of every org a
  server node holds (any status) or whose home is a server node (any state), plus the org of the act
  (`onprem-pin-register.ts#personPinState`). An account-page removal removes every live row of it (`removeFromRegister`),
  an account-page set writes its org's row newer than it, and `receiveOne` / `removeOne` judge against it.
  `orgsSharingAServerWith` is gone. A row of an org no server holds stays outside.
- **Found by the order test, fixed**: with the register person-wide, a PIN set at S1 was answered `kept_newer` for a
  newer PIN of C, an org of S2 only; S1 never receives C's row, so its PIN stayed with no row on lgrai.app, and a later
  removal could not reach it (9 of 240 two-server orders). `kept_newer` now counts only a newer PIN of an org the
  sending server holds: it promises that the feed brings that PIN.
- **An up answer never touches a tombstone** (P10): the `taken` / `held` write, the `removed` delete and the dead mark
  ask `removedAt: { $exists: false }`. A PIN removed while its request was on the way had its tombstone's `setAt`
  rewritten to lgrai.app's `at`, so `settleRemovals` (which matches the queued `setAt`) never removed it, and it held
  back every newer PIN.
- **A removal is dated no later than lgrai.app's now plus 5 minutes** (P12): `removeOne` clamps its bound there and
  refuses a `pinSetAt` past it, `future_set_at`. A removal naming a PIN a year ahead had dated the register's newest act,
  and every later set on the account page, a year ahead.
- **A move's preflight counts a tombstone as no credential** (`move.service.ts#credentialsMissing`).
- **The register moved to its own module**, `onprem-pin-register.ts`; the service file is 915 lines.
- **The order test** (ruling 4) checks invariant (b) after EVERY event: a place a removal (the newest act) has reached
  never has a working credential again, and the removal's own place has none from the act on. One gap of each run is
  15 s, going round the positions, so the removal's bound and the tombstone's hold are reached; the judge allows either
  outcome only within the documented limit (a server's act less than the transit plus the 20 s deadline before
  lgrai.app's newest act). Two more worlds: two servers sharing an org (S1 {A, B}, S2 {B, C}, their clocks off opposite
  ways, each server's local state swapped in and out of the one database), and the password kind.
- Tests: `onprem-credentials.flow.test.ts`, "mend 4": the register with no topology (an org a revoked server holds,
  one homed on a server no node lists, one on no server), P11, a person on two servers that share none, P10, P12 (with
  the account page's set and removal after it), `kept_newer` for another org of the server, one time for every row of a
  PIN; `move.flow.test.ts`, the tombstone in the preflight. The order test: one server 480 orders, two servers 240 (every second order), the password kind 96, none broke an
  invariant by default (110 s); with `LGR_PIN_ORDERS=all`, every order (but those that begin with a sync event) with every clock, lost and not: 2 880, 2 880 and 576 runs, none broke one (2 092 s). Review 4's eleven mutations: the order test now catches four
  (the register read from the org's own row, the register's removals ignored, no `removed` refusal, no tombstone
  hold-back: 25 one-server orders, which only the after-every-event check sees); the other seven are each caught by
  `onprem-credentials.flow` (two of them, the account removal dated at now and `kept_newer` dropped, and a third, the
  first-kept time dropped, by tests added for them). Mend 4's own: each caught, the `delivered` restriction by the order
  test alone (9 two-server orders).

### Mend 5 (2026-12-21): a removal takes every row of the person; clamped, never refused; `kept_newer` by the feed's predicate

The fifth review blocked on three probes outside the order test's model. The coordinator's rulings:
- **A removal takes EVERY live row of the person and kind** (P13b): `removeFromRegister` (no org filter) and `removeOne`
  (`every`), an org no server holds today included. Mend 4 left such a row "outside"; the person removed their PIN, the
  org came back to a server (a move, a server registered for it again), and its feed delivered the removed PIN to the
  till. Judging a PIN sent up still reads the register's rows; a set on the account page is dated after the person's
  newest act of any row.
- **A removal dated ahead is clamped, never refused** (P14): its bound stops at lgrai.app's now plus 5 minutes and it
  removes every live row up to there. Mend 4 refused it whole (`future_set_at`); the server then settled its tombstone,
  and lgrai.app's older PIN, the one the removed PIN had replaced at that till, came back there. Nothing is dated past
  the clamp (P12 holds). A SET dated ahead is unchanged: refused, `clock_ahead`, it works at its server only.
- **`kept_newer` counts only a row the feed delivers LIVE** (P15): ONE predicate, `feedDeliversLive`
  (`onprem-pin-register.ts`), which the feed seals by too: the sending server holds the org, the person is active with
  an active membership of it, and `tvAtSet` is their `tokenVersion`. Counted for a row the feed delivers dead (a
  membership ended), the server's PIN yielded to nothing and was lost.
- **Tests of `kept_newer`'s scope, both ways** (ruling 4): a targeted test in `pin-register-orders.flow.test.ts`
  (another org of the same server: `kept_newer`; another server's org, or an ended membership: taken), and in
  `onprem-credentials.flow` a removal answered `kept_newer` whose round forgets the feed's cursor, and one answered
  `removed` when the newer PIN is at an old version.
- Tests: `onprem-credentials.flow.test.ts`, "mend 5": P13b, a removal from a server taking an org on no server, P14,
  P15, a removal answered `kept_newer` (and its cursor forgotten), one answered `removed` against a newer PIN at an old
  version; the mend 2 and mend 4 tests of an org on no server, and P12, now expect it removed and clamped. 47 pass.
  `pin-register-orders`: the three worlds as before (480, 240 and 96 orders, none broke an invariant) and the scope
  test; with `LGR_PIN_ORDERS=all`, 2 880, 2 880 and 576 runs, none broke one (2 229 s). Review 5's mutations, each red: `delivered` always true (MA: two-server orders 9, the scope test, P15), the
  PIN's org only (MB) and never (MC) (the scope test, the mend 4 flow test), a removal never `kept_newer` (MD: the
  removal test). Mend 5's own, each red in `onprem-credentials.flow`: the account removal `$in` the register's orgs,
  `removeOne` reading the register's rows only, the `future_set_at` refusal back, no clamp, the membership left out of
  the predicate (also the scope test), the version left out.
- Note: a removal clamped at lgrai.app's now plus 5 minutes dates the person's next act after it, so for up to those
  5 minutes a PIN set at a server yields to a set on the account page made after the removal (the fourth review's P12
  probe now answers `kept_newer` for its server PIN, where mend 4 answered `taken`).

### Mend 6 (2026-12-21): a server removes only for a person tied to it; one Remove per kind; a removal wins over every row

The sixth review blocked on a cross-tenant removal (rv6): mend 5's removal takes every live row of the person in every
org, and `receiveOne` sent a removal to `removeOne` before any check of the person, so any server removed a stranger's
PIN everywhere by naming them. The coordinator's rulings:
- **A server removes only for a person tied to it** (ruling 1): a membership, in ANY state, of an org the server holds
  (`User.exists` in `receiveOne`, before `removeOne`), else `not_a_member`, the answer an unknown person gets. An ended
  membership counts, so a person whose membership just ended still removes at the till, on every server.
- **The account card** (ruling 2): one Remove per kind, below the orgs, not one per org; its text says before ("removing
  one takes it off every server of every organization above, and off lgrai.app") and after ("Every server of every
  organization drops it within a minute") that it acts on every server, in en, bg, de and mk. A Remove beside one org
  read as that org's alone.
- **"A removal wins" reads `every`** (ruling 3): the register's `removed` is the newest `removedAt` of every row of the
  person, as the removal itself takes every row; a removal on the account page whose rows were all of orgs no server
  holds left a PIN sent up from before it taken.
- **The upsert's duplicate key answers as the judging does** (ruling 4): it answered `kept_newer` whatever landed. Now a
  removal at or after the PIN is `removed`, a newer row is `kept_newer` only by `feedDeliversLive`, a row the feed
  delivers dead (set at an older version, newer in time) is replaced as read (`taken`; before, the PIN yielded to
  nothing), and anything else is `raced`, which the server sends again next round. Known limit: the person and their
  memberships are read once per item, a window of milliseconds.
- Tests: `onprem-credentials.flow.test.ts`, "mend 6": rv6 as a flow (a stranger's removal and an unknown person's,
  both `not_a_member`, every other org's row live, no tombstone in the server's org), an ex-member's removal at the
  till taking every row, a removal on the account page over orgs on no server beating an older PIN sent up (through
  `DELETE /auth/onprem`), a write landing during the judging (a removal: `removed`; a live PIN: `kept_newer`), and a
  dead newer row replaced (`taken`). 52 pass. Each red under its mutation, restored from a byte copy: the tie check
  dropped (rv6), the tie check on active memberships only (the ex-member), `removed` over the rows (ruling 3), the
  duplicate key answering `kept_newer` (both ruling 4 tests), without `feedDeliversLive` (the dead row), without the
  removal (the landing removal). The probes P1-P15 and rv6 print the fixed outcomes; `pin-register-orders` 480, 240
  and 96 orders, none broke an invariant; with `LGR_PIN_ORDERS=all`, 2 880, 2 880 and 576 runs, none broke one (1 326 s).

### Mend 7 (2026-12-21): the tie is the org the removal names; the `raced` path tested; the server's PIN card says where a removal goes

The seventh review held, with three items to close before the merge. The coordinator's rulings:
- **The tie is a membership of the org the removal NAMES** (ruling 1, the review's G1): mend 6 tied a person to a server
  by a membership of any org in `node.orgIds`. An org still listed but no longer homed there (moved back to lgrai.app,
  to another server, a move in flight) tied a person who was never a member of an org the server is home of, and that
  server removed their PIN in every org. Now `receiveOne` asks `User.exists({ identityId, orgId: it.org })`, any state,
  for the org already checked as on the server and homed there; an honest server names only such orgs (`orgsHereOf`).
  An ex-member still removes at the till.
- **The `raced` path is tested** (ruling 2): a write lands between the re-read of the org's row and its replace; the
  answer is `raced`, the server leaves its PIN unmarked, and the next round takes it.
- **The server's till PIN card** (ruling 3): its Remove says "Remove my PIN from every server", and after it "removed
  here; removed from lgrai.app and every other server too, once this server reaches lgrai.app", in en, bg, de and mk.
  The account card's "every server of every organization above" lost its "above": a removal takes rows of orgs not
  listed there too.
- Tests: `onprem-credentials.flow.test.ts`, "mend 7": G1 as a flow (Q a member of E on S2, C on no server, and Y, which
  this server lists but is not home of: a removal naming the server's org is `not_a_member`, every row stays, no
  tombstone in the server's org; one naming Y is `org_not_on_node`), and the `raced` path (a stub lands the write before
  the replace). 54 pass. Each red under its mutation, restored from a byte copy: the tie back on `node.orgIds` (G1:
  `removed`), the replace matching `_id` only (`taken`), the server not resending `raced` (the PIN marked
  `upRefused: raced`). The probes rv6 F1 and rv7 G1, G1b and G2 print `not_a_member` with every row live;
  `pin-register-orders` 480, 240 and 96 orders, none broke an invariant.

## The Install button installs again (2026-12-21, FR-20 B56, #1470)

Found by desktop 0.1.18's field run (lane `desk-rollback-win11`, #1469): a press of Install on the Overview answered
`install_in_progress` within half a second, `update-state.json` read `attempting`, no installer started, and every
later press answered the same until the shell restarted. *Update all* and automatic updates installed: they run on the
update loop's own thread. B56 (#1418) had made `install_update` `#[tauri::command(async)]` so that the notice's 10
seconds and *Not now* leave the main thread free; Tauri runs such a plain `fn` inside a task on its runtime, and the
`block_on` on the way to the installer (the manifest's check, the download) panicked there, leaving the flag set.

- ⚠ **A command that blocks runs in `spawn_blocking`; never `block_on` on a tokio worker** (#1470): an `async fn`
  command's body, and a plain `fn` marked `#[tauri::command(async)]`, run inside the task Tauri spawns on its runtime,
  where `tauri::async_runtime::block_on` panics ("Cannot start a runtime from within a runtime"). `install_update`
  runs its body through `main.rs#off_the_runtime`, as `open_lgr` and `enroll_desktop` do, and `install.rs` waits for
  the updater plugin only through `install::wait_for`. A command that only needs the main thread free is still
  `spawn_blocking`, never `(async)` alone (`main.rs#every_async_command_runs_its_body_off_the_runtime` pins it). A panic
  in such a body is logged at ERROR with the command's name and answered `shell_fault: <command>`, which the Overview
  says in words (`shell.overview.updateFault`), never the runtime's "task N panicked".
- ⚠ **`installing` is held by a guard** (`update.rs#Pending::while_installing`, `Installing`): cleared on every way
  out of the install, a panic's unwinding included, or every later press answers `install_in_progress` until the
  shell restarts.
- ⚠ **A panic inside the install is a failed attempt** (`update.rs#attempt_settled`, `INSTALL_PANICKED`): caught
  around `attempt` in `try_install` and answered `install_panicked: <message>`, through `Pending::failed` like any
  failure (counted, backed off, withdrawn after `MAX_REQUEST_FAILURES`) and with `handed_over` cleared, so the next
  start counts no `install_did_not_take`. Not a final error.
- ⚠ **A panic in a tick of the update loop never ends it** (#1470, `main.rs#tick_loop`): each tick (the hub's
  request, the way back, the promise, the check and its install) runs under `catch_unwind`, the panic is logged as an
  error with the step it was at, and the next tick runs. Ended, the loop's thread took automatic updates, the kept
  promises and the way back with it until the shell restarted.
- Every other command checked: `open_lgr`, `print_lgr`, `discover_servers`, `probe_server` and `enroll_desktop`
  already ran their bodies in `spawn_blocking`; the sync commands run on the main thread, where nothing of theirs
  calls `block_on`. The only `block_on`s are `install::wait_for`'s; every path into `try_install` (the button, the
  update loop's promise and its own check) now reaches it off the runtime's workers.
- Tests: `main.rs` `the_install_buttons_body_may_block_on_the_updater` (the body, run as Tauri runs an async command,
  waits as `install::install` does; red with the body in the task itself) and
  `a_panic_in_the_install_buttons_body_is_an_error`; `update.rs` `a_panic_in_the_install_leaves_installing_clear`
  (red with the flag cleared after the install instead of by the guard);
  `a_panic_in_a_tick_of_the_update_loop_is_said_and_the_next_tick_runs` (red with the tick outside `catch_unwind`:
  the loop's thread ended; its `wait` counted, so a `continue` past the wait after a panic is caught).
- After review (the review put the 0.1.18 shape back and the suite stayed green): `install_update` is pinned to
  `off_the_runtime` by a source test (no `tauri::test` mock app: the commands take the concrete `AppHandle` and the
  shell's state); a panic inside the install is a failed attempt of the promise
  (`update.rs` `a_panic_in_the_install_is_a_failure_of_the_promise`: the promise waits, not attempts, next); a panic in
  a command's body is logged at ERROR and said in words on the Overview
  (`a_panic_in_the_install_buttons_body_is_said_and_answered_in_words`, `desktop-ui` `OverviewView.vue#errorWords`).
- Mutations: each fix reverted alone, each caught (the body called in the async task, no `spawn_blocking`, no
  guard, no `catch_unwind` in the loop or a `continue` past its wait, no `catch_unwind` around `attempt`, a panic
  that skips `Pending::failed`, the panic not logged, the raw panic text answered).

## The desktop 0.1.18 field run's other findings (2026-12-21, #1471)

The field run of desktop 0.1.18 (the turn on real tills, `FR-14-lgr-desktop-app-server-mode.md`, its 0.1.18 entry) left
five findings beside the Install button (#1470).

- **The way back from a master (item 2; B57 step 4).** A master served only the release it offered, so a till that
  fetched the installer of the version it runs by version (`keep_the_way_back`) was answered 404 (`not_served`) and
  installed with no way back. Global's `/api/node/v1/desktop-release` now names `wayBack`: the published releases
  before the offered one (`DESKTOP_WAY_BACK_KEPT` = 2, from GitHub's list of releases, no draft, no prerelease, cached
  ten minutes), and of each the updater installer and `.sig` of every target (`release-download.ts#desktopWayBacks`).
  The supervisor keeps each in its own version's directory, with its own `release.json`, BEFORE it switches
  `current.json`, which names them (`wayBack`); a way back that cannot be fetched is logged, does not hold the switch,
  and stays named when it was kept whole before; `wayBack` left out (global could not ask GitHub) keeps those kept
  (`desktop_releases.rs#keep_way_back`). The API serves a file of any version `current.json` names (`version`,
  `previous`, `wayBack`) at its recorded size (`release-cache.ts#cachedFile`); `previous`, kept on disk "for a till
  still downloading it", was never served before either. lgrai.app serves any published release by version from
  GitHub (`openDesktopAsset`), so it never had this gap; a draft has no way back on either. The till's side is
  unchanged: it fetches the same address.
- **A sale with no receipt while its till held its turn (item 5).** The door refuses by the device a sale prints on
  and by the window's till token (`assertTillNotUpdating`). With the holder's device offline (its bridge closed by its
  installer), a sale from another till's window prints on no device: a real org refuses it before anything is written
  (`fiscal_device_not_connected`, the printer gate), and only an org that sells with no connected printer (the test
  org of the run) saves it without a receipt. Held by `till-turn.flow.test.ts` "#1471 (item 5)".
- **`printer_unproven` across device tills (item 1).** As the protocol says, and left to B57: written into its plan
  entry (`updates-without-a-gap.md`, "The check after an update, and the way back it starts"). Until B57, a release
  offered to a shop with two device tills or more stalls after the first.
- Tests: `desktop-release-master.flow.test.ts` +4 (the master serves the release before and each way back, bytes
  unchanged, and nothing `current.json` does not name; a kept file at another size; global names the ways back;
  global leaves them out when GitHub cannot list), `cargo test desktop_releases` +2 (kept whole and named, kept across
  a failed look and a `wayBack` left out, the release before gains its way back's files; a way back named badly holds
  nothing up), `till-turn.flow.test.ts` +1. Mutations: `cachedFile` serving only the current version, or every version
  on disk; the prerelease filter dropped; an empty `wayBack` on an error; a failed look dropping a kept way back;
  `wayBack` left out dropping them; the printer gate skipped. Each caught.
- **Mend 1 (a fresh review held; the coordinator's six rulings).** Global's ways back have a budget,
  `DESKTOP_WAY_BACK_BUDGET_MS` = 8 s: with cold caches they are GitHub calls one after another, a probe at 2 s a call
  took 30 s, which is the supervisor's whole request limit (`https.rs#TIMEOUT`), and the release itself then went
  unkept. Every call made for them carries the budget's signal; past it `wayBack` is left out, as for a GitHub error.
  The signature's body after the storage redirect has its deadline too (`openReleaseAsset`'s `until: 'body'`), where it
  had one only for the head. The supervisor's switch waits for the ways back `WAY_BACK_BEFORE_SWITCH` = 3 min at most
  (one stalled download held it up to 15 minutes a file); what is not kept by then is fetched after the switch and
  `current.json` is written again once it is whole, a way back kept before staying named throughout. Only the
  `windows-x86_64` way back is listed and kept: `install.rs#rollback_tail` is Windows-only, and every way back of the
  shell is gated on it. The supervisor caps the list at `WAY_BACK_KEPT` = 2 itself, and `cachedFile` stats the file
  inside its `try` (a file pruned mid-check answers 404, not 500). Tests: `cargo test desktop_releases` +3 (the order:
  the way back fetched while `current.json` still offers the old version; a stalled way back after the switch, named
  once whole; two at most, Windows only), `desktop-release-master.flow.test.ts` +2 (the budget, a call in flight cut;
  a stalled signature body). Mutations, each caught: `current.json` written before the ways back; no budget before the
  switch; no rewrite after it; a deferred kept way back unnamed meanwhile; no cap; darwin kept; global without its
  budget; the budget not cutting the call in flight; the signature read bounded to the head; every updater target
  listed.
- **A word logged as acknowledged and not (item 3; the shell).** Not a double state: a misleading line. Two reports
  carry the turn's word, the reporter's own (`main.rs`, the turn's report) and the self report made when the presence
  socket authenticates; both were answered `ack: true`, the first moved the turn on (`started` → kept at `started`,
  its word cleared; a verdict → the turn dropped), and the second, matched against a word the turn no longer said,
  came out `Heard::Not` and was logged "did not acknowledge … it is said again", though nothing was said again.
  `TurnState::heard` now answers `Heard::Already` for an answer that acknowledges the word while the turn kept says
  another word, is another turn, or is no longer kept; `Heard::Not` stays for an answer that does not acknowledge it.
  `heard_word` logs `Already` at info ("already had") and returns: no warning, no release of the hold, no
  `check_now`. Test: `started_then_the_verdict_are_said_until_acknowledged` (a second answer to `started` after
  `Started`, `started` answered while the verdict is said, and the verdict answered after `Done`, each `Already`, the
  state unchanged). Mutation: `Already` back to `Not` in `heard`, caught.
- **Update all with automatic updates off (item 4).** 0.1.18 acts on it, as the run's own log shows (`auto-update:
  off`, then `update requested by an admin: checking now` and the install): the hub's `desktop:update` carries `by:
  "admin"`, `on_check` answers `Origin::Button` for it whatever the switch, and the promise it makes is the person's,
  which the switch does not withdraw. Held by `desktop_update_by_admin_installs_with_automatic_updates_off_and_by_turn_follows_them`
  and `the_hubs_update_message_starts_the_check_now`; the 0.1.17 behaviour was its own, older code. No change.
- The shell's comments on a master's ways back (`rollback.rs`, `not_kept::NOT_SERVED`, `fallback_installer_url`) now
  say what a master serves since item 2.

## The hub proves the printer from what the till's device answers (2026-12-21, FR-20 B56, #1476)

Found by desktop 0.1.18's field run (#1471, item 1; the analysis #1473 wrote into B57's plan entry): the hub gave the
turn to a second till with a fiscal device only once a printer answered under the version (`printer_unproven`), and
only a verdict `passed` with `printerAnswered: true` said so, which only B57's check says. 0.1.18 says `passed` at its
UI and nothing of its printer, and *Go on without it* does not lift the hold. So in a shop with two device tills or
more, every desktop release stopped after its first device till, 0.1.18 included. The coordinator's ruling: the hub
lifts the hold itself from what it already reads of the till's device, and the shell's `printerAnswered` stays the
stronger proof. The protocol page says it (section 4, "A printer answered under the version"; section 9; the waits;
the known limits).

- **The signal chosen: a command the till's device answers through its counted printer** (`getPrinter`'s view, the
  answer the two-hour rule already trusts), in the process that holds that till's bridge, after the till's own word
  that it runs the version. It is from that till (the bridge registered with its desktop token, kept on the printer),
  after the version (evaluated when it comes, against the till's `started` or its place in `passed`, and its row's
  `appVersion`), and says the device answers (fulfilled; a status read connected with no stopping condition). The
  candidates it beat: the bridge's registration (`fiscal:bridge:registered`, `markOnline`) says a socket opened a port,
  not that a device answers; the presence row's heartbeat (`fiscal_presence`, 5 s) is the socket's, alive over a dead
  printer; the device row's `status` and `lastCommunicationAt` name no till and are written by the registration as well
  as by an answer, so neither tells an answer from a registration; the Eltrade's identity read after a registration
  (`probeBridgeDevice`) answers for one driver only, goes around the counted printer, and lands while the new shell
  still refuses every command (before its `started` is acknowledged).
- ⚠ **A printer answered under a version is proven two ways** (#1476, `printerProof.by`): the shell's verdict `passed`
  with `printerAnswered: true` (`shell`, B57's check; the stronger, written in the place of the other) or a command the
  till's own device ANSWERED, healthy, through that till's own bridge (`device_status`,
  `till-turn.service.ts#provePrinterByDevice`). The device's proof counts only for a device assigned to that till
  (`fiscalDeviceIds`), on the record of the version its row runs (`appVersion`), once the till said it runs it (its
  turn at `started`, or it is in `passed`), and while no printer is proven there yet. No answer is kept to be read
  later, so one from before the version, while it installs or through another till's bridge proves nothing. Never set
  `printerAnswered` from the bridge's registration, its presence row or the device row's `status` /
  `lastCommunicationAt` (a registration writes both without the device answering), and never write a `device_status`
  proof over a `shell` one.
- ⚠ **A till's bridge names its till on its printer** (#1476, `fiscal-device.service.ts#registerPrinter`'s `holder`,
  kept by the printer object, so a bridge routed again keeps it): a desktop's bridge only
  (`fiscal-bridge.ts#printerHolderOf`, at its registration and at `rebindBridgePrinter`), never a browser's or a device
  this process opened over TCP. The counted view (`getPrinter`) tells `onDesktopDeviceAnswered` of every command such a
  printer's device answered, beside `noteAnswered`; the listener (`desktop-v1.controller.ts#installPrinterProof`) keeps
  the healthy ones (`healthyAnswer`: a status read `connected` with no `errors`, or any other command carried out),
  proves off the answer's path (never awaited by it, at most once every `PROOF_EVERY_MS` per till and device) and tells
  the tills that waited `printer_unproven`. A new way to register a till's printer passes its holder, or what its device
  answers proves nothing.
- The record keeps which proof (`DesktopRollout.printerProof`: `by`, the till, the device or the turn, the time); a
  record from before has none. Nothing else changed: a silent or unhealthy device keeps the next device till waiting
  with the words it had (`printer_unproven`, 60), *Go on without it* is as it was, a till without a device never waits
  for a printer, and the shell says nothing new.
- Known limits (the protocol page's): the proof needs a command after the till's `started` (a sale, a status read, the
  time sync); the Eltrade's read after a registration goes around the count until B57's step 2 sends it through; a
  till that asks while the proof is written asks again after its 60 seconds.
- Tests (`integration/till-turn.flow`, `#1476`): a device till updated and its device healthy through its own bridge
  (the counted printer, end to end) proves it, the till that waited is told and gets its turn; out of paper, a read
  `connected: false`, a timeout prove nothing, and the same device healthy then does; an answer before the version or
  while the till installs proves nothing then or later, an answer within 30 s of the last look is not looked at, and a
  till gone back proves nothing; another till's bridge, a device not the bridge's till's (a till that passed itself),
  another org prove nothing; a till without a device gets its turn; the shell's `printerAnswered` proves it and is never
  written over, and takes the place of a device's proof; a bridge registered with the till's desktop token names its
  till, and the Eltrade's read after the registration proves nothing.
- Mutations, each alone, each caught: no `started`/`passed` condition; no own-device check; any version's record; any
  status healthy; a device's proof over the shell's; the shell's verdict naming no proof; the bridge naming no till;
  the counted view telling no listener; no throttle; the waiting tills not told; no proof at `started`; the proof
  naming no waiter; waiters of any reason told.
- **Mend 1** (a fresh review blocked; the coordinator's rulings):
  - **A proof from a till that went back is dropped** (ruling 1, the review's RVP1 and RVP2). A `device_status` proof
    written at `started` outlived its till's `verdict: back` / `failed` and *Release again*, so the next device till got
    `yes` on a failed till's answer. `takeTurnWord` now drops a `device_status` proof from that till, unless it is in
    `passed`, after a `back`, a `failed`, or a `started` under the version gone back to (`dropDeviceProof`, its own
    write after the word's, moving `rev`), and `releaseAgain` drops every `device_status` proof whose till is not in
    `passed` first. The shell's proof is never touched.
  - **The Devices page's status read proves too** (ruling 2, RVP5): `getDeviceStatus` read the printer outside the
    counted view, so an admin's status press never lifted the hold the protocol page said it lifts. It now reads
    through `getPrinter`, with the same rule (`healthyAnswer`) and the same till's own bridge.
  - **The proof is no request's** (ruling 3, RVP4): the listener ran it in the async context of the request whose
    command the device answered, so `GET …/payment-names` recorded a `DesktopRollout.findOneAndUpdate` in
    `readOnlyWrites` and warned. It runs in `outsideRequest` now (`db/home/request-context.ts`, new: there was no
    detached-task helper), still with its own `.catch`.
  - The throttle stamped before the eligibility check stays, as documented (ruling 4).
  - Tests (`integration/till-turn.flow`, `#1476 mend 1`, 5, each red before the mend): RVP1 (`back` → the proof gone,
    and after *Release again* C waits `printer_unproven`; the control without A's answer); RVP2 (`failed` drops it, a
    proof left at `failed` goes with `started` under the version gone back to); *Release again* drops a left device
    proof of a till not in `passed`, keeps one of a till that passed (through another till's `back` too) and the
    shell's, and a till in `passed` that goes back keeps its proof; RVP5 (the status read, by the service and by the
    route, proves; out of paper does not); RVP4 (`GET …/payment-names` proves, and records no `DesktopRollout` write).
  - Mutations, each alone from a byte copy and restored, each caught: no drop after the word; `back`, `failed`, and
    `started` gone back each not dropping; the drop naming no till; the drop ignoring `passed`; the drop taking the
    shell's proof; *Release again* dropping nothing; *Release again* dropping a passed till's proof; the status read
    around the counted view; the proof run inside the request; `outsideRequest` keeping the request's context.
- **Mend 2** (a fresh review 2 blocked; the coordinator's ruling: hold by construction, not by one more drop):
  - **The hole:** mend 1's drops cover only the words taken on a turn the till still holds. *Go on without it* at
    `started`, then the till's `back` on its old turn, or *End this till's turn* at `started`, then its `started` under
    the version before, both meet `takeTurnWord`'s earlier-turn return: no drop, and the next device till got `yes` on
    the answer of a till that never passed.
  - **A proof counts only from a till that passed, read so at every reader** (`till-turn.service.ts#printerProven`): a
    `device_status` proof counts only while its till is in the version's `passed`, or holds a legacy turn at `started`
    run out (a pass the next write keeps, `passOfFreed`). The shell's proof, and `printerAnswered` with no proof (a
    record from before), count as before. The readers: `askTurn`'s `printer_unproven`, and `provePrinterByDevice`'s
    "already proven", where a proof that counts for nobody now gives way to a till in `passed` (written over only as
    read). The legacy manifest (`legacyManifestTurn`) and the Desktops page (`rolloutsOf`) read no printer state.
  - **The earlier-turn path drops too, as hygiene:** a `back`, a `failed`, or a `started` under another version of an
    earlier turn drops the till's `device_status` proof where it holds no turn and is not in `passed`.
  - The proof's queries pass `maxTimeMS(QUERY_TIME_LIMIT_MS)` themselves: `outsideRequest` lost the request's 20 s
    limit (mend 1).
  - Tests (`integration/till-turn.flow`, `#1476 mend 2`, 5): review 2's (a) and (b), each red on `8b1ccd6af` (C got
    `yes`), with their controls, and (a) with no word of A at all and with `failed`; a proof written by hand for a till
    not in `passed` holds C; one of a till that passed and the shell's carry C; a run-out legacy turn at `started`
    counts and is kept as passed; a proof that counts for nobody gives way to a till in `passed`, and C is told.
  - Mutations, each alone from a byte copy and restored, each caught: the helper ignoring `passed`; `askTurn` reading
    `printerAnswered` raw; `provePrinterByDevice` reading it raw; the helper ignoring the run-out legacy pass; the
    earlier-turn drop removed (caught by the stored record's assertions only: C still waits, the read-time rule holds).
- **Mend 3** (fresh review 3 held: the safety rule stands; the coordinator's three small rulings):
  - **A waiting till is told when the proof lands** (`till-turn.service.ts#keepWaiting`): a till already waiting keeps
    its LATEST answer, its reason and its time. Before, C that first asked during A's install stayed `turn_held` after
    it was told `printer_unproven`, and the proof (which tells only `printer_unproven` waiters) never told it: it waited
    its 60 s. The page lists the waiting tills by name only; the API's `waiting[].reason` now says the latest reason.
  - **The stored record never says more than counts** (`passProof`): a pre-#1476 API reads `printerAnswered` raw (a
    pod of a rolling deploy, prod runs 2, or an image rolled back) and would have given C `yes` on a proof that counts
    for nobody. A `device_status` proof sets `printerAnswered: true` only when it counts at its write (its till in
    `passed`, or a legacy turn run out whose pass the same compare-and-set writes), else stores the proof with the flag
    false; every write that puts that till in `passed` sets it in the same write (the verdict `passed`, `passOfFreed`'s
    three writers, `ownTurn`'s legacy pass, `noteReportedVersion`). The proof's write is now a compare-and-set on `rev`
    and moves it. `printerProven` decides a `device_status` proof by its till alone, never by the flag. The drops clear
    both, as before.
  - `till-turn.service.ts` passed 1 000 lines (FR-32.26): the proof by the device (`provePrinterByDevice`,
    `healthyAnswer`, `PROOF_EVERY_MS`) moved, unchanged but for the above, to `till-turn-proof.service.ts`.
  - A comment named the status route `GET …/fiscal-devices/:id/status`: it is `GET …/fiscal/device/:id/status`.
  - `origin/master` merged first (#1482: the device's reach kept outside the request, its own `outsideRequest`, the
    same function): no conflict.
  - Tests (`integration/till-turn.flow`, `#1476 mend 3`, 5), each red on `0b684acea`: review 3's RV3-P1 (A yes, its
    install, C `turn_held`, A started and passed, C `printer_unproven`, A's device answers: C is told); a proof at
    `started` keeps the flag false and that till's `passed` sets it; a skipped or ended till's proof never sets it; a
    run-out legacy turn's proof writes its pass and the flag, and one not run out is said by the ask that finds it run
    out; `ownTurn`'s and `noteReportedVersion`'s legacy passes say it. Four assertions of mends 0 to 2 that read the
    flag `true` at `started` now read `false`.
  - Mutations, each alone from a byte copy and restored, each caught: `keepWaiting` keeping the first answer; the proof
    always saying the flag (8 tests); the verdict `passed` not saying it; `proofOfFreed` saying nothing; `ownTurn`'s and
    `noteReportedVersion`'s passes not saying it; the proof not writing a run-out legacy pass; `printerProven` reading
    the flag for a device proof (2); a drop leaving the flag (2).

## Server 0.1.17 released (2026-12-22)

`server-v0.1.17` on `8cf8207d9` (B39, #1451), published 2026-12-22 00:58Z as a prerelease, the first server release
since 0.1.14 and since the repository moved to the roomler organization. **Not on offer**: `SERVER_RELEASE_VERSION` is
unchanged, and offering it is a separate decision (lgr-deploy's `promote-server.yml`).

- **The gate** (2026-12-21 14:20Z to 2026-12-22 00:55Z, on the signed files of rehearsal run 50817084361): no lane red.

  | Lanes | From | Result |
  |---|---|---|
  | update, rollback, restarts on Ubuntu and Windows 11 | 0.1.12 | 6 of 6 green |
  | the same six | 0.1.14 | 6 of 6 green |
  | Ubuntu, Windows 11, Windows 10, compose, k3s, Ubuntu and Windows at 4 GB | 0.1.14 | 7 of 7 green |
  | refused machines: no AVX and 2 GB, on Ubuntu and Windows | 0.1.14 | 4 of 4 green |
  | shops with tills on desktop 0.1.17: Ubuntu, Windows 11, a LAN without multicast, Windows 10 | - | 4 of 4 green |

- **The jump over the migrations:** one start took 0016 to 0035 (21 steps) from 0.1.12 and 0025 to 0035 (11) from 0.1.14.
  The contract steps were held for the confirmation, 6 and 1 of them, and ran after it.
- **Not run, each for a platform reason:** on Windows the ARP watch, the cloned disk, the night restart and the update
  that waits (#1062); the night restart in a container; finding a moved master on a LAN without multicast. The harness
  does not list the steps that are not held, so the jump is proved by the start being confirmed.
- **The release** adopted the rehearsal ("Nothing is rebuilt"): its 24 files equal the ones the lanes ran byte for byte,
  the 7 `.asc` verify with roomler's key alone, and the build provenance verifies on the 4 packages. SUPTO 7.
- **The container image is public since 2026-12-22.** `ghcr.io/roomler/lgr-server` was new in the organization
  and started private, so `image-publish` was red at its last step, "The image can be pulled without a login", after the
  push. The owner had it made public, the job was run again and is green, and 0.1.17 answers without a login with the
  released archive's image. The setting belongs to the package, so the next versions are public too.
- **Not in it:** what merged after `8cf8207d9`: the supervisor's ways back for tills (#1471, #1473) and the server
  half of the invitations' names (#1464, #1484). They wait for the next server release.

## A reported crash loop stops the rollout (2026-12-22, FR-14, FR-20, #1488)

Found by desktop 0.1.18's third field run (#1487, turn step (e)): a version that crash-looped on a till with no way back
left its rollout open and its turn held; after *End this till's turn* the next till would have taken it.

- **The cause was the hub's.** The shell sent all of it (`updateRecovery: { kind: 'crash_loop', version, reason, at }`,
  `enroll.rs#report_recovery`, since 0.1.16), and `reportSelf` kept it on the desktop's row for the page and told the
  rollout nothing: a rollout stopped only on a word of the turn, which a version that dies at its start never says.
- **Two more ways the same gap showed.** A shell from before the turn (0.1.17) that went back by itself says `rolled_back`
  and no `verdict: back`; and one that installed a version that crash-loops was written as PASSED by the crash report itself
  (`noteReportedVersion`: a report of the version ends a legacy hold as passed).
- **Now** `till-turn-crash.service.ts#takeCrashReport` stops the offered version's rollout on either kind
  (`crash_loop_no_way_back`, `crash_loop`), once for each crash loop (`DesktopRollout.crashes`). The turn and the refusal
  stay the till's until its word or an admin's. No desktop release is needed.
- **The page** names the till stuck on the version, why it had no way back, and what to do (`stuck` on the rollout's view).
- A crash loop acknowledged before this release stopped nothing, and is not said again: its till shows on the page (its
  row keeps the report), and an admin stops that rollout by hand.
- Tests: `integration/till-turn.flow`, `#1488`; `e2e/desktops-rollout.spec.ts`.
- **Mend 1** (a fresh review): a `rolled_back` report was matched to any undated `back` of its till, however old, so a
  crash loop after *Release again* could be swallowed and the next till told yes. Now (`till-turn-crashes.ts`) a `back`
  and a report, of either kind, are one event only while the stop they made stands; on an open rollout only the same `at`
  is known, and the rest stops. A stop that stands keeps who, when and why under the holder's `back` and `failed` too; a
  report with no usable `at` counts once per release (all of a till's were one event); the 10 newest of each till are
  kept; the page has words for the shell's own reason, `rolled_back`. A till that recovers on the same version stays
  "stuck" on the page: a known limit in the protocol.

## A stopped rollout holds the version back on the cloud too (2026-12-22, FR-14, FR-20, #1501)

Decided by the owner on 2026-12-22. On lgrai.app a stop, by an admin, a verdict or a crash loop (#1488), showed on the
Desktops page and held nothing back: an ask not at the shell's start was answered `no_turn` before the record was read
(0.1.18 never asks at its start), and a shell from before the turn was served the manifest whatever.

- **Now** both read the org's record of the version first (`till-turn-stop.ts#readStop`): `stopped` to the ask, 204 to the
  manifest, the answers an org's own server gives. With no stop a cloud till installs as before, and no record is made.
- **No desktop release is needed**: 0.1.18 waits on any `no` and asks again (`update.rs#not_given`); 0.1.17 and older read
  204 as `no_update_offered`.
- **The trap**: 0.1.18's `learn_turn` asks with the version it runs, and ends a turn that is gone on `no_turn` but not on
  `stopped`. That ask stays `no_turn`.
- **A read that fails or takes over 3 seconds** gives `busy` (10) or 503: never the version, and the till sells.
- **The Desktops page** no longer says that a till waits for a free moment, nor advises a restart, when the version it
  waits for is stopped.
- Tests: `integration/till-turn.flow`, `#1501`; `e2e/desktops-rollout.spec.ts`.

## Stop before anything failed, and a word on the rollout as it was read (2026-12-22, FR-20, #1506, #1494)

Asked by the owner on 2026-12-22. On lgrai.app the Desktops page had a card, and so a *Stop*, only once a record of the
rollout existed, and a cloud till that installs makes none: a version could not be held back beforehand.

- **The card of the version offered** (`till-turn-page.service.ts#rolloutPage`, `offeredCard`): on the cloud, with no record
  and an active till that does not run the version yet. A read: *Stop* makes the record (`stopRollout`, through `recordOf`,
  so a crash report or a first till at the same moment make one record between them). None where every active till runs
  the version, none on an org's own server, and none where this server is not the org's home.
- **An admin's *Stop* leaves a stop that stands** (`state: 'open'` in its filter; answered `stopped: false`, not audited).
- ***Release again* carries the `rev` the page read** and is one compare-and-set: 409 `rollout_changed` on another, 409
  `rollout_page_outdated` with none. The drop of a device's proof that counts for nobody is in that same write.
- **An `at` more than a day before the record was made is no moment** (`till-turn-crash.service.ts#occurredOf`).
- No desktop release and no migration is needed.
- Tests: `integration/rollout-stop-button.flow`; `e2e/desktops-rollout.spec.ts`.

## A yes given before a stop installs nothing after it (2026-12-22, FR-20, #1507)

From the reviews of #1505 and #1515.

- **`installing` reads the rollout's state** (`till-turn.service.ts#takeTurnWord`), on the cloud and on an org's own server:
  stopped after the yes, it is answered `ack: false` and the turn ends in the same write. Every shell of the turn installs
  only on `ack: true` (`update.rs#install_under`), so no desktop release is needed. An install acknowledged before the
  stop goes on.
- **The Desktops page reads `cloud`** with the rollouts (`rolloutPage`): an open rollout there says "Each till installs it
  by itself", not that they go one at a time.
- A stop on an org's own server does not bind lgrai.app: named in the protocol's "Known limits", not built.
- Tests: `integration/till-turn.flow`, `integration/rollout-stop-button.flow`, `e2e/desktops-rollout.spec.ts`.

## After its update a till shows the app again, and its printer is asked (2026-12-22, FR-14, FR-20, #1526)

Four things of B56's two-till field run. **The app:** the shell's restart opened its window only by `openLgrOnLaunch`,
which says nothing of an update, so a till stood on the Overview until someone pressed *Open LGR*. The shell now keeps
whether the window is open with the version that says so (`window-state.json`, `reopen.rs`), and a start under another
version opens it again (on the "unreachable" page with its retries while the server does not answer). **The printer:**
#1476 lifted `printer_unproven` from a status the hub reads, but the hub read none: the Eltrade's identity read goes
around the counted printer, and other drivers are asked nothing. The hub now asks (`till-printer-ask.ts`), and the
Desktops page names the till whose printer is waited for. **The ten minutes** are FR-14.28's `BUSY_WINDOW_SECS`, kept by
the design ("What stays as built"); both pages say until when. **The log:** the "not acknowledged" after "the hub has
Started" was the 0.1.18 source of the staged build, mended by #1471 since; "it installs anyway", said before the hub was
asked, now says that the hub decides.

## The supervisor starts a standby (2026-12-23, B52 step 1, #1283)

`packages/server/src/standby.rs` starts another version's API from its own directory (`config.rs#Paths::of_version`)
beside the one that serves, behind a front of its own (`front.rs#beside`), and proves it: its status, then its health
page and the web app's first page on loopback. Nothing calls it yet, and the status's `standby` is null.

- Its limits: 180 s to be proven, the time its marked steps run aside; those steps to the end of the update window, or
  180 s in a way back a person asked; 60 s to be asked for once proven.
- Before it, one and a half times what the API that runs uses must be free (`preflight.rs#free_ram`, `used_by`). Under
  a memory limit of the service's own the free memory cannot be said, so there is no standby.
- The API's part: a standby opens its control socket before it connects, and says its `phase`: `starting`, `steps` or
  `ready`. As built by B51 it said nothing while its marked steps ran.

Its review's mends (the same day), before anything calls it:

- A good version was blamed when its `HOME.json` could not be read: the API repeats the version it is told, which is then
  the supervisor's own. Refused now before a process is started, as an attempt; a version that knows no standby too, as
  one that is switched to by a restart.
- `steps` was said around the whole run of the migrations, the wait for the lock with it, so the three minutes had no
  hold on it. The runner says which marked step runs.
- Each ask for it began the look in progress anew, so one asked for often enough was never proven.
- A taken standby stays watched until its taker adopts its process (`Taken::adopt`): dropped before, it is ended, its
  socket file removed and its end said, and only then can another be started.
- `POST /serve` refuses within seconds when the database does not answer; before, the driver waited 30 s, all it has.
- `MemoryHigh=` counts as a limit of the service's own, for a second API only: the size of the database's cache is read
  as before. On macOS neither figure is read, so there is no standby, and the status says so.

## The requests on their way to the API are counted (2026-12-23, B52, #1283)

The design's row 83: a request that found no hold just before one began reaches the API after the drain's ask found it
with nothing in flight. `ingress.rs#Way::on_the_way` counts each request at the three dials of the API's port
(`forward`, the tunnel's `http_stream` and `ws_stream`) from before its look at the hold until its answer begins. The
dial gives an `OnTheWay` beside the stream; dropped, the request is out of the count, however it ended. A held request
is not in it, and a try of the port is, for as long as it lasts. Each is kept with since when, for row 60.

- The count of the hold's cap (`Way::held`, B49) is another: a request leaves it as the API's port takes the connection,
  before anything is sent.
- Nothing reads it yet but the status (`onTheWay`: how many, and how long the longest is) and the tests.
- A request whose client goes leaves the count at once, though the API may run it still, or not have read it yet. Bun's
  `pendingRequests` forgets it too, so the drain needs a count the API keeps of its own handlers.
- In the tunnel the credit for a body's piece is sent by an arm of its own (`http_stream`, `owed`): awaited in place, a
  full queue kept an answered request in the count, and its answer unread.

## The graceful stop waits for its handlers (2026-12-23, B52, #1283)

The stop waited for Bun's `pendingRequests`, which forgets a request as its client's connection closes, though the
handler runs on. So a stop (a deploy's pod, a master's restart) while a sale ran whose page had been closed, or whose
connection was cut after 30 s with no answer, ended the process in the middle of it: the invoice booked and counted in
the session, its stock never taken (`integration/stop-waits-for-handlers.flow.test.ts`, on a real API).

- The API counts its own handlers (`front/handlers-in-flight.ts`, Elysia's `wrap` as the first thing of the app): up at
  the entry, before any hook, down as the handler settles, however it does. The promise is handed on as it is.
- `graceful-stop.ts#waitForWork` waits while either count is up, within the bounds it had. `pendingRequests` stays,
  since it holds a stream still being read, whose handler has settled. An open WebSocket is waited for by neither.
- A handler that never settles, its client gone, now holds a stop to `LGR_STOP_WAIT_MS`, as one with its client there
  always did, and past 1710 s from its start it is no longer counted.

## The API says what is still at work (2026-12-23, B52, #1283)

`GET /work` on the control socket (`front/at-work.ts`): `{ idle, count, work: [{ what, name, ms }] }`, the longest
running first, from memory in one go. For the drain of a handover, which asks it every 100 ms.

- It names the request handlers (method and path, no id, query or token), answers still being sent (Bun's count, with no
  time), fiscal work, background tasks, scheduled jobs in mid-run, the held contract steps that run on after their
  release answered, and the control socket's own `/backup`, `/replication/resend` and `/serve`, their asker gone too.
- Two were in no count: the journal entry made after a booking's answer (`events/event-bus.ts`), and a task's last write
  (`task.service.ts`), without which its row stays `processing` and is failed as interrupted though its work was done.
- Not in it, since they never end or are made again: open WebSockets, the capture, a mirror's pages, the start-up tasks.
  A task's row that a dead process left is not read.
- On a quiet master with its schedulers on, 8 of 870 asks named something, and two empty answers in a row came within
  0.5 s of any moment.
- The graceful stop is as it was: it waits for requests and fiscal work, not for tasks (#1584).

## The schedulers pause for a handover (2026-12-23, B52, #1283)

`POST /drain` on a master's control socket: no scheduled run begins, nor what a timer of the API begins by itself (an owed
Z, the ask of a till's printer). `POST /drain/end` ends it. Global answers 404: nothing pauses there.

- It holds 15 s from the last ask and 60 s at most, then ends by itself: by its timer, or by the next look of anybody.
  `GET /work` says `paused`.
- A run that was due in it is made once after it, with the moment it was due, which a job that asks for its hour or its
  day reads (the digest, the backup, the two checks of the night). A stop leaves it to the next process.
- The network calls of a run at work end (`scheduler/run-signal.ts`), its writes and its devices do not, and the run is
  made again. Without a word of their own, five jobs would have written the cut down: a night's backup done with no copy
  off the server, a mail waiting out its backoff, a person's request refused, the joins backing off, a move failed for
  good. The first four ask `callCut`; a move's calls are never cut, and hold a drain.
- A call is cut between the head of its answer and the body too. Each reader that swallows a body's error asks `callCut`
  after it: a 200 with no body had ended an invitation as refused, and a mail's 409 as failed, for good.
- A run that lost no call goes on after the pause with calls that go through; one that lost a call begins no other.
- A night's backup made again replaces what its first try left on Google Drive, which keeps two files of one name side by
  side (`pruneDriveGenerations`): after any failure, on global too. An archive's earlier artifacts stay.
- A run of several items (backups, closes of till sessions, mails, devices' clocks) begins no further one in the pause.
- An audit entry written after its answer is counted, by the drain and by every stop, global's pods too (#1584).

## The supervisor follows the API that serves (2026-12-23, B52 step 3, #1283)

After a handover the API is another version's than the supervisor's, with a port, a socket and a secret of its own. What
asks, watches or shows "the API" read those of the round's first one, in part from copies made at the start. Now one owner
says which API serves (`serving.rs#Serving`), read at each use, and `Supervisor::switch_to` changes it. The API's keeper
makes the change as it takes the new process and its spec in place of the old: a switch that fails, since the server
stops, leaves who serves as it was. Nothing calls it yet, and with one API every answer is the one its start gave.

- The mirror kept the first API's socket and secret, so it would have stopped at a handover with no word.
- The release of the contract steps judged the supervisor's version, once, and never again (the design's row 87). It is
  judged at every turn by the version of the API that is asked; a start that held nothing is asked nothing, as before.
- The start of an API handed over to again, after it dies, is as any API's, its contract steps held until its own version
  is settled, whatever the state says of the version before.
- The API's watch begins anew at the switch, and so do the supervisor's own looks, which end for good once an API is clean.
- The version the update loop, its wake of the helper, the gate's need of a desktop app, the day the helper counts and
  `update settle` go by is that of the API that serves, and so is what the status page, `lgr-server status` and
  lgrai.app show. The status has it as `apiVersion`, beside `homeVersion`, the supervisor's.
- A reload in place (setup) starts the version handed over to; it would have started the version before's API. Its contract
  steps are held by the switch's own rule (`migration_hold.rs#hold_until_settled`): the attempt's mark alone would have
  run them once it was gone, or said that the version failed.
- Between the switch and the pointer's move the state still names the version before. The status does not call that one
  installed and waiting for a restart.
- An API that did not take the release of its contract steps was logged every five seconds, with the line that its version
  is settled. Each is said once.
- The night's restart in place is not made while another version's API serves than the supervisor's: it would start the
  supervisor's own again (row 86). The restart that follows ends that wait.
- A second standby takes the socket name the API that serves does not hold, whichever front its asker names.

## The supervisor hands over (2026-12-24, FR-20.127, B52, #1283)

`Supervisor::hand_over` (`handover.rs`) changes the API that serves for the one that stands by, while the ingresses hold what
arrives, or calls it off, and the version before serves on. Nothing asks for it yet: the helper will (B53), and no release before
2026-12-24 says that its API knows how to stand by, so with today's versions nothing changes.

- In order: the refusals (no attempt marked at that version, a move of an organization in work, no proven standby); the pause of
  the schedulers; the hold; the drain, 5 s; the stop of the API before; `POST /serve`, 30 s; the switch; the end of the hold.
- The API before is asked to stop only if nothing is at work in it (`POST /stop?onlyIfIdle=1`), judged and begun in one turn of its
  loop: a print that a bridge began after the drain's last look is answered with a 409 that names it, and then nothing is stopped
  and the handover is called off. An API that does not know the word stops as at any stop. Its grace is 5 s, until fiscal work is
  seen in it: from then on it is that of any stop of it, up to the long one while it prints, and its ordinary one after the print
  for what it still writes. An answer that does not come or does not say may hide a print, and gives its ordinary grace once, 40 s
  from the stop's start to its end, the wait after the signal with it: until 2026-12-24 it counted as a print at each look, so an
  API that hung held the shop for the whole fiscal grace, 1725 s, and on Linux twice. The new API, once told to serve, is ended the
  same way: it may serve and print though it never said so.
- The API's keeper has a new order, stop and wait (`Ctl::Halt`). What it answers with is a value: let go, it starts the API before
  again by its own spec. The value goes with the new API's process and is let go when that is gone, so a panic, a stop of the
  server and a call-off all end the same way: some API serves, and never two.
- The drain ends on two empty answers 100 ms apart, each on a connection of its own, the ingresses' count at zero around both and
  the schedulers still paused. An API that exits by itself in the hold is followed by the new one (row 81).
- `GET /moves` is new on a master's control socket: the moves in work by their own record, which `GET /work` cannot tell from the
  job's look for one every ten seconds. No standby is started and no API stopped beside one; one that cannot be read is no "none".
- Whose fault it is: a restart's to mend while its marked steps still run, else the attempt's. One that exits or says nothing once
  told to serve is named by its `kind`, `exit` or `silent`, which the helper counts; one that says why it cannot serve has none,
  nor has one that had exited before the word.
- The drain watches the API that stands by too: one that dies in it ends the hold at once.
- It runs in a task of the supervisor's: an asker that goes cuts nothing, and a stop of the server ends it first, but for a switch
  that has begun, which goes to its end. After a panic who serves decides what is said, never that the task was lost. While it
  runs `lgr-server restart api` is refused, and so is a second standby.
- The status says it as `handover`: the step, why it was called off and its kind, what was still at work, how long the hold was.
- The service's pointer and the attempt's mark are the helper's. Until the pointer moves, a start of the service is the version
  before's, with the attempt still marked.
- **Proven on two real APIs** (`packages/tests/src/two-real`, in CI and on Windows by hand): `lgr-server run`, its own mongod and
  the built package under two version numbers, asked for the handover by a build that no release compiles (`two_real.rs`). A page
  asked every 50 ms, a customer saved every 200 ms and sales one after another are all answered; each receipt prints once; an owed
  Z prints once, on the new API; what mongod's own log says of each write, by the process that sent it, shows none of the new
  API's before the last of the one before. Then its first ordinary start, its hard end, the service started again with the mark on,
  a word that it serves 26 s after it was told, one that does not come, and three call-offs. Both versions are one package, so it
  shows nothing of a marked step or of a new index.
- An API that is ended hard kept the leases of its jobs, as at any crash: the shop sold again in seconds, but the mail, the mirror
  and a move's step waited up to a minute, the retention sweep up to 18 hours. Since the next change the next API takes them over at
  once, when its supervisor read the end of the one before: each process of the API has a name, its leases and its database
  connections carry it. A write of it that is still at work has 1 s to land, then it is ended, and a transaction it left open is
  ended with it; when that is not shown in 2 s the leases lapse as before.
- And they lapse still when that API ended by itself within 10 min of its start. A review showed why: with a job that ended its own API
  1 s after it began, each next API took the job's lease over and ended the same way, and in 150 s the shop answered 17 of 349 looks.
  Left with its lease, the job waits and the shop sells.
- The same change: a sale right after an API was ended hard in a handover was sent to that API's port, by its presence row, and came
  back with a 501. On a master such a row is one of a process that is gone, and the sale waits for the bridge.
- **Before the helper may ask for a handover** (the change after #1613):
  - After a power cut, or the supervisor's own end, the leases are taken over too. The supervisor keeps the names in a file, an API
    that runs once it has run 10 min, and reads it after its own `mongod` has answered: its port was free, so the one before had
    ended, and every connection to it. Proven by killing all three processes at once under the real supervisor.
  - An API that was ended while it printed an owed Z could write "it did not print" after the next one had begun its own try, and
    clear that one's record. Each such write names its try now, by its time and an id of its own. A try that finds a newer one on
    record, or nothing owed any more, prints nothing: a manager's "printed by hand" while the returning device was being read gave an
    empty Z before, and its number to the session. A try whose answer was lost is judged again just before the next one goes out.
  - A standby's waiting used up the till's 2 minutes to come back, so the automatic close could owe a Z right after a handover.
    They count from the word to serve.
  - A printer on the shop's network waited 20 s for the presence row of an API that had been ended hard. When that process is gone,
    its row is taken away at once.
  - No standby is started when the two releases do not know each other by `oldestSupervisor` and `oldestApi`.
- Not built here: a run or a request that held every try of one window left out of the next (row 60), which needs what the helper
  writes down. The device of a bridge that registers in a drain (row 9) is left unprobed since B57 (#1662), and an Eltrade is asked
  for its status after it: by the same API when the handover is called off, else by the next one, where its bridge registers.

## An API that starts by itself frees the devices of the one before (2026-12-27, FR-20.136, B50, #1281)

An API told to serve frees the presence rows of one that was ended hard; one that started by itself after a crash freed none. While
the dead row counted, 20 s from its last heartbeat, a sale waited on it. A start later than that (a hang, several crashes in a row, a
power cut) refused the sale at once, though the till was 2 s away; in an organisation that sells with no printer connected it was
booked without its receipt.

- A master's API does the same at its own start now, before its port opens: the devices of a process that the system says is gone are
  marked lost, and its rows go. The row of a process that still runs stays, with its device.
- A printer the server held over TCP is marked lost there too, so a sale in the first second waits until the start has opened it. After
  a graceful stop as well: until now such a sale was refused.
- Held by tests that nothing held before: a serve that is refused leaves the row and the device as they were, the rows are gone at the
  word, and an API ended between the freeing and its word costs no sale at the next one.
- Proven by `integration/device-wait-handover.flow.test.ts`, with real API processes. No till with a real printer was behind it.

## A sale waits for its device after an API that was ended hard too (2026-12-27, FR-20.136, B50 step 3, #1281)

A sale that reaches the next API before the till's printer does waits up to 5 s for it, when the API before was stopped: that one
marks each bridge it closes as lost (#869, #1520). Measured first, on two real API processes that hand over: with the bridge back 2 s
after the sale, one sale and one receipt; back 6 s after it, a refusal with nothing written, and the next press sells. Nothing had to
change for that. Nor for the automatic close, whose 2 minutes for a till to come back count from the word to serve.

- After an API that was ended hard nothing was marked. The sale waited only while the presence row of the dead process still counted,
  20 s from its last heartbeat. A stop that hangs and a word to serve that takes its time are longer than that together: the sale was
  refused after 53 ms, though its printer was back 2 s later.
- The API told to serve now does what that stop would have, before its word: it marks the devices of the rows a dead process left as
  lost, and frees the rows. Only on a master, and only rows whose process the system says is gone.
- A row freed also lets another page take the device at once, which was refused until the row lapsed.
- In an organisation that sells with no printer connected, a sale whose printer is not back in those 5 s is booked without a
  receipt, as after any stop. While the dead row stood it was refused.
- An API that started by itself after a crash still freed nothing: "An API that starts by itself frees the devices of the one before".
- Proven by `integration/device-wait-handover.flow.test.ts`, and under the real supervisor by `two-real/handover-late.test.ts` (a word
  after 26 s) and `handover-switch.test.ts` (ended in the drain). No till with a real printer was behind either: the lane is owed.

## What is not the version's fails no version (2026-12-28, FR-20.140, B53, #1284)

The first review of the switch by a handover found two ways to harm a shop, before any shop had it.

- **A good version could be failed for good**, by a machine that slept within five minutes of the handover, by one look missed every
  five minutes, or by a clock set back. The watch's clock now stands still over a sleep, a second not served takes ten from the clean
  run instead of beginning it again, and the helper takes the supervisor's word and never the API's own seconds. A version that does
  not serve, exits again and again or never runs clean fails at the same times as before, awake.
- **A handover called off could become a restart under open tills**, where the update state could not be written: the mark stood, and
  the run went on to make the state true by a stop. The run ends now, and the supervisor wakes another each minute.
- A version that served and was left for a fault of the machine has its marked steps applied again at its next start. No step is
  marked yet, so none was ever missed.
- A way back whose run ended before the service's pointer moved wakes another run. A start that takes over three minutes after a power
  cut is not stopped and begun again. A clock set back leaves nothing out of a drain.

The errors among the answers since a handover are counted beside those of the version before, for `lgr-server status` and the
servers' pages of lgrai.app. A person reads them; no rule acts on them.

The second review found what was left of it, mended the same day:

- **A slow disk could still fail a good version**: a look with no answer about once a minute. One look alone with no answer costs only
  its own time now. Of 400 runs in which 3 looks in 100 get none, 383 were failed before and none is.
- **A supervisor that itself ran only every 16 s or more judged nothing.** A gap counts as 15 s. The helper's own watch has the same
  rule: the supervisor's word, lost in the last look before a sleep and in the first after it, failed the version at once.
- **The run of the marked steps in the hold could be whole again**, for a version that had served and was left: every till would have
  waited for it.
- **The count of errors compared a trading day with an hour of a closed shop**, counted the 503s the API means, read 0 for an API that
  exits again and again, and gave the next version the errors of the one gone back from. It is of so many answers now.

## The way back is the handover in reverse, and the supervisor's own watch (2026-12-28, FR-20.140, B53 step 3, #1284)

A version switched to by a handover was gone back from by a restart. Now the version before's API stands by, takes over and is named
by the service again with nothing stopped, as long as the supervisor that runs is its own.

- **The helper** records the failure first. What is at work holds a try, and there is another every 10 s for 60 s. Any other failure,
  or a supervisor of another version, is followed by the restart as before. An API that waits for its next start or answers nothing is
  handed back from too (rows 11 and 12). A pointer that cannot be moved after a handover is handed back from the same way (row 52).
- **A person** goes back the same way at the server (`lgr-server update back`), while the version is watched too (row 56). What is at
  work holds it for a minute; then it is taken back, the person reads what held it, and a restart is offered with its gap said.
  After the restart that follows it is a restart, as before.
- **Its third review** (2026-12-28) found that the restart was offered whatever the reason was, also onto a version before that had just
  failed to start: a yes left the shop with no server. It is offered only over something at work, onto a version proven a minute ago, and
  should that one not run after all the helper returns once. A receipt in print is said in words; a way back made at once is said to be made.
  A step a failed version left unfinished ran whole at the next start but one. An upload its client broke off counted as an error.
- **Its fourth review** (2026-12-28) mended what comes after that return, to a version that is not confirmed. A return whose restart was
  refused or lost, or whose stop failed, woke no run, and its restart waited for the night's gate: the shop had no server until somebody
  restarted it. It is taken up now as after a confirmed version, a minute later. And when the version returned to failed its watch, the
  helper went to the one that had failed minutes before, and removed the other. It stays on it, by the coordinator's ruling: both are
  kept, the status, the log and the servers' pages (four languages) say what a person does, and a newer version still installs. Where
  the memory has no room for a second API, `update back` says the way there is: a restart by hand, the confirmation, and the ask again.
- **The supervisor** judges the version it handed over to by the helper's own numbers for as long as it runs it, says the verdict
  (`apiWatch.failed`) and wakes the helper. Before, the helper's one run watched on for days, and its unit ends a run after hours.
- **What held a whole update window** is not waited for in the next one: a scheduled run, a background task or a request (row 60).
- **A start under the mark of a handover** lists the steps of the version that may have served before it, and applies none again (row 16).

Proven with the helper's own code against a supervisor that runs, over its real pipe or socket, with two real processes for APIs
(`helper/tests/by_handover_pipe.rs`). Before that test the pipe's two asks had never run. No shop sees it: no supervisor says the word
of #1285.

## The update helper switches by a handover (2026-12-27, FR-20.138, B53 step 2, #1284)

The supervisor could hand over since FR-20.127, and nobody asked. Now the helper does, for a version it chose a handover for: the
backup, the standby with the update lock let go, the mark, the handover, and the service's pointer moved with nothing stopped. A
handover that is called off leaves in the update state why, what was at work and since when it runs; the version is tried again at the
supervisor's next wake, from the disk. Three failed tries, or a step that is not marked, make it a restart. Told to serve and failed
twice, it is on the failed list.

A helper that ends between the mark and the pointer asks at its next start which version serves (rows 16, 52, 68). Found while it
was built: the supervisor's answer may come later than the time a handover is given, because an API that prints is waited for, so
the helper reads from the status that the handover is still at work and waits.

No shop sees it: no supervisor says the word of #1285. What was not built then is above: the handover in
reverse, row 60 and the list of row 16.

## The kind of a switch, and a gate for each (2026-12-27, FR-20.137, B53 steps 1 and 4, #1284)

An update restarts the server, so it waits until every till session is closed. A handover (FR-20.127) stops no till, but the
supervisor woke the update helper only at the restart's gate, and nothing chose between the two.

- The helper chooses once the bundle is unpacked, and writes the kind into the update state: a handover only when the supervisor that
  runs says that it knows the restart that follows, both releases' lines know each other, the new API can stand by, and the database is
  the same one. Anything else is a restart, with the reason in `lgr-server update status` and in the node's status.
- **No supervisor says that word yet** (B54 adds it). Under every one of today the update is the restart it was: the same calls in the
  same order, the same answers, the same bytes in the state. Two tests hold that.
- The handover's gate asks for no closed till and for no background task, and asks last for memory for a second API. Too little of it
  makes the version a restart's. The restart's gate, where there are two, waits for background tasks too, which today's does not.
- The helper is woken at the gate of the kind it chose, at either before it chose. A window counts toward the alarm of seven only when a
  till kept shut every gate that could have woken it.
- `oldestSupervisor` and `oldestApi`, which every build set to its own version, are written by hand, 0.1.18 both. A test records what the
  two processes say to each other and fails when it changes.
- Not built: the switch by a handover itself (B53's step 2). A helper that chose one says so, counts it as a try that failed, and after
  the third switches by a restart.

## A till goes back because somebody asks, the shell's side (2026-12-26, FR-20.128, B57 step 3, #1288)

Before it a shell went back by itself after a crash loop or a failed check whose turn it still held, and nobody could ask for it.

**The requirement (FR-20.128, its shell's part):** a till that keeps the version before goes back to it when a person at it says
so, when an administrator asks on the Desktops page, or when a check fails after its turn was given back. One till at a time, never
one that sells; only a person whose server gives no order goes alone, after a second yes.

- Every report says `wayBackTo`: the version kept, verified as it was kept and not refused, else `null`.
- "Go back to X" on the shell's page says first what it costs (the version, the printer away for the install, a cart in hand), then
  the turn's two questions with `back`, the notice of 10 seconds with *Not now*, the built wait, X's installer. What it waits for is
  said on the page. The page for a server it cannot reach leads there while the new version's trial stands (row 88).
- Alone: no answer in 10 seconds, a server from before this, a 500, a refused credential, or ten minutes in which it could not
  tell; a second yes in words that are true for that reason, and the server asked once more first; X then says `verdict: back`,
  `back_person`, of a turn it keeps.
- *Call it off* holds until X's installer starts. On the till's own turn, whose check still runs, the turn is given back to its
  check. A press that ended with its shell starts nothing.
- What sells is said by its cause; on the cloud the page has a button that closes the LGR window.
- `desktop:go-back` is kept before it is answered, taken once by its `id`, and answered until the hub has the answer (row 92).
- A failed check with no turn (row 38, the cloud) asks for one with `by: check` once the hub has the verdict.
- The per-user Windows build only. The per-machine build and Linux keep no installer the shell can run: no button there, and
  `wayBackTo` is `null`. macOS keeps none either.
- A yes whose installer did not start, or ended without X: kept on disk, the printer opens, and the hub hears `back_not_made`.
  With a hub that does not know that word the turn stands until an administrator ends it, and the shell's page says so.
- The first review found a press that was called off and went back all the same; since then the decisions are out of `main.rs`
  (`back_desk.rs`), and one test walks from the press to X's first report with a fault at every step.
- The second review ran the shell's decisions against the hub's own code. *Release again* during a till's check left its turn for ever:
  the hub had it at `started` again, the shell took `stale` for its end, and nobody said the verdict; the next till waited. A verdict
  that landed while the questions were out was overwritten by an older copy of the turn. A yes lost with its answer could leave the hub
  refusing a till whose own word, `acted: false`, had changed nothing. The walk has those events in the middle now.
- "Close the LGR window" destroyed it, with the cart or the form in it. It leaves its page as a browser does, which asks first (in the
  till) or keeps the edits (in a form); where no answer comes in 5 seconds the button says what may be lost, and closes it at a second
  press. The hub was then asked again with the window still said to be open, and answered a minute's wait more.

## A new version of the shell is on trial until its check (2026-12-26, FR-20.128, B57, #1288)

The shell's side, first part. Before it, a version was proven once the shell's own page rendered, and its installer took the
place of the one before: a version that starts and cannot serve the till's page or reach its printer had nothing to go back with.

- Right before the installer the shell keeps what is true (`update-check.json`): the server's build, the app's page along the
  window's path, the till's window, each device's link and its last answer. The new version holds itself to it (`check.rs`).
- Three checks (page, bridge, printer) from `shell_ready`, and four verdicts: proven, back, proven but for the printer, held.
- Until *proven* the version before stays the last good one with its installer. That also ended an older fault: an unproven
  version whose successor waited for its turn was recorded as the version to go back to.
- *Back*, in a turn, says `verdict: failed` and uses the way back built with the turn (the second question, the built wait, the
  kept installer); the version it leaves is refused there until a newer one. With no turn kept
  it asks, once the hub has the verdict, for the one the hub may have kept for it (row 71). With none the till stays, with the
  installer of the version before, and a person is told on the shell's Overview and by `updateCheck`.
- `updateCheck` goes on every report until the hub acknowledges its id, and `updateTrial` on every one before the verdict. No
  version is asked for meanwhile: an ask that says what the till runs ends that version's hold as passed.
- What a review found before the merge, and what holds now:
  - A printer switched off after the evening report sent a good version back: one status read of the hub's own is three commands
    unanswered. Only what a person asked counts now (the hub marks its own, `probe: true`), a press as one ask, three of them, within an
    hour of the install. A read of the hub's own no longer keeps a till in use for 10 minutes; an automatic Z does (`prints: true`).
  - The hub's own refusals of a bridge, an organization that moves among them, were read as the version's fault.
  - A version that ran without its page was held up by its own check and lost the count of its starts at each try of a newer one, so it
    neither went back nor took its fix.
  - After a way back, the same version put in again was never checked: the old verdict stood.
  - A till's window that could not be made passed the page's check. It fails it now, and one that a person closed is asked again.
  - Settling the kept installers moved the signature first, and a power cut before the installer followed left no way back until the
    next update. It is copied now, so the next start settles it.
- What a second review found, and what holds now:
  - A server whose database is away answers its health at once and a till's credential after 30 s, and 4 minutes of it sent a good
    version back. Only a refusal the version itself can cause counts now; every other, and an answer that does not come in time, is asked again.
  - So did a listed port that did not open for another reason than "access denied" (a hung adapter). No failure to open one counts now.
  - A way back whose installer started and did not take let the version it left be proven, which deleted the way back while the hub still
    said "going back". Its trial stands until the version before has started.
  - The check ended for good when an install began, also one whose installer then did not start. It waits now.
- Not built here: "Go back to X" for a person or an admin, a way back where the hub holds no turn, and the page for a server that cannot
  be reached.

## The oldest supported server is said in one place (2026-12-27, FR-20.129, B62, #1293)

The lanes of B62 hold a page and a server of two versions, and the closing review found that no page said which two are the ends of the rule.

- `packages/config/src/supported-versions.ts`: the oldest supported server is the release before the newest, 0.1.17 now.
- **The release's gate**: `server-release.yml` compares it with the published releases on every signed build, before anything is built
  (`scripts/check-supported-server.ts`), and says what to set and which lanes to run. A release list that was not read stops it too.
- **An oldest LGR Desktop was asked for in the same place, held by every server with no setting, and was not built.** Measured on the
  routes with the minimum at 0.1.18 and a till at 0.1.17: its credential is refused (426), and without one the update's manifest, the
  installer's and the report of its version are refused as well (401). A 0.1.18 installed by hand on that till is refused too, since its
  row still says 0.1.17. Every shell from 0.1.5 to 0.1.18 asks for the credential first. What brought it back was a new code, or the
  minimum lowered. The floor waits for a till below it that can still update.

## A request the hold never sent is sent again by the page (2026-12-27, FR-20.134, B50 steps 1 and 4, #1281)

The hold answers 503 to a request that waited its 10 seconds in vain, that found it full, or whose body is too large to keep. None of
them reached the API. The page showed an error, and the cashier pressed again.

- **The 503 names itself**: `{ code: 'server_updating', detail }`, from the shop's network, the console and the tunnel alike
  (`ingress.rs#not_sent_body`). The web app's client sends the request again after its `Retry-After`, 5 seconds at most and twice at
  most, with the same headers and key (`useHttpClient.ts#resendAfter`). Only the last answer reaches the page, in the reader's words.
  In all a press waits up to 40 seconds.
- **Only the code counts.** `Retry-After` alone does not: lgrai.app gives `address_offline` with one when a server's link drops, also
  after the server had the sale (B49's review, F5).
- **The code goes to a client that asks for JSON and for no page**, as the tunnel's notices do. The first form sent it to everyone. LGR
  Desktop's credential request hands on any code it gets, and its presence reads one it does not know as a refusal: "Signed out",
  and one try a minute, where the plain words are read as a server that is away and tried again within seconds. A page load gets the
  sentence, not JSON.
- **The sentence is in `detail`, not in `message`.** A page from before this shows a `message` as it is, so a Bulgarian till would read
  English where it says its own words today.
- **Not sent again** when the tab meanwhile belongs to another person or another org, or its caller gave the request up. A download
  (a blob) carries its refusal unread, so it is not sent again either.
- **Who else reads that 503**: LGR Desktop (its credential, its bridge, its report, the check after an update), the page's health
  question, its session refresh, the PIN pad and the till's word, and the field tests' gap probe. None asks for JSON, none uses this
  client, and each gets the plain words of before, so a retry hides nothing from them. The supervisor's log still has a line for each try.
- **The sale page reads its printer every 2 seconds for a minute after it went away** (`pos/device-reads.ts`), or after a sale was
  refused for it, then every 15 again. A printer that is off all day costs lgrai.app 26 reads more, once, beside the 240 an hour that
  the page makes as it is. One that comes and goes without end costs at most 30 a minute from its till.
- **What the review of #1703 found, mended before the merge.** A sale whose answer was lost, pressed again into the hold, was told "Nothing was
  done" and lost its key: the third press booked the basket a second time. A lost key now ends only on an answer that says its route
  read it (`idempotency-key-read`), or with the person's own way out. The basket, the notice and the key of every form that has one hold
  till then, and such a form says that it may be done already. `address_offline` leaves the outcome unknown from the first press on.
  A device read that never ended stopped all others: it is given up on after 45 seconds. A sign-in while a token was renewed sent the
  request as the other person: it is not sent. A sign-out is not sent again, so it ends in the 10 seconds it took before.
- Tests: `unit/server-updating`, `unit/device-reads`, `idempotency-key-read.flow`, `ingress.rs` and `tunnel.rs`, `e2e/till-held-sale`, `e2e/pos-printer-gate`.
- Not built here: a sale that outlives its page (the next entry), and the devices of an API that was ended hard (step 3).

## A sale whose answer has not come outlives its page (2026-12-27, FR-20.135, B50 step 2, #1281)

The key and the basket of an unanswered sale were in the page's memory. Whoever reloaded, closed the window or restarted the till and rang
the basket up again made a second sale with a second receipt.

- **From the press until a final answer the sale is kept outside the page**: its key, its body, when it was pressed, and the ids of its org,
  session and cashier. Behind a shop's server LGR Desktop keeps it on its disk (`kept_sale.rs`, one file a sale in `kept-sales` of the
  shell's local directory, flushed before the sale is sent), at a path of its proxy that never goes to the server. A browser and a
  desktop app of lgrai.app keep it in the page's storage.
- **A page that starts with one** shows its basket held and says when it was sent; the next press sends the same key and body. If its
  session is closed, or could not be read, it is a notice with "Complete Sale", which asks the server under that key. Another cashier is
  told that there is one and cannot finish it. Another organisation is told nothing.
- **Two windows**: both hold it, and the one that gets the answer frees the other (the browser's `storage` event).
- **A full disk**: the page's storage, and if that is full too, the sale goes unkept, as all did before, and the question on leaving says the old words.
- **An older shell** sends the page's question on to the server, whose answer is no list: the page's storage keeps the sale, by address.
  An older page never asks a newer shell. What the page's storage holds is found after the shell is updated.
- **An end is final** (review of step 2). A sale refused for good whose file LGR Desktop could not remove, because an antivirus held it, was offered by
  the next page, and pressed there it was a second sale. The shell now tries for a third of a second, then writes the end beside the sale, and
  every later read goes by that. The page keeps a mark of its own where the shell can do neither, and says it where that fails too.
- **What cannot be told is said.** One unreadable file made the shell refuse all, and a shell slower than 2 seconds was taken for one that
  keeps nothing: an empty till, without a word. Now the page says that a sale may have had no answer and where to look, asks on, and sends no
  new sale until the shell has answered or the person has said that they looked. The bad file is put aside, not deleted.
- **The customer left** (the hub's ruling, 2026-12-27). A button asks the server what became of the sale, by its key. Made: it is shown with its receipt's
  state, and is reversed as any sale. Not made: the server writes the key on the session (`refusedSales`), so that a request that comes
  late makes nothing, and the trail says it. No answer: nothing is let go. A sale in the middle of its booking is waited for, up to 10 seconds.
- **A first answer of 500** that the sale's route did not give itself is no answer: it may come after the sale was written.
- **A sale sent again after a re-seed** has the key of the archived one, and the import of the archive stopped at it for ever. It is that sale: the import
  names it (`sent_again`) and goes on.
- **Nothing throws it away but the answer.** It lies there in clear, for whoever has the till's Windows account: articles, quantities, prices, the
  method, three ids. No name and no customer, for the till has none.
- Known limit: a browser, and a desktop app of lgrai.app, write the page's storage to the disk within about a minute (measured in Chromium: gone at 45 seconds,
  there at 65). A power cut or a killed app in that minute loses the kept sale; a reload or a closed window does not. LGR Desktop behind a shop's
  server has it on the disk before the sale is sent.
- Known limit: a sale the server can no longer answer for (the cashier's right taken away, the org moved) stays, held, until it can.
- Tests: `unit/kept-sales`, `integration/cancel-sale`, `integration/kept-import`, `e2e/till-kept-sale`, `kept_sale.rs` and `proxy.rs`. No real till was restarted with one: the lane is owed.
- **Left from its review** (2026-12-28, #1721). A sale written after its till was told "there is no such sale", by a request that died before its own look for
  the refused key, stood, and a press from another window finished it with a receipt. Every later run asks for the key now (its retry before
  it asks for the printer, its print, its session's close, a second cancel), and takes the sale away where a cancel had said that there is none. One
  whose cancel found it stands. A server that died in the middle of a booking holds the till up to 2 minutes (its lease), up to 5 where the sale may have printed and waits for its device (`waitsForItsDevice`), and the words say 5, and
  that a reload does not help. "Session is closed" has a code (`session_closed`) and stands in the page's language. A sale with no number yet says
  that, not `~pending:`. With the disk and the page's storage both full, a sale nothing had kept could be named as one that could not be taken away:
  the shell is asked to remove only what it may have. And the three rules no test held have one each in `e2e/till-kept-sale`.
- The e2e of the second cashier was red on the night of 2026-12-28 (#1723), by the test and not the till: it cleared the session under the
  first cashier's running page, whose tab then signed itself out for good. A person who signs out by the button and in by the form reaches
  the till, also when a refusal of the first one's question comes after the second signed in (walked in a browser).
