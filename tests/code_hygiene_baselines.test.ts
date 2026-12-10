import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildBaseline,
  compareRatchetBaseline,
  HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH,
  LOOPBACK_LITERALS_BASELINE_PATH,
  RAW_STRING_ID_FIELDS_BASELINE_PATH,
  type RatchetBaseline,
  scanHandwrittenVenueUnions,
  scanHardcodedLoopbackLiterals,
  scanRawStringIdFields,
  scanRepoHygieneMetrics,
  scanUnknownCasts,
  UNKNOWN_CAST_BASELINE_PATH,
} from "../scripts/check_code_hygiene_baselines.ts";

describe("code hygiene baseline scanners (unit)", () => {
  test("scanUnknownCasts detects `as unknown as` double assertions and ignores comments/strings/single casts", () => {
    const sample = `
      // comment mentioning x as unknown as Foo
      const text = "x as unknown as Bar";
      const ok1 = value as unknown;
      const ok2 = value as string;
      const bad1 = value as unknown as Record<string, number>;
      const bad2 = (value as unknown) as number;
    `;
    expect(scanUnknownCasts(sample, "lib/sample.ts")).toBe(2);
  });

  test("scanHardcodedLoopbackLiterals detects loopback string/template literals and ignores comments and non-loopback hosts", () => {
    const sample = `
      // comment mentioning http://127.0.0.1:4020 and localhost
      const remote = "https://desk.bookdeskops.com";
      const docSlug = "my-localhost-guide";
      const a = "127.0.0.1";
      const b = "http://localhost:4020/health";
      const c = \`http://[::1]:\${port}\`;
      const d = "::1";
      const e = "::ffff:127.0.0.1";
    `;
    expect(scanHardcodedLoopbackLiterals(sample, "lib/sample.ts")).toBe(5);
    expect(scanHardcodedLoopbackLiterals(sample, "lib/loopback.ts")).toBe(0);
  });

  test("scanRawStringIdFields detects camelCase *Id: string fields and ignores branded/numeric/non-Id fields", () => {
    const sample = `
      interface Row {
        readonly customerId: string;
        readonly agentId?: string;
        readonly ticketId: TicketIdentifier;
        readonly count: number;
        readonly id: string;
        readonly label: string;
      }
    `;
    expect(scanRawStringIdFields(sample, "lib/sample.ts")).toBe(2);
  });

  test("scanHandwrittenVenueUnions detects multi-venue literal unions and ignores the registry SSOT", () => {
    const sample = `
      type Bad1 = "kalshi" | "polymarket";
      type Bad2 = "polymarket" | "f402" | "kalshi";
      type OkSingle = ClobVenueId | "f402";
      type OkNonVenue = "yes" | "no";
    `;
    expect(scanHandwrittenVenueUnions(sample, "lib/sample.ts")).toBe(2);
    expect(
      scanHandwrittenVenueUnions(sample, "lib/domain_venue_registry.ts"),
    ).toBe(0);
  });

  test("compareRatchetBaseline fails on new files or per-file growth and passes on shrinkage", () => {
    const baseline = buildBaseline("as-unknown-as", {
      "lib/a.ts": 2,
      "lib/b.ts": 1,
    });

    // Exact match passes
    expect(
      compareRatchetBaseline(baseline, { "lib/a.ts": 2, "lib/b.ts": 1 }).ok,
    ).toBe(true);

    // Shrinkage passes
    const shrunk = compareRatchetBaseline(baseline, { "lib/a.ts": 1 });
    expect(shrunk.ok).toBe(true);
    expect(shrunk.improvements.length).toBe(2);

    // Per-file growth fails even if total decreased
    const grewOne = compareRatchetBaseline(baseline, { "lib/a.ts": 3 });
    expect(grewOne.ok).toBe(false);
    expect(grewOne.regressions[0]).toContain("lib/a.ts");

    // New file fails
    const newFile = compareRatchetBaseline(baseline, {
      "lib/a.ts": 2,
      "lib/b.ts": 1,
      "lib/c.ts": 1,
    });
    expect(newFile.ok).toBe(false);
    expect(newFile.regressions[0]).toContain("lib/c.ts");
  });
});

describe("code hygiene baselines (repo-wide ratchet)", () => {
  test("committed hygiene baselines pass with zero regressions", () => {
    const unknownBaseline = JSON.parse(
      readFileSync(UNKNOWN_CAST_BASELINE_PATH, "utf8"),
    ) as RatchetBaseline;
    const loopbackBaseline = JSON.parse(
      readFileSync(LOOPBACK_LITERALS_BASELINE_PATH, "utf8"),
    ) as RatchetBaseline;
    const rawIdBaseline = JSON.parse(
      readFileSync(RAW_STRING_ID_FIELDS_BASELINE_PATH, "utf8"),
    ) as RatchetBaseline;
    const venueUnionBaseline = JSON.parse(
      readFileSync(HANDWRITTEN_VENUE_UNIONS_BASELINE_PATH, "utf8"),
    ) as RatchetBaseline;

    expect(unknownBaseline.schemaVersion).toBe(1);
    expect(unknownBaseline.metric).toBe("as-unknown-as");
    expect(loopbackBaseline.schemaVersion).toBe(1);
    expect(loopbackBaseline.metric).toBe("hardcoded-loopback-literals");
    expect(rawIdBaseline.schemaVersion).toBe(1);
    expect(rawIdBaseline.metric).toBe("raw-string-id-fields");
    expect(venueUnionBaseline.schemaVersion).toBe(1);
    expect(venueUnionBaseline.metric).toBe("handwritten-venue-unions");

    const {
      unknownCasts,
      loopbackLiterals,
      rawStringIdFields,
      handwrittenVenueUnions,
    } = scanRepoHygieneMetrics();
    const unknownDiff = compareRatchetBaseline(unknownBaseline, unknownCasts);
    const loopbackDiff = compareRatchetBaseline(
      loopbackBaseline,
      loopbackLiterals,
    );
    const rawIdDiff = compareRatchetBaseline(rawIdBaseline, rawStringIdFields);
    const venueUnionDiff = compareRatchetBaseline(
      venueUnionBaseline,
      handwrittenVenueUnions,
    );

    expect(unknownDiff.regressions).toEqual([]);
    expect(unknownDiff.ok).toBe(true);
    expect(loopbackDiff.regressions).toEqual([]);
    expect(loopbackDiff.ok).toBe(true);
    expect(rawIdDiff.regressions).toEqual([]);
    expect(rawIdDiff.ok).toBe(true);
    expect(venueUnionDiff.regressions).toEqual([]);
    expect(venueUnionDiff.ok).toBe(true);
  }, 30_000);
});
