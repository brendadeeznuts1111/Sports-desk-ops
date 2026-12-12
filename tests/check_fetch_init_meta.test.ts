import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditContent } from "../bin/check-fetch-init.ts";

/**
 * Gate Integrity Meta-Test:
 * Verifies that bin/check-fetch-init.ts actually fails when violations are introduced.
 * Plants four deliberate violations:
 * 1. Lowercase HTTP method literal (`method: "post"`)
 * 2. BufferSource body without explicit Content-Type (`body: new Uint8Array([1, 2, 3])`)
 * 3. URL-embedded credentials ("https://" + "admin:secret123@" + "api.sportsdesk.internal/")
 * 4. Plain-object literal body (`body: { unstringified: true }`)
 */

describe("check-fetch-init gate integrity meta-test", () => {
  test("bin/check-fetch-init.ts detects all four violation classes and exits non-zero", async () => {
    // 1. Plant the violations in a non-test, non-doc path of a throwaway root
    const credUrl =
      "https://" + "adminUser:secretPass@" + "api.sportsdesk.internal/status";
    const dirtyContent = `
export async function violateFetchInvariants() {
  // Violation 1: Lowercase method literal
  const r1 = await fetch("https://api.sportsdesk.internal/test", {
    method: "post",
  });

  // Violation 2: BufferSource body without Content-Type
  const r2 = await fetch("https://api.sportsdesk.internal/upload", {
    method: "POST",
    body: new Uint8Array([1, 2, 3]),
  });

  // Violation 3: URL-embedded credentials
  const r3 = await fetch("${credUrl}");

  // Violation 4: Plain object literal without JSON.stringify
  const r4 = await fetch("https://api.sportsdesk.internal/mutate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: { unstringified: true },
  });

  return [r1, r2, r3, r4];
}
`;

    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(path.join(root, "lib/scratch.ts"), dirtyContent);

      // 2. Execute the repository gate with explicit env and timeout signal
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: {
            PATH: Bun.env.PATH ?? "",
            HOME: Bun.env.HOME ?? "",
          },
          signal: AbortSignal.timeout(15_000),
        },
      );

      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ]);

      // 3. Assert the gate FAILED (exit code 1)
      expect(exitCode).toBe(1);

      // 4. Assert all four specific violation classes were reported
      expect(stdout).toContain("Lowercase HTTP method 'post'");
      expect(stdout).toContain(
        "BufferSource body without explicit Content-Type",
      );
      expect(stdout).toContain("URL-embedded credentials found");
      expect(stdout).toContain("Plain object literal passed to body");
      expect(stderr).toContain("4 RequestInit violation(s)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a result object with a `body` field in a request-building file is not a request body", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(
        path.join(root, "services/handler.ts"),
        `export interface Result {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export async function readFromUpstream(url: string): Promise<Response> {
  return fetch(url);
}

export function httpResult(ok: boolean): Result {
  if (!ok) {
    return {
      status: 502,
      body: { success: false, error: "unavailable" },
    };
  }
  return { status: 200, body: { success: true } };
}
`,
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const [stdout, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.exited,
      ]);
      expect(stdout).not.toContain("Plain object literal passed to body");
      expect(exitCode).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a `body` option spec in a file that builds no request is not a request body", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(
        path.join(root, "scripts/cli.ts"),
        'import { parseArgs } from "node:util";\nparseArgs({ options: {\n    body: { type: "string" },\n  } });\n',
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const [stdout, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.exited,
      ]);
      expect(stdout).not.toContain("Plain object literal passed to body");
      expect(exitCode).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("detects Blob PUT, FormData with manual Content-Type, and untyped string/JSON body", async () => {
    const dirtyContent = `
export async function violateContentTypeInvariants() {
  // Violation 5: Blob directly on PUT
  const r5 = await fetch("https://r2.sportsdesk.internal/bucket/k", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: new Blob(["{}"], { type: "application/json" }),
  });

  // Violation 6: FormData with manual Content-Type
  const formData = new FormData();
  formData.append("a", "1");
  const r6 = await fetch("https://api.sportsdesk.internal/upload", {
    method: "POST",
    headers: { "Content-Type": "multipart/form-data" },
    body: formData,
  });

  // Violation 7: JSON.stringify body without explicit Content-Type
  const r7 = await fetch("https://api.sportsdesk.internal/events", {
    method: "POST",
    body: JSON.stringify({ ok: true }),
  });

  // Violation 8: Uint16Array BufferSource without Content-Type
  const r8 = await fetch("https://api.sportsdesk.internal/bin", {
    method: "POST",
    body: new Uint16Array([1, 2]),
  });

  return [r5, r6, r7, r8];
}
`;
    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(path.join(root, "lib/content_type_bad.ts"), dirtyContent);
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(1);
      expect(stdout).toContain("Blob passed directly to PUT body");
      expect(stdout).toContain("Manual Content-Type header on FormData");
      expect(stdout).toContain(
        "String/JSON body without explicit Content-Type",
      );
      expect(stdout).toContain(
        "BufferSource body without explicit Content-Type",
      );
      expect(stderr).toContain("4 RequestInit violation(s)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("detects R2 streaming body without UNSIGNED-PAYLOAD and allows UNSIGNED-PAYLOAD", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(
        path.join(root, "lib/r2_stream.ts"),
        `export async function badStream(file: ReturnType<typeof Bun.file>) {
  return fetch("https://acct.r2.cloudflarestorage.com/bucket/key", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: file.stream(),
    proxy: false,
  });
}

export async function allowedUnsignedStream(file: ReturnType<typeof Bun.file>) {
  return fetch("https://acct.r2.cloudflarestorage.com/bucket/key", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
    },
    body: file.stream(),
    proxy: false,
  });
}
`,
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(1);
      expect(stdout).toContain(
        "Streaming body on R2 request without UNSIGNED-PAYLOAD",
      );
      expect(stderr).toContain("1 RequestInit violation(s)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("surfaces dynamic-init blind spots explicitly and inspects new Headers({...})", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(
        path.join(root, "lib/blind_spots.ts"),
        `export async function dynamicCases(url: string, init: RequestInit, base: RequestInit, cond: boolean) {
  const a: RequestInit = { method: "POST" };
  const b: RequestInit = { method: "GET" };
  const makeInit = (): RequestInit => ({ method: "POST" });

  // 1. Variable init -> counted as skipped (dynamic init)
  await fetch(url, init);
  // 2. Spread init -> counted as skipped (dynamic init)
  await fetch(url, { ...base, body: "x" });
  // 3. Ternary init -> counted as skipped (dynamic init)
  await fetch(url, cond ? a : b);
  // 4. Function-call init -> counted as skipped (dynamic init)
  await fetch(url, makeInit());
  // 5. Explicit new Headers({ "Content-Type": ... }) -> inspected and accepted
  await fetch(url, {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json" }),
    body: JSON.stringify({ ok: true }),
  });
}
`,
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ]);
      // Spread `{ ...base, body: "x" }` is flagged for untyped string body, `new Headers(...)` is
      // inspected and accepted, and all 4 dynamic/spread sites are visibly counted.
      expect(stdout).toContain(
        "Line 9: String/JSON body without explicit Content-Type",
      );
      expect(stdout).not.toContain("Line 18:");
      expect(stderr).toContain("4 skipped dynamic init");
      expect(exitCode).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("enforces R2 proxy: false, forbids s3:// with r2_s3_client, inspects new Request(), and warns on Connection: close / keepalive: false", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(
        path.join(root, "lib/r2_policy_bad.ts"),
        `import { R2S3Client } from "./r2_s3_client.ts";

export async function badR2Calls(r2Endpoint: string) {
  // Missing proxy: false
  await fetch(r2Endpoint, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: new Uint8Array([1]),
  });

  // Forbidden s3:// fetch in module using r2_s3_client
  await fetch("s3://sportsdesk-ops-reports/k.json");

  // new Request() with untyped string body (caught by RequestInit window)
  await fetch(new Request("https://api.sportsdesk.internal/x", {
    method: "POST",
    body: "hello",
  }));

  // Non-mitigation warnings: Connection: close & keepalive: false
  await fetch("https://api.sportsdesk.internal/y", {
    method: "POST",
    headers: { "content-type": "application/json", Connection: "close" },
    keepalive: false,
    body: JSON.stringify({ ok: true }),
  });
}
`,
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(1);
      expect(stdout).toContain("R2 fetch/doFetch call missing `proxy: false`");
      expect(stdout).toContain('fetch("s3:" + "//...") is forbidden');
      expect(stdout).toContain(
        "String/JSON body without explicit Content-Type",
      );
      expect(stderr).toContain(
        "Connection close / keepalive false is not a reliable keep-alive",
      );
      expect(stderr).toContain("3 RequestInit violation(s)");
      expect(stderr).toContain("2 warning(s)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a comment, a string, and a local fetch helper are not request inits", () => {
    const source = `
      // method: "post"
      // body: new Uint8Array([1])
      // fetch("s3://bucket/key")
      const note = 'method: "post"; body: { unstringified: true }; fetch("s3://bucket/key")';
      function fetch(input: string): string {
        return input;
      }
      export async function ok(url: string): Promise<Response> {
        return globalThis.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true }),
        });
      }
    `;
    const result = auditContent(source, "lib/not_a_request.ts");
    expect(result.violations).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.fetchCount).toBe(1);
  });

  test("detects weak ETags in If-Match and virtualHostedStyle: true on Bun.S3Client", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "check-fetch-init-"));
    try {
      await Bun.write(
        path.join(root, "lib/s3_write_bad.ts"),
        `export async function badS3Writes(url: string) {
  const s3 = new Bun.S3Client({
    bucket: "b",
    endpoint: "https://acct.r2.cloudflarestorage.com",
    virtualHostedStyle: true,
  });
  await fetch(url, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "If-Match": 'W/"abc"',
    },
    body: JSON.stringify({ ok: true }),
  });
  return s3;
}
`,
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../bin/check-fetch-init.ts"),
          root,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        proc.stdout.text(),
        proc.stderr.text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(1);
      expect(stdout).toContain('Weak ETag (W/"...") forbidden');
      expect(stdout).toContain("virtualHostedStyle: true");
      expect(stderr).toContain("2 RequestInit violation(s)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
