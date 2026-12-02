/**
 * `parseJunitSummary` reads `junit-report.xml` through `Bun.XML.parse` rather than a regex over
 * the first `<testsuites` tag, so a torn or malformed report is a named error (and a
 * `not_measured` tests check) instead of a measurement lifted out of broken XML.
 */
import { describe, expect, test } from "bun:test";

import {
  deriveTestsCheck,
  JunitXmlParseError,
  parseJunitSummary,
} from "../lib/dashboard_metrics.ts";

const NOW = new Date("2026-11-04T12:00:00.000Z");

describe("parseJunitSummary via Bun.XML.parse", () => {
  test("reads the bun reporter's root counters, including entity-escaped names", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun &amp; co" tests="7" assertions="11" failures="1" skipped="2" time="0.5">
  <testsuite name="a" tests="7" failures="1" skipped="2"><testcase name="&lt;x&gt;" /></testsuite>
</testsuites>`;
    expect(parseJunitSummary(xml)).toEqual({
      tests: 7,
      assertions: 11,
      failures: 1,
      skipped: 2,
    });
  });

  test("a <testsuites> that is not the document root is not the summary", () => {
    expect(
      parseJunitSummary('<report><testsuites tests="3" /></report>'),
    ).toBeNull();
  });

  test("an empty counter is not a measurement", () => {
    expect(parseJunitSummary('<testsuites tests="" />')).toBeNull();
  });

  test.each([
    ["torn write", '<testsuites tests="3" failures="0"><testsuite'],
    ["mismatched close", '<testsuites tests="3"><testsuite></testsuites>'],
    ["empty file", ""],
  ])("%s throws JunitXmlParseError", (_label, xml) => {
    let caught: unknown;
    try {
      parseJunitSummary(xml);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JunitXmlParseError);
    const error = caught as JunitXmlParseError;
    expect(error.name).toBe("JunitXmlParseError");
    expect(error.code).toBe("ERR_JUNIT_XML_MALFORMED");
    expect(error.cause).toBeInstanceOf(SyntaxError);
  });

  test("deriveTestsCheck maps malformed XML to not_measured, never a count", () => {
    const check = deriveTestsCheck(
      '<testsuites tests="99" failures="0"',
      new Date("2026-11-04T11:00:00.000Z"),
      NOW,
    );
    expect(check.status).toBe("not_measured");
    if (check.status === "not_measured") {
      expect(check.reason).toContain("malformed XML");
      expect(check.reason).toContain("ERR_JUNIT_XML_MALFORMED");
      expect(check.command).toContain("--reporter junit");
    }
  });
});
