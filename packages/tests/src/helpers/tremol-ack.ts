/** A Tremol's ACK frame for the command in `frame`: its number, as a device gives it back (#1664), and the two status bytes. */
export function tremolAck(frame: Uint8Array, ste1 = 0x30, ste2 = 0x30): Buffer {
  const xor = frame[2] ^ ste1 ^ ste2
  return Buffer.from([0x06, frame[2], ste1, ste2, (xor >> 4) + 0x30, (xor & 0x0F) + 0x30, 0x0A])
}
