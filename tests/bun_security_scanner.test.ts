import { describe, expect, test } from "bun:test";

import {
  deduplicateSecurityAdvisories,
  evaluateSecurityAdvisories,
  findTyposquatMatch,
  isEditDistanceOne,
  type BunSecurityAdvisory,
  type SecurityScannerPolicy,
} from "../scripts/bun_security_scanner.ts";

describe("bun_security_scanner", () => {
  test("isEditDistanceOne detects substitution, insertion, and adjacent transposition", () => {
    expect(isEditDistanceOne("react", "reacx")).toBe(true);
    expect(isEditDistanceOne("react", "reacts")).toBe(true);
    expect(isEditDistanceOne("react", "raect")).toBe(true);
    expect(isEditDistanceOne("react", "react")).toBe(false);
    expect(isEditDistanceOne("react", "vue")).toBe(false);
  });

  test("findTyposquatMatch finds near-miss protected names and honours exceptions", () => {
    expect(findTyposquatMatch("raect", ["react"], new Set())).toBe("react");
    expect(
      findTyposquatMatch("raect", ["react"], new Set(["raect"])),
    ).toBeNull();
    expect(findTyposquatMatch("react", ["react"], new Set())).toBeNull();
  });

  test("deduplicateSecurityAdvisories collapses identical level/package/description", () => {
    const advisory: BunSecurityAdvisory = {
      level: "warn",
      package: "left-pad",
      url: null,
      description: "duplicate",
    };
    expect(deduplicateSecurityAdvisories([advisory, advisory])).toEqual([
      advisory,
    ]);
  });

  test("evaluateSecurityAdvisories reports blocked packages and typosquats", () => {
    const policy: SecurityScannerPolicy = {
      allowedTarballHosts: ["registry.npmjs.org"],
      blockedPackages: { "left-pad": { reason: "test block", url: null } },
      blockedVersions: {},
      protectedNames: ["react"],
      allowedTyposquatExceptions: [],
      policyFileLoaded: null,
      snapshotDeprecatedCount: 0,
    };
    const advisories = evaluateSecurityAdvisories(
      [
        { name: "left-pad", version: "1.0.0" },
        { name: "raect", version: "1.0.0" },
      ],
      policy,
    );
    expect(advisories.map((advisory) => advisory.package)).toContain(
      "left-pad",
    );
    expect(advisories.map((advisory) => advisory.package)).toContain("raect");
  });
});
