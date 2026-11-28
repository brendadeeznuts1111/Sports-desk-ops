/**
 * 32-bit wager handle packer for the zero-bloat SoA proof.
 *
 * Layout (MSB → LSB):
 *   [31:30] bridge   (2 bits, 0–3)
 *   [29:26] channel  (4 bits, 0–15)
 *   [25:20] flags    (6 bits)
 *   [19:0]  customer (20 bits, 0–1_048_575)
 *
 * This is the proof / demo packing used by evaluateLeanSoa.
 * It is NOT the OPEN_TRADES slotmap word (BridgeChannelPackedWord32).
 * Do not mix the two layouts.
 *
 * Pure static methods, no allocations, safe for hot paths.
 */

export type BridgeIdx = 0 | 1 | 2 | 3;
export type ChannelIdx = number; // 0–15

export interface UnpackedHandle {
  bridge: number;
  channel: number;
  flags: number;
  customer: number;
}

/** Pack and unpack the proof's 32-bit wager handle. */
export class WagerHandle {
  static readonly BRIDGE_SHIFT = 30;
  static readonly CHANNEL_SHIFT = 26;
  static readonly FLAGS_SHIFT = 20;

  static readonly BRIDGE_MASK = 0x3;
  static readonly CHANNEL_MASK = 0xf;
  static readonly FLAGS_MASK = 0x3f;
  static readonly CUST_MASK = 0xfffff;

  static readonly BRIDGE_MAX = 3;
  static readonly CHANNEL_MAX = 15;
  static readonly FLAGS_MAX = 0x3f;
  static readonly CUST_MAX = 0xfffff;

  /** Pack four fields into a single uint32. */
  static pack(
    bridge: number,
    channel: number,
    flags: number,
    customer: number,
  ): number {
    return (
      (((bridge & WagerHandle.BRIDGE_MASK) << WagerHandle.BRIDGE_SHIFT) |
        ((channel & WagerHandle.CHANNEL_MASK) << WagerHandle.CHANNEL_SHIFT) |
        ((flags & WagerHandle.FLAGS_MASK) << WagerHandle.FLAGS_SHIFT) |
        (customer & WagerHandle.CUST_MASK)) >>>
      0
    );
  }

  /** Unpack a uint32 handle. */
  static unpack(word: number): UnpackedHandle {
    const w = word >>> 0;
    return {
      bridge: (w >>> WagerHandle.BRIDGE_SHIFT) & WagerHandle.BRIDGE_MASK,
      channel: (w >>> WagerHandle.CHANNEL_SHIFT) & WagerHandle.CHANNEL_MASK,
      flags: (w >>> WagerHandle.FLAGS_SHIFT) & WagerHandle.FLAGS_MASK,
      customer: w & WagerHandle.CUST_MASK,
    };
  }
}

/** Pack four fields into a single uint32. */
export function packHandle(
  bridge: number,
  channel: number,
  flags: number,
  customer: number,
): number {
  return WagerHandle.pack(bridge, channel, flags, customer);
}

/** Unpack a uint32 handle. */
export function unpackHandle(word: number): UnpackedHandle {
  return WagerHandle.unpack(word);
}

/** Quick self-check (run with `bun bit-packer.ts`). */
if (import.meta.main) {
  const sample = packHandle(1, 2, 0b001011, 4182);
  const back = unpackHandle(sample);
  console.log("sample hex:", "0x" + sample.toString(16).padStart(8, "0"));
  console.log("unpacked:", back);
  console.assert(
    back.bridge === 1 && back.channel === 2 && back.customer === 4182,
  );
  console.log("bit-packer self-check ok");
}
