/**
 * `lib/launchd_plist.ts` reads property lists through `Bun.XML.parse`, and the repo's launchd
 * templates must be well-formed XML for it (and launchd) to read them. The templates once
 * carried CLI flags inside `<!-- … -->` comments; `--` is not allowed there, so a strict parser
 * refused all three.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

import { parseLaunchdPlist, PlistXmlParseError } from "../lib/launchd_plist.ts";

const ROOT = join(import.meta.dir, "..");
const TEMPLATES = [
  ...new Glob("infra/launchd/*.plist").scanSync({ cwd: ROOT }),
].sort();

const plist = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}</dict></plist>`;

describe("parseLaunchdPlist", () => {
  test("decodes every plist value type in document order", () => {
    const dict = parseLaunchdPlist(
      plist(`
  <key>Label</key><string>agent.example</string>
  <key>WorkingDirectory</key><string>/srv/a &amp; b</string>
  <key>StartInterval</key><integer>300</integer>
  <key>Nice</key><integer>-5</integer>
  <key>Ratio</key><real>0.25</real>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>Stamp</key><date>2026-12-02T15:00:00Z</date>
  <key>Blob</key><data>aGk=</data>
  <key>ProgramArguments</key><array><string>bun</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict><key>TZ</key><string>UTC</string></dict>`),
    );
    expect(dict).toEqual({
      Label: "agent.example",
      WorkingDirectory: "/srv/a & b",
      StartInterval: 300,
      Nice: -5,
      Ratio: 0.25,
      RunAtLoad: true,
      KeepAlive: false,
      Stamp: new Date("2026-12-02T15:00:00Z"),
      Blob: new Uint8Array([104, 105]),
      ProgramArguments: ["bun", "run"],
      EnvironmentVariables: { TZ: "UTC" },
    });
  });

  test("accepts bytes as well as strings", () => {
    const bytes = new TextEncoder().encode(
      plist("<key>Label</key><string>x</string>"),
    );
    expect(parseLaunchdPlist(bytes)).toEqual({ Label: "x" });
  });

  test.each([
    ["truncated element", plist("<key>A</key><string>x").slice(0, -14)],
    ["'--' inside a comment", plist("<!-- run with --flag -->")],
    ["not a plist root", "<dict><key>A</key><true/></dict>"],
    ["no top-level dict", '<plist version="1.0"><array/></plist>'],
    ["key without a value", plist("<key>A</key>")],
    ["value without a key", plist("<string>x</string>")],
    ["non-integer <integer>", plist("<key>A</key><integer>1.5</integer>")],
    ["non-numeric <real>", plist("<key>A</key><real>abc</real>")],
    ["invalid <date>", plist("<key>A</key><date>yesterday</date>")],
    ["unknown value element", plist("<key>A</key><blob/>")],
    ["empty document", ""],
  ])("%s throws PlistXmlParseError", (_label, xml) => {
    let caught: unknown;
    try {
      parseLaunchdPlist(xml);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PlistXmlParseError);
    const error = caught as PlistXmlParseError;
    expect(error.name).toBe("PlistXmlParseError");
    expect(error.code).toBe("ERR_PLIST_XML_MALFORMED");
    expect(error.message).toStartWith("ERR_PLIST_XML_MALFORMED: ");
  });

  test("a Bun.XML syntax failure keeps the SyntaxError as its cause", () => {
    try {
      parseLaunchdPlist("<plist><dict></plist>");
      throw new Error("expected a throw");
    } catch (err) {
      expect(err).toBeInstanceOf(PlistXmlParseError);
      expect((err as Error).cause).toBeInstanceOf(SyntaxError);
    }
  });
});

const SESSION_REFRESH_SHARED_LABEL =
  "com.bookdeskops.sportsdesk.session-refresh";
const SESSION_REFRESH_VARIANTS = new Set([
  `${SESSION_REFRESH_SHARED_LABEL}.plist`,
  `${SESSION_REFRESH_SHARED_LABEL}.env.plist`,
  `${SESSION_REFRESH_SHARED_LABEL}.op.plist`,
]);

function expectedTemplateLabel(file: string): string {
  // The three session-refresh templates (.plist, .env.plist, .op.plist) are
  // mutually exclusive install targets that intentionally share one Label.
  if (SESSION_REFRESH_VARIANTS.has(file)) return SESSION_REFRESH_SHARED_LABEL;
  return file.replace(/\.plist$/, "");
}

describe("infra/launchd templates", () => {
  test("the repo ships launchd templates", () => {
    expect(TEMPLATES.length).toBeGreaterThan(0);
  });

  test.each(TEMPLATES)(
    "%s is well-formed XML with the agent keys the doctor reads",
    async (rel) => {
      const dict = parseLaunchdPlist(await Bun.file(join(ROOT, rel)).text());
      const file = rel.split("/").pop()!;
      expect(dict["Label"]).toBe(expectedTemplateLabel(file));
      expect(typeof dict["WorkingDirectory"]).toBe("string");
      expect(dict["RunAtLoad"]).toBe(true);
      expect(Array.isArray(dict["ProgramArguments"])).toBe(true);
      const interval = dict["StartInterval"];
      if (interval !== undefined) {
        expect(Number.isSafeInteger(interval)).toBe(true);
      }
    },
  );
});
