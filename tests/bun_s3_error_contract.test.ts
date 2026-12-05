/**
 * @file tests/bun_s3_error_contract.test.ts
 * @description Pins Bun's documented S3 error shape: local pre-flight checks expose the six
 * ERR_S3_* codes, and a service-side XML error arrives as an Error with name "S3Error".
 * The mock endpoint is localhost; no external S3 traffic.
 */

import { describe, expect, test } from "bun:test";
import {
  S3_ERROR_CODES,
  assertR2S3Endpoint,
  isS3Error,
  isS3ErrorCode,
} from "../lib/r2_s3_client.ts";

function capture(fn: () => unknown): unknown {
  try {
    return fn();
  } catch (error) {
    return error;
  }
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("Bun.S3Client — documented error codes", () => {
  test("the six ERR_S3_* codes are recognized", () => {
    for (const code of S3_ERROR_CODES) expect(isS3ErrorCode(code)).toBe(true);
    expect(S3_ERROR_CODES).toHaveLength(6);
  });

  test("missing credentials use ERR_S3_MISSING_CREDENTIALS", async () => {
    const presignError = capture(() =>
      new Bun.S3Client({} as never).presign("x"),
    ) as { code?: string };
    expect(presignError.code).toBe("ERR_S3_MISSING_CREDENTIALS");

    const writeError = (await captureRejection(
      new Bun.S3Client({} as never).write("x", "y"),
    )) as Error & { code?: string };
    expect(writeError.name).toBe("S3Error");
    expect(writeError.code).toBe("ERR_S3_MISSING_CREDENTIALS");
    expect(writeError).toBeInstanceOf(Error);
  });

  test("a missing bucket is ERR_S3_INVALID_PATH", () => {
    const client = new Bun.S3Client({
      accessKeyId: "a",
      secretAccessKey: "s",
    } as never);
    const error = capture(() => client.presign("x")) as { code?: string };
    expect(error.code).toBe("ERR_S3_INVALID_PATH");
  });

  test("the wrapper maps an invalid endpoint to ERR_S3_INVALID_ENDPOINT", () => {
    const error = capture(() => assertR2S3Endpoint("not-a-url")) as Error & {
      code?: string;
    };
    expect(error.code).toBe("ERR_S3_INVALID_ENDPOINT");
    expect(isS3Error(error)).toBe(true);
  });

  test("a service error arrives as an Error named S3Error", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Denied</Message></Error>',
          { status: 403, headers: { "content-type": "application/xml" } },
        );
      },
    });
    try {
      const client = new Bun.S3Client({
        bucket: "b",
        accessKeyId: "a",
        secretAccessKey: "s",
        endpoint: `http://127.0.0.1:${server.port}`,
      } as never);
      const error = (await captureRejection(
        client.file("x.txt").text(),
      )) as Error & { code?: string };
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe("S3Error");
      expect(error.code).toBe("AccessDenied");
      expect(error.message).toBe("Denied");
    } finally {
      await server.stop(true);
    }
  });
});
