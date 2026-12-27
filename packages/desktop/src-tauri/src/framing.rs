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

/// Whose answer is this, on a Tremol, a Datecs or a Daisy? (#1664) `true` is this command's.
///
/// The rule and its reasons: `packages/fiscal/src/late-answers.ts`; the page's copy is
/// `ui-shared/src/composables/fiscalWhoseAnswer.ts`. ⚠ Change all three together. A frame counts only
/// when its checksum matches: anything else names no command.
fn named(request: &[u8], bytes: &[u8]) -> Vec<(bool, std::ops::Range<usize>)> {
    let mut out = Vec::new();
    let [stx, _, number, command, ..] = *request else { return out };
    let mut i = 0;
    while i < bytes.len() {
        let at = i;
        i += 1;
        if stx == PREAMBLE && bytes[at] == PREAMBLE {
            let Some(end) = bytes[at..].iter().position(|&b| b == TERMINATOR).map(|n| at + n) else { break };
            if end < at + 9 || bytes[end - 5] != POSTAMBLE || !isl_intact(&bytes[at + 1..end]) {
                continue;
            }
            out.push((bytes[at + 2] == number && bytes[at + 3] == command, at..end + 1));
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
            let own = match data {
                Some(d) => bytes[d + 2] == number && bytes[d + 3] == command,
                None => bytes[at + 1] == number,
            };
            out.push((own, at..end + 1));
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

/// What of `bytes` answers `request`, or `None` where nothing of it can be taken as its answer.
///
/// `in_doubt`: the command before it was given up, so an answer that names no command may be that one's.
fn answer_to(request: &[u8], bytes: &[u8], in_doubt: bool) -> Option<Vec<u8>> {
    let frames = named(request, bytes);
    if !in_doubt && frames.iter().all(|(own, _)| *own) {
        return Some(bytes.to_vec());
    }
    let own: Vec<u8> = frames.into_iter().filter(|(own, _)| *own).flat_map(|(_, at)| bytes[at].to_vec()).collect();
    (!own.is_empty()).then_some(own)
}

/// The pre-ISL heuristic, for Datecs and Tremol: stop at the terminator the manufacturer uses.
///
/// ⚠ Kept because the hub still speaks it — `createBridgePrinter` hands a Datecs or Tremol device
/// to a driver that sends no `protocol` field, and the relay that predates ISL framing answered
/// exactly this way. A native bridge that only understood ISL would work on an Eltrade and quietly
/// hang on everything else.
///
/// #1664: an answer that names an earlier command is dropped and the reading goes on ([`answer_to`]).
/// Handed over, a status the printer said late was taken as a Z's, and a Z it had refused was
/// recorded as printed.
pub struct HeuristicCollector {
    request: Vec<u8>,
    in_doubt: bool,
    buffer: Vec<u8>,
    done: Option<Collect>,
    /// Something came that names no command, while it could have been an earlier one's.
    pub unclear: bool,
}

impl HeuristicCollector {
    pub fn new(request: &[u8], in_doubt: bool) -> Self {
        Self { request: request.to_vec(), in_doubt, buffer: Vec::new(), done: None, unclear: false }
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
        match answer_to(&self.request, &self.buffer, self.in_doubt) {
            Some(answer) => {
                self.buffer = answer;
                let done = if nak { Collect::Nak } else { Collect::Frame };
                self.done = Some(done);
                done
            }
            None => {
                self.unclear |= named(&self.request, &self.buffer).is_empty();
                self.in_doubt = true;
                self.buffer.clear();
                Collect::More
            }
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
        let mut c = HeuristicCollector::new(&[], false);
        assert_eq!(c.push(&[0x01, 0x30, 0x31]), Collect::More);
        assert_eq!(c.push(&[0x32, TERMINATOR]), Collect::Frame);
        assert_eq!(c.bytes(), vec![0x01, 0x30, 0x31, 0x32, TERMINATOR]);
    }

    #[test]
    fn the_heuristic_stops_at_the_tremol_terminator() {
        let mut c = HeuristicCollector::new(&[], false);
        assert_eq!(c.push(&[0x02, 0x41, ETX_TREMOL]), Collect::Frame);
    }

    #[test]
    fn the_heuristic_returns_a_lone_nak_immediately() {
        let mut c = HeuristicCollector::new(&[], false);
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
        let (dz, dstatus) = (datecs(0x25, 0x65, false), datecs(0x24, 0x6a, false));
        let own = ack(0x25, 0x30);
        let lone = |f: Vec<u8>| [vec![ACK], f].concat();
        // The request, what came, whether the one before was given up, and the answer (`None`: dropped).
        type Row<'a> = (&'a str, &'a [u8], Vec<u8>, bool, Option<Vec<u8>>);
        let table: Vec<Row> = vec![
            ("its own ACK", &z, own.clone(), false, Some(own.clone())),
            ("its own ACK, in doubt", &z, own.clone(), true, Some(own.clone())),
            ("its own refusal, in doubt", &z, ack(0x25, 0x32), true, Some(ack(0x25, 0x32))),
            ("its own data", &status, data(0x24, 0x20), true, Some(data(0x24, 0x20))),
            ("its own ACK right before its data", &status, lone(data(0x24, 0x20)), true, Some(lone(data(0x24, 0x20)))),
            ("its own ACK frame and its data", &status, [ack(0x24, 0x30), data(0x24, 0x20)].concat(), true, Some([ack(0x24, 0x30), data(0x24, 0x20)].concat())),
            ("the ACK of another number", &z, ack(0x24, 0x30), false, None),
            ("the data of another number", &z, data(0x24, 0x20), false, None),
            ("the data of another number behind a lone ACK", &z, lone(data(0x24, 0x20)), false, None),
            ("the data of another command under its number", &z, data(0x25, 0x20), false, None),
            ("another one's, then its own", &z, [data(0x24, 0x20), own.clone()].concat(), false, Some(own.clone())),
            ("the end of another one's, then its own", &z, [vec![0x30, 0x32, 0x31, 0x0a], own.clone()].concat(), true, Some(own.clone())),
            ("the end of another one's", &z, vec![0x30, 0x32, 0x31, 0x0a], true, None),
            ("a lone ACK", &z, vec![ACK], false, Some(vec![ACK])),
            ("a lone ACK, in doubt", &z, vec![ACK], true, None),
            ("a NAK", &z, vec![NAK], false, Some(vec![NAK])),
            ("a NAK, in doubt", &z, vec![NAK], true, None),
            ("an ACK whose checksum is wrong", &z, spoilt(ack(0x24, 0x30)), false, Some(spoilt(ack(0x24, 0x30)))),
            ("an ACK whose checksum is wrong, in doubt", &z, spoilt(own.clone()), true, None),
            ("a Datecs's own", &dz, datecs(0x25, 0x65, true), true, Some(datecs(0x25, 0x65, true))),
            ("a Datecs's of another number", &dz, datecs(0x24, 0x6a, true), false, None),
            ("a Datecs's of another command under its number", &dz, datecs(0x25, 0x6a, true), false, None),
            ("a Datecs's of another number, then its own", &dz, [datecs(0x24, 0x6a, true), datecs(0x25, 0x65, true)].concat(), false, Some(datecs(0x25, 0x65, true))),
            ("a Datecs's NAK, in doubt", &dz, vec![NAK], true, None),
            ("a request too short to have a number", &[0x02], own.clone(), false, Some(own.clone())),
        ];
        for (name, request, came, in_doubt, answer) in table {
            assert_eq!(answer_to(request, &came, in_doubt), answer, "{name}");
        }
        assert_eq!(answer_to(&dstatus, &datecs(0x24, 0x6a, true), true), Some(datecs(0x24, 0x6a, true)));
    }

    #[test]
    fn the_reading_goes_on_past_an_earlier_commands_answer() {
        let mut c = HeuristicCollector::new(&data(0x25, 0x7c), false);
        assert_eq!(c.push(&data(0x24, 0x20)), Collect::More, "a status that came late is no answer to a Z");
        assert!(!c.unclear, "it says whose it is");
        assert_eq!(c.push(&[NAK]), Collect::More, "and behind it a NAK may be anybody's");
        assert!(c.unclear);
        let refused = ack(0x25, 0x32);
        assert_eq!(c.push(&refused[..3]), Collect::More);
        assert_eq!(c.push(&refused[3..]), Collect::Frame);
        assert_eq!(c.bytes(), refused);
    }

    #[test]
    fn a_nak_byte_inside_a_payload_is_not_a_rejection() {
        // ⚠ Only a NAK that is the WHOLE first read is a rejection. 0x15 is a perfectly ordinary
        // data byte, and treating it as a refusal mid-answer would abort a valid receipt.
        let mut c = HeuristicCollector::new(&[], false);
        assert_eq!(c.push(&[0x01, NAK, 0x32]), Collect::More);
        assert_eq!(c.push(&[TERMINATOR]), Collect::Frame);
        assert_eq!(c.bytes().len(), 4);
    }
}
