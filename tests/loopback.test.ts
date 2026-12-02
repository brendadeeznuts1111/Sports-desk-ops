import { describe, expect, test } from "bun:test";
import { LoopbackAddress } from "../lib/loopback.ts";

describe("LoopbackAddress.isPeer", () => {
  test("accepts the exact loopback peer addresses", () => {
    for (const address of [
      "127.0.0.1",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(true);
    }
  });

  test("accepts the rest of 127.0.0.0/8 with canonical octets", () => {
    for (const address of [
      "127.0.0.2",
      "127.0.0.53",
      "127.1.2.3",
      "127.255.255.255",
      "::ffff:127.0.0.53",
      "::ffff:7f00:1",
      "::ffff:7fff:ffff",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(true);
    }
  });

  test("fails closed on a missing, empty or unspecified address", () => {
    for (const address of [
      null,
      undefined,
      "",
      " ",
      "::",
      "0.0.0.0",
      "0:0:0:0:0:0:0:0",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("fails closed on malformed or out-of-range octets", () => {
    for (const address of [
      "127.0.0.256",
      "127.0.0.-1",
      "127.256.0.1",
      "127.0.0",
      "127.0.0.1.1",
      "127.0.0.",
      ".127.0.0.1",
      "127.0.0.1/8",
      "127.0.0.0x1",
      "127.0.0.01",
      "127.0.0.1e0",
      "127.0.0.1 ",
      " 127.0.0.1",
      "127.0.0.1\n",
      "127.0.0.١",
      "127.1",
      "2130706433",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("fails closed on non-loopback peers and IPv4-mapped non-loopback", () => {
    for (const address of [
      "10.0.0.1",
      "192.168.1.92",
      "172.16.4.4",
      "203.0.113.7",
      "126.255.255.255",
      "128.0.0.1",
      "fe80::1",
      "::2",
      "::ffff:10.0.0.1",
      "::ffff:128.0.0.1",
      "::ffff:a00:1",
      "::ffff:7f00",
      "::ffff:",
      "::ffff:127.0.0.256",
      "::ffff:::ffff:127.0.0.1",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("is an exact socket-fact check: no hostnames, brackets, case or suffix tricks", () => {
    for (const address of [
      "localhost",
      "[::1]",
      "[::1]:4020",
      "127.0.0.1:4020",
      "::ffff:127.0.0.1 ",
      "::FFFF:127.0.0.1",
      "127.0.0.1.evil.test",
      "evil.test",
    ]) {
      expect(LoopbackAddress.isPeer(address)).toBe(false);
    }
  });

  test("fails closed on non-string input", () => {
    for (const value of [0, 127, {}, [], true, Symbol.iterator]) {
      expect(LoopbackAddress.isPeer(value as unknown as string)).toBe(false);
    }
  });

  test("never throws", () => {
    for (const address of ["\u0000", "\uD800", "::::", "[", "]", ":"]) {
      expect(() => LoopbackAddress.isPeer(address)).not.toThrow();
    }
  });
});

describe("LoopbackAddress.isHostname", () => {
  test("accepts localhost, the 127.0.0.0/8 family and ::1 in every spelling", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      " localhost ",
      "127.0.0.1",
      "127.0.0.9",
      "127.255.0.254",
      "127.0.0.1.",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "[0:0:0:0:0:0:0:1]",
      "::ffff:127.0.0.1",
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(true);
    }
  });

  test("fails closed on empty, missing and unspecified hosts", () => {
    for (const host of [
      null,
      undefined,
      "",
      " ",
      ".",
      "::",
      "[::]",
      "0.0.0.0",
      "[0.0.0.0]",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on malformed octets", () => {
    for (const host of [
      "127.0.0.256",
      "127.0.0.-1",
      "127.0.0",
      "127.0.0.1.1",
      "127.0.0.01",
      "127.0.0.x",
      "127.1",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on spoofed prefixes and suffixes", () => {
    for (const host of [
      "localhost.evil.test",
      "evil-localhost",
      "xlocalhost",
      "foo.localhost",
      "127.0.0.1.evil.test",
      "evil.test.127.0.0.1",
      "127.0.0.1@evil.test",
      "localhost@evil.test",
      "localhost..",
      "..localhost",
      "portal.example",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on non-loopback and half-bracketed hosts", () => {
    for (const host of [
      "10.0.0.1",
      "::ffff:10.0.0.1",
      "[::ffff:10.0.0.1]",
      "[::2]",
      "[::1",
      "::1]",
      "[[::1]]",
      "[localhost]",
      "[127.0.0.1]",
      "[]",
    ]) {
      expect(LoopbackAddress.isHostname(host)).toBe(false);
    }
  });

  test("fails closed on non-string input", () => {
    for (const value of [0, {}, [], false]) {
      expect(LoopbackAddress.isHostname(value as unknown as string)).toBe(
        false,
      );
    }
  });
});

describe("LoopbackAddress.isHostHeader", () => {
  test("accepts loopback hosts with and without a valid port", () => {
    for (const header of [
      "localhost",
      "localhost:4021",
      "127.0.0.1",
      "127.0.0.1:1",
      "127.0.0.1:65535",
      "127.0.0.2:8080",
      "[::1]",
      "[::1]:4021",
      "::1",
      " LocalHost:4021 ",
    ]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(true);
    }
  });

  test("fails closed on missing or empty headers", () => {
    for (const header of [null, undefined, "", " ", ":", ":4021"]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(false);
    }
  });

  test("fails closed on invalid ports", () => {
    for (const header of [
      "localhost:",
      "localhost:0",
      "localhost:65536",
      "localhost:99999",
      "localhost:123456",
      "localhost:-1",
      "localhost:abc",
      "localhost:80:80",
      "127.0.0.1:",
      "[::1]:",
      "[::1]:0",
      "[::1]:70000",
      "[::1]:x",
      "[::1]x",
      "[::1",
    ]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(false);
    }
  });

  test("fails closed on non-loopback, unspecified and spoofed hosts", () => {
    for (const header of [
      "0.0.0.0",
      "0.0.0.0:4021",
      "[::]:4021",
      "::",
      "evil.test",
      "evil.test:4021",
      "localhost.evil.test",
      "localhost.evil.test:4021",
      "127.0.0.1.evil.test:4021",
      "127.0.0.256:4021",
      "10.0.0.1:4021",
      "[::ffff:10.0.0.1]:4021",
      "localhost@evil.test",
    ]) {
      expect(LoopbackAddress.isHostHeader(header)).toBe(false);
    }
  });
});

describe("LoopbackAddress.isOrigin", () => {
  test("accepts http and https loopback origins", () => {
    for (const origin of [
      "http://localhost",
      "http://localhost:4021",
      "https://localhost:4021",
      "http://127.0.0.1:4021",
      "http://127.0.0.2:4021",
      "http://[::1]:4021",
      "https://[::1]",
      "http://LOCALHOST:4021/path?q=1",
    ]) {
      expect(LoopbackAddress.isOrigin(origin)).toBe(true);
    }
  });

  test("fails closed on missing, malformed and non-http origins", () => {
    for (const origin of [
      null,
      undefined,
      "",
      "null",
      "localhost",
      "//localhost",
      "file://localhost/etc",
      "ftp://localhost",
      "ws://localhost:4021",
      "chrome-extension://localhost",
      "not a url",
    ]) {
      expect(LoopbackAddress.isOrigin(origin)).toBe(false);
    }
  });

  test("fails closed on non-loopback and spoofed origins", () => {
    for (const origin of [
      "http://evil.test",
      "http://localhost.evil.test",
      "http://localhost@evil.test",
      "http://127.0.0.1@evil.test",
      "http://127.0.0.1.evil.test",
      "http://evil.test#@localhost",
      "http://evil.test/localhost",
      "http://0.0.0.0:4021",
      "http://[::]:4021",
      "http://10.0.0.1:4021",
      "http://[::ffff:10.0.0.1]:4021",
    ]) {
      expect(LoopbackAddress.isOrigin(origin)).toBe(false);
    }
  });
});

describe("LoopbackAddress", () => {
  test("exposes an immutable-by-contract exact peer address list", () => {
    expect([...LoopbackAddress.PEER_ADDRESSES].sort()).toEqual([
      "0:0:0:0:0:0:0:1",
      "127.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
    ]);
  });
});
