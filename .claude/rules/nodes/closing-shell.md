---
paths:
  - "packages/desktop/src-tauri/src/closing.rs"
  - "packages/desktop/src-tauri/src/closing_tests.rs"
  - "packages/desktop/src-tauri/src/web.rs"
  - "packages/desktop/src-tauri/src/back_desk.rs"
---

# Rules and traps: Nodes: masters, the supervisor, the mirror, desktops: A person closes a window of the shell

Part of [`nodes.md`](../nodes.md), the rule of its area. Built: [`docs/history/nodes.md`](../../../docs/history/nodes.md), #1671, #1683.

- ⚠ **A window a person closes goes through `web::person_closes`**, never `web::close` alone: the X of both windows, the tray's
  *Quit*, and any new way. `destroy` runs no `beforeunload`, so a cart is gone without a word. Every decision is in `closing.rs`,
  on doubles; `main.rs` and `web.rs` only call.
- ⚠ **What ends without a person never goes there**: an update or a way back that has its turn, a re-point, a signal, the end of the
  Windows session. Nobody would read the question, and the install would hang on it.
- ⚠ **The page is asked `LIVES` first and `LEAVE` only once it answered.** `LEAVE` sent to a page that hangs would bring its question up
  later, after the shell's own was answered. A renderer that is gone answers a script too, with `null`: only the right answer counts.
- ⚠ **Never `blocking_show` for the shell's own question.** Its window can go while it stands (the way back's close, *Set up* anew),
  and Windows leaves the question on the screen: the call never came back, no X and no *Quit* worked any more, and an
  old "yes" closed the next window with its cart. `closing.rs#shell_asks` shows it and looks every 20 ms; `Stands` takes it away
  however the close ends; `web.rs#close_it` says `PAGE_ASK.going()`, then ends the question, then destroys, in this order.
- ⚠ **The shell's own question opens on *Keep it open***: the first button has the keyboard, and a barcode scanner ends each code
  with Enter. Only a press on the other button is a yes (`closing.rs#buttons`, `#is_yes`). It is the system's own box and no window
  of the shell's, so it comes up with the web view gone too (tried). ⚠ Ask `rfd` for it, never the dialog plugin: the plugin gives
  Escape and the second button the same answer, so with the buttons in this order Escape would close. GTK does that too: Linux asks
  its own *No* and *Yes*, read in GTK's source and not run. No `&` in a button's word: its letter would be a key, and codes have
  letters. After a new version of `rfd`, try Enter, Escape and its X by hand.
- ⚠ **The page's own question opens on *Leave***, as in every browser, and nothing here can change that: an Enter there closes.
- ⚠ **What a person says about one LGR window is never done to the next.** The label stays the same, so a window goes by its number
  (`web.rs#new_window`): make one nowhere else.
- ⚠ **The page's question and the shell's never stand side by side**: once the page answers `LIVES` its 5 seconds begin anew, and the
  shell's question goes as the page's comes (50 ms at most, measured). As it goes it enables the LGR window and gives it the
  keyboard: so the page's question is looked for by itself (`over::page_question`), and is brought to the front.
  Off Windows nothing sees the page's question, and nothing takes the shell's off the screen: there an old one counts for nothing.
  After a "no" to the shell a page that hung in `LEAVE` can still bring its question; "Leave" does nothing then. The X pressed
  again joins that `LEAVE` (`PageAsk::begin`) and sends no second one: a new asking read `Silent` while the page's question stood,
  and the shell's came beside it. `LEAVE` always comes back in the end, also from a page whose process was killed (measured).
- *Set up* anew carries out a *Quit* that waits over a cart, once the new registration is stored; the last step's choices (start with
  Windows, open LGR at the start) are not saved then. The next start is registered and opens LGR.
- ⚠ **`make_or_focus` looks for the window again after it asked the server**: *Open LGR* pressed twice would build a second one,
  which fails, and the window that is there gets a new number. A close under way then takes it for another window, and is dropped.
  It makes one window at a time (`MAKING`): two answers within 50 ms made two windows, and the X of the second did nothing. Never
  open the window from the event loop's own thread: it would wait for a window that needs that loop.
- ⚠ **"Its question stands" is read off the window on Windows**: WebView2 shows it in a window of its own and disables the LGR
  window under it (`TillWindow::question`). The script alone cannot tell a question from a page that hangs. Elsewhere it is `Unsure`,
  and the shell asks only at a second press.
- ⚠ **Never focus the LGR window while a question stands over it** (`focus_question`): Enter and Escape would reach neither.
- ⚠ **Every way the window is destroyed says `PAGE_ASK.going()` first.** The window is there for a moment more, and a close that
  waits would read that as a person who stays: the shell's window would not hide, and *Quit* would not quit.
- ⚠ **One asking of the page at a time** (`PageAsk`), whoever began it, a person here or a way back (`back_desk::close_window`).
- ⚠ **A form asks nothing as its page is left: it keeps its edits** under Pending changes (`usePendingChanges`, FR-31), as in a browser.
  So nothing is asked for a form here either. The page must be LEFT for that, not destroyed. **A form without `usePendingChanges`
  loses its edits with no word**, in a browser's tab too: `OrganizationView`, `AnalyticFormView`, `RecordPaymentDialog`, `ContactDialog`.
- WebKit on macOS asks nothing as a page is left (wry has no such panel), and Cmd+Q there ends the app without coming here.
- ⚠ **A word of the turn is dropped only for the hub's 422 that names `turn.step`** (`enroll.rs#report_refusal`), and that report goes
  again at once without it (`main.rs#send_report`). `unit/desktop-word-unknown.test.ts` holds the hub to that answer, which servers in
  the shops give already. Every other refusal keeps the word.
