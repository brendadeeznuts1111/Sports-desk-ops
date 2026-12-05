/**
 * @file types/bun_dns.d.ts
 * @description The 15 `Bun.dns` functions the runtime owns and bun-types 1.4.5 does not declare.
 *
 * Signatures follow `node:dns/promises`. `resolve4` and `resolve6` are omitted: they are not
 * own functions on Bun 1.4.5. `./bin/dx bun` still reports this upstream gap as `dns-resolve`.
 */

declare module "bun" {
  namespace dns {
    interface ResolveOptions {
      ttl: boolean;
    }
    interface RecordWithTtl {
      address: string;
      ttl: number;
    }
    interface MxRecord {
      priority: number;
      exchange: string;
    }
    interface NaptrRecord {
      flags: string;
      service: string;
      regexp: string;
      replacement: string;
      order: number;
      preference: number;
    }
    interface SoaRecord {
      nsname: string;
      hostmaster: string;
      serial: number;
      refresh: number;
      retry: number;
      expire: number;
      minttl: number;
    }
    interface SrvRecord {
      priority: number;
      weight: number;
      port: number;
      name: string;
    }
    interface CaaRecord {
      critical: number;
      issue?: string | undefined;
      issuewild?: string | undefined;
      iodef?: string | undefined;
      contactemail?: string | undefined;
      contactphone?: string | undefined;
    }
    interface AnyRecord {
      type: string;
    }

    function getServers(): string[];
    function setServers(servers: readonly string[]): void;
    function lookupService(
      address: string,
      port: number,
    ): Promise<{ hostname: string; service: string }>;
    function resolve(hostname: string): Promise<string[]>;
    function resolve(
      hostname: string,
      rrtype: "A" | "AAAA" | "CNAME" | "NS" | "PTR",
    ): Promise<string[]>;
    function resolve(hostname: string, rrtype: "MX"): Promise<MxRecord[]>;
    function resolve(hostname: string, rrtype: "NAPTR"): Promise<NaptrRecord[]>;
    function resolve(hostname: string, rrtype: "SOA"): Promise<SoaRecord>;
    function resolve(hostname: string, rrtype: "SRV"): Promise<SrvRecord[]>;
    function resolve(hostname: string, rrtype: "TXT"): Promise<string[][]>;
    function resolve(hostname: string, rrtype: "CAA"): Promise<CaaRecord[]>;
    function resolve(hostname: string, rrtype: "ANY"): Promise<AnyRecord[]>;
    function resolveAny(hostname: string): Promise<AnyRecord[]>;
    function resolveCaa(hostname: string): Promise<CaaRecord[]>;
    function resolveCname(hostname: string): Promise<string[]>;
    function resolveMx(hostname: string): Promise<MxRecord[]>;
    function resolveNaptr(hostname: string): Promise<NaptrRecord[]>;
    function resolveNs(hostname: string): Promise<string[]>;
    function resolvePtr(hostname: string): Promise<string[]>;
    function resolveSoa(hostname: string): Promise<SoaRecord>;
    function resolveSrv(hostname: string): Promise<SrvRecord[]>;
    function resolveTxt(hostname: string): Promise<string[][]>;
    function reverse(ip: string): Promise<string[]>;
  }
}
