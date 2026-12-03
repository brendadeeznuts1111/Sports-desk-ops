import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { asOrigin } from "./origin.ts";

describe("asOrigin", () => {
  test.each([
    ["https://example.com", "https://example.com"],
    ["http://example.com/", "http://example.com"],
    ["https://EXAMPLE.COM:443/", "https://example.com"],
    ["HTTP://EXAMPLE.COM:80", "http://example.com"],
    ["https://example.com:8443", "https://example.com:8443"],
    ["https://BÜCHER.example:8443", "https://xn--bcher-kva.example:8443"],
    ["https://xn--bcher-kva.example", "https://xn--bcher-kva.example"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000"],
    ["http://[::1]:3000/", "http://[::1]:3000"],
  ])("normalizes bare origin %s", (value, expected) => {
    const origin = asOrigin(value);
    expect(origin.origin).toBe(expected);
    expect(origin.pathname).toBe("/");
  });

  test.each([
    "https://example.com/private",
    "https://example.com/.",
    "https://example.com/%2e",
    "https://example.com//",
    "https://example.com?query=1",
    "https://example.com/?",
    "https://example.com#fragment",
    "https://example.com/#",
    "https://user:password@example.com",
    "https://example.com\\private",
    " https://example.com",
    "https://example.com\n",
    "https://example.com:65536",
    "https://xn--.example",
    "https://",
    "example.com",
    "//example.com",
    "",
    "null",
    "data:text/plain,hello",
    "mailto:operator@example.com",
    "javascript:void(0)",
    "blob:https://example.com/id",
    "file:///tmp/dashboard",
    "ftp://example.com",
  ])("rejects non-origin input %j", (value) => {
    expect(() => asOrigin(value)).toThrow(TypeError);
  });
});

test.each([
  [
    "https://example.com/private",
    "Expected a dashboard origin such as https://127.0.0.1:3000.",
  ],
  [
    "data:text/plain,hello",
    "Expected a dashboard origin such as https://127.0.0.1:3000.",
  ],
  ["http://example.com", "Use HTTPS or a loopback IP address for local HTTP."],
  ["http://localhost", "Use HTTPS or a loopback IP address for local HTTP."],
])("session CLI retains origin rejection for %s", async (origin, message) => {
  const command = fileURLToPath(
    new URL("../scripts/run_dashboard_session.ts", import.meta.url),
  );
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", command, "status", "--origin", origin],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code).toBe(2);
  expect(stdout).toBe("");
  expect(stderr.trim()).toBe(message);
});
