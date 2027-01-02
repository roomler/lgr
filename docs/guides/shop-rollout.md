# Moving a shop onto its own server: the runbook

For whoever takes a shop from lgrai.app to an LGR Server in the shop (FR-20, plan part C.4). It covers the
two weeks before, the setup day, the evening of the move, the first trading days and the way back at every
step. Installing the server itself is [`server-install.md`](server-install.md); the page for the shop's
staff is [`shop-rollout-staff-bg.md`](shop-rollout-staff-bg.md).

**No shop has a date (2 January 2027).** The first shop was to move on 16 January. The owner dropped that for now: the
shop stays on lgrai.app, with a second internet line, and sells from the paper receipt book when both lines are down
([section 6](#a-shop-on-lgraiapp-without-internet)). How often that happens is measured first. This runbook stays
right for a shop that does move. The days of the week and the hours in it are the ones that were planned.

**Two kinds of time stand here, never mixed.** An *hour* is when a step is booked: a decision, which the shop
may change. *Measured* is how long it took in the rehearsal (`rehearsal-win11` in roomler/lgr-deploy, on
synthetic data of the shop's size: 3,000 invoices, 11,400 stock levels, 58,642 documents, 2,000 files; five runs on
1 January 2027 with LGR Server 0.1.18 on Windows 11). It is the machine's time alone, on a fast line: what a person
types and reads, and the shop's own line, come on top. An empty cell was not measured. Do not fill one with a guess, and do not
promise the shop an end of the evening while the cells of the move are empty.

**Who:** *Engineer*, at the shop. *Admin*, the shop's administrator on lgrai.app. *Operator*, LGR's
sys-admin. *Staff*, everybody who sells.

## 1. Before the setup day

Signed by the engineer. One line that is not true moves the date.

| # | What | Who | How it is seen |
|---|---|---|---|
| 1 | A PC for the server: Windows 10 or 11 **Pro**, x86-64 with AVX, at least 8 GB, an SSD with 20 GB free, BitLocker on | Engineer | Windows' About page and BitLocker's; any Intel Core or AMD Ryzen has AVX, an old Celeron or Atom has not. The installer asks all but BitLocker again on the setup day, and installs nothing on a PC that falls short |
| 2 | **It is on whenever anybody works with LGR, in the shop or from outside, and from before the first sale of the day.** While it is off, nobody can: lgrai.app only keeps a copy. It does not sleep by itself, and is no till. It may be off at night, by a task that shuts Windows down in order, **not before 03:30**: by then the day's forgotten sessions are closed, an update had its hours from 22:00, and the backup of 03:00 is made (one that was missed is made at the next start, beside the day's first sales). In the morning it starts by itself, by its BIOS clock. On the day of the move and the two nights after it, it stays on. A UPS carries it and the router over the seconds until a generator runs | Engineer | Windows' power settings and the Task Scheduler; the BIOS: on at a set hour, and on again once the power is back |
| 3 | A fixed address: a reservation in the router. An address set by hand in Windows must be outside the router's range; nobody needs the router's password for that, only its range | Engineer | [Another machine with this server's address](server-install.md#another-machine-with-this-servers-address) |
| 4 | Tills and server on one network, port 443 open outwards, no guest network between them | Engineer | `ipconfig` names one default gateway on the PC and on each till; on the PC `Test-NetConnection lgrai.app -Port 443` says True. That a till reaches the server is seen on the setup day, step 3 |
| 5 | A second disk or a USB drive for the backups, always in the server. One more that leaves the shop every month is **a choice**, not a condition, while the server is linked at Full: lgrai.app then holds a copy of the organization outside the shop. An air-gapped shop needs it | Admin | on the table |
| 6 | **Every till, and every PC that works with LGR in the shop, runs the current LGR Desktop.** A till that sells in a browser today cannot go on so: the server refuses a plain browser on the shop's network (`desktop_required`). Its cash register goes from the browser to LGR Desktop **a week before**, on a trading day, while lgrai.app is still the home: the register's connection set to LGR Desktop, and assigned to that till | Engineer | the Desktops page names each PC; one receipt and its storno printed from LGR Desktop, and a day traded so |
| 7 | **The organization holds no employees, contracts or payroll.** They stay on lgrai.app, and the move refuses an organization that has them. Where they live instead is decided, and done, before the setup day | Operator | the move's own check, "The organization holds no payroll or employees' personal data" |
| 8 | The server's version is the one the rehearsal ran, or newer | Operator | the Servers page |
| 9 | A licence or a pilot that outlasts the first quarter | Operator | the Licences page |
| 10 | The accountant knows the evening and confirms that numbers come from one place, the server | Admin | in writing |
| 11 | What НАП must be told about the software's change is agreed with the accountant, with its date | Admin | in writing |
| 12 | **The paper receipt book** (кочан), stamped and numbered, in the drawer of every till | Admin | seen, section 6 |
| 13 | Whoever presses the move's buttons is a person **of the organization**, whose role may manage its servers. An operator who is no member has no such page | Admin | they open Servers and see "Add a server" |

### The evening the books leave the shop

**An evening after closing, a week before the setup day**; the last one for it is two days before that day. Only for a
shop that keeps its company's books or payroll: line 7 above, and the move's check of the books, stay red until it is
done. The method, each command and what a refusal means are in
[`books-split-rollout.md`](books-split-rollout.md), section 8; it needs the release that carries them (#1718).

| # | What | Who | How it is seen | Measured |
|---|---|---|---|---|
| 1 | Before the evening: the books' new home, which is no store, stands filled beside the shop, and the proof of it was read | Operator | the dry run says "the same" of every part, and names nothing in the way but the missing backup and bundle | |
| 2 | The last import into both, and a backup of the new home begun after it | Operator | "completed" on its Backups page | the backup 83 s; the import not |
| 3 | The sealed bundle of the shop, opened again with the key | Operator | the tool's own last line | 131 to 132 s |
| 4 | The dry run with `--list`, read whole. Then **both files, the bundle and the list, copied off the cluster**, and the checksum of each taken from its copy | Operator | "Nothing stands in the way.", and each copy's checksum begins with the 8 characters the tool printed. Anything else ends the evening here, with nothing changed | 23 s; the copies not |
| 5 | The books taken out of the shop, by the two checksums of the copies, and the link switched to the new home | Operator | "left of the books: 0"; the link's dry run says "already" | 65 to 67 s |
| 6 | The preflight of the move | Operator | the checks of the books and of the personal data pass | |

Begin it only if it ends before the night's jobs, at 04:00. The way back is the old link and the same import again,
never the shop's bundle, which would take its documents back to that evening too.

⚠ The preflight of the move can be read at any time and changes nothing. Read it on the day the server is
linked, not on the evening: every line that fails is work for a day, not for a night. Two lines are red only because the
shop is selling, see the setup day, step 7.

## 2. The setup day

The shop trades on lgrai.app all day; nothing of it waits for this work.

Every command here is typed on the server, in PowerShell opened as administrator. `lgr-server` is
`& "C:\Program Files\LGR Server\installer\lgr-server.exe"`.

| # | Hour | Step | Who | Done when | Measured |
|---|---|---|---|---|---|
| 1 | 09:00 | The package checked and installed ([Windows](server-install.md#windows)) | Engineer | `lgr-server status` lists its children as running | 33 to 37 s, the check of the package not |
| 2 | 10:00 | `lgr-server setup-token`; on its page the server is registered at **Full**, with a one-time code from the Servers page | Engineer, Admin | the Servers page shows it active, at Full | 9 to 10 s |
| 3 | 10:30 | The server opened to the tills, and a folder made on the backup drive: [four commands](#the-server-opened-to-the-tills). The setup page stays at "2. The organization" until the evening. A till that shows nothing: [two usual causes](#a-till-that-does-not-reach-the-server) | Engineer | a browser on **each till** opens `https://<the server's address>:4443/api/ready`, warns of the certificate, and then shows `{"ready":true}` | the server 8 s, no till |
| 4 | 11:00 | A backup of the organization made and downloaded on lgrai.app, and its file **opened on a spare PC** with an LGR Server of its own, air-gapped ([how](#a-backup-opened-on-a-spare-pc)) | Engineer, Admin | Backups reads it there and names the organization and its counts; the spare is kept for the evening | |
| 5 | 11:30 | "Address on the internet" asked for on the Servers page, and approved | Admin, Operator | it is approved; it answers from the server only after the move | |
| 6 | 12:00 | Each person sets a **local password** on lgrai.app (Account, "Servers in your shops"), and whoever sells a PIN | Staff | the move's check names nobody | |
| 7 | 15:00 | The move's checks are read, and each red line has a name and a date beside it | Engineer, Admin | every line is green but these two, which are red while the shop sells and do not count: "No till session is open", "No fiscal device is printing". Any other red line that cannot be put right in time moves the date | |
| 8 | 16:00 | The staff page is read together | Admin, Staff | everybody knows whom to call | |

A server that waits linked for two days is normal. Look at it once on each of them.

⚠ Before the move the shop's server holds no organization, so a backup made on it now has nothing in it. Its own
first backup is step 10 of the evening, and that file is opened on the spare the same way.

### The server opened to the tills

The setup page asks for LAN access only once the organization is on the server, so today it is set in the settings
file. It has to be on **before** the move: lgrai.app then tells each till by itself where the server is.

```powershell
Add-Content C:\ProgramData\LGR\config\api.env 'LAN_INGRESS=on'
Restart-Service LGRServer
```

Half a minute later `lgr-server status` lists its children as running again. The backup's folder, here on the drive `E:`,
is made with the right to write in it, and is chosen on the page on the evening:

```powershell
New-Item -ItemType Directory E:\LGRBackup
icacls E:\LGRBackup /grant 'NT SERVICE\LGRServer:(OI)(CI)M'
```

### A till that does not reach the server

Look in this order, and do not go on to the evening with one till that fails:

1. **The address is not the server's.** `ipconfig` on the server: its IPv4 address is the one typed, with `https://` before it and `:4443` after it.
2. **The till is on another network**, most often the guest Wi-Fi. `ipconfig` on the till names the same default gateway as on the server.

If no till reaches it, the server is not open yet: `lgr-server status` on the server, then the two commands above again.

### A backup opened on a spare PC

1. Install LGR Server on the spare, choose air-gapped, make an organization of its own and **finish** setup: only then
   may its first administrator restore.
2. A finished air-gapped server has no page on its own computer. `lgr-server setup reset` prints a new link: open it once.
   It shows the setup page, which has no way to the backups: do not sign in there. In the same browser type
   `http://127.0.0.1:4480/admin/backup`, and sign in with the administrator made in point 1.
3. Under "Restore from a bundle" choose the file and press "Inspect". The page names the organization it was made from and the rows of each collection.
4. To see the documents too, restore it with "Merge (additive)" and "Rewrite this bundle onto this organisation". An
   invoice then opens there. The people in it come without their passwords. The files stored with the
   documents (PDFs, scans) are a second file of the backup and are not opened this way.
5. Wipe the spare when it is no longer needed: it holds the shop's data.

## 3. The evening of the move

A Saturday with no trade on the Sunday. Booked from closing, or, in a shop that does not trade on Saturdays, from the morning (here 10:00). Nobody sells from step 1 to step 8.
LGR Desktop stays open on every till, and the setup page open on the server.

**An hour before, at 09:00: nothing may restart the server until the move is done.** From 22:00 Windows and the server install their own updates.
- Windows Update on the server, and `lgr-server status`: if either says that a restart of the machine waits, restart it now.
- `lgr-server status`: if a line `update` names a version as "available", it is not for today. Type
  `Add-Content C:\ProgramData\LGR\config\api.env 'UPDATE_AUTO=off'`, then `Restart-Service LGRServer`. Take that line out of the file on Monday.

| # | Hour | Step | Who | Done when | Measured |
|---|---|---|---|---|---|
| 1 | 10:00 | Every till's session closed, its Z printed and kept | Staff | no session is open | |
| 2 | 10:15 | **The last numbers written on paper**: last invoice, note and cash sale; for each fiscal device its last receipt and УНП | Engineer | the sheet is signed | |
| 3 | 10:30 | A backup of the organization on lgrai.app | Operator | it is listed as completed | |
| 4 | 10:45 | Servers page, "Move here", the checks read, "Start the move" | Admin | the page says "<the server's name> is the organization's home now" | 64 to 75 s, with the checks |
| 5 | after 4 | **[Each till goes to the server by itself](#a-till-that-followed)**: LGR Desktop starts again and stays on its page "Overview". Nobody types a code, whatever the Servers page says. Then press "Open LGR" on it | Engineer | on every till, but one that waits for its code: "Server" is `https://<the server's address>:4443`, "Connection" is "Connected", and "Open LGR" shows the sign-in | |
| 6 | after 5 | **[Setup finished](#setup-finished)** on the server's own page: the backup folder, a code for a till that stayed behind, "Finish setup". Look at each till, not at the page's "Tills paired with this server": that number may count tills that have not come yet | Engineer, Admin | the page says "Setup is complete." | 11 to 15 s, no code |
| 7 | after 6 | On one till, **with the internet cable out of the router**: sign in with the local password, open a session, one sale with its receipt, its storno, close | Engineer, Staff | two receipts, and the session's Z | |
| 8 | after 7 | The cable back. From a phone on mobile data: the shop's address, "Sign in with LGR", an old invoice and the test sale | Admin | both are there | |
| 9 | after 8 | The next number of each series is one above the sheet of step 2, or above the test sale | Engineer | compared, line by line | |
| 10 | after 9 | **[A backup on the server](#the-first-backup-of-the-server)**, to the drive; its file opened on the spare PC, which is then wiped | Engineer | "completed", with today's date; the spare names the organization and its counts | the backup 42 s; on the spare 104 s, from its install to the restored organization |

**The three stops of the evening.** Nobody has to agree first.
- **13:00: step 4 is not done.** Press "Abort the move". The organization stays on lgrai.app, the shop opens on
  Monday as on any other day, and the reserve date is taken.
- **14:00: any of steps 5 to 8 is not done**, on any till, whatever the reason. Close the tills' sessions, put the internet cable back,
  and press "Move back to lgrai.app" on the Servers page. Do not go on looking for the cause.
- **Step 9: any number does not agree.** The same, at once.

⚠ **A move back took 44 and 45 s in the rehearsal, and 181 s right after the line had been cut.** That is the lab's line and a server
that answers. Promise nobody even so that it ends the same day: the Sunday is there for it. Leave the server and the
internet on until the page says "lgrai.app is the organization's home again" and every till has gone back. The server has 30 minutes to
stop writing, and lgrai.app 6 hours to catch up. Past either, the move back ends by itself and the shop **stays on the server**: call the
operator.

### A till that followed

| On the till | In Bulgarian | What it means |
|---|---|---|
| "Overview", with "Server" `https://<the server's address>:4443` and "Connection" "Connected" | „Преглед“, „Сървър“, „Връзка“: „Свързан“ | It is there. Press "Open LGR" („Отвори LGR“) |
| LGR itself, at its sign-in | | The same: this till is set to open LGR as soon as the app starts |
| "This organisation now runs on its own server", with a button "Pair with the server" | „Тази организация вече работи на свой сървър“, „Сдвояване със сървъра“ | It has not come yet, and tries again about once a minute. After five minutes it gets a code, in step 6 |
| "Server" is still `https://lgrai.app`, and none of the above | | Quit LGR Desktop from its icon beside the clock and open it again. After five minutes, a code |

### Setup finished

Until this is done the shop's address on the internet answers nobody (step 8), and nobody may restore a backup on the server.
The page went on by itself when the organization arrived. If it was closed, `lgr-server setup-token` prints its link.

1. **"3. LAN access and backup"**: leave the tills' access on, type the folder of the setup day (`E:\LGRBackup`), press
   "Apply". The page says at once if the server cannot write there. It starts again, about half a minute.
2. **"4. Pair the first till"**, only for a till that stayed behind: sign in with the administrator's **local** password,
   "Make a pairing code", and type it on that till within 10 minutes. One code for each.
3. **"5. Finish"**, once every till opens from the server: "Finish setup". The server starts again without the page.

A till that is found missing after that gets its code on the Desktops page of a till that is on the server already. If no
till is, `lgr-server setup reset` opens the page again; finish it once more after.

### The first backup of the server

Type `lgr-server backup now` on the server. It ends with one line: the organization's short name, "completed", and the name of the file.
Then look for that file on the drive, in `E:\LGRBackup\LGR\Backups\<short name>\full\`:
"completed" alone does not say that the drive took it. Take it to the spare PC and open it as
[on the setup day](#a-backup-opened-on-a-spare-pc), from point 2.

## 4. The first trading days

| When | What | Who |
|---|---|---|
| Monday, an hour before opening | The engineer is in the shop. Status page green, every till signed in, one look at the backup of the night | Engineer |
| Monday, a quiet hour | The internet cable out for half an hour while the shop sells. Then: the Servers page shows the server connected again, and the sales of that half hour on lgrai.app | Engineer |
| Every evening of the first week | The day's sales, receipts and Z of each till compared with the server's day; the last numbers against the paper | Admin |
| Every morning of the first week | How far lgrai.app's copy is behind, and the night's backup | Operator |
| Day 7 | The server's plug pulled for five minutes at a quiet hour; it comes back by itself, and nothing is missing | Engineer |
| Day 30 | Where a second drive was chosen: the first one leaves the shop | Admin |

## 5. The way back

**Any one of these is enough**, and nobody has to agree first:
- the same number given twice;
- a sale that is gone;
- lgrai.app's copy more than an hour behind, twice in one day, with the internet working;
- a server that does not come back.

| Until when | The way back | What it costs | Measured |
|---|---|---|---|
| Before "Start the move" | "Remove" the server on the Servers page | nothing: the shop never left lgrai.app | |
| While it moves | "Abort the move" | nothing: it stays on lgrai.app | |
| After the move, **as long as the server works** | Close the tills, "Move back to lgrai.app". Its checks want the server connected, its copy whole and the numbering not locked | the time it takes: nobody sells meanwhile. The tills go back by themselves, as they came, while the server stays on; then "Open LGR" on each. One that does not is paired with lgrai.app by a code from its Desktops page | 44 and 45 s; 181 s right after a cut line |
| After a move back | The move to the same server again, once the cause is found. Nothing on the server is deleted by hand | another evening like this one | 78 to 83 s, the move alone |
| The server is **destroyed** | "Promote lgrai.app's copy", at once: the Operator decides it, a person of section 1, line 13 presses it | what the server had not sent yet, see below; and **every till is paired again by hand**, a code each from lgrai.app's Desktops page: a dead server sends no till anywhere | 111 s, the promotion alone |
| The server is **switched off** and stays so | The same, after 24 hours of silence | the same | |

There is no day after which the move back stops being possible. What ends it is a server that no longer works.

⚠ **A promotion can lose sales and can give a number twice.** Before the first document on lgrai.app: read
the last numbers from the paper and the last receipt from each fiscal device, and record them on lgrai.app's
**Servers page**, "Record the last numbers issued at the site". Numbering stays locked until that is
done. A server that comes back later locks itself out; do not switch it on "to look".

⚠ **An older version of the server is not a way back for the shop.** It returns the program, not the
organization, and has limits of its own. The operator decides it, never the shop.

## 6. The paper receipt book

It is for the time when a till cannot print a receipt, whatever the reason: the server is down, or the
device is.
1. Sell from the book. Each slip has its number, the date and the hour, the goods and the amount.
2. The slips stay together, in order, by the till.
3. When LGR is back, each slip is entered as a sale the same day, before the session is closed. The accountant
   says how the slips and the device's report go together; ask before the setup day, not after.
4. ⚠ A receipt that **the fiscal device itself** printed by hand is another thing: open the sale and use
   "It was printed by hand on the device", with its number. Without the number that sale cannot be reversed.

The book is used up to the next slip that is free. A slip that was spoilt stays in the book, crossed out.

### A shop on lgrai.app without internet

The owner allowed the book for this case too (2 January 2027). The second line comes first. It does not take over by itself: connect the PC to it by hand, and try LGR again.
1. Write down the hour at which LGR stopped answering, and sell from the book as above.
2. Nothing is rung up on the fiscal device's own keyboard: under sales software it works only as a printer.
3. When LGR answers again, write down that hour too, and enter each slip as a sale the same day. Its receipt is printed then.
4. A customer who needs an invoice gets it from LGR once it answers, within 5 days of the sale.
5. Keep the two hours with the slips. The shop and LGR's publisher both sign for how long the software was out of reach.
