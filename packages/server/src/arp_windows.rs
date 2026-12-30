//! FR-20.130 (#1103): another machine claiming this server's LAN address, on Windows. The Windows half
//! of `arp.rs`, which says what a conflict is, where it is recorded and what the status holds.
//!
//! - **Windows' own detection is read, nothing is sent.** Windows looks for another machine when it takes an
//!   address: at a start, when one is set, when one is leased. ⚠ A claim of an address it already holds it
//!   records nowhere (`.claude/rules/nodes/recovery.md`), so the watch says `by: windows`, and the status page
//!   says what was looked for. `SendARP` for the own address asks nobody: Windows answers it itself. The server
//!   ships no packet driver.
//! - **The address table** ([`Stack::rows`]): an address of this machine in the state "Duplicate" is held
//!   by another machine, and Windows does not use it. This server came second. It holds for as long as
//!   the state does, so its record is renewed. A leased one comes and goes meanwhile: one conflict ([`Taken`]).
//! - ⚠ **A fixed address that Windows found taken it does not take back by itself** (#1701): it stays Duplicate after the
//!   other machine has gone, until this one starts again. So the status says `notUsed`, and what to do ([`ADVICE`]), for as
//!   long as the table says so ([`Watch::refused`]). A leased one Windows asks for again, and keeps its words.
//! - **Two logs** ([`Stack::events`], [`Log`]): the conflicts Windows records in its System log, with the other
//!   machine's MAC, and a leased address given up for one in the DHCP client's own log (never seen: [`Log`]). Read back to this boot
//!   (Windows looks at an address before this service starts), then as they come. An event is recorded at its
//!   own time, and one dated ahead of the clock once, at the time it was first read ([`Watch::ahead`]).
//! - **Only the server's LAN address counts** ([`Watch::lan_address`]), as on Linux: what the tills are told.
//! - ⚠ **What cannot be read is said, never taken for "no conflict"**: the watch is `on` only while the table
//!   and both logs answer and every conflict event could be read, else the status says which could not and why.
//!   A Windows without the DHCP client's log is `on` without it, and says so (`notLookedAt`).
//!   What the others find is recorded all the same, and each look tries again.
//! - ⚠ **A look may hang, and nothing waits for it** ([`watching`]): it has a thread of its own, never one of
//!   the runtime's, which the supervisor's stop would wait for. One that is overdue is said.
//! - ⚠ **Every fact of Windows stands behind one small function**, each named where it is: the events' form
//!   ([`claim_of_event`]), the query ([`conflict_query`]), and in `sys` the state's number and the calls.
//! - **A probable clone** as on Linux: after a conflict, an advert naming this node from another start at
//!   that address (`lan_clone::at_my_address`), looked for every five minutes at most.

#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::{BTreeSet, HashMap};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use crate::advert::Heard;
use crate::arp::{entry, load, mac_text, Conflict};

/// How often they are read. ⚠ A lease another machine holds is Duplicate for some 3 s of each turn of about 13.5 s, which this
/// meets within minutes. At a turn of about half as long as this (15.25 to 15.5 s) the first sighting may take three quarters of
/// an hour, and the alarm lapse between two.
#[cfg_attr(not(windows), allow(dead_code))]
const LOOK: Duration = Duration::from_secs(30);
/// As on Linux (`arp.rs`): a conflict that goes on is written once a minute, an advert is looked for every
/// five minutes, and each machine is warned of once an hour.
const WRITE_EVERY: Duration = Duration::from_secs(60);
const CLONE_LOOK_EVERY: Duration = Duration::from_secs(300);
const WARN_EVERY: Duration = Duration::from_secs(3600);
/// The status page and the alarm call a conflict current for as long (`ALARM_AT.conflictSecs`, `node-alarms.ts`).
const GIVEN_UP: Duration = Duration::from_secs(15 * 60);

/// A look that has not ended by now is said to be overdue. A slow one stays under it: a log is waited for ten
/// seconds, an advert a few.
#[cfg_attr(not(windows), allow(dead_code))]
const OVERDUE: Duration = Duration::from_secs(60);
/// Whose detection the status tells of: Windows looks when it takes an address, where the Linux watch always does.
const BY: &str = "windows";
/// What brings back a fixed address that Windows does not use (#1701), as the status line and the log say it.
pub const ADVICE: &str = "Windows does not take it back by itself: turn the other device off or give it another address, then restart this computer";
/// The most events dated ahead of the clock that are kept in mind, more than one look reads, and how many of
/// them outlive this start.
const AHEAD: usize = 2048;
const AHEAD_KEPT: usize = 32;

/// The other machine's MAC when Windows names none: no machine has it (`arp::claims` refuses it too).
pub const UNKNOWN_MAC: [u8; 6] = [0; 6];

/// An IPv4 address of this machine, as the address table holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub address: Ipv4Addr,
    pub interface: String,
    /// Windows found another machine at it, and does not use it.
    pub duplicate: bool,
    /// A person set it. A leased one Windows asks the router for again by itself; a fixed one it found taken stays
    /// Duplicate until the machine starts again (#1701).
    pub fixed: bool,
    /// It is on the card this machine reaches the internet by.
    pub internet: bool,
}

/// A conflict Windows recorded in one of its logs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claim {
    pub at: SystemTime,
    pub address: Ipv4Addr,
    /// The other machine's, when the event names it.
    pub other: Option<[u8; 6]>,
}

/// What an event says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Told {
    Claim(Claim),
    /// It names 0.0.0.0: a machine that asked for an address, and holds none.
    Nobody,
    Unreadable,
}

/// The logs Windows records an address conflict in. ⚠ A Windows 11 guest (build 26200) wrote 4199 for an address set
/// while another machine held it, and nothing in either log for a lease it declined seven times: the DHCP client's
/// 1005 is read because its manifest has it, and the address table is what finds such a lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Log {
    System,
    DhcpClient,
}

impl Log {
    pub const ALL: [Log; 2] = [Log::System, Log::DhcpClient];

    pub fn channel(self) -> &'static str {
        match self {
            Log::System => "System",
            Log::DhcpClient => "Microsoft-Windows-Dhcp-Client/Admin",
        }
    }

    /// As the status names it.
    pub fn name(self) -> &'static str {
        match self {
            Log::System => "System log",
            Log::DhcpClient => "DHCP client's log",
        }
    }

    /// The events of a conflict in it, as a condition on an event's `System`.
    fn conflicts(self) -> &'static str {
        match self {
            Log::System => "Provider[@Name='Tcpip'] and (EventID=4198 or EventID=4199)",
            Log::DhcpClient => "Provider[@Name='Microsoft-Windows-Dhcp-Client'] and EventID=1005",
        }
    }
}

/// What the watch asks of Windows. An `Err` says in words what could not be read.
pub trait Stack {
    /// Every IPv4 address of this machine.
    fn rows(&mut self) -> Result<Vec<Row>, String>;
    /// Every MAC of this machine.
    fn macs(&mut self) -> Result<Vec<[u8; 6]>, String>;
    /// The conflict events of this boot in one log, as XML, oldest first: all at first, then the new ones. One
    /// may come again. `None` where this Windows has no such log.
    fn events(&mut self, log: Log) -> Result<Option<Vec<String>>, String>;
    /// The LAN address the tills are told.
    fn here(&mut self) -> Option<Ipv4Addr>;
    /// The adverts of LGR servers heard now. It listens for a moment.
    fn adverts(&mut self) -> Vec<Heard>;
}

/// The events `log` records an address conflict with, since `since`.
///
/// The TCP/IP driver's 4199 is what a guest wrote, in the form the tests hold; its 4198 is the other message of
/// Windows 11's `netevent.dll`, and the DHCP client's 1005, a leased address that another machine uses, goes to
/// that client's own log by its manifest. Neither of those two was seen there.
pub fn conflict_query(log: Log, since: SystemTime) -> String {
    format!("*[System[{} and TimeCreated[@SystemTime>='{}']]]", log.conflicts(), rfc3339(since))
}

/// What an event of [`conflict_query`] tells: unreadable when it names no time or no address.
///
/// - **The driver** writes its data without names, as text: the address is the first that reads as one, and so
///   is the MAC. An address of 0.0.0.0 is [`Told::Nobody`]'s.
/// - **The DHCP client** names each, and writes `Address` as a number whose lowest octet is the first. ⚠ Its
///   MAC is this machine's OWN card's, so it is left out: whose the other is, it does not say.
pub fn claim_of_event(xml: &str) -> Told {
    let data = data_of(xml);
    let driver = attribute(xml, "Provider", "Name").is_some_and(|p| p.eq_ignore_ascii_case("Tcpip"));
    let address = if driver {
        data.iter().find_map(|(_, text)| text.parse::<Ipv4Addr>().ok())
    } else {
        data.iter().find(|(name, _)| *name == Some("Address")).and_then(|(_, text)| text.parse::<u32>().map(|n| n.to_le_bytes().into()).or_else(|_| text.parse::<Ipv4Addr>()).ok())
    };
    let at = attribute(xml, "TimeCreated", "SystemTime").and_then(parsed);
    match (address, at) {
        (Some(address), _) if address.is_unspecified() => Told::Nobody,
        (Some(address), Some(at)) => {
            let other = data.iter().find_map(|(_, text)| event_mac(text)).filter(|_| driver);
            Told::Claim(Claim { at, address, other })
        }
        _ => Told::Unreadable,
    }
}

/// `02-00-00-AB-CD-EF`, or with colons. Never one no machine has: zeros, or a group address.
fn event_mac(s: &str) -> Option<[u8; 6]> {
    crate::arp::parse_mac(&s.replace('-', ":")).filter(|m| *m != UNKNOWN_MAC && m[0] & 1 == 0)
}

/// The value of `name` in the first `element` of an event's XML, whichever quotes it is in.
fn attribute<'a>(xml: &'a str, element: &str, name: &str) -> Option<&'a str> {
    let open = format!("<{element} ");
    let tag = &xml[xml.find(&open)? + open.len()..];
    value_of(&tag[..tag.find('>')?], name)
}

/// The value of the attribute `name` in the text of a tag.
fn value_of<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let value = &tag[tag.find(&format!("{name}="))? + name.len() + 1..];
    let quote = value.chars().next().filter(|q| ['\'', '"'].contains(q))?;
    value[1..].split(quote).next()
}

/// The name, when it has one, and the text of every `<Data>` of an event's XML.
fn data_of(xml: &str) -> Vec<(Option<&str>, &str)> {
    xml.split("<Data")
        .skip(1)
        .filter_map(|d| {
            let (tag, rest) = d.split_once('>')?;
            // `<Data/>` holds nothing.
            (!tag.ends_with('/')).then(|| (value_of(tag, "Name"), rest.split('<').next().unwrap_or_default().trim()))
        })
        .collect()
}

fn rfc3339(at: SystemTime) -> String {
    time::OffsetDateTime::from(at).format(&time::format_description::well_known::Rfc3339).unwrap_or_default()
}

fn parsed(at: &str) -> Option<SystemTime> {
    time::OffsetDateTime::parse(at, &time::format_description::well_known::Rfc3339).ok().map(SystemTime::from)
}

/// How a conflict was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Found {
    /// In one of Windows' logs.
    Log,
    /// The address is Duplicate now. A leased one comes and goes, a fixed one is not used until the machine starts again.
    Leased,
    Fixed,
}

/// The server's address, held by another machine since a look found it Duplicate.
///
/// ⚠ A leased one does not stay Duplicate: Windows declines the lease, falls to 169.254, asks again and is given the
/// same one, about every 13.5 s on a guest, and once it was in use for a moment before Windows' own check had
/// ended. So the address stays the server's, and the conflict one, until the card has an address in use at two looks
/// running, or has shown no Duplicate for [`GIVEN_UP`] (the cable is out, or the server moved to another card).
struct Taken {
    address: Ipv4Addr,
    interface: String,
    /// When it was last seen Duplicate.
    at: SystemTime,
    /// The last look found an address in use on its card.
    in_use: bool,
}

impl Taken {
    /// Whether another machine still holds it, as far as these rows tell.
    fn holds(&mut self, rows: &[Row], now: SystemTime) -> bool {
        let card = |r: &&Row| r.interface == self.interface && !r.address.is_link_local();
        if rows.iter().any(|r| r.duplicate && r.address == self.address) {
            return true;
        }
        // The card has another address by now, and another machine holds that one: a conflict of its own.
        if rows.iter().filter(card).any(|r| r.duplicate) {
            return false;
        }
        let before = self.in_use;
        self.in_use = rows.iter().any(|r| card(&r));
        !(before && self.in_use) && !due(Some(self.at), now, GIVEN_UP)
    }
}

/// Whether the conflict `v` holds was given up before `at`: a sighting without a MAC is then another conflict, since
/// nothing else tells the two apart.
pub fn given_up(v: &serde_json::Value, at: SystemTime) -> bool {
    due(v["at"].as_str().and_then(parsed), at, GIVEN_UP)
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
    /// The server's fixed address while Windows does not use it, as the last table read said.
    refused: Option<Ipv4Addr>,
    /// Whose machine the log named last with what to do about `refused`, and when.
    advised: Option<([u8; 6], SystemTime)>,
    written: Option<SystemTime>,
    looked: Option<SystemTime>,
    /// A conflict event that could not be read: there was a conflict, and this start cannot say which.
    unreadable: bool,
    /// The server's LAN address, as the last look knew it.
    known: Option<Ipv4Addr>,
    /// A look found `known` in use on the card that reaches the internet: it is no other card's by chance.
    sure: bool,
    taken: Option<Taken>,
    /// The times of the events that were ahead of the clock when they were read: each is dealt with once. The
    /// newest are kept beside the record, for the next start, which reads the log back.
    ahead: BTreeSet<SystemTime>,
    /// What the log said last of what cannot be read, so each reason is logged once.
    told: Option<String>,
    /// The part this Windows does not have, as the log said it last.
    part: Option<String>,
}

impl<S: Stack> Watch<S> {
    pub fn new(stack: S, node: Option<String>, boot: Option<String>, file: PathBuf) -> Self {
        let shown = load(&file);
        let ahead = shown.iter().flat_map(|v| v["ahead"].as_array()).flatten().filter_map(|t| parsed(t.as_str()?)).collect();
        Self { stack, node, boot, file, shown, last: None, named: HashMap::new(), warned: HashMap::new(), refused: None, advised: None, written: None, looked: None, unreadable: false, known: None, sure: false, taken: None, ahead, told: None, part: None }
    }

    /// One look at them all, and what the status says after it. Blocking.
    pub fn look(&mut self, now: SystemTime) -> serde_json::Value {
        let mut unread: Vec<String> = vec![];
        let mut keep = |e: String| unread.push(e);
        let table = self.stack.rows().map_err(&mut keep);
        let table_read = table.is_ok();
        let rows = table.unwrap_or_default();
        let ours = self.stack.macs().map_err(&mut keep).unwrap_or_default();
        let (mut events, mut part): (Vec<String>, Option<String>) = (vec![], None);
        for log in Log::ALL {
            match (self.stack.events(log), log) {
                (Ok(Some(new)), _) => events.extend(new),
                (Ok(None), Log::DhcpClient) => part = Some(format!("the {}, which this Windows does not have", log.name())),
                (Ok(None), Log::System) => keep(format!("Windows' {} is missing", log.name())),
                (Err(e), _) => keep(e),
            }
        }
        let told = self.stack.here();
        // An event may be of the address the last look knew: a lease given up for it is gone by now.
        let before = self.known;
        let here = self.lan_address(&rows, told, now);
        // While Windows says no address of the card that reaches the internet, what is told may be another
        // card's: a claim of an address that is on no card may then be the server's, and is said.
        let certain = rows.iter().any(|r| r.internet && !r.duplicate && Some(r.address) == here) || here.is_some_and(|h| before == Some(h));
        let servers = |a: Ipv4Addr| Some(a) == here || Some(a) == before || (!certain && !rows.iter().any(|r| r.address == a));

        let newest = self.newest_claim(&events, &ours, &servers, now);
        if self.unreadable {
            unread.push("Windows recorded an address conflict that this server cannot read".into());
        }
        let on_card = self.taken.as_ref().map(|t| t.interface.clone());
        let interface = |address: Ipv4Addr| rows.iter().find(|r| r.address == address).or_else(|| rows.iter().find(|r| Some(r.address) == here)).map(|r| r.interface.clone()).or_else(|| on_card.clone()).unwrap_or_default();
        let duplicate = rows.iter().find(|r| r.duplicate && Some(r.address) == here);
        // A table that was not read tells nothing new of the address, which does not come back by itself.
        if table_read {
            let refused = duplicate.filter(|r| r.fixed).map(|r| r.address);
            if refused.is_none() && self.refused.is_some() {
                tracing::info!("Windows no longer refuses this server's address");
                self.advised = None;
            }
            self.refused = refused;
        }
        if let Some(row) = duplicate {
            let found = if row.fixed { Found::Fixed } else { Found::Leased };
            let other = self.named.get(&row.address).copied().unwrap_or(UNKNOWN_MAC);
            self.claimed(Conflict { address: row.address, other_mac: other, interface: row.interface.clone(), probable_clone: false }, now, now, found);
        } else if let Some(claim) = newest {
            let conflict = Conflict { address: claim.address, other_mac: claim.other.unwrap_or(UNKNOWN_MAC), interface: interface(claim.address), probable_clone: false };
            self.claimed(conflict, claim.at.min(now), now, Found::Log);
        }
        self.look_for_a_clone(now);

        let reason = (!unread.is_empty()).then(|| unread.join("; "));
        if self.told != reason {
            match &reason {
                Some(why) => tracing::warn!("{why}: this server cannot tell for certain when another machine takes its LAN address"),
                None => tracing::info!("Windows' address table and logs are read again: a conflict Windows finds at this server's address is said"),
            }
            self.told = reason.clone();
        }
        if self.part != part {
            match &part {
                Some(part) => tracing::warn!("not looked at for another machine at this server's LAN address: {part}. Windows' address table and its System log are"),
                None => tracing::info!("the DHCP client's log is looked at too"),
            }
            self.part = part.clone();
        }
        let mut said = match reason {
            Some(reason) => serde_json::json!({ "on": false, "by": BY, "reason": reason, "conflict": self.shown }),
            None => {
                serde_json::json!({ "on": true, "by": BY, "address": here.map(|a| a.to_string()), "interface": here.map(interface).filter(|i| !i.is_empty()), "conflict": self.shown })
            }
        };
        if let Some(part) = part {
            said["notLookedAt"] = part.into();
        }
        if let Some(address) = self.refused {
            said["notUsed"] = address.to_string().into();
        }
        said
    }

    /// The server's LAN address: `told`, what the tills are told ([`Stack::here`]).
    ///
    /// ⚠ Windows does not use an address that another machine holds, so `told` is then none, or another card's.
    /// The one known before stays for as long as another machine holds it. At a start there is none known: then it
    /// is the one held by another machine, on the card that reaches the internet if Windows says which, unless
    /// that card has an address in use. One that comes and goes is still held ([`Taken`]).
    ///
    /// ⚠ A look that finds no LAN address in use yet (a start before Windows' check ended, the cable out) is told another
    /// card's, a virtual one's, say. So the address known gives way to a Duplicate one on the card that reaches the
    /// internet, and to any while no look found it on that card itself.
    ///
    /// Not said, by design: with Wi-Fi beside the cable, a start that finds the cable's address taken has the
    /// Wi-Fi's for the server's. So it is with any other card for as long as Windows names that one as the way out.
    fn lan_address(&mut self, rows: &[Row], told: Option<Ipv4Addr>, now: SystemTime) -> Option<Ipv4Addr> {
        if self.taken.as_mut().is_some_and(|t| !t.holds(rows, now)) {
            (self.taken, self.known) = (None, None);
        }
        if self.taken.is_none() {
            self.known = self.told_or_held(rows, told);
        }
        if let Some(row) = rows.iter().find(|r| r.duplicate && Some(r.address) == self.known) {
            self.taken = Some(Taken { address: row.address, interface: row.interface.clone(), at: now, in_use: false });
        }
        self.known
    }

    fn told_or_held(&mut self, rows: &[Row], told: Option<Ipv4Addr>) -> Option<Ipv4Addr> {
        let held = |a: Ipv4Addr| rows.iter().any(|r| r.duplicate && r.address == a);
        if self.known.is_some_and(held) {
            return self.known;
        }
        let way_out = rows.iter().any(|r| r.internet && !r.duplicate && Some(r.address) == told);
        let as_before = told == self.known && self.sure && !rows.iter().any(|r| r.duplicate && r.internet);
        let taken = || rows.iter().filter(|r| r.duplicate && !r.address.is_link_local()).max_by_key(|r| r.internet).map(|r| r.address);
        let here = if way_out || as_before { told } else { taken().or(told) };
        self.sure = way_out || (self.sure && here == self.known);
        here
    }

    /// The newest conflict of `events` at an address of the server (`servers`) that is not recorded yet. An event
    /// that names one of this machine's own MACs (two cards on one network) is none.
    fn newest_claim(&mut self, events: &[String], ours: &[[u8; 6]], servers: &dyn Fn(Ipv4Addr) -> bool, now: SystemTime) -> Option<Claim> {
        let shown = self.shown.as_ref().and_then(|v| parsed(v["at"].as_str()?));
        // ⚠ A record from the future (the clock was set back since) holds nothing back but its own event.
        let recorded = shown.filter(|t| *t <= now);
        let mut newest: Option<Claim> = None;
        for xml in events {
            let claim = match claim_of_event(xml) {
                Told::Claim(claim) => claim,
                Told::Nobody => continue,
                Told::Unreadable => {
                    self.unreadable = true;
                    continue;
                }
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
            if !servers(claim.address) || self.ahead.contains(&claim.at) {
                continue;
            }
            if claim.at > now {
                self.ahead.insert(claim.at);
                if self.ahead.len() > AHEAD {
                    self.ahead.pop_first();
                }
            }
            if shown == Some(claim.at) || recorded.is_some_and(|t| claim.at <= t) || newest.as_ref().is_some_and(|n| claim.at < n.at) {
                continue;
            }
            newest = Some(claim);
        }
        newest
    }

    /// `c`, seen `at`: warned of, and recorded. One that goes on (the address is Duplicate) is written once a minute.
    fn claimed(&mut self, c: Conflict, at: SystemTime, now: SystemTime, found: Found) {
        let same = self.last.as_ref().is_some_and(|l| l.address == c.address && l.other_mac == c.other_mac)
            && (c.other_mac != UNKNOWN_MAC || !self.shown.as_ref().is_some_and(|v| given_up(v, at)));
        if self.warned.len() > 64 {
            self.warned.clear();
        }
        if found == Found::Fixed {
            // Never "the tills reach one or the other": at an address Windows does not use they do not reach this server.
            if due(self.advised.filter(|(mac, _)| *mac == c.other_mac).map(|(_, at)| at), now, WARN_EVERY) {
                tracing::warn!(
                    address = %c.address,
                    other = %mac_text(&c.other_mac),
                    interface = %c.interface,
                    "Windows found another machine at this server's address and does not use it, so no till reaches this server there. {ADVICE}. If the other is a copy of this server's disk, install it again as a new server"
                );
                self.advised = Some((c.other_mac, now));
            }
        } else if due(self.warned.get(&c.other_mac).copied(), now, WARN_EVERY) {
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
        } else if found != Found::Log && !due(self.written, now, WRITE_EVERY) {
            return;
        }
        self.write(at, now);
    }

    fn write(&mut self, at: SystemTime, now: SystemTime) {
        let Some(c) = &self.last else { return };
        let written = entry(&self.file, c, at).and_then(|mut v| {
            if !self.ahead.is_empty() {
                v["ahead"] = self.ahead.iter().rev().take(AHEAD_KEPT).map(|t| rfc3339(*t)).collect();
            }
            crate::config::write_durable(&self.file, v.to_string().as_bytes(), 0o644)?;
            Ok(v)
        });
        match written {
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

/// The watch, for as long as the supervisor runs.
#[cfg(windows)]
pub async fn run(node: Option<String>, boot: Option<String>, file: PathBuf) {
    watching(Watch::new(sys::Windows::default(), node, boot, file), LOOK, OVERDUE, crate::arp::set_status).await;
}

/// A look every `every`, and each status of it to `say`. One that has not ended after `overdue` is said, with
/// when it began.
///
/// ⚠ The looks have a thread of their own, never `spawn_blocking`: a call of Windows may hang, and the
/// runtime's end waits for every blocking task, so the service's stop would wait for Windows. This thread ends
/// with the process, or once its look answers and nobody asks for another.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) async fn watching<S: Stack + Send + 'static>(mut watch: Watch<S>, every: Duration, overdue: Duration, say: impl Fn(serde_json::Value)) {
    let file = watch.file.clone();
    // `not_used`: what the last look that answered said of it (#1701), since the address does not come back by itself.
    let off = |reason: String, not_used: &Option<serde_json::Value>| {
        let mut said = serde_json::json!({ "on": false, "by": BY, "reason": reason, "conflict": load(&file) });
        if let Some(address) = not_used {
            said["notUsed"] = address.clone();
        }
        say(said)
    };
    let mut not_used = None;
    let (ask, asked) = std::sync::mpsc::channel::<SystemTime>();
    let (answer, mut answers) = tokio::sync::mpsc::unbounded_channel();
    let thread = std::thread::Builder::new().name("address-watch".into()).spawn(move || {
        while let Ok(now) = asked.recv() {
            if answer.send(watch.look(now)).is_err() {
                return;
            }
        }
    });
    if let Err(e) = thread {
        tracing::error!(error = %e, "the address watch has no thread: no address conflict detection until the next start");
        return off(format!("the address watch could not start: {e}"), &not_used);
    }
    loop {
        let began = SystemTime::now();
        // A thread that is gone is found below: it answers nothing.
        let _ = ask.send(began);
        let said = match tokio::time::timeout(overdue, answers.recv()).await {
            Ok(said) => said,
            Err(_) => {
                let since = rfc3339(began);
                tracing::warn!(%since, "Windows has not answered the address watch: this server cannot tell when another machine takes its LAN address");
                off(format!("Windows has not answered this server's look at its address, asked at {since}"), &not_used);
                answers.recv().await
            }
        };
        let Some(said) = said else {
            tracing::error!("the address watch failed: no address conflict detection until the next start");
            return off("the address watch failed: see the server's log".into(), &not_used);
        };
        not_used = said.get("notUsed").cloned();
        say(said);
        tokio::time::sleep(every).await;
    }
}

#[cfg(windows)]
pub use sys::boot_time;

/// The real calls, each alone here. What each answers during a conflict was read on a Windows 11 guest by Windows'
/// own tools (#1103's probes, build 26200).
#[cfg(windows)]
mod sys {
    use super::*;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_EVT_CHANNEL_NOT_FOUND, ERROR_INSUFFICIENT_BUFFER, ERROR_NO_MORE_ITEMS, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetBestInterface, GetIfTable2, GetUnicastIpAddressTable, MIB_IF_TABLE2, MIB_UNICASTIPADDRESS_TABLE};
    use windows_sys::Win32::Networking::WinSock::{IpDadStateDuplicate, IpPrefixOriginManual, AF_INET, NL_DAD_STATE, NL_PREFIX_ORIGIN};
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
        /// When each log was last read.
        read: HashMap<&'static str, SystemTime>,
        /// The interfaces' names by their numbers, as the last table of them said.
        names: HashMap<u32, String>,
    }

    /// The state of an address that another machine holds (`NL_DAD_STATE`), as a guest showed it.
    fn is_duplicate(state: NL_DAD_STATE) -> bool {
        state == IpDadStateDuplicate
    }

    /// Whether a person set the address (`NL_PREFIX_ORIGIN`). A guest's fixed one kept this origin while it was Duplicate.
    fn is_fixed(origin: NL_PREFIX_ORIGIN) -> bool {
        origin == IpPrefixOriginManual
    }

    /// When this machine started. Asleep counts as running.
    pub fn boot_time() -> SystemTime {
        // SAFETY: takes nothing and cannot fail.
        SystemTime::now() - Duration::from_millis(unsafe { GetTickCount64() })
    }

    /// The card this machine reaches the internet by, as `certs::default_route_v4` asks of its address. Nothing
    /// is sent. `None` while there is no way out. While another machine held that card's only address, a guest still
    /// named the card, by its 169.254 address.
    fn internet() -> Option<u32> {
        let mut index = 0u32;
        // SAFETY: the address is a number, in the order it goes over the wire, and the index is written once.
        let rc = unsafe { GetBestInterface(u32::from_ne_bytes([1, 1, 1, 1]), &mut index) };
        (rc == NO_ERROR).then_some(index)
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
            let rows: Vec<(Ipv4Addr, u32, bool, bool)> = unsafe {
                let first = std::ptr::addr_of!((*table).Table).cast();
                let rows: &[windows_sys::Win32::NetworkManagement::IpHelper::MIB_UNICASTIPADDRESS_ROW] = std::slice::from_raw_parts(first, (*table).NumEntries as usize);
                let out = rows.iter().map(|r| (Ipv4Addr::from(r.Address.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes()), r.InterfaceIndex, is_duplicate(r.DadState), is_fixed(r.PrefixOrigin))).collect();
                FreeMibTable(table.cast());
                out
            };
            // A name is for the log and the status alone: without one the number is said.
            if let Ok(all) = interfaces() {
                self.names = all.into_iter().map(|i| (i.index, i.name)).collect();
            }
            let internet = internet();
            Ok(rows.into_iter().map(|(address, index, duplicate, fixed)| Row { address, interface: self.names.get(&index).cloned().unwrap_or_else(|| format!("interface {index}")), duplicate, fixed, internet: internet == Some(index) }).collect())
        }

        fn macs(&mut self) -> Result<Vec<[u8; 6]>, String> {
            Ok(interfaces()?.into_iter().filter_map(|i| i.mac).collect())
        }

        fn events(&mut self, log: Log) -> Result<Option<Vec<String>>, String> {
            let now = SystemTime::now();
            // Never past now: after a clock set back, what is recorded now is looked for too.
            let since = self.read.get(log.channel()).map_or_else(boot_time, |read| *read.min(&now) - OVERLAP);
            let events = read(log, &conflict_query(log, since))?;
            // Only a read that answered moves on: what an unread log holds is asked for again.
            if events.is_some() {
                self.read.insert(log.channel(), now);
            }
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

    /// The events of `query` in a log as XML, oldest first, the newest [`MOST`] of them. Asked anew each time,
    /// never a subscription: a log that stopped answering is an error at once, where a subscription left behind
    /// would only stay quiet.
    ///
    /// A service's own account read both on a guest. Where it may not, this fails, and the status says so. `None` where
    /// this Windows has no such log. ⚠ One that is switched off reads as empty.
    fn read(log: Log, query: &str) -> Result<Option<Vec<String>>, String> {
        read_channel(log.channel(), log, query)
    }

    fn read_channel(channel: &str, log: Log, query: &str) -> Result<Option<Vec<String>>, String> {
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let (channel, query) = (wide(channel), wide(query));
        // SAFETY: both strings are NUL-terminated and outlive the call; 0 is this machine.
        let found = unsafe { EvtQuery(0, channel.as_ptr(), query.as_ptr(), EvtQueryChannelPath | EvtQueryReverseDirection) };
        if found == 0 {
            // SAFETY: reads this thread's last error.
            if unsafe { GetLastError() } == ERROR_EVT_CHANNEL_NOT_FOUND {
                return Ok(None);
            }
            return Err(unreadable(log, "asked"));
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
                return Err(unreadable(log, "read"));
            }
            out.push(render(log, &Handle(event))?);
        }
        out.reverse();
        Ok(Some(out))
    }

    /// What could not be done with a log, with this thread's last error.
    fn unreadable(log: Log, what: &str) -> String {
        // SAFETY: reads this thread's last error.
        format!("Windows' {} cannot be {what} (error {})", log.name(), unsafe { GetLastError() })
    }

    /// An event as XML.
    fn render(log: Log, event: &Handle) -> Result<String, String> {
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
                return Err(unreadable(log, "rendered"));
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
            assert!(!loopback.duplicate && !loopback.internet && !loopback.interface.is_empty());
            // No router leased it, and no person set it.
            assert!(!loopback.fixed);
            w.macs().expect("the interfaces");
        }

        /// A question no event answers is read as empty, which is not "unread"; a wrong one is said, with the log.
        #[test]
        fn a_quiet_log_is_read_as_empty() {
            for log in Log::ALL {
                assert_eq!(read(log, "*[System[Provider[@Name='lgr-no-such-provider'] and EventID=4199]]"), Ok(Some(vec![])));
                assert!(read(log, "*[System[").unwrap_err().contains(log.name()));
            }
        }

        /// A log this Windows does not have is no log that cannot be read.
        #[test]
        fn a_log_that_is_not_there_is_told_from_one_that_cannot_be_read() {
            assert_eq!(read_channel("LGR-No-Such-Channel/Admin", Log::DhcpClient, "*"), Ok(None));
        }

        /// Windows takes the conflicts' own query, and gives an event in the form its reader takes apart. Any
        /// event stands in for one: a machine that runs has some.
        #[test]
        fn the_conflict_query_is_taken_and_an_event_reads() {
            for log in Log::ALL {
                read(log, &conflict_query(log, SystemTime::now())).expect("the conflicts' query");
            }
            let events = read(Log::System, "*[System[EventID>0]]").expect("any event").expect("the System log");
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
            for log in Log::ALL {
                assert!(!w.read.contains_key(log.channel()));
                w.events(log).expect("back to the boot");
                let first = w.read[log.channel()];
                w.events(log).expect("again");
                assert!(w.read[log.channel()] >= first);
            }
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
        dhcp: VecDeque<Result<Vec<String>, String>>,
        /// This Windows has no such log.
        without: Option<Log>,
        /// When set, a look waits here for a word before it reads anything.
        gate: Option<std::sync::mpsc::Receiver<()>>,
        here: Option<Ipv4Addr>,
        adverts: Vec<Heard>,
        browsed: usize,
    }

    impl Stack for Fake {
        fn rows(&mut self) -> Result<Vec<Row>, String> {
            if let Some(gate) = &self.gate {
                let _ = gate.recv();
            }
            self.rows.clone()
        }
        fn macs(&mut self) -> Result<Vec<[u8; 6]>, String> {
            self.macs.clone()
        }
        fn events(&mut self, log: Log) -> Result<Option<Vec<String>>, String> {
            if self.without == Some(log) {
                return Ok(None);
            }
            let events = if log == Log::System { &mut self.events } else { &mut self.dhcp };
            events.pop_front().unwrap_or_else(|| Ok(vec![])).map(Some)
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
        Row { address: LAN, interface: "Ethernet".into(), duplicate, fixed: false, internet: true }
    }

    fn fake(duplicate: bool, events: Vec<Result<Vec<String>, String>>) -> Fake {
        Fake { rows: Ok(vec![row(duplicate)]), macs: Ok(vec![OURS]), events: events.into(), dhcp: VecDeque::new(), without: None, gate: None, here: Some(LAN), adverts: vec![], browsed: 0 }
    }

    /// Midnight UTC of 2027-01-15, and `secs` more.
    fn at(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_799_971_200 + secs)
    }

    /// The TCP/IP driver's event. Its frame is a real event of that driver (4207, Windows 11 build 26300), and its data
    /// what the message of 4199 in `netevent.dll` names: the device, `%2` the address, `%3` the other machine's MAC.
    fn tcpip(time: &str, address: &str, mac: &str) -> String {
        format!(
            "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Tcpip'/><EventID Qualifiers='49152'>4199</EventID>\
             <Version>0</Version><Level>2</Level><Task>0</Task><Opcode>0</Opcode><Keywords>0x80000000000000</Keywords><TimeCreated SystemTime='{time}'/>\
             <EventRecordID>7</EventRecordID><Correlation/><Execution ProcessID='4' ThreadID='300'/><Channel>System</Channel><Computer>x</Computer><Security/></System>\
             <EventData><Data></Data><Data>{address}</Data><Data>{mac}</Data><Binary>0000</Binary></EventData></Event>"
        )
    }

    /// The DHCP client's 1005. Its frame, and an address as a number, are a real event of that client (1002, Windows 11 build
    /// 26300), and its data's names and order the template of 1005 in the client's own manifest there.
    fn dhcp(time: &str, address: &str) -> String {
        format!(
            "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Microsoft-Windows-Dhcp-Client' Guid='{{15a7a4f8-0072-4eab-abad-f98a4d666aed}}'/>\
             <EventID>1005</EventID><Version>0</Version><Level>2</Level><Task>3</Task><Opcode>76</Opcode><Keywords>0x4000000000000001</Keywords><TimeCreated SystemTime='{time}'/>\
             <EventRecordID>38</EventRecordID><Correlation/><Execution ProcessID='3328' ThreadID='69712'/><Channel>Microsoft-Windows-Dhcp-Client/Admin</Channel><Computer>x</Computer><Security /></System>\
             <EventData><Data Name='Address'>{address}</Data><Data Name='HWLength'>6</Data><Data Name='HWAddress'>020000000001</Data></EventData></Event>"
        )
    }

    /// 192.0.2.10 as that event writes it: its four octets, the first the lowest.
    const LAN_NUMBER: &str = "167903424";

    fn watch(dir: &tempfile::TempDir, stack: Fake) -> Watch<Fake> {
        Watch::new(stack, Some("master-abc".into()), Some("this-start".into()), dir.path().join("state").join("address-conflict.json"))
    }

    fn copy_at(address: Ipv4Addr, boot: &str) -> Heard {
        let txt = [("v", "1"), ("node", "master-abc"), ("boot", boot), ("ip", &address.to_string())].map(|(k, v)| (k.to_string(), v.to_string())).to_vec();
        Heard { instance: "x".into(), ip: Some(address), port: 4443, txt }
    }

    #[test]
    fn a_conflict_event_names_the_address_and_the_other_machine() {
        let read = |xml: &str| match claim_of_event(xml) {
            Told::Claim(c) => c,
            told => panic!("{told:?}: {xml}"),
        };
        let c = read(&tcpip("2027-01-15T00:00:05.1234567Z", "192.0.2.10", "02-00-00-AB-CD-EF"));
        assert_eq!((c.address, c.other), (LAN, Some(THEIRS)));
        assert!(c.at > at(5) && c.at < at(6));
        // The DHCP client writes the address as a number, and names this machine's own card: the address alone is told.
        for (case, address) in [("a number", LAN_NUMBER), ("dotted", "192.0.2.10")] {
            assert_eq!(read(&dhcp("2027-01-15T00:00:05Z", address)), Claim { at: at(5), address: LAN, other: None }, "{case}");
        }
        for (case, xml) in [
            ("no address", tcpip("2027-01-15T00:00:05Z", "", "02-00-00-AB-CD-EF")),
            // A number is an address where the DHCP client's `Address` holds it, and nowhere else.
            ("a number in the driver's", tcpip("2027-01-15T00:00:05Z", LAN_NUMBER, "02-00-00-AB-CD-EF")),
            ("no address in the DHCP client's", dhcp("2027-01-15T00:00:05Z", "")),
            ("no address, and a length", dhcp("2027-01-15T00:00:05Z", LAN_NUMBER).replace(&format!("<Data Name='Address'>{LAN_NUMBER}</Data>"), "")),
            ("no time", tcpip("", "192.0.2.10", "02-00-00-AB-CD-EF")),
            ("nothing", String::new()),
        ] {
            assert_eq!(claim_of_event(&xml), Told::Unreadable, "{case}");
        }
        for (case, mac) in [("none", ""), ("zeros", "00-00-00-00-00-00"), ("a group address", "01-00-5E-00-00-01")] {
            assert_eq!(read(&tcpip("2027-01-15T00:00:05Z", "192.0.2.10", mac)).other, None, "{case}");
        }
    }

    #[test]
    fn each_log_is_asked_for_its_conflicts_since_this_boot() {
        let since = "TimeCreated[@SystemTime>='2027-01-15T00:00:00Z']";
        for (log, parts) in [
            (Log::System, ["Provider[@Name='Tcpip']", "EventID=4198", "EventID=4199", since]),
            (Log::DhcpClient, ["Provider[@Name='Microsoft-Windows-Dhcp-Client']", "EventID=1005", since, since]),
        ] {
            let q = conflict_query(log, at(0));
            for part in parts {
                assert!(q.contains(part), "{part} in {q}");
            }
        }
        assert!(!conflict_query(Log::DhcpClient, at(0)).contains("Tcpip"));
    }

    /// The DHCP client's own log is read beside the System log, and one unread leaves the other read.
    #[test]
    fn a_leased_address_another_machine_uses_is_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let mut stack = fake(false, vec![]);
        stack.dhcp = vec![Ok(vec![dhcp("2027-01-15T00:00:05Z", LAN_NUMBER)])].into();
        let said = watch(&dir, stack).look(at(60));
        assert_eq!((said["on"].as_bool(), said["conflict"]["address"].as_str(), said["conflict"]["at"].as_str()), (Some(true), Some("192.0.2.10"), Some("2027-01-15T00:00:05Z")));

        let claim = || Ok(vec![tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF")]);
        let leased = || Ok(vec![dhcp("2027-01-15T00:00:05Z", LAN_NUMBER)]);
        for (case, system, client, mac) in [
            ("the DHCP client's log is shut", claim(), Err("the DHCP client's log is shut".to_string()), "02:00:00:ab:cd:ef"),
            ("the System log is shut", Err("the System log is shut".to_string()), leased(), "00:00:00:00:00:00"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let mut stack = fake(false, vec![system]);
            stack.dhcp = vec![client].into();
            let said = watch(&dir, stack).look(at(60));
            assert_eq!((said["on"].as_bool(), said["reason"].as_str(), said["conflict"]["otherMac"].as_str()), (Some(false), Some(case), Some(mac)));
        }
    }

    /// 4199 with 0.0.0.0: a machine that asked for an address and holds none. Nobody claims anything.
    #[test]
    fn an_event_that_names_no_address_of_anyone_is_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let nobody = tcpip("2027-01-15T00:00:05Z", "0.0.0.0", "02-00-00-AB-CD-EF");
        assert_eq!(claim_of_event(&nobody), Told::Nobody);
        assert_eq!(claim_of_event(&dhcp("2027-01-15T00:00:05Z", "0")), Told::Nobody);
        let real = tcpip("2027-01-15T00:01:05Z", "192.0.2.10", "02-00-00-AB-CD-EF");
        let mut w = watch(&dir, fake(false, vec![Ok(vec![nobody.clone()]), Ok(vec![nobody, real])]));
        let said = w.look(at(60));
        assert_eq!((said["on"].as_bool(), said["conflict"].is_null()), (Some(true), true), "{said}");
        let said = w.look(at(90));
        assert_eq!((said["on"].as_bool(), said["conflict"]["at"].as_str()), (Some(true), Some("2027-01-15T00:01:05Z")), "a claim beside it is read");
    }

    /// An event from before the clock was put right: once, however often it is read, and it holds no real one back.
    #[test]
    fn an_event_ahead_of_the_clock_is_recorded_once() {
        let dir = tempfile::tempdir().unwrap();
        let ahead = tcpip("2027-01-15T03:00:00Z", "192.0.2.10", "02-00-00-AB-CD-EF");
        let mut w = watch(&dir, fake(false, vec![]));
        let look = |w: &mut Watch<Fake>, minutes: u64, events: &[&String]| {
            w.stack.events.push_back(Ok(events.iter().map(|e| e.to_string()).collect()));
            w.look(at(minutes * 60))["conflict"]["at"].as_str().unwrap_or_default().to_string()
        };
        for minutes in [1, 2, 30, 170] {
            assert_eq!(look(&mut w, minutes, &[&ahead]), "2027-01-15T00:01:00Z", "{minutes} min");
        }
        // The next start of the supervisor reads the log back to the same boot.
        let mut w = watch(&dir, fake(false, vec![]));
        assert_eq!(look(&mut w, 171, &[&ahead]), "2027-01-15T00:01:00Z", "the next start");
        let real = tcpip("2027-01-15T02:56:00Z", "192.0.2.10", "02-00-00-AB-CD-EF");
        assert_eq!(look(&mut w, 177, &[&real, &ahead]), "2027-01-15T02:56:00Z", "a real one beside it");
        assert_eq!(look(&mut w, 200, &[&real, &ahead]), "2027-01-15T02:56:00Z", "the clock has passed it");
        let mut w = watch(&dir, fake(false, vec![]));
        assert_eq!(look(&mut w, 201, &[&real, &ahead]), "2027-01-15T02:56:00Z", "and a start after that");
        // Recorded at its own time, then the clock was set back behind it.
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![]));
        assert_eq!(look(&mut w, 181, &[&ahead]), "2027-01-15T03:00:00Z");
        assert_eq!(look(&mut w, 60, &[&ahead]), "2027-01-15T03:00:00Z", "the clock set back");
    }

    fn other_card(address: Ipv4Addr, duplicate: bool) -> Row {
        Row { address, interface: "Virtual".into(), duplicate, fixed: false, internet: false }
    }

    /// As on Linux: the address the tills are told, and no other of this machine's.
    #[test]
    fn only_the_servers_own_address_raises_the_alarm() {
        const VIRTUAL: Ipv4Addr = Ipv4Addr::new(192, 168, 56, 1);
        let claim = |address: &str| tcpip("2027-01-15T00:00:05Z", address, "02-00-00-AB-CD-EF");
        // An address this machine does not hold, and a second one of the same card.
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![Ok(vec![claim("172.20.0.9"), claim("192.168.56.1")])]));
        w.stack.rows = Ok(vec![row(false), other_card(VIRTUAL, false), Row { address: Ipv4Addr::new(192, 0, 2, 77), ..row(true) }]);
        let said = w.look(at(60));
        assert_eq!((said["on"].as_bool(), said["address"].as_str(), &said["conflict"]), (Some(true), Some("192.0.2.10"), &serde_json::Value::Null));
        // Another card's address is held by another machine, and this server's is claimed: the server's is said.
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![Ok(vec![]), Ok(vec![claim("192.0.2.10")])]));
        w.stack.rows = Ok(vec![other_card(VIRTUAL, true), row(false)]);
        assert!(w.look(at(60))["conflict"].is_null());
        assert_eq!(w.look(at(90))["conflict"]["address"], "192.0.2.10");
        // The internet is gone since: what was found on its card stays the server's, and another card's conflict its own.
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![]));
        w.look(at(60));
        w.stack.rows = Ok(vec![other_card(VIRTUAL, true), Row { internet: false, ..row(false) }]);
        for secs in [90, 120] {
            let said = w.look(at(secs));
            assert_eq!((said["address"].as_str(), &said["conflict"]), (Some("192.0.2.10"), &serde_json::Value::Null));
        }
    }

    /// Windows does not use an address another machine holds, so what the tills are told falls to another card's.
    #[test]
    fn the_servers_address_is_known_while_another_machine_holds_it() {
        const VIRTUAL: Ipv4Addr = Ipv4Addr::new(192, 168, 56, 1);
        // (case, looks before the conflict, whether the internet is then reached by its card, and by the other one)
        let cases = [("from the start", 0, true, false), ("while it runs", 1, true, false), ("while it runs, with no way out", 1, false, false), ("while it runs, the other card the way out", 1, false, true)];
        for (case, before, internet, other) in cases {
            let dir = tempfile::tempdir().unwrap();
            let mut w = watch(&dir, fake(false, vec![]));
            w.stack.rows = Ok(vec![other_card(VIRTUAL, false), row(false)]);
            for i in 0..before {
                assert!(w.look(at(30 * i))["conflict"].is_null(), "{case}");
            }
            w.stack.rows = Ok(vec![Row { internet: other, ..other_card(VIRTUAL, false) }, Row { internet, ..row(true) }]);
            w.stack.here = Some(VIRTUAL);
            for secs in [60, 90] {
                let said = w.look(at(secs));
                assert_eq!((said["address"].as_str(), said["conflict"]["address"].as_str()), (Some("192.0.2.10"), Some("192.0.2.10")), "{case}");
            }
        }
        // A lease given up for a conflict is gone from the table by the next look: its event is this server's still,
        // whichever card reaches the internet then. So it is at a start, while no card does.
        for (case, before, internet) in [("no way out", 1, false), ("the other card the way out", 1, true), ("a start with no way out", 0, false)] {
            let dir = tempfile::tempdir().unwrap();
            let mut w = watch(&dir, fake(false, vec![]));
            for _ in 0..before {
                w.look(at(0));
            }
            w.stack.rows = Ok(vec![Row { internet, ..other_card(VIRTUAL, false) }]);
            w.stack.here = Some(VIRTUAL);
            w.stack.dhcp = vec![Ok(vec![dhcp("2027-01-15T00:00:35Z", LAN_NUMBER)])].into();
            assert_eq!(w.look(at(60))["conflict"]["address"], "192.0.2.10", "{case}");
        }
        // One given up at the boot, for the address the server has now: over.
        let dir = tempfile::tempdir().unwrap();
        let mut stack = fake(false, vec![]);
        stack.dhcp = vec![Ok(vec![dhcp("2027-01-15T00:00:35Z", "151126208")])].into();
        assert!(watch(&dir, stack).look(at(60))["conflict"].is_null(), "192.0.2.9");
    }

    /// A leased address another machine holds, as a Windows 11 guest showed it (build 26200): about every 13.5 s no
    /// address, 169.254 (tentative, then in use), and the leased one Duplicate for some three seconds, once in use for
    /// a moment before Windows' own check had ended. No log names it. One conflict, at the server's address throughout.
    /// #1701: a fixed address found taken at a start. Windows does not take it back by itself, so the look says that it is
    /// not in use, for as long as that is so and no longer. A leased one says nothing of it.
    #[test]
    fn a_fixed_address_windows_does_not_use_is_said_for_as_long_as_it_does_not() {
        let refused = || Row { fixed: true, ..row(true) };
        let dir = tempfile::tempdir().unwrap();
        let mut stack = fake(false, vec![]);
        stack.here = None;
        stack.rows = Ok(vec![refused()]);
        let mut w = watch(&dir, stack);
        let (log, said) = logged(|| w.look(at(0)));
        assert_eq!((said["notUsed"].as_str(), said["conflict"]["address"].as_str()), (Some("192.0.2.10"), Some("192.0.2.10")));
        assert!(log.contains("restart this computer") && !log.contains("one or the other"), "{log}");
        // The other device named by the log is a new line; the same one is said once an hour.
        w.stack.events.push_back(Ok(vec![tcpip("2027-01-15T00:00:05Z", "192.0.2.10", "02-00-00-AB-CD-EF")]));
        let (log, _) = logged(|| w.look(at(30)));
        assert!(log.contains("02:00:00:ab:cd:ef") && log.contains("restart this computer"), "{log}");
        assert_eq!(logged(|| w.look(at(3600))).0, "");
        assert!(logged(|| w.look(at(3630))).0.contains("restart this computer"));

        // A table that cannot be read says nothing new: the address was refused at the last look that read it.
        w.stack.rows = Err("the table is shut".into());
        let said = w.look(at(3660));
        assert_eq!((said["on"].as_bool(), said["notUsed"].as_str()), (Some(false), Some("192.0.2.10")));
        // A log that cannot be read takes nothing from what the table says.
        w.stack.rows = Ok(vec![refused()]);
        w.stack.events.push_back(Err("the log is shut".into()));
        let said = w.look(at(3690));
        assert_eq!((said["on"].as_bool(), said["notUsed"].as_str()), (Some(false), Some("192.0.2.10")));

        // In use again: the record stays, and the advice goes.
        w.stack.rows = Ok(vec![Row { fixed: true, ..row(false) }]);
        let (log, said) = logged(|| w.look(at(3720)));
        assert!(said["notUsed"].is_null() && said["conflict"].is_object(), "{said}");
        assert!(log.contains("no longer refuses"), "{log}");
        // Refused anew within the hour: said at once.
        w.stack.rows = Ok(vec![refused()]);
        assert!(logged(|| w.look(at(3750))).0.contains("restart this computer"));

        // A leased one keeps its words, and so does another card's address.
        for (case, rows) in [("leased", vec![row(true)]), ("another card's", vec![row(false), Row { fixed: true, ..other_card(Ipv4Addr::new(192, 168, 56, 1), true) }])] {
            let dir = tempfile::tempdir().unwrap();
            let mut stack = fake(false, vec![]);
            stack.rows = Ok(rows);
            let mut w = watch(&dir, stack);
            let (log, said) = logged(|| w.look(at(0)));
            assert!(said["notUsed"].is_null() && !log.contains("restart this computer"), "{case}: {said} {log}");
            assert_eq!(log.contains("one or the other"), case == "leased", "{case}: {log}");
        }
    }

    /// What `f` writes in the log, and what it answers.
    fn logged<T>(f: impl FnOnce() -> T) -> (String, T) {
        #[derive(Clone, Default)]
        struct Kept(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Kept {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(b);
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let kept = Kept::default();
        let to = kept.clone();
        let subscriber = tracing_subscriber::fmt().with_ansi(false).with_writer(move || to.clone()).finish();
        let answer = tracing::subscriber::with_default(subscriber, f);
        let text = String::from_utf8(kept.0.lock().unwrap().clone()).unwrap();
        (text, answer)
    }

    #[test]
    fn a_leased_address_that_comes_and_goes_is_one_conflict() {
        const VIRTUAL: Ipv4Addr = Ipv4Addr::new(192, 168, 56, 1);
        let own = Row { address: Ipv4Addr::new(169, 254, 192, 200), ..row(false) };
        let phases = [vec![], vec![own.clone()], vec![own], vec![row(true)], vec![row(false)], vec![row(true)]];
        // (case, the other card's address, what the tills would be told while the lease is gone)
        for (case, other, told) in [("no other card", None, None), ("another card", Some(VIRTUAL), Some(VIRTUAL)), ("169.254 told", None, Some(Ipv4Addr::new(169, 254, 192, 200)))] {
            let dir = tempfile::tempdir().unwrap();
            let mut w = watch(&dir, fake(false, vec![]));
            let mut look = |rows: &[Row], secs: u64| {
                let mut rows = rows.to_vec();
                rows.extend(other.map(|a| other_card(a, false)));
                w.stack.here = if rows.contains(&row(false)) { Some(LAN) } else { told };
                w.stack.rows = Ok(rows);
                w.look(at(secs))
            };
            assert!(look(&[row(false)], 0)["conflict"].is_null(), "{case}");
            let first = look(&[row(true)], 30);
            assert_eq!(first["conflict"]["firstSeen"], "2027-01-15T00:00:30Z", "{case}");
            for i in 0..24usize {
                let said = look(&phases[i % phases.len()], 60 + 30 * i as u64);
                assert_eq!((said["on"].as_bool(), said["address"].as_str(), said["interface"].as_str()), (Some(true), Some("192.0.2.10"), Some("Ethernet")), "{case}, look {i}");
                assert_eq!((said["conflict"]["address"].as_str(), said["conflict"]["firstSeen"].as_str()), (Some("192.0.2.10"), Some("2027-01-15T00:00:30Z")), "{case}, look {i}");
            }
        }
    }

    /// The turns of that guest over 67.5 s, as read there: when, and the states of the leased address and of 169.254.
    const TURNS: [(f64, &str); 21] = [
        (0.0, "duplicate"),
        (3.05, "none"),
        (6.13, "tentative"),
        (10.71, "own"),
        (13.79, "duplicate"),
        (16.85, "none"),
        (19.91, "tentative"),
        (22.97, "own"),
        (26.04, "in use"),
        (27.58, "duplicate"),
        (29.12, "none"),
        (33.7, "tentative"),
        (36.77, "own"),
        (39.85, "duplicate"),
        (42.93, "none"),
        (47.53, "tentative"),
        (50.59, "own"),
        (53.66, "duplicate"),
        (56.74, "none"),
        (59.8, "tentative"),
        (64.44, "own"),
    ];
    const TURNS_END: f64 = 67.53;

    /// A start whose first looks find no LAN address in use takes a virtual card's as the server's. The conflict is said
    /// all the same, whenever in the turns of a lease the server starts, and for a fixed address whose check had not
    /// ended yet. Windows may name that card at first as the one the internet is reached by, or none.
    #[test]
    fn a_second_cards_address_taken_at_a_start_gives_way_to_the_conflict() {
        const VIRTUAL: Ipv4Addr = Ipv4Addr::new(172, 20, 16, 1);
        let own = Row { address: Ipv4Addr::new(169, 254, 192, 200), ..row(false) };
        let rows = |state: &str| match state {
            "duplicate" => vec![row(true)],
            "in use" => vec![row(false)],
            "tentative" | "own" => vec![own.clone()],
            _ => vec![],
        };
        // (which card Windows names, whether it is the server's after so many seconds; the latest the conflict may be said)
        for (named, server_after, said_by) in [("the server's", Some(0.0), 420.0), ("the other at first", Some(600.0), 1020.0), ("none", None, 420.0)] {
            for fixed in [true, false] {
                let mut missed = vec![];
                for start in 0..60 {
                    let dir = tempfile::tempdir().unwrap();
                    let mut w = watch(&dir, fake(false, vec![]));
                    let mut found = None;
                    let mut secs = 0.0;
                    while secs < 3600.0 {
                        let turn = (secs + f64::from(start) * TURNS_END / 60.0) % TURNS_END;
                        let state = match fixed {
                            true if secs <= f64::from(start) => "none",
                            true => "duplicate",
                            false => TURNS.iter().rev().find(|(from, _)| *from <= turn).unwrap().1,
                        };
                        let server_named = server_after.is_some_and(|after| secs >= after);
                        let mut now: Vec<Row> = rows(state).into_iter().map(|r| Row { internet: server_named, ..r }).collect();
                        now.push(Row { internet: server_after.is_some() && !server_named, ..other_card(VIRTUAL, false) });
                        w.stack.here = Some(if now.contains(&Row { internet: server_named, ..row(false) }) && (server_named || server_after.is_none()) { LAN } else { VIRTUAL });
                        w.stack.rows = Ok(now);
                        let said = w.look(at(0) + Duration::from_secs_f64(secs));
                        if !said["conflict"].is_null() {
                            assert_eq!((said["address"].as_str(), said["conflict"]["address"].as_str()), (Some("192.0.2.10"), Some("192.0.2.10")), "{named}, fixed {fixed}, start {start}");
                            found = Some(secs);
                            break;
                        }
                        secs += 30.1;
                    }
                    if found.is_none_or(|secs| secs > said_by) {
                        missed.push((start, found));
                    }
                }
                assert!(missed.is_empty(), "named: {named}, fixed {fixed}: {} of 60 starts missed: {missed:?}", missed.len());
            }
        }
    }

    /// It is over once the card has an address in use at two looks running, the same or another one; a card that stays
    /// without one is given up after a while, and another address another machine holds is the next conflict.
    #[test]
    fn a_conflict_that_is_over_gives_the_address_up() {
        const NEW: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 44);
        const VIRTUAL: Ipv4Addr = Ipv4Addr::new(192, 168, 56, 1);
        let renewed = Row { address: NEW, ..row(false) };
        let held = |dir: &tempfile::TempDir| {
            let mut w = watch(dir, fake(true, vec![]));
            w.stack.here = None;
            assert_eq!(w.look(at(0))["address"], "192.0.2.10");
            w
        };
        let dir = tempfile::tempdir().unwrap();
        let mut w = held(&dir);
        w.stack.rows = Ok(vec![renewed.clone()]);
        w.stack.here = Some(NEW);
        assert_eq!(w.look(at(30))["address"], "192.0.2.10", "in use for a moment proves nothing");
        assert_eq!(w.look(at(60))["address"], "192.0.2.44", "another lease");
        // Gone, and not back: the cable is out, or the server moved to another card.
        let dir = tempfile::tempdir().unwrap();
        let mut w = held(&dir);
        w.stack.rows = Ok(vec![other_card(VIRTUAL, false)]);
        w.stack.here = Some(VIRTUAL);
        assert_eq!(w.look(at(14 * 60))["address"], "192.0.2.10");
        let said = w.look(at(15 * 60));
        assert_eq!((said["address"].as_str(), said["conflict"]["at"].as_str()), (Some("192.168.56.1"), Some("2027-01-15T00:00:00Z")), "and not renewed meanwhile");
        // The next lease is another machine's too.
        let dir = tempfile::tempdir().unwrap();
        let mut w = held(&dir);
        w.stack.rows = Ok(vec![Row { duplicate: true, ..renewed }]);
        let said = w.look(at(30));
        assert_eq!((said["address"].as_str(), said["conflict"]["address"].as_str()), (Some("192.0.2.44"), Some("192.0.2.44")));
    }

    /// A look that hangs: said, since when, and the supervisor's stop never waits for it.
    #[test]
    fn a_look_that_hangs_is_said_and_holds_no_stop() {
        use std::sync::mpsc::channel;
        let dir = tempfile::tempdir().unwrap();
        let (word, gate) = channel();
        let mut stack = fake(false, vec![]);
        stack.gate = Some(gate);
        // #1701: at an address that does not come back by itself.
        stack.rows = Ok(vec![Row { fixed: true, ..row(true) }]);
        let w = watch(&dir, stack);
        let (say, said) = channel();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        // Dropped before the runtime if this fails: the look then ends, whatever thread it is on.
        let word = word;
        runtime.spawn(watching(w, Duration::from_millis(10), Duration::from_millis(300), move |v| {
            let _ = say.send(v);
        }));
        let next = || said.recv_timeout(Duration::from_secs(10)).expect("the status is said");
        word.send(()).unwrap();
        // This look and the word to it are held to the same 300 ms as the one that hangs: on a loaded machine it may be said overdue first.
        let answered = (0..2).map(|_| next()).find(|said| said["on"] == true);
        assert!(answered.is_some(), "a look that answers");
        let overdue = next();
        assert_eq!((&overdue["on"], &overdue["by"]), (&false.into(), &"windows".into()), "{overdue}");
        assert_eq!(overdue["notUsed"], "192.0.2.10", "what the look before it read of the address");
        let reason = overdue["reason"].as_str().unwrap();
        let since = reason.rsplit(' ').next().unwrap();
        assert!(time::OffsetDateTime::parse(since, &time::format_description::well_known::Rfc3339).is_ok(), "{reason}");
        word.send(()).unwrap();
        assert_eq!(next()["on"], true, "it answered after all");
        assert_eq!(next()["on"], false, "and hangs again");
        // The stop: main drops the runtime.
        let (stopped, stop) = channel();
        std::thread::spawn(move || {
            drop(runtime);
            let _ = stopped.send(());
        });
        assert!(stop.recv_timeout(Duration::from_secs(5)).is_ok(), "the stop waits for a look that hangs");
        // Its thread goes once Windows answers.
        drop(word);
    }

    #[test]
    fn a_quiet_network_is_watched_and_nothing_is_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![]));
        assert_eq!(w.look(at(60)), serde_json::json!({ "on": true, "by": "windows", "address": "192.0.2.10", "interface": "Ethernet", "conflict": null }));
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
    /// The minute between two writes is for an address that stays Duplicate: each event of a log is a conflict of its own.
    #[test]
    fn a_second_event_within_the_minute_is_recorded_at_its_own_time() {
        let dir = tempfile::tempdir().unwrap();
        let event = |time: &str| Ok(vec![tcpip(time, "192.0.2.10", "02-00-00-AB-CD-EF")]);
        let mut w = watch(&dir, fake(false, vec![event("2027-01-15T00:00:05Z"), event("2027-01-15T00:00:25Z")]));
        assert_eq!(w.look(at(10))["conflict"]["at"], "2027-01-15T00:00:05Z");
        assert_eq!(w.look(at(40))["conflict"]["at"], "2027-01-15T00:00:25Z");
    }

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
        assert_eq!(w.look(at(60)), serde_json::json!({ "on": false, "by": "windows", "reason": "the log is shut", "conflict": null }));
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

    /// A Windows without the DHCP client's own log: that part is said, the rest is looked at. Without a System log
    /// nothing is certain.
    #[test]
    fn a_windows_without_the_dhcp_clients_log_says_that_part_alone() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = watch(&dir, fake(false, vec![Ok(vec![]), Ok(vec![tcpip("2027-01-15T00:01:05Z", "192.0.2.10", "02-00-00-AB-CD-EF")])]));
        w.stack.without = Some(Log::DhcpClient);
        let part = "the DHCP client's log, which this Windows does not have";
        assert_eq!(w.look(at(60)), serde_json::json!({ "on": true, "by": "windows", "address": "192.0.2.10", "interface": "Ethernet", "conflict": null, "notLookedAt": part }));
        let said = w.look(at(90));
        assert_eq!((said["on"].as_bool(), said["conflict"]["address"].as_str(), said["notLookedAt"].as_str()), (Some(true), Some("192.0.2.10"), Some(part)));
        w.stack.rows = Err("the table is shut".into());
        let said = w.look(at(120));
        assert_eq!((said["on"].as_bool(), said["reason"].as_str(), said["notLookedAt"].as_str()), (Some(false), Some("the table is shut"), Some(part)));
        w.stack.rows = Ok(vec![row(false)]);
        w.stack.without = None;
        assert!(w.look(at(150)).get("notLookedAt").is_none(), "it is there now");
        w.stack.without = Some(Log::System);
        let said = w.look(at(180));
        assert_eq!((said["on"].as_bool(), said["reason"].as_str()), (Some(false), Some("Windows' System log is missing")));
    }

    /// Without a MAC only the time tells one conflict from the next: "since" goes on while the one before was not
    /// given up, over a start of the server too. Where the MAC is known it is the same machine again, as on Linux.
    #[test]
    fn a_conflict_without_a_mac_begins_anew_once_the_one_before_was_given_up() {
        for (case, minutes, restarted, first) in [
            ("within the while", 14, false, "2027-01-15T00:00:00Z"),
            ("within it, the server started again", 14, true, "2027-01-15T00:00:00Z"),
            ("given up", 15, false, "2027-01-15T00:15:00Z"),
            ("given up, the server started again", 15, true, "2027-01-15T00:15:00Z"),
        ] {
            for named in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let start = || {
                    let mut w = watch(&dir, fake(true, vec![]));
                    if named {
                        w.named.insert(LAN, THEIRS);
                    }
                    w
                };
                let mut w = start();
                w.stack.adverts = vec![copy_at(LAN, "another-start")];
                assert_eq!(w.look(at(0))["conflict"]["probableClone"], true);
                w.stack.adverts.clear();
                w.stack.rows = Ok(vec![row(false)]);
                w.look(at(30));
                if restarted {
                    w = start();
                }
                w.stack.rows = Ok(vec![row(true)]);
                let said = w.look(at(minutes * 60));
                let goes_on = named || minutes < 15;
                assert_eq!(said["conflict"]["firstSeen"], if named { "2027-01-15T00:00:00Z" } else { first }, "{case}, named {named}");
                assert_eq!(said["conflict"]["probableClone"], goes_on, "{case}, named {named}: what made it a copy goes with it");
            }
        }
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
