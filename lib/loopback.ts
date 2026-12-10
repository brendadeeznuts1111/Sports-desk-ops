/**
 * @file loopback.ts
 * @description The single fail-closed loopback policy. Every "is this the local machine?" decision
 * (TCP peer address, bind/endpoint hostname, `Host` header, `Origin` header) goes through here so no
 * call site grows its own parser.
 *
 * Fail-closed means anything that is not positively recognised as loopback is not loopback:
 * `null`, `undefined`, `""`, the unspecified addresses (`::`, `0.0.0.0`), malformed or out-of-range
 * octets, spoofed prefixes/suffixes (`127.0.0.1.evil.test`, `localhost.evil.test`), and
 * IPv4-mapped IPv6 whose embedded IPv4 is not in `127.0.0.0/8`. A missing peer address (a unix
 * socket listener, a synthetic `fetch()`) is therefore NOT local; the caller decides separately
 * how to treat that ingress.
 *
 * Modeled on `document-proxy` `src/runtime.ts` (exact peer address set, validated octets).
 */

/** The result of splitting an authority (`Host` header value) into host and optional port. */
type Authority = { readonly host: string; readonly port: string | null };

/** Static-only policy namespace; there is no state and no instances. */
export class LoopbackAddress {
  /** Dual-stack macOS/Linux can report IPv4 loopback as an IPv6 mapping. */
  static readonly PEER_ADDRESSES: ReadonlySet<string> = new Set([
    "127.0.0.1",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
  ]);

  /** Canonical IPv4 loopback literal for bind hosts and probe URLs. */
  static readonly IPV4 = "127.0.0.1";

  /** Canonical loopback hostname for browser/SSR URL fallbacks. */
  static readonly HOSTNAME = "localhost";

  private static readonly MAPPED_PREFIX = "::ffff:";

  private constructor() {}

  /**
   * Exact TCP peer address check, as reported by `server.requestIP()`. No trimming, no brackets,
   * no hostnames: a peer address is a socket fact, never a header (use `isHostname` for those).
   */
  static isPeer(address: string | null | undefined): boolean {
    if (typeof address !== "string" || address === "") return false;
    if (LoopbackAddress.PEER_ADDRESSES.has(address)) return true;
    if (LoopbackAddress.isIPv4(address)) return true;
    return LoopbackAddress.isMapped(address);
  }

  /**
   * Hostname or IP literal check for bind hosts and endpoint URLs: `localhost`, the whole
   * `127.0.0.0/8` family, `::1`, and IPv4-mapped loopback, optionally bracketed (`[::1]`, the form
   * `URL.hostname` yields) and with one trailing DNS root dot. Surrounding whitespace is tolerated
   * because the inputs are operator-typed flags and env values.
   */
  static isHostname(hostname: string | null | undefined): boolean {
    if (typeof hostname !== "string") return false;
    let host = hostname.trim().toLowerCase();
    if (host.endsWith(".")) host = host.slice(0, -1);
    if (host === "") return false;
    if (host.startsWith("[") || host.endsWith("]")) {
      if (!host.startsWith("[") || !host.endsWith("]")) return false;
      host = host.slice(1, -1);
      return host.includes(":") && LoopbackAddress.isIPv6(host);
    }
    if (host === "localhost") return true;
    if (LoopbackAddress.isIPv4(host)) return true;
    return host.includes(":") && LoopbackAddress.isIPv6(host);
  }

  /**
   * `Host` header check (`host`, `host:port`, `[v6]`, `[v6]:port`, bare `::1`). The port must be a
   * number in 1..65535 when present, and the host must itself pass `isHostname`.
   */
  static isHostHeader(hostHeader: string | null | undefined): boolean {
    if (typeof hostHeader !== "string") return false;
    const authority = LoopbackAddress.splitAuthority(hostHeader.trim());
    if (authority === null) return false;
    if (authority.port !== null && !LoopbackAddress.isPort(authority.port)) {
      return false;
    }
    return LoopbackAddress.isHostname(authority.host);
  }

  /** `Origin` header check: an `http:`/`https:` URL whose authority is loopback. */
  static isOrigin(origin: string | null | undefined): boolean {
    if (typeof origin !== "string" || origin === "") return false;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
      }
      return LoopbackAddress.isHostHeader(parsed.host);
    } catch {
      // ignore: malformed origin URL fails closed as non-loopback
      return false;
    }
  }

  /** Dotted quad with four canonical decimal octets (0-255, no leading zeros), first one `127`. */
  private static isIPv4(host: string): boolean {
    const parts = host.split(".");
    if (parts.length !== 4 || parts[0] !== "127") return false;
    for (const part of parts) {
      if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return false;
      if (Number(part) > 255) return false;
    }
    return true;
  }

  /** `::ffff:127.x.y.z` or the `::ffff:7fXX:XXXX` hex form a URL parser normalises it to. */
  private static isMapped(address: string): boolean {
    if (!address.startsWith(LoopbackAddress.MAPPED_PREFIX)) return false;
    const rest = address.slice(LoopbackAddress.MAPPED_PREFIX.length);
    if (LoopbackAddress.isIPv4(rest)) return true;
    const groups = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(rest);
    if (groups === null) return false;
    const high = Number.parseInt(groups[1] ?? "", 16);
    return high >= 0x7f00 && high <= 0x7fff;
  }

  /** IPv6 loopback forms only: `::1`, its expanded form, and IPv4-mapped `127.0.0.0/8`. */
  private static isIPv6(host: string): boolean {
    return (
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      LoopbackAddress.isMapped(host)
    );
  }

  /**
   * Port-range check for a parsed URL port (the numeric string `URL.port`
   * yields, `""` when absent): present ports must be in 1..65535, an absent
   * port is valid. Port 0 is unroutable and rejected.
   */
  static isValidPort(port: string | null | undefined): boolean {
    if (port === null || port === undefined || port === "") return true;
    return LoopbackAddress.isPort(port);
  }

  private static isPort(port: string): boolean {
    if (!/^\d{1,5}$/u.test(port)) return false;
    const value = Number(port);
    return value >= 1 && value <= 65_535;
  }

  /** Split `host[:port]` / `[v6][:port]`; a bare string with several colons is one IPv6 host. */
  private static splitAuthority(value: string): Authority | null {
    if (value === "") return null;
    if (value.startsWith("[")) {
      const close = value.indexOf("]");
      if (close < 0) return null;
      const suffix = value.slice(close + 1);
      if (suffix !== "" && !suffix.startsWith(":")) return null;
      return {
        host: value.slice(0, close + 1),
        port: suffix === "" ? null : suffix.slice(1),
      };
    }
    const first = value.indexOf(":");
    if (first < 0 || first !== value.lastIndexOf(":")) {
      return { host: value, port: null };
    }
    return { host: value.slice(0, first), port: value.slice(first + 1) };
  }
}
