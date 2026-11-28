/**
 * Pack/unpack round trips, field bounds, and max values for the proof
 * wager handle. This layout is not the OPEN_TRADES slotmap word.
 */

import { describe, expect, test } from "bun:test";
import { WagerHandle, packHandle, unpackHandle } from "./bit-packer.ts";

describe("WagerHandle pack/unpack", () => {
  test("round trip preserves all fields", () => {
    const word = packHandle(1, 2, 0b001011, 4182);
    expect(unpackHandle(word)).toEqual({
      bridge: 1,
      channel: 2,
      flags: 0b001011,
      customer: 4182,
    });
    expect(WagerHandle.unpack(WagerHandle.pack(1, 2, 0b001011, 4182))).toEqual(
      unpackHandle(word),
    );
  });

  test("field bounds are masked (overflow bits dropped)", () => {
    const word = packHandle(0b111, 0b100000, 0b1000000, 0x100000);
    expect(unpackHandle(word)).toEqual({
      bridge: 0b11,
      channel: 0,
      flags: 0,
      customer: 0,
    });
  });

  test("max values for each field survive a round trip", () => {
    const word = packHandle(
      WagerHandle.BRIDGE_MAX,
      WagerHandle.CHANNEL_MAX,
      WagerHandle.FLAGS_MAX,
      WagerHandle.CUST_MAX,
    );
    expect(unpackHandle(word)).toEqual({
      bridge: 3,
      channel: 15,
      flags: 0x3f,
      customer: 0xfffff,
    });
    expect(word).toBe(0xffffffff);
  });

  test("zero handle unpacks to zeros", () => {
    expect(unpackHandle(0)).toEqual({
      bridge: 0,
      channel: 0,
      flags: 0,
      customer: 0,
    });
  });
});
