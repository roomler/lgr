//! C18 — when is a fiscal device's answer complete? (FR-14.26)
//!
//! ⚠ **This is a deliberate port of the browser relay's framing**, not a new idea:
//! `packages/ui-shared/src/composables/fiscalIslResponse.ts` and the heuristic at the bottom of
//! `useFiscalBridge.ts`. The native bridge and the Web Serial relay must answer the hub
//! **identically**, because the hub's drivers (`packages/fiscal/src/isl-frame.ts`, `eltrade.ts`,
//! `tremol.ts`) are the same either way and have no idea which transport carried the bytes.
//!
//! ⚠ **The shell only finds frame boundaries, and whose answer a frame is** (#1664). It does not retry, does not
//! reorder, and does not interpret a status byte — all of that is the driver's business on the
//! hub (C18's trap 4: Eltrade REPLAYS a same-SEQ frame instead of executing it, so a transport
//! that helpfully resent one would silently turn a second sale into a repeat of the first).
//!
//! Pure, so every rule here is tested without a serial port or a socket.

use std::time::{Duration, Instant};

/// ISL answer: `<01><LEN><SEQ><CMD><DATA><04><STATUS×6><05><BCC×4><03>`
const PREAMBLE: u8 = 0x01;
const TERMINATOR: u8 = 0x03;
const POSTAMBLE: u8 = 0x05;
const NAK: u8 = 0x15;
/// The device is busy; it repeats this every 60 ms until the answer is ready.
const SYN: u8 = 0x16;

/// Tremol/Datecs terminate with LF rather than ETX.
const ETX_TREMOL: u8 = 0x0A;
const STX_TREMOL: u8 = 0x02;
const ACK: u8 = 0x06;

/// The shortest frame that can still carry `…<05><BCC×4><03>` and a readable SEQ.
const MIN_ISL_FRAME: usize = 17;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Collect {
    /// Still arriving — keep reading.
    More,
    /// A complete answer to THIS command.
    Frame,
    /// The device rejected our frame; the hub's driver resends it.
    Nak,
}

/// Collects an ISL answer, stopping at the frame carrying the SEQ of the command just written.
///
/// ⚠ **The SEQ match is the whole point.** A frame with another SEQ is a late answer to an
/// earlier command that timed out. Dropped here; handed back instead, it would answer the NEXT
/// command and every exchange after it would be one step behind — which on a till means a receipt
/// reporting the previous sale's total.
pub struct IslCollector {
    seq: u8,
    buffer: Vec<u8>,
    result: Option<Vec<u8>>,
    /// Bytes seen so far, SYN included — any byte at all means the device is alive.
    pub received: usize,
}

impl IslCollector {
    /// `seq` is the SEQ byte of the request frame, i.e. `frame[2]`.
    pub fn new(seq: u8) -> Self {
        Self { seq, buffer: Vec::new(), result: None, received: 0 }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Collect {
        if let Some(r) = &self.result {
            return if r.len() == 1 { Collect::Nak } else { Collect::Frame };
        }
        self.received += chunk.len();
        self.buffer.extend_from_slice(chunk);
        self.scan()
    }

    /// What to send back to the hub: the matching frame, or a lone NAK.
    ///
    /// ⚠ On a timeout this returns whatever is in the buffer, which may be nothing. The caller
    /// decides whether that is an error — this type never invents an answer.
    pub fn bytes(&self) -> Vec<u8> {
        self.result.clone().unwrap_or_else(|| self.buffer.clone())
    }

    fn scan(&mut self) -> Collect {
        let mut i = 0usize;
        let mut nak = false;

        while i < self.buffer.len() {
            let b = self.buffer[i];
            if b == SYN || b == NAK {
                if b == NAK {
                    nak = true;
                }
                i += 1;
                continue;
            }
            if b != PREAMBLE {
                i += 1;
                continue;
            }

            match self.buffer[i + 1..].iter().position(|&x| x == TERMINATOR) {
                None => {
                    // The frame is still arriving. Keep it, drop the noise before it.
                    self.buffer.drain(..i);
                    return Collect::More;
                }
                Some(offset) => {
                    let end = i + 1 + offset;
                    let frame = &self.buffer[i..=end];
                    if frame.len() >= MIN_ISL_FRAME
                        && frame[frame.len() - 6] == POSTAMBLE
                        && frame[2] == self.seq
                    {
                        self.result = Some(frame.to_vec());
                        return Collect::Frame;
                    }
                    // A stale answer or noise: discard it and keep reading.
                    i = end + 1;
                }
            }
        }

        self.buffer.clear();
        if nak {
            self.result = Some(vec![NAK]);
            return Collect::Nak;
        }
        Collect::More
    }
}

/// How long after a command was given up its answer may still come (#1664).
const DOUBT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Ack = 0,
    Data = 1,
}

/// One frame that names a command: its number, its command where it says one, and where it stands.
struct Named {
    kind: Kind,
    number: u8,
    command: Option<u8>,
    at: std::ops::Range<usize>,
}

impl Named {
    fn names(&self, number: u8, command: u8) -> bool {
        self.number == number && self.command.is_none_or(|c| c == command)
    }
}

/// The frames of `bytes` that name a command, as the make of `request` writes them. A frame counts
/// only when its checksum matches: anything else names no command, and is left out.
fn named(request: &[u8], bytes: &[u8]) -> Vec<Named> {
    let mut out = Vec::new();
    // Too short to have a number: nothing names it.
    let [stx, _, _, _, ..] = *request else { return out };
    let mut i = 0;
    while i < bytes.len() {
        let at = i;
        i += 1;
        if stx == PREAMBLE && bytes[at] == PREAMBLE {
            let Some(end) = bytes[at..].iter().position(|&b| b == TERMINATOR).map(|n| at + n) else { break };
            if end < at + 9 || bytes[end - 5] != POSTAMBLE || !isl_intact(&bytes[at + 1..end]) {
                continue;
            }
            out.push(Named { kind: Kind::Data, number: bytes[at + 2], command: Some(bytes[at + 3]), at: at..end + 1 });
            i = end + 1;
        } else if stx == STX_TREMOL && (bytes[at] == ACK || bytes[at] == STX_TREMOL) {
            // An ACK right before a data frame goes with it.
            let data = if bytes[at] == STX_TREMOL {
                Some(at)
            } else {
                (bytes.get(at + 1) == Some(&STX_TREMOL)).then_some(at + 1)
            };
            let Some(end) = bytes[at..].iter().position(|&b| b == ETX_TREMOL).map(|n| at + n) else { break };
            let shaped = data.map_or(end - at == 6, |d| end - d >= 6);
            if !shaped || !zfp_intact(&bytes[data.unwrap_or(at) + 1..end]) {
                continue;
            }
            out.push(match data {
                Some(d) => Named { kind: Kind::Data, number: bytes[d + 2], command: Some(bytes[d + 3]), at: at..end + 1 },
                None => Named { kind: Kind::Ack, number: bytes[at + 1], command: None, at: at..end + 1 },
            });
            i = end + 1;
        }
    }
    out
}

/// `<LEN>…<05><BCC×4>`: the sum up to the postamble, in four nibbles.
fn isl_intact(body: &[u8]) -> bool {
    let (covered, bcc) = body.split_at(body.len() - 4);
    let sum = covered.iter().fold(0u16, |s, &b| s.wrapping_add(u16::from(b)));
    (0..4).all(|k| u16::from(bcc[k]) == ((sum >> (12 - 4 * k)) & 0x0f) + 0x30)
}

/// `<…><CS×2>`: the XOR of what stands before them, in two nibbles.
fn zfp_intact(body: &[u8]) -> bool {
    let (covered, cs) = body.split_at(body.len() - 2);
    let xor = covered.iter().fold(0u8, |x, &b| x ^ b);
    cs[0] == (xor >> 4) + 0x30 && cs[1] == (xor & 0x0f) + 0x30
}

/// What the numbers in one kind of a device's frames have shown.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Right {
    NotOurs,
    #[default]
    Nothing,
    /// Right for the command with this number.
    Once(u8),
    /// Right for two commands, no wrong one between.
    Counts,
}

/// A command that was given up.
#[derive(Debug, Clone, PartialEq, Eq)]
struct GivenUp {
    number: u8,
    command: u8,
    at: Instant,
}

/// Whose answer is this, on a Tremol, a Datecs or a Daisy? (#1664) What is known of the numbers in one
/// device's answers, and the commands it was given up on since it last answered one.
///
/// The rule and its reasons: `packages/fiscal/src/late-answers.ts`; the page's copy is
/// `ui-shared/src/composables/fiscalWhoseAnswer.ts`. ⚠ Change all three together.
#[derive(Debug, Default)]
pub struct DeviceNumbers {
    /// By [`Kind`].
    right: [Right; 2],
    /// Commands in a row that heard only what was dropped.
    missed: u8,
    given_up: Vec<GivenUp>,
    /// The number and the command answered last: its data may still come behind its ACK frame.
    answered: Option<(u8, u8)>,
}

impl DeviceNumbers {
    /// Another device may stand on the line now: its numbers count for nothing yet. The commands
    /// given up stay, since a late answer can still come through the port opened anew.
    pub fn line_opened(&mut self) {
        self.all(Right::Nothing);
    }

    fn all(&mut self, right: Right) {
        self.right = [right; 2];
        self.missed = 0;
    }
}

/// One command, from its frame to its answer or the end of its budget.
struct Asked<'a> {
    number: u8,
    command: u8,
    request: Vec<u8>,
    numbers: &'a mut DeviceNumbers,
    /// Only a frame is taken that names this command, or one whose number counts for nothing.
    strict: bool,
    /// The commands whose answer may still come, and whether it came in this one's time.
    late: Vec<(GivenUp, bool)>,
    /// What was dropped, for the hub's log: a frame's number and command, in hex ("24 20", an ACK frame
    /// "24"), or "?" for what names nobody. Never what it said.
    dropped: Vec<String>,
}

impl<'a> Asked<'a> {
    fn new(request: &[u8], numbers: &'a mut DeviceNumbers) -> Self {
        numbers.given_up.retain(|c| c.at.elapsed() < DOUBT);
        let late: Vec<_> = numbers.given_up.iter().map(|c| (c.clone(), false)).collect();
        let byte = |i| request.get(i).copied().unwrap_or(0);
        Self {
            number: byte(2),
            command: byte(3),
            request: request.to_vec(),
            strict: !late.is_empty() && numbers.right.contains(&Right::Counts),
            numbers,
            late,
            dropped: Vec::new(),
        }
    }

    /// What of `bytes` is this command's answer, or `None`: dropped, and the wait goes on.
    fn take(&mut self, bytes: &[u8]) -> Option<Vec<u8>> {
        let frames = named(&self.request, bytes);
        let all = frames.len();
        let mut left = Vec::new();
        for frame in frames {
            if self.anothers(&frame) {
                let command = frame.command.map(|c| format!(" {c:02x}")).unwrap_or_default();
                self.drops(format!("{:02x}{command}", frame.number));
            } else {
                left.push(frame);
            }
        }
        self.strict |= left.len() < all;
        if self.strict && left.is_empty() {
            if all == 0 {
                self.drops("?".into());
            }
            return None;
        }
        // The device does one command after the other, so whatever came before this one is over.
        self.numbers.given_up.clear();
        self.numbers.missed = 0;
        self.numbers.answered = Some((self.number, self.command));
        Some(if self.strict { left.into_iter().flat_map(|f| bytes[f.at].to_vec()).collect() } else { bytes.to_vec() })
    }

    fn drops(&mut self, what: String) {
        // The bytes are looked at again with each piece that comes.
        if !self.dropped.contains(&what) {
            self.dropped.push(what);
        }
    }

    /// Whether this frame is another command's. Notes what it says of the device's numbers.
    fn anothers(&mut self, frame: &Named) -> bool {
        let right = &mut self.numbers.right[frame.kind as usize];
        let own = frame.names(self.number, self.command);
        let late = if own || *right == Right::NotOurs {
            None
        } else {
            self.late.iter_mut().find(|(c, _)| frame.names(c.number, c.command))
        };
        // ⚠ Told by its command too: a device that always says one number says the command it was asked.
        let again = self.numbers.answered.is_some_and(|(n, c)| frame.names(n, c));
        let rest = *right != Right::NotOurs && again && frame.command.is_some_and(|c| c != self.command);
        if !own && late.is_none() && !rest {
            // Another's answer is one that was given up on, or the last one said again. Where it can be
            // neither, the number is not ours after all.
            if *right == Right::Counts && (!self.late.is_empty() || again) {
                return true;
            }
            *right = Right::NotOurs;
            return false;
        }
        // Two commands: a device that always says one number is right once by chance.
        *right = match *right {
            Right::Counts => Right::Counts,
            Right::Once(n) if n != frame.number => Right::Counts,
            _ => Right::Once(frame.number),
        };
        if let Some((_, came)) = late {
            *came = true;
        }
        !own
    }

    /// The budget is over, or the line failed.
    fn gave_up(&mut self) {
        // An answer comes once: said again, that number is the device's habit.
        let numbers = &mut *self.numbers;
        numbers.given_up = self.late.iter().filter(|(_, came)| !came).map(|(c, _)| c.clone()).collect();
        numbers.given_up.push(GivenUp { number: self.number, command: self.command, at: Instant::now() });
        if !self.dropped.is_empty() {
            numbers.missed += 1;
            if numbers.missed == 2 {
                numbers.all(Right::NotOurs);
            }
        }
    }
}

/// The pre-ISL heuristic, for Datecs and Tremol: stop at the terminator the manufacturer uses.
///
/// ⚠ Kept because the hub still speaks it — `createBridgePrinter` hands a Datecs or Tremol device
/// to a driver that sends no `protocol` field, and the relay that predates ISL framing answered
/// exactly this way. A native bridge that only understood ISL would work on an Eltrade and quietly
/// hang on everything else.
///
/// #1664: an answer that names an earlier command is dropped and the reading goes on
/// ([`DeviceNumbers`]). Handed over, a status the printer said late was taken as a Z's, and a Z it had
/// refused was recorded as printed.
pub struct HeuristicCollector<'a> {
    asked: Asked<'a>,
    buffer: Vec<u8>,
    done: Option<Collect>,
}

impl<'a> HeuristicCollector<'a> {
    pub fn new(request: &[u8], numbers: &'a mut DeviceNumbers) -> Self {
        Self { asked: Asked::new(request, numbers), buffer: Vec::new(), done: None }
    }

    /// The budget is over, or the line failed.
    pub fn gave_up(&mut self) {
        self.asked.gave_up();
    }

    /// What was dropped (`Asked::dropped`), for the hub's log: nobody else hears of it.
    pub fn dropped(&self) -> &[String] {
        &self.asked.dropped
    }

    pub fn push(&mut self, chunk: &[u8]) -> Collect {
        if let Some(done) = self.done {
            return done;
        }
        // A bare NAK as the very first thing is the device rejecting the frame.
        let nak = self.buffer.is_empty() && chunk == [NAK];
        self.buffer.extend_from_slice(chunk);
        if !nak && !matches!(chunk.last(), Some(&TERMINATOR) | Some(&ETX_TREMOL)) {
            return Collect::More;
        }
        match self.asked.take(&self.buffer) {
            Some(answer) => {
                self.buffer = answer;
                let done = if nak { Collect::Nak } else { Collect::Frame };
                self.done = Some(done);
                done
            }
            None => Collect::More,
        }
    }

    pub fn bytes(&self) -> Vec<u8> {
        self.buffer.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a well-formed ISL answer with the given SEQ: 01 LEN SEQ CMD <data> 04 <6 status> 05
    /// <4 bcc> 03 — 17 bytes with one data byte, which is also the minimum this accepts.
    fn frame(seq: u8, data: &[u8]) -> Vec<u8> {
        let mut f = vec![PREAMBLE, 0x20, seq, 0x4a];
        f.extend_from_slice(data);
        f.push(0x04);
        f.extend_from_slice(&[0x80; 6]);
        f.push(POSTAMBLE);
        f.extend_from_slice(&[0x30; 4]);
        f.push(TERMINATOR);
        f
    }

    #[test]
    fn a_complete_answer_with_the_matching_seq_is_the_result() {
        let f = frame(0x21, b"OK");
        let mut c = IslCollector::new(0x21);
        assert_eq!(c.push(&f), Collect::Frame);
        assert_eq!(c.bytes(), f);
    }

    #[test]
    fn a_frame_split_across_reads_is_reassembled() {
        // Serial delivers whatever the driver buffered, which is rarely a whole frame.
        let f = frame(0x21, b"OK");
        let mut c = IslCollector::new(0x21);
        for chunk in f.chunks(3) {
            let _ = c.push(chunk);
        }
        assert_eq!(c.bytes(), f);
    }

    #[test]
    fn a_late_answer_to_an_earlier_command_is_dropped() {
        // ⚠ The rule that keeps a till from printing the previous sale's total. The stale frame
        // arrives FIRST and must not be returned.
        let stale = frame(0x20, b"OLD");
        let mine = frame(0x21, b"NEW");
        let mut c = IslCollector::new(0x21);

        assert_eq!(c.push(&stale), Collect::More, "another SEQ is not my answer");
        assert_eq!(c.push(&mine), Collect::Frame);
        assert_eq!(c.bytes(), mine);
    }

    #[test]
    fn syn_means_busy_and_is_not_an_answer() {
        let mut c = IslCollector::new(0x21);
        assert_eq!(c.push(&[SYN; 4]), Collect::More);
        assert!(c.received >= 4, "SYN still proves the device is alive");
        let f = frame(0x21, b"OK");
        assert_eq!(c.push(&f), Collect::Frame);
        assert_eq!(c.bytes(), f);
    }

    #[test]
    fn a_bare_nak_is_returned_at_once_so_the_driver_can_resend() {
        let mut c = IslCollector::new(0x21);
        assert_eq!(c.push(&[NAK]), Collect::Nak);
        assert_eq!(c.bytes(), vec![NAK]);
    }

    #[test]
    fn a_result_is_final_and_repeated_pushes_do_not_change_it() {
        let f = frame(0x21, b"OK");
        let mut c = IslCollector::new(0x21);
        assert_eq!(c.push(&f), Collect::Frame);
        // A device that keeps talking must not overwrite the answer already collected.
        assert_eq!(c.push(&frame(0x21, b"LATER")), Collect::Frame);
        assert_eq!(c.bytes(), f);
    }

    #[test]
    fn a_malformed_frame_is_discarded_rather_than_returned() {
        // Right SEQ, but too short to be an answer and with no postamble where one belongs.
        let mut c = IslCollector::new(0x21);
        assert_eq!(c.push(&[PREAMBLE, 0x20, 0x21, 0x4a, TERMINATOR]), Collect::More);
        let f = frame(0x21, b"OK");
        assert_eq!(c.push(&f), Collect::Frame);
        assert_eq!(c.bytes(), f);
    }

    #[test]
    fn noise_before_the_frame_is_skipped() {
        let f = frame(0x21, b"OK");
        let mut c = IslCollector::new(0x21);
        let mut stream = vec![0x00, 0xff, SYN];
        stream.extend_from_slice(&f);
        assert_eq!(c.push(&stream), Collect::Frame);
        assert_eq!(c.bytes(), f, "the answer, without the rubbish that preceded it");
    }

    #[test]
    fn an_incomplete_frame_keeps_only_itself_in_the_buffer() {
        // Otherwise a noisy line grows the buffer without bound across a long print.
        let mut c = IslCollector::new(0x21);
        assert_eq!(c.push(&[0x00; 64]), Collect::More);
        assert_eq!(c.push(&[PREAMBLE, 0x20, 0x21]), Collect::More);
        assert_eq!(c.bytes().len(), 3, "the leading noise was dropped");
    }

    #[test]
    fn seq_zero_is_a_real_seq() {
        // An off-by-one that treats 0 as "unset" would answer the wrong command exactly once per
        // SEQ wrap, which is the sort of thing that shows up as one bad receipt a month.
        let f = frame(0x00, b"OK");
        let mut c = IslCollector::new(0x00);
        assert_eq!(c.push(&f), Collect::Frame);
    }

    #[test]
    fn the_heuristic_stops_at_the_datecs_terminator() {
        let mut numbers = DeviceNumbers::default();
        let mut c = HeuristicCollector::new(&[], &mut numbers);
        assert_eq!(c.push(&[0x01, 0x30, 0x31]), Collect::More);
        assert_eq!(c.push(&[0x32, TERMINATOR]), Collect::Frame);
        assert_eq!(c.bytes(), vec![0x01, 0x30, 0x31, 0x32, TERMINATOR]);
    }

    #[test]
    fn the_heuristic_stops_at_the_tremol_terminator() {
        let mut numbers = DeviceNumbers::default();
        let mut c = HeuristicCollector::new(&[], &mut numbers);
        assert_eq!(c.push(&[0x02, 0x41, ETX_TREMOL]), Collect::Frame);
    }

    #[test]
    fn the_heuristic_returns_a_lone_nak_immediately() {
        let mut numbers = DeviceNumbers::default();
        let mut c = HeuristicCollector::new(&[], &mut numbers);
        assert_eq!(c.push(&[NAK]), Collect::Nak);
        assert_eq!(c.bytes(), vec![NAK]);
    }

    // ── Whose answer it is (#1664): the table of `unit/fiscal-late-answers.test.ts` ──

    fn zfp(body: &[u8]) -> Vec<u8> {
        let xor = body.iter().fold(0u8, |x, &b| x ^ b);
        [body, &[(xor >> 4) + 0x30, (xor & 0x0f) + 0x30, ETX_TREMOL]].concat()
    }
    fn ack(nbl: u8, ste2: u8) -> Vec<u8> {
        [vec![ACK], zfp(&[nbl, 0x30, ste2])].concat()
    }
    /// A Tremol's data frame, and a request.
    fn data(nbl: u8, cmd: u8) -> Vec<u8> {
        [vec![STX_TREMOL], zfp(&[0x24, nbl, cmd, b'x'])].concat()
    }
    fn datecs(seq: u8, cmd: u8, status: bool) -> Vec<u8> {
        let mut body = vec![0x2b, seq, cmd, b'7'];
        if status {
            body.extend_from_slice(&[0x04, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]);
        }
        body.push(POSTAMBLE);
        let sum: u16 = body.iter().map(|&b| u16::from(b)).sum();
        let bcc: Vec<u8> = [12, 8, 4, 0].iter().map(|s| ((sum >> s) & 0x0f) as u8 + 0x30).collect();
        [vec![PREAMBLE], body, bcc, vec![TERMINATOR]].concat()
    }
    fn spoilt(mut frame: Vec<u8>) -> Vec<u8> {
        let at = frame.len() - 2;
        frame[at] ^= 1;
        frame
    }

    #[test]
    fn whose_answer_it_is() {
        let (z, status) = (data(0x25, 0x7c), data(0x24, 0x20));
        let dz = datecs(0x25, 0x65, false);
        let own = ack(0x25, 0x30);
        let lone = |f: Vec<u8>| [vec![ACK], f].concat();
        // The request, what came, and what of it is the answer (`None`: dropped), from a device whose numbers
        // count and which was given up on a command before. ⚠ Without either, whatever comes is taken as it came.
        type Row<'a> = (&'a str, &'a [u8], Vec<u8>, Option<Vec<u8>>);
        let table: Vec<Row> = vec![
            ("its own ACK", &z, own.clone(), Some(own.clone())),
            ("its own refusal", &z, ack(0x25, 0x32), Some(ack(0x25, 0x32))),
            ("its own data", &status, data(0x24, 0x20), Some(data(0x24, 0x20))),
            ("its own ACK right before its data", &status, lone(data(0x24, 0x20)), Some(lone(data(0x24, 0x20)))),
            ("its own ACK frame and its data", &status, [ack(0x24, 0x30), data(0x24, 0x20)].concat(), Some([ack(0x24, 0x30), data(0x24, 0x20)].concat())),
            ("the ACK of another number", &z, ack(0x24, 0x30), None),
            ("the data of another number", &z, data(0x24, 0x20), None),
            ("the data of another number behind a lone ACK", &z, lone(data(0x24, 0x20)), None),
            ("the data of another command under its number", &z, data(0x25, 0x20), None),
            ("another one's, then its own", &z, [data(0x24, 0x20), own.clone()].concat(), Some(own.clone())),
            ("the end of another one's, then its own", &z, [vec![0x30, 0x32, 0x31, 0x0a], own.clone()].concat(), Some(own.clone())),
            ("the end of another one's", &z, vec![0x30, 0x32, 0x31, 0x0a], None),
            ("a lone ACK", &z, vec![ACK], None),
            ("a NAK", &z, vec![NAK], None),
            ("an ACK whose checksum is wrong", &z, spoilt(own.clone()), None),
            ("a Datecs's own", &dz, datecs(0x25, 0x65, true), Some(datecs(0x25, 0x65, true))),
            ("a Datecs's of another number", &dz, datecs(0x24, 0x6a, true), None),
            ("a Datecs's of another command under its number", &dz, datecs(0x25, 0x6a, true), None),
            ("a Datecs's of another number, then its own", &dz, [datecs(0x24, 0x6a, true), datecs(0x25, 0x65, true)].concat(), Some(datecs(0x25, 0x65, true))),
            ("a Datecs's NAK", &dz, vec![NAK], None),
            ("a Datecs's whose checksum is wrong", &dz, spoilt(datecs(0x25, 0x65, true)), None),
            ("a request too short to have a number", &[0x02], own.clone(), None),
        ];
        for (name, request, came, answer) in table {
            for (counts, silent) in [(true, true), (true, false), (false, true), (false, false)] {
                let mut numbers = if counts { proven(request[0] == PREAMBLE) } else { DeviceNumbers::default() };
                if silent {
                    ask(&mut numbers, &data(0x7e, 0x7c), &[]);
                }
                let expected = if counts && silent { answer.clone() } else { Some(came.clone()) };
                let got = ask(&mut numbers, request, std::slice::from_ref(&came));
                assert_eq!(got, expected, "{name}: counts {counts}, behind a silence {silent}");
            }
        }
    }

    /// One command from its frame to its end: the first piece that is its answer, or `None` where the budget ended.
    fn ask(numbers: &mut DeviceNumbers, request: &[u8], came: &[Vec<u8>]) -> Option<Vec<u8>> {
        let mut asked = Asked::new(request, numbers);
        let answer = came.iter().find_map(|piece| asked.take(piece));
        if answer.is_none() {
            asked.gave_up();
        }
        answer
    }

    /// A device that gave two commands their own number back, in each kind of frame.
    fn proven(isl: bool) -> DeviceNumbers {
        let mut numbers = DeviceNumbers::default();
        for n in [0x66, 0x67] {
            if isl {
                ask(&mut numbers, &datecs(n, 0x6a, false), &[datecs(n, 0x6a, true)]);
            } else {
                ask(&mut numbers, &data(n, 0x7c), &[ack(n, 0x30)]);
                ask(&mut numbers, &data(n, 0x20), &[data(n, 0x20)]);
            }
        }
        numbers
    }

    #[test]
    fn what_a_device_has_shown_of_its_numbers() {
        /// The table of `unit/fiscal-late-answers.test.ts`: a command, the pieces that came, and which of them is its answer.
        enum Step {
            Ask(Vec<u8>, Vec<Vec<u8>>, Option<usize>),
            /// Another device may be on the line.
            Opened,
            /// 2 minutes go by.
            Later,
        }
        use Step::{Ask, Later, Opened};
        let z = |n: u8| data(0x20 + n, 0x7c);
        let status = |n: u8| data(0x20 + n, 0x20);
        let ok = |n: u8| ack(0x20 + n, 0x30);
        let nak = || vec![NAK];
        let right = |n| Ask(z(n), vec![ok(n)], Some(0));
        let silence = |n| Ask(z(n), vec![], None);
        // A command answered with one piece, taken or dropped.
        let hears = |n, piece, taken: bool| Ask(z(n), vec![piece], taken.then_some(0));
        let table: Vec<(&str, Vec<Step>)> = vec![
            ("one number for every answer", vec![hears(1, ok(1), true), hears(2, ok(1), true), hears(3, ok(1), true), silence(4), hears(5, ok(1), true), hears(6, ok(1), true)]),
            ("one number for every answer, and it is the silent first command's: one command in doubt, no more", vec![silence(1), hears(2, ok(1), false), hears(3, ok(1), true), hears(4, ok(1), true)]),
            ("a late answer to the very first command", vec![silence(1), Ask(z(2), vec![ok(1), ok(2)], Some(1))]),
            ("a late answer, and a NAK behind it", vec![silence(1), Ask(z(2), vec![ok(1), nak()], None)]),
            ("an answer said again, once the numbers count", vec![right(1), right(2), Ask(z(3), vec![ok(2), ok(3)], Some(1))]),
            ("an ACK frame, and its data once the next command waits", vec![Ask(status(1), vec![ok(1)], Some(0)), Ask(z(2), vec![status(1), ok(2)], Some(1))]),
            ("one number in the frames with data, whatever the command", vec![Ask(status(1), vec![status(1)], Some(0)), hears(2, z(1), true)]),
            ("the same, the same command twice", vec![Ask(status(1), vec![status(1)], Some(0)), Ask(status(2), vec![status(1)], Some(0))]),
            ("right once is not enough", vec![right(1), hears(2, ok(1), true)]),
            ("right twice under one number is right once", vec![right(1), right(1), hears(2, ok(1), true)]),
            ("a wrong one between two right ones", vec![right(1), hears(2, ok(9), true), right(3), hears(4, ok(9), true)]),
            ("a wrong one, then a silence: the silent one's number is chance", vec![hears(1, ok(9), true), silence(2), hears(3, ok(2), true)]),
            ("ACK frames count, frames with data do not", vec![
                right(1),
                right(2),
                Ask(status(3), vec![status(0)], Some(0)),
                silence(4),
                Ask(z(5), vec![ok(9), ok(5)], Some(1)),
                silence(6),
                Ask(status(7), vec![status(0)], Some(0)),
            ]),
            ("a NAK behind a silence, where nothing counts", vec![silence(1), hears(2, nak(), true)]),
            ("a NAK behind a silence, where the numbers count: twice nobody's, then read as before", vec![
                right(1), right(2), silence(3), hears(4, nak(), false), hears(5, nak(), false), hears(6, nak(), true),
            ]),
            ("an answer between them starts that count again", vec![
                right(1), right(2), silence(3), hears(4, nak(), false), right(5), silence(6),
                hears(7, nak(), false), hears(8, nak(), false), hears(9, nak(), true),
            ]),
            ("an answered command ends the doubt", vec![right(1), right(2), silence(3), right(4), hears(5, nak(), true)]),
            ("2 minutes end the doubt", vec![right(1), right(2), silence(3), Later, hears(4, nak(), true)]),
            ("a printer that gives no number back in the place of one that did", vec![right(1), right(2), Opened, hears(3, ok(9), true)]),
            ("the same without the port opened anew: nobody was given up on, so whose else would it be", vec![
                right(1), right(2), hears(3, ok(9), true), hears(4, ok(9), true),
            ]),
            ("the same behind a silence: two commands in doubt, no more", vec![
                right(1), right(2), silence(3), hears(4, ok(9), false), hears(5, ok(9), false), hears(6, ok(9), true),
            ]),
            ("a wrong number on one command, and it has to be proven anew", vec![
                right(1), right(2), hears(3, ok(0), true), right(4), silence(5), hears(6, nak(), true),
            ]),
            ("the last answer said again, and nothing else: two commands in doubt, no more", vec![
                right(1), right(2), hears(3, ok(2), false), hears(4, ok(2), false), hears(5, ok(2), true),
            ]),
            ("a late answer through a port that was opened anew", vec![right(1), right(2), silence(3), Opened, Ask(z(4), vec![ok(3), ok(4)], Some(1))]),
        ];
        for (name, steps) in table {
            let mut numbers = DeviceNumbers::default();
            for (i, step) in steps.into_iter().enumerate() {
                match step {
                    Opened => numbers.line_opened(),
                    Later => numbers.given_up.iter_mut().for_each(|c| c.at = c.at.checked_sub(DOUBT).unwrap()),
                    Ask(request, came, which) => {
                        assert_eq!(ask(&mut numbers, &request, &came), which.map(|w| came[w].clone()), "{name}, step {i}")
                    }
                }
            }
        }
    }

    #[test]
    fn the_reading_goes_on_past_an_earlier_commands_answer() {
        let mut numbers = proven(false);
        assert_eq!(ask(&mut numbers, &data(0x24, 0x20), &[]), None);
        let mut c = HeuristicCollector::new(&data(0x25, 0x7c), &mut numbers);
        assert_eq!(c.push(&data(0x24, 0x20)), Collect::More, "a status that came late is no answer to a Z");
        assert_eq!(c.push(&[NAK]), Collect::More, "and behind it a NAK may be anybody's");
        let refused = ack(0x25, 0x32);
        assert_eq!(c.push(&refused[..3]), Collect::More);
        assert_eq!(c.push(&refused[3..]), Collect::Frame);
        assert_eq!(c.dropped(), ["24 20"], "once, however often the bytes were looked at");
        assert_eq!(c.bytes(), refused);
    }

    #[test]
    fn a_nak_byte_inside_a_payload_is_not_a_rejection() {
        // ⚠ Only a NAK that is the WHOLE first read is a rejection. 0x15 is a perfectly ordinary
        // data byte, and treating it as a refusal mid-answer would abort a valid receipt.
        let mut numbers = DeviceNumbers::default();
        let mut c = HeuristicCollector::new(&[], &mut numbers);
        assert_eq!(c.push(&[0x01, NAK, 0x32]), Collect::More);
        assert_eq!(c.push(&[TERMINATOR]), Collect::Frame);
        assert_eq!(c.bytes().len(), 4);
    }
}
