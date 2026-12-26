//! FR-20.130 (#1103): another machine claiming this server's LAN address, on Windows. The Windows half
//! of `arp.rs`, which says what a conflict is, where it is recorded and what the status holds.
//!
//! - **Windows' own detection is read, nothing is sent.** A program can send only an announcement of its
//!   own address there, never an RFC 5227 probe: that is a claim, which the other machine would answer
//!   and the tills would follow. The server ships no packet driver.
//! - **The address table** ([`Stack::rows`]): an address of this machine in the state "Duplicate" is held
//!   by another machine, and Windows does not use it. This server came second. It holds for as long as
//!   the state does, so its record is renewed.
//! - **The System log** ([`Stack::events`]): the conflicts Windows records there, with the other machine's
//!   MAC. Read back to this boot (Windows looks at an address before this service starts), then as they
//!   come. An event is recorded at its own time.
//! - ⚠ **What cannot be read is said, never taken for "no conflict"**: the watch is `on` only while both
//!   answer and every conflict event could be read, else the status says which could not and why. What the
//!   other source finds is recorded all the same, and each look tries again.
//! - ⚠ **Every fact of Windows stands behind one small function**, each named where it is: the events' form
//!   ([`claim_of_event`]), the query ([`conflict_query`]), and in `sys` the state's number and the calls.
//! - **A probable clone** as on Linux: after a conflict, an advert naming this node from another start at
//!   that address (`lan_clone::at_my_address`), looked for every five minutes at most.

#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use crate::advert::Heard;
use crate::arp::{load, mac_text, record, Conflict};

/// How often both are read.
#[cfg_attr(not(windows), allow(dead_code))]
const LOOK: Duration = Duration::from_secs(30);
/// As on Linux (`arp.rs`): a conflict that goes on is written once a minute, an advert is looked for every
/// five minutes, and each machine is warned of once an hour.
const WRITE_EVERY: Duration = Duration::from_secs(60);
const CLONE_LOOK_EVERY: Duration = Duration::from_secs(300);
const WARN_EVERY: Duration = Duration::from_secs(3600);

/// The other machine's MAC when Windows names none: no machine has it (`arp::claims` refuses it too).
pub const UNKNOWN_MAC: [u8; 6] = [0; 6];

/// An IPv4 address of this machine, as the address table holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub address: Ipv4Addr,
    pub interface: String,
    /// Windows found another machine at it, and does not use it.
    pub duplicate: bool,
}

/// A conflict Windows recorded in its System log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claim {
    pub at: SystemTime,
    pub address: Ipv4Addr,
    /// The other machine's, when the event names it.
    pub other: Option<[u8; 6]>,
}

/// What the watch asks of Windows. An `Err` says in words what could not be read.
pub trait Stack {
    /// Every IPv4 address of this machine.
    fn rows(&mut self) -> Result<Vec<Row>, String>;
    /// Every MAC of this machine.
    fn macs(&mut self) -> Result<Vec<[u8; 6]>, String>;
    /// The conflict events of this boot, as XML, oldest first: all at first, then the new ones. One may
    /// come again.
    fn events(&mut self) -> Result<Vec<String>, String>;
    /// The LAN address the tills are told.
    fn here(&mut self) -> Option<Ipv4Addr>;
    /// The adverts of LGR servers heard now. It listens for a moment.
    fn adverts(&mut self) -> Vec<Heard>;
}

/// The events Windows records an address conflict with, since `since`.
///
/// ⚠ From Microsoft's documentation, not yet seen on a guest (probes P1 and P2 of #1103): the TCP/IP
/// driver's 4198 and 4199, and the DHCP client's 1005, a leased address that another machine uses.
pub fn conflict_query(since: SystemTime) -> String {
    let since = rfc3339(since);
    format!(
        "*[System[((Provider[@Name='Tcpip'] and (EventID=4198 or EventID=4199)) or \
         (Provider[@Name='Microsoft-Windows-Dhcp-Client'] and EventID=1005)) and TimeCreated[@SystemTime>='{since}']]]"
    )
}

/// The conflict an event of [`conflict_query`] tells, or `None` when it names no time or no address.
///
/// The address is the first of its data that reads as one, and so is the MAC, whatever their order. ⚠
/// The DHCP client's event names this machine's OWN card, so its MAC is left out: whose the other is, it
/// does not say. The form is probe P2's to show.
pub fn claim_of_event(xml: &str) -> Option<Claim> {
    let at = attribute(xml, "TimeCreated", "SystemTime")?;
    let at = time::OffsetDateTime::parse(at, &time::format_description::well_known::Rfc3339).ok()?;
    let data = data_of(xml);
    let address = data.iter().find_map(|d| d.parse::<Ipv4Addr>().ok().filter(|a| !a.is_unspecified()))?;
    let names_the_other = attribute(xml, "Provider", "Name")?.eq_ignore_ascii_case("Tcpip");
    let other = data.iter().find_map(|d| event_mac(d)).filter(|_| names_the_other);
    Some(Claim { at: at.into(), address, other })
}

/// `02-00-00-AB-CD-EF`, or with colons. Never one no machine has: zeros, or a group address.
fn event_mac(s: &str) -> Option<[u8; 6]> {
    crate::arp::parse_mac(&s.replace('-', ":")).filter(|m| *m != UNKNOWN_MAC && m[0] & 1 == 0)
}

/// The value of `name` in the first `element` of an event's XML, whichever quotes it is in.
fn attribute<'a>(xml: &'a str, element: &str, name: &str) -> Option<&'a str> {
    let open = format!("<{element} ");
    let tag = &xml[xml.find(&open)? + open.len()..];
    let tag = &tag[..tag.find('>')?];
    let value = &tag[tag.find(&format!("{name}="))? + name.len() + 1..];
    let quote = value.chars().next().filter(|q| ['\'', '"'].contains(q))?;
    value[1..].split(quote).next()
}

/// The text of every `<Data>` of an event's XML.
fn data_of(xml: &str) -> Vec<&str> {
    xml.split("<Data")
        .skip(1)
        .filter_map(|d| {
            let (tag, rest) = d.split_once('>')?;
            // `<Data/>` holds nothing.
            (!tag.ends_with('/')).then(|| rest.split('<').next().unwrap_or_default().trim())
        })
        .collect()
}

fn rfc3339(at: SystemTime) -> String {
    time::OffsetDateTime::from(at).format(&time::format_description::well_known::Rfc3339).unwrap_or_default()
}

/// Whether `every` has passed since `last`. A clock set back never holds anything up.
fn due(last: Option<SystemTime>, now: SystemTime, every: Duration) -> bool {
    last.is_none_or(|t| now.duration_since(t).map_or(true, |d| d >= every))
}

/// The watch of one start: what Windows said until now, and what was recorded of it.
pub struct Watch<S> {
    stack: S,
    node: Option<String>,
    boot: Option<String>,
    file: PathBuf,
    shown: Option<serde_json::Value>,
    last: Option<Conflict>,
    /// The other machine's MAC at an address, as the log named it: the address table names none.
    named: HashMap<Ipv4Addr, [u8; 6]>,
    warned: HashMap<[u8; 6], SystemTime>,
    written: Option<SystemTime>,
    looked: Option<SystemTime>,
    /// A conflict event that could not be read: there was a conflict, and this start cannot say which.
    unreadable: bool,
    /// What the log said last of what cannot be read, so each reason is logged once.
    told: Option<String>,
}

impl<S: Stack> Watch<S> {
    pub fn new(stack: S, node: Option<String>, boot: Option<String>, file: PathBuf) -> Self {
        let shown = load(&file);
        Self { stack, node, boot, file, shown, last: None, named: HashMap::new(), warned: HashMap::new(), written: None, looked: None, unreadable: false, told: None }
    }

    /// One look at both, and what the status says after it. Blocking.
    pub fn look(&mut self, now: SystemTime) -> serde_json::Value {
        let mut unread: Vec<String> = vec![];
        let mut keep = |e: String| unread.push(e);
        let rows = self.stack.rows().map_err(&mut keep).unwrap_or_default();
        let ours = self.stack.macs().map_err(&mut keep).unwrap_or_default();
        let events = self.stack.events().map_err(&mut keep).unwrap_or_default();
        let here = self.stack.here();

        let newest = self.newest_claim(&events, &ours, now);
        if self.unreadable {
            unread.push("Windows recorded an address conflict in its System log that this server cannot read".into());
        }
        let interface = |address: Ipv4Addr| rows.iter().find(|r| r.address == address).or_else(|| rows.iter().find(|r| Some(r.address) == here)).map(|r| r.interface.clone()).unwrap_or_default();
        // The tills' address first, when several are held by others.
        let duplicate = rows.iter().filter(|r| r.duplicate).max_by_key(|r| Some(r.address) == here);
        if let Some(row) = duplicate {
            let other = self.named.get(&row.address).copied().unwrap_or(UNKNOWN_MAC);
            self.claimed(Conflict { address: row.address, other_mac: other, interface: row.interface.clone(), probable_clone: false }, now, now, true);
        } else if let Some(claim) = newest {
            let conflict = Conflict { address: claim.address, other_mac: claim.other.unwrap_or(UNKNOWN_MAC), interface: interface(claim.address), probable_clone: false };
            self.claimed(conflict, claim.at.min(now), now, false);
        }
        self.look_for_a_clone(now);

        let reason = (!unread.is_empty()).then(|| unread.join("; "));
        if self.told != reason {
            match &reason {
                Some(why) => tracing::warn!("{why}: this server cannot tell for certain when another machine takes its LAN address"),
                None => tracing::info!("Windows' address table and System log are read again: watching for another machine that claims this server's address"),
            }
            self.told = reason.clone();
        }
        match reason {
            Some(reason) => serde_json::json!({ "on": false, "reason": reason, "conflict": self.shown }),
            None => {
                let address = here.or(duplicate.map(|r| r.address));
                serde_json::json!({ "on": true, "address": address.map(|a| a.to_string()), "interface": address.map(interface).filter(|i| !i.is_empty()), "conflict": self.shown })
            }
        }
    }

    /// The newest conflict of `events` that is not recorded yet. An event that names one of this
    /// machine's own MACs (two cards on one network) is none.
    fn newest_claim(&mut self, events: &[String], ours: &[[u8; 6]], now: SystemTime) -> Option<Claim> {
        // ⚠ A record from the future (the clock was set back since) holds nothing back.
        let recorded = self.shown.as_ref().and_then(|v| v["at"].as_str()).and_then(|s| time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok()).map(SystemTime::from).filter(|t| *t <= now);
        let mut newest: Option<Claim> = None;
        for xml in events {
            let Some(claim) = claim_of_event(xml) else {
                self.unreadable = true;
                continue;
            };
            if let Some(mac) = claim.other {
                if ours.contains(&mac) {
                    continue;
                }
                if self.named.len() > 64 {
                    self.named.clear();
                }
                self.named.insert(claim.address, mac);
            }
            if recorded.is_some_and(|t| claim.at <= t) || newest.as_ref().is_some_and(|n| claim.at < n.at) {
                continue;
            }
            newest = Some(claim);
        }
        newest
    }

    /// `c`, seen `at`: warned of, and recorded. One that goes on (`standing`) is written once a minute.
    fn claimed(&mut self, c: Conflict, at: SystemTime, now: SystemTime, standing: bool) {
        let same = self.last.as_ref().is_some_and(|l| l.address == c.address && l.other_mac == c.other_mac);
        if self.warned.len() > 64 {
            self.warned.clear();
        }
        if due(self.warned.get(&c.other_mac).copied(), now, WARN_EVERY) {
            tracing::warn!(
                address = %c.address,
                other = %mac_text(&c.other_mac),
                interface = %c.interface,
                at = %rfc3339(at),
                "another machine claims this server's address, by Windows' own detection: the tills reach one or the other. If it is a copy of this server's disk, install it again as a new server"
            );
            self.warned.insert(c.other_mac, now);
        }
        if !same {
            self.last = Some(c);
        } else if standing && !due(self.written, now, WRITE_EVERY) {
            return;
        }
        self.write(at, now);
    }

    fn write(&mut self, at: SystemTime, now: SystemTime) {
        let Some(c) = &self.last else { return };
        match record(&self.file, c, at) {
            Ok(v) => {
                self.written = Some(now);
                self.shown = Some(v);
            }
            Err(e) => tracing::error!(error = %format!("{e:#}"), "the address conflict could not be recorded"),
        }
    }

    /// Is it this server, at its own address? An advert naming this node from another start there.
    fn look_for_a_clone(&mut self, now: SystemTime) {
        let (Some(c), Some(node), Some(boot)) = (&self.last, &self.node, &self.boot) else { return };
        if c.probable_clone || !due(self.looked, now, CLONE_LOOK_EVERY) {
            return;
        }
        let me = crate::lan_clone::Me { node: node.clone(), boot: boot.clone(), ip: Some(c.address) };
        self.looked = Some(now);
        if !crate::lan_clone::at_my_address(&me, &self.stack.adverts()) {
            return;
        }
        tracing::error!(
            address = %c.address,
            other = %mac_text(&c.other_mac),
            "PROBABLY A CLONE of this server: another machine claims its address, and an advert names this server there from another start. Two machines with one identity issue the same legal numbers. It is not proven, so legal numbering does not lock: find the other machine, and if it is a copy of this disk, install it again as a new server"
        );
        if let Some(c) = &mut self.last {
            c.probable_clone = true;
        }
        self.write(now, now);
    }
}

/// The watch, for as long as the supervisor runs. Each look blocks (the log, an advert listened for), so it
/// has a thread of its own.
#[cfg(windows)]
pub async fn run(node: Option<String>, boot: Option<String>, file: PathBuf) {
    let mut watch = Watch::new(sys::Windows::default(), node, boot, file.clone());
    loop {
        let looked = tokio::task::spawn_blocking(move || {
            let said = watch.look(SystemTime::now());
            (watch, said)
        });
        match looked.await {
            Ok((w, said)) => {
                watch = w;
                crate::arp::set_status(said);
            }
            Err(e) => {
                tracing::error!(error = %e, "the address watch failed: no address conflict detection until the next start");
                return crate::arp::set_status(serde_json::json!({ "on": false, "reason": "the address watch failed: see the server's log", "conflict": load(&file) }));
            }
        }
        tokio::time::sleep(LOOK).await;
    }
}

#[cfg(windows)]
pub use sys::boot_time;

/// The real calls. ⚠ None is proven on a guest yet (#1103's probes): each stands alone here.
#[cfg(windows)]
mod sys {
    use super::*;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_INSUFFICIENT_BUFFER, ERROR_NO_MORE_ITEMS, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, GetUnicastIpAddressTable, MIB_IF_TABLE2, MIB_UNICASTIPADDRESS_TABLE};
    use windows_sys::Win32::Networking::WinSock::{IpDadStateDuplicate, AF_INET, NL_DAD_STATE};
    use windows_sys::Win32::System::EventLog::{EvtClose, EvtNext, EvtQuery, EvtQueryChannelPath, EvtQueryReverseDirection, EvtRender, EvtRenderEventXml, EVT_HANDLE};
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;

    /// Each read goes back this far before the last one that answered: an event may be written a moment
    /// after its time, and one given twice is recorded once.
    const OVERLAP: Duration = Duration::from_secs(600);
    /// The most events one read takes, the newest. Only the newest is recorded.
    const MOST: usize = 512;
    /// How long the log is waited for. Longer is an error, said.
    const NEXT_WAIT_MS: u32 = 10_000;

    #[derive(Default)]
    pub struct Windows {
        /// When the log was last read.
        read: Option<SystemTime>,
        /// The interfaces' names by their numbers, as the last table of them said.
        names: HashMap<u32, String>,
    }

    /// The state of an address that another machine holds (`NL_DAD_STATE`; probe P1 shows it on a guest).
    fn is_duplicate(state: NL_DAD_STATE) -> bool {
        state == IpDadStateDuplicate
    }

    /// When this machine started. Asleep counts as running.
    pub fn boot_time() -> SystemTime {
        // SAFETY: takes nothing and cannot fail.
        SystemTime::now() - Duration::from_millis(unsafe { GetTickCount64() })
    }

    struct Interface {
        index: u32,
        name: String,
        /// When it has an Ethernet one.
        mac: Option<[u8; 6]>,
    }

    fn interfaces() -> Result<Vec<Interface>, String> {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        // SAFETY: the call allocates the table, freed below.
        let rc = unsafe { GetIfTable2(&mut table) };
        if rc != NO_ERROR || table.is_null() {
            return Err(format!("Windows' table of network interfaces cannot be read (error {rc})"));
        }
        // SAFETY: `NumEntries` rows follow the count, and nothing keeps them past the free. The pointer to
        // them is taken from the table's own, whose allocation holds them all.
        unsafe {
            let first = std::ptr::addr_of!((*table).Table).cast();
            let rows: &[windows_sys::Win32::NetworkManagement::IpHelper::MIB_IF_ROW2] = std::slice::from_raw_parts(first, (*table).NumEntries as usize);
            let out = rows
                .iter()
                .map(|r| {
                    let end = r.Alias.iter().position(|c| *c == 0).unwrap_or(r.Alias.len());
                    let mac = (r.PhysicalAddressLength == 6).then(|| [0, 1, 2, 3, 4, 5].map(|i| r.PhysicalAddress[i]));
                    Interface { index: r.InterfaceIndex, name: String::from_utf16_lossy(&r.Alias[..end]), mac }
                })
                .collect();
            FreeMibTable(table.cast());
            Ok(out)
        }
    }

    impl Stack for Windows {
        fn rows(&mut self) -> Result<Vec<Row>, String> {
            let mut table: *mut MIB_UNICASTIPADDRESS_TABLE = std::ptr::null_mut();
            // SAFETY: the call allocates the table, freed below.
            let rc = unsafe { GetUnicastIpAddressTable(AF_INET, &mut table) };
            if rc != NO_ERROR || table.is_null() {
                return Err(format!("Windows' address table cannot be read (error {rc})"));
            }
            // SAFETY: as in `interfaces`; the family asked for is IPv4, so every address is one.
            let rows: Vec<(Ipv4Addr, u32, bool)> = unsafe {
                let first = std::ptr::addr_of!((*table).Table).cast();
                let rows: &[windows_sys::Win32::NetworkManagement::IpHelper::MIB_UNICASTIPADDRESS_ROW] = std::slice::from_raw_parts(first, (*table).NumEntries as usize);
                let out = rows.iter().map(|r| (Ipv4Addr::from(r.Address.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes()), r.InterfaceIndex, is_duplicate(r.DadState))).collect();
                FreeMibTable(table.cast());
                out
            };
            // A name is for the log and the status alone: without one the number is said.
            if let Ok(all) = interfaces() {
                self.names = all.into_iter().map(|i| (i.index, i.name)).collect();
            }
            Ok(rows.into_iter().map(|(address, index, duplicate)| Row { address, interface: self.names.get(&index).cloned().unwrap_or_else(|| format!("interface {index}")), duplicate }).collect())
        }

        fn macs(&mut self) -> Result<Vec<[u8; 6]>, String> {
            Ok(interfaces()?.into_iter().filter_map(|i| i.mac).collect())
        }

        fn events(&mut self) -> Result<Vec<String>, String> {
            let now = SystemTime::now();
            // Never past now: after a clock set back, what is recorded now is looked for too.
            let since = self.read.map_or_else(boot_time, |read| read.min(now) - OVERLAP);
            let events = system_log(&conflict_query(since))?;
            // Only a read that answered moves on: what an unread log holds is asked for again.
            self.read = Some(now);
            Ok(events)
        }

        fn here(&mut self) -> Option<Ipv4Addr> {
            crate::certs::lan_ip(&crate::certs::lan_addresses(), crate::certs::default_route_v4())
        }

        fn adverts(&mut self) -> Vec<Heard> {
            crate::advert::browse(crate::lan_clone::LISTEN)
        }
    }

    /// A handle of the event log, closed when it goes.
    struct Handle(EVT_HANDLE);

    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: this one's own, open until here.
            unsafe { EvtClose(self.0) };
        }
    }

    /// The System log's events of `query` as XML, oldest first, the newest [`MOST`] of them. Asked anew each
    /// time, never a subscription: a log that stopped answering is an error at once, where a
    /// subscription left behind would only stay quiet.
    ///
    /// ⚠ Whether the service's account may read the System log is probe P5's to show: where it may not, this
    /// fails, and the status says so.
    fn system_log(query: &str) -> Result<Vec<String>, String> {
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let (channel, query) = (wide("System"), wide(query));
        // SAFETY: both strings are NUL-terminated and outlive the call; 0 is this machine.
        let found = unsafe { EvtQuery(0, channel.as_ptr(), query.as_ptr(), EvtQueryChannelPath | EvtQueryReverseDirection) };
        if found == 0 {
            return Err(unreadable("asked"));
        }
        let found = Handle(found);
        let mut out = vec![];
        while out.len() < MOST {
            let (mut event, mut got) = (0 as EVT_HANDLE, 0u32);
            // SAFETY: room for the one handle asked for, which `Handle` closes.
            let ok = unsafe { EvtNext(found.0, 1, &mut event, NEXT_WAIT_MS, 0, &mut got) };
            if ok == 0 {
                // SAFETY: reads this thread's last error.
                if unsafe { GetLastError() } == ERROR_NO_MORE_ITEMS {
                    break;
                }
                return Err(unreadable("read"));
            }
            out.push(render(&Handle(event))?);
        }
        out.reverse();
        Ok(out)
    }

    /// What could not be done with the System log, with this thread's last error.
    fn unreadable(what: &str) -> String {
        // SAFETY: reads this thread's last error.
        format!("Windows' System log cannot be {what} (error {})", unsafe { GetLastError() })
    }

    /// An event as XML.
    fn render(event: &Handle) -> Result<String, String> {
        let mut buf = vec![0u16; 2048];
        loop {
            let (mut used, mut properties) = (0u32, 0u32);
            // SAFETY: the size is the buffer's own, in bytes; both counts are this call's.
            let ok = unsafe { EvtRender(0, event.0, EvtRenderEventXml, (buf.len() * 2) as u32, buf.as_mut_ptr().cast(), &mut used, &mut properties) };
            if ok != 0 {
                let text = &buf[..(used as usize / 2).min(buf.len())];
                return Ok(String::from_utf16_lossy(text).trim_end_matches('\0').to_string());
            }
            // SAFETY: reads this thread's last error.
            if unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER || used as usize <= buf.len() * 2 {
                return Err(unreadable("rendered"));
            }
            buf = vec![0u16; (used as usize).div_ceil(2)];
        }
    }

    /// The real calls answer on any Windows: they read, and what they read is asserted of no machine.
    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn the_address_table_and_the_interfaces_are_read() {
            let mut w = Windows::default();
            let rows = w.rows().expect("the address table");
            let loopback = rows.iter().find(|r| r.address == Ipv4Addr::LOCALHOST).expect("127.0.0.1 is on every machine");
            assert!(!loopback.duplicate && !loopback.interface.is_empty());
            w.macs().expect("the interfaces");
        }

        /// A question no event answers is read as empty, which is not "unread"; a wrong one is said.
        #[test]
        fn a_quiet_system_log_is_read_as_empty() {
            assert_eq!(system_log("*[System[Provider[@Name='lgr-no-such-provider'] and EventID=4199]]"), Ok(vec![]));
            assert!(system_log("*[System[").is_err());
        }

        /// Windows takes the conflicts' own query, and gives an event in the form its reader takes apart. Any
        /// event stands in for one: a machine that runs has some.
        #[test]
        fn the_conflict_query_is_taken_and_an_event_reads() {
            system_log(&conflict_query(SystemTime::now())).expect("the conflicts' query");
            let events = system_log("*[System[EventID>0]]").expect("any event");
            assert!(!events.is_empty() && events.len() <= MOST);
            let times: Vec<_> = events
                .iter()
                .map(|xml| {
                    assert!(attribute(xml, "Provider", "Name").is_some_and(|n| !n.is_empty()));
                    time::OffsetDateTime::parse(attribute(xml, "TimeCreated", "SystemTime").unwrap(), &time::format_description::well_known::Rfc3339).unwrap()
                })
                .collect();
            assert!(times.first() <= times.last(), "oldest first");
        }

        /// The watch's own reads, one after another, as each look makes them.
        #[test]
        fn the_log_is_read_look_after_look() {
            let mut w = Windows::default();
            assert_eq!(w.read, None);
            w.events().expect("back to the boot");
            let first = w.read.expect("read");
            w.events().expect("again");
            assert!(w.read.unwrap() >= first);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    const LAN: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 10);
    const THEIRS: [u8; 6] = [0x02, 0, 0, 0xab, 0xcd, 0xef];
    const OURS: [u8; 6] = [0x02, 0, 0, 0, 0, 0x01];

    /// A Windows that answers as it is told.
    struct Fake {
        rows: Result<Vec<Row>, String>,
        macs: Result<Vec<[u8; 6]>, String>,
        events: VecDeque<Result<Vec<String>, String>>,
        here: Option<Ipv4Addr>,
        adverts: Vec<Heard>,
        browsed: usize,
    }

    impl Stack for Fake {
        fn rows(&mut self) -> Result<Vec<Row>, String> {
            self.rows.clone()
        }
        fn macs(&mut self) -> Result<Vec<[u8; 6]>, String> {
            self.macs.clone()
        }
        fn events(&mut self) -> Result<Vec<String>, String> {
            self.events.pop_front().unwrap_or_else(|| Ok(vec![]))
        }
        fn here(&mut self) -> Option<Ipv4Addr> {
            self.here
        }
        fn adverts(&mut self) -> Vec<Heard> {
            self.browsed += 1;
            self.adverts.clone()
        }
    }

    fn row(duplicate: bool) -> Row {
        Row { address: LAN, interface: "Ethernet".into(), duplicate }
    }

    fn fake(duplicate: bool, events: Vec<Result<Vec<String>, String>>) -> Fake {
        Fake { rows: Ok(vec![row(duplicate)]), macs: Ok(vec![OURS]), events: events.into(), here: Some(LAN), adverts: vec![], browsed: 0 }
    }

    /// Midnight UTC of 2027-01-15, and `secs` more.
    fn at(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_799_971_200 + secs)
    }

    /// The TCP/IP driver's event: its device first, then the address and the other machine's MAC.
    fn tcpip(time: &str, address: &str, mac: &str) -> String {
        format!(
            "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Tcpip'/><EventID Qualifiers='49152'>4199</EventID>\
             <TimeCreated SystemTime='{time}'/><EventRecordID>7</EventRecordID><Channel>System</Channel></System>\
             <EventData><Data></Data><Data>{address}</Data><Data>{mac}</Data><Binary>0000</Binary></EventData></Event>"
        )
    }

    fn dhcp(time: &str, address: &str) -> String {
        format!(
            "<Event><System><Provider Name=\"Microsoft-Windows-Dhcp-Client\" Guid=\"{{x}}\"/><EventID>1005</EventID><TimeCreated SystemTime=\"{time}\"/></System>\
             <EventData><Data Name=\"HWLength\">6</Data><Data Name=\"HWAddress\">02-00-00-00-00-01</Data><Data Name=\"Address1\">{address}</Data><Data/></EventData></Event>"
        )
    }

    fn watch(dir: &tempfile::TempDir, stack: Fake) -> Watch<Fake> {
        Watch::new(stack, Some("master-abc".into()), Some("this-start".into()), dir.path().join("state").join("address-conflict.json"))
    }

    fn copy_at(address: Ipv4Addr, boot: &str) -> Heard {
        let txt = [("v", "1"), ("node", "master-abc"), ("boot", boot), ("ip", &address.to_string())].map(|(k, v)| (k.to_string(), v.to_string())).to_vec();
        Heard { instance: "x".into(), ip: Some(address), port: 4443, txt }
    }

    #[test]
    fn a_conflict_event_names_the_address_and_the_other_machine() {
        let c = claim_of_event(&tcpip("2027-01-15T00:00:05.1234567Z", "192.0.2.10", "02-00-00-AB-CD-EF")).unwrap();
        assert_eq!((c.address, c.other), (LAN, Some(THEIRS)));
        assert!(c.at > at(5) && c.at < at(6));
        // The DHCP client names this machine's own card: the address alone is told.
        let c = claim_of_event(&dhcp("2027-01-15T00:00:05Z", "192.0.2.10")).unwrap();
        assert_eq!(c, Claim { at: at(5), address: LAN, other: None });
        for (case, xml) in [
            ("no address", tcpip("2027-01-15T00:00:05Z", "", "02-00-00-AB-CD-EF")),
            ("0.0.0.0", tcpip("2027-01-15T00:00:05Z", "0.0.0.0", "02-00-00-AB-CD-EF")),
            ("no time", tcpip("", "192.0.2.10", "02-00-00-AB-CD-EF")),
            ("nothing", String::new()),
        ] {
            assert_eq!(claim_of_event(&xml), None, "{case}");
        }
        for (case, mac) in [("none", ""), ("zeros", "00-00-00-00-00-00"), ("a group address", "01-00-5E-00-00-01")] {
            assert_eq!(claim_of_event(&tcpip("2027-01-15T00:00:05Z", "192.0.2.10", mac)).unwrap().other, None, "{case}");
        }
    }

    #[test]
    fn the_query_asks_for_the_conflicts_since_this_boot() {
        let q = conflict_query(at(0));
        for part in ["Provider[@Name='Tcpip']", "EventID=4198", "EventID=4199", "Provider[@Name='Microsoft-Windows-Dhcp-Client']", "EventID=1005", "TimeCreated[@SystemTime>='2027-01-15T00:00:00Z']"] {
            assert!(q.contains(part), "{part} in {q}");
        }
    }

    #[test]
    fn a_quiet_network_is_watched_and_nothing_is_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![]));
        assert_eq!(w.look(at(60)), serde_json::json!({ "on": true, "address": "192.0.2.10", "interface": "Ethernet", "conflict": null }));
        assert!(!w.file.exists());
        assert_eq!(w.stack.browsed, 0, "no conflict: no advert is looked for");
    }

    #[test]
    fn a_claim_in_the_log_is_recorded_as_linux_records_one_at_its_own_time() {
        let dir = tempfile::tempdir().unwrap();
        let events = vec![Ok(vec![tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF")])];
        let mut w = watch(&dir, fake(false, events));
        let said = w.look(at(60));
        assert_eq!(said["on"], true);
        assert_eq!(
            said["conflict"],
            serde_json::json!({ "at": "2027-01-15T00:00:05Z", "firstSeen": "2027-01-15T00:00:05Z", "address": "192.0.2.10", "otherMac": "02:00:00:ab:cd:ef", "interface": "Ethernet", "probableClone": false })
        );
        assert_eq!(load(&w.file).unwrap(), said["conflict"]);
        // Nothing new: the record stays, with the time it had.
        assert_eq!(w.look(at(3600))["conflict"], said["conflict"]);
    }

    /// The next start of the supervisor reads the log back to the same boot.
    #[test]
    fn an_event_already_recorded_is_not_recorded_again() {
        let dir = tempfile::tempdir().unwrap();
        let first = tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF");
        let other = tcpip("2027-01-15T00:00:09Z", "192.0.2.10", "02-00-00-AB-CD-01");
        watch(&dir, fake(false, vec![Ok(vec![first.clone(), other.clone()])])).look(at(60));
        let mut again = watch(&dir, fake(false, vec![Ok(vec![first.clone(), other]), Ok(vec![tcpip("2027-01-15T01:00:00Z", "192.0.2.10", "02-00-00-AB-CD-EF")])]));
        assert_eq!(again.look(at(120))["conflict"]["at"], "2027-01-15T00:00:09Z");
        assert_eq!(again.look(at(3601))["conflict"]["at"], "2027-01-15T01:00:00Z", "a new one is");
        // A record from the future (the clock was set back) holds no event back.
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![Ok(vec![first])]));
        w.shown = Some(serde_json::json!({ "at": "2030-01-01T00:00:00Z" }));
        assert_eq!(w.look(at(60))["conflict"]["at"], "2027-01-15T00:00:05Z");
    }

    #[test]
    fn an_address_another_machine_holds_is_recorded_for_as_long_as_it_does() {
        let dir = tempfile::tempdir().unwrap();
        let events = vec![Ok(vec![]), Ok(vec![tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF")])];
        let mut stack = fake(true, events);
        // Windows does not use it: the address the tills are told may be none.
        stack.here = None;
        let mut w = watch(&dir, stack);
        // The log names nobody yet.
        let said = w.look(at(60));
        assert_eq!((&said["on"], &said["address"], &said["interface"]), (&true.into(), &"192.0.2.10".into(), &"Ethernet".into()));
        assert_eq!((said["conflict"]["address"].as_str(), said["conflict"]["otherMac"].as_str()), (Some("192.0.2.10"), Some("00:00:00:00:00:00")));
        assert_eq!(w.look(at(90))["conflict"]["otherMac"], "02:00:00:ab:cd:ef", "named by the log, written at once");
        assert_eq!(w.look(at(120))["conflict"]["at"], "2027-01-15T00:01:30Z", "at most once a minute");
        let said = w.look(at(150));
        assert_eq!((said["conflict"]["at"].as_str(), said["conflict"]["firstSeen"].as_str()), (Some("2027-01-15T00:02:30Z"), Some("2027-01-15T00:01:30Z")), "renewed");
        w.stack.rows = Ok(vec![row(false)]);
        // The log gives its old event once more, as each read goes back a little.
        w.stack.events.push_back(Ok(vec![tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF")]));
        assert_eq!(w.look(at(900))["conflict"]["at"], "2027-01-15T00:02:30Z", "over: no longer renewed, and not set back");
    }

    #[test]
    fn this_machines_own_second_card_is_no_other_machine() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![Ok(vec![tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-00-00-01")])]));
        assert!(w.look(at(60))["conflict"].is_null());
    }

    /// What cannot be read is said, never "no conflict"; what the other source finds is recorded all the same.
    #[test]
    fn what_cannot_be_read_is_said() {
        let dir = tempfile::tempdir().unwrap();
        let claim = tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF");
        let mut w = watch(&dir, fake(false, vec![Err("the log is shut".into()), Ok(vec![]), Ok(vec![claim])]));
        assert_eq!(w.look(at(60)), serde_json::json!({ "on": false, "reason": "the log is shut", "conflict": null }));
        assert_eq!(w.look(at(90))["on"], true, "read again: watched again");
        w.stack.rows = Err("the table is shut".into());
        let said = w.look(at(120));
        assert_eq!((said["on"].as_bool(), said["reason"].as_str(), said["conflict"]["otherMac"].as_str()), (Some(false), Some("the table is shut"), Some("02:00:00:ab:cd:ef")));
        w.stack.rows = Ok(vec![row(false)]);
        w.stack.macs = Err("the interfaces are shut".into());
        assert_eq!(w.look(at(150))["reason"], "the interfaces are shut");
        // The table alone finds a conflict while the log is shut.
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(true, vec![Err("the log is shut".into())]));
        let said = w.look(at(60));
        assert_eq!((said["on"].as_bool(), said["conflict"]["address"].as_str()), (Some(false), Some("192.0.2.10")));
    }

    #[test]
    fn a_conflict_event_that_cannot_be_read_is_said_for_the_whole_start() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![Ok(vec![tcpip("2027-01-15T00:00:05Z", "", "")])]));
        for secs in [60, 90] {
            let said = w.look(at(secs));
            assert_eq!(said["on"], false);
            assert!(said["reason"].as_str().unwrap().contains("cannot read"), "{said}");
        }
    }

    #[test]
    fn a_copy_that_advertises_this_node_at_this_address_is_a_probable_clone() {
        let dir = tempfile::tempdir().unwrap();
        let mut stack = fake(false, vec![Ok(vec![tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF")])]);
        stack.adverts = vec![copy_at(LAN, "this-start"), copy_at(Ipv4Addr::new(192, 0, 2, 11), "another-start")];
        let mut w = watch(&dir, stack);
        assert_eq!(w.look(at(60))["conflict"]["probableClone"], false, "this start's own advert, and a copy elsewhere, are not it");
        w.stack.adverts.push(copy_at(LAN, "another-start"));
        assert_eq!(w.look(at(90))["conflict"]["probableClone"], false, "looked for every five minutes");
        assert_eq!(w.stack.browsed, 1);
        let said = w.look(at(360));
        assert_eq!((said["conflict"]["probableClone"].as_bool(), said["conflict"]["at"].as_str()), (Some(true), Some("2027-01-15T00:06:00Z")));
        w.look(at(3600));
        assert_eq!(w.stack.browsed, 2, "found: not looked for again");
        // Without this node's id and this start's nonce, conflicts alone.
        let dir = tempfile::tempdir().unwrap();
        let mut stack = fake(true, vec![]);
        stack.adverts = vec![copy_at(LAN, "another-start")];
        let mut w = Watch::new(stack, None, None, dir.path().join("address-conflict.json"));
        assert_eq!((w.look(at(60))["conflict"]["probableClone"].as_bool(), w.stack.browsed), (Some(false), 0));
    }
}
