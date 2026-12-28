# Moving a shop onto its own server: the runbook

For whoever takes a shop from lgrai.app to an LGR Server in the shop (FR-20, plan part C.4). It covers the
two weeks before, the setup day, the evening of the move, the first trading days and the way back at every
step. Installing the server itself is [`server-install.md`](server-install.md); the page for the shop's
staff is [`shop-rollout-staff-bg.md`](shop-rollout-staff-bg.md).

**Two kinds of time stand here, never mixed.** An *hour* is when a step is booked: a decision, which the shop
may change. *Measured* is how long it took in the rehearsal (`rehearsal-win11` in roomler/lgr-deploy, on
synthetic data of the shop's size). An empty cell was not measured. Do not fill one with a guess, and do not
promise the shop an end of the evening while the cells of the move are empty.

**Who:** *Engineer*, at the shop. *Admin*, the shop's administrator on lgrai.app. *Operator*, LGR's
sys-admin. *Staff*, everybody who sells.

## 1. Before the setup day

Signed by the engineer. One line that is not true moves the date.

| # | What | Who | How it is seen |
|---|---|---|---|
| 1 | A PC for the server: Windows 10 or 11 **Pro**, x86-64 with AVX, at least 8 GB, an SSD with 20 GB free, BitLocker on | Engineer | `lgr-server preflight`; BitLocker's page |
| 2 | It never sleeps, stands on a UPS, and is no till | Engineer | Windows' power settings |
| 3 | A fixed address: a reservation in the router. An address set by hand in Windows must be outside the router's range | Engineer | [Another machine with this server's address](server-install.md#another-machine-with-this-servers-address) |
| 4 | Tills and server on one network, port 443 open outwards, no guest network between them | Engineer | a till opens the server's page |
| 5 | A second disk or a USB drive for the backups, and one more that leaves the shop every month | Admin | on the table |
| 6 | Every till runs the current LGR Desktop | Engineer | the Desktops page |
| 7 | **The organization holds no employees, contracts or payroll.** They stay on lgrai.app, and the move refuses an organization that has them. Where they live instead is decided, and done, before the setup day | Operator | the move's own check, "The organization holds no payroll or employees' personal data" |
| 8 | The server's version is the one the rehearsal ran, or newer | Operator | the Servers page |
| 9 | A licence or a pilot that outlasts the first quarter | Operator | the Licences page |
| 10 | The accountant knows the evening and confirms that numbers come from one place, the server | Admin | in writing |
| 11 | What НАП must be told about the software's change is agreed with the accountant, with its date | Admin | in writing |
| 12 | **The paper receipt book** (кочан), stamped and numbered, in the drawer of every till | Admin | seen, section 6 |

### The evening the books leave the shop

**Friday 8 January 2027, after closing**, a week before the setup day; the last evening for it is the 12th. Only for a
shop that keeps its company's books or payroll: line 7 above, and the move's check of the books, stay red until it is
done. The method, each command and what a refusal means are in
[`books-split-rollout.md`](books-split-rollout.md), section 8; it needs the release that carries them (#1718).

| # | What | Who | How it is seen | Measured |
|---|---|---|---|---|
| 1 | Before the evening: the books' new home, which is no store, stands filled beside the shop, and the proof of it was read | Operator | the dry run names nothing but the missing bundle | |
| 2 | The last import into both, and a backup of the new home begun after it | Operator | "completed" on its Backups page | |
| 3 | The sealed bundle of the shop, opened again with the key, and a copy off the cluster | Operator | the tool's own last line; the copy's size | |
| 4 | The dry run, read whole | Operator | "Nothing stands in the way." Anything else ends the evening here, with nothing changed | |
| 5 | The books taken out of the shop, and the link switched to the new home | Operator | "left of the books: 0"; the link's dry run says "already" | |
| 6 | The preflight of the move | Operator | the checks of the books and of the personal data pass | |

Begin it only if it ends before the night's jobs, at 04:00. The way back is the old link and the same import again,
never the shop's bundle, which would take its documents back to that evening too.

⚠ The preflight of the move can be read at any time and changes nothing. Read it on the day the server is
linked, not on the evening: every line that fails is work for a day, not for a night.

## 2. The setup day

The shop trades on lgrai.app all day; nothing of it waits for this work.

| # | Hour | Step | Who | Done when | Measured |
|---|---|---|---|---|---|
| 1 | 09:00 | The package checked and installed ([Windows](server-install.md#windows)) | Engineer | `lgr-server status` lists its children as running | |
| 2 | 10:00 | `lgr-server setup-token`; on its page the server is registered at **Full**, with a one-time code from the Servers page | Engineer, Admin | the Servers page shows it active, at Full | |
| 3 | 10:30 | On the same page: LAN access on, the folder on the backup drive | Engineer | `https://<server>:4443` answers from a till | |
| 4 | 11:00 | A backup of the organization made and downloaded on lgrai.app, and its file **opened on a spare PC** with an LGR Server of its own, air-gapped ([how](#a-backup-opened-on-a-spare-pc)) | Engineer, Admin | Backups reads it there and names the organization and its counts; the spare is kept for the evening | |
| 5 | 11:30 | "Address on the internet" asked for on the Servers page, and approved | Admin, Operator | it is approved; it answers from the server only after the move | |
| 6 | 12:00 | Each person sets a **local password** on lgrai.app (Account, "Servers in your shops"), and whoever sells a PIN | Staff | the move's check names nobody | |
| 7 | 15:00 | The move's checks are read, and each red line has a name and a date beside it | Engineer, Admin | the list is empty, or the date moves | |
| 8 | 16:00 | The staff page is read together | Admin, Staff | everybody knows whom to call | |

A server that waits linked for two days is normal. Look at it once on each of them.

⚠ Before the move the shop's server holds no organization, so a backup made on it now has nothing in it. Its own
first backup is step 9 of the evening, and that file is opened on the spare the same way.

### A backup opened on a spare PC

1. Install LGR Server on the spare, choose air-gapped, make an organization of its own and **finish** setup: only then
   may its first administrator restore.
2. A finished air-gapped server has no page on its own computer. `lgr-server setup reset` prints a new link: open it
   and sign in, then open Backups (`/admin/backup`).
3. Under "Restore from a bundle" choose the file and press "Inspect". The page names the organization it was made from and the rows of each collection.
4. To see the documents too, restore it with "Merge (additive)" and "Rewrite this bundle onto this organisation". An
   invoice then opens there. The people in it come without their passwords. The files stored with the
   documents (PDFs, scans) are a second file of the backup and are not opened this way.
5. Wipe the spare when it is no longer needed: it holds the shop's data.

## 3. The evening of the move

A Saturday with no trade on the Sunday. Booked from closing (here 19:00). Nobody sells from step 1 to step 7.

| # | Hour | Step | Who | Done when | Measured |
|---|---|---|---|---|---|
| 1 | 19:00 | Every till's session closed, its Z printed and kept | Staff | no session is open | |
| 2 | 19:15 | **The last numbers written on paper**: last invoice, note and cash sale; for each fiscal device its last receipt and УНП | Engineer | the sheet is signed | |
| 3 | 19:30 | A backup of the organization on lgrai.app | Operator | it is listed as completed | |
| 4 | 19:45 | Servers page, "Move here", the checks read, "Start the move" | Admin | "Done: the organization is written on the server now" | |
| 5 | after 4 | Each till paired with the server, a code each | Engineer | the till's window opens from the server | |
| 6 | after 5 | On one till, **with the internet cable out of the router**: sign in with the local password, open a session, one sale with its receipt, its storno, close | Engineer, Staff | two receipts, and the session's Z | |
| 7 | after 6 | The cable back. From a phone on mobile data: the shop's address, "Sign in with LGR", an old invoice and the test sale | Admin | both are there | |
| 8 | after 7 | The next number of each series is one above the sheet of step 2, or above the test sale | Engineer | compared, line by line | |
| 9 | after 8 | A backup on the server, to the drive; its file opened on the spare PC, which is then wiped | Engineer | completed, with today's date; the spare names the organization and its counts | |

**The two stops of the evening.**
- **22:00:** if step 4 is not done, "Abort the move". The organization stays on lgrai.app, the shop opens on
  Monday as on any other day, and the reserve date is taken.
- **After step 8:** any line that does not agree is the first criterion of section 5. Move back the same evening.

## 4. The first trading days

| When | What | Who |
|---|---|---|
| Monday, an hour before opening | The engineer is in the shop. Status page green, every till signed in, one look at the backup of the night | Engineer |
| Monday, a quiet hour | The internet cable out for half an hour while the shop sells. Then: the Servers page shows the server connected again, and the sales of that half hour on lgrai.app | Engineer |
| Every evening of the first week | The day's sales, receipts and Z of each till compared with the server's day; the last numbers against the paper | Admin |
| Every morning of the first week | How far lgrai.app's copy is behind, and the night's backup | Operator |
| Day 7 | The server's plug pulled for five minutes at a quiet hour; it comes back by itself, and nothing is missing | Engineer |
| Day 30 | The first drive leaves the shop | Admin |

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
| After the move, **as long as the server works** | Close the tills, "Move back to lgrai.app". Its checks want the server connected, its copy whole and the numbering not locked | an evening; the tills are paired with lgrai.app again | |
| After a move back | The move to the same server again, once the cause is found. Nothing on the server is deleted by hand | an evening | |
| The server is **destroyed** | "Promote lgrai.app's copy" [Operator], at once | what the server had not sent yet, see below | |
| The server is **switched off** and stays so | The same, after 24 hours of silence | the same | |

There is no day after which the move back stops being possible. What ends it is a server that no longer works.

⚠ **A promotion can lose sales and can give a number twice.** Before the first document on lgrai.app: read
the last numbers from the paper and the last receipt from each fiscal device, and record them on the
status page. Numbering stays locked until that is done. A server that comes back later locks itself out; do
not switch it on "to look".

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
