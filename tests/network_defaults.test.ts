import { describe, expect, test } from "bun:test";

import {
  DEFAULT_APP_PORT,
  DEFAULT_LOOPBACK_ORIGIN,
  isValidTcpPort,
  LOOPBACK_IPV4,
  resolvePortFromEnv,
  TCP_PORT_MAX,
  TCP_PORT_MIN,
} from "../packages/contracts/src/network_defaults.ts";

describe("network_defaults", () => {
  test("documents the default local app bind", () => {
    expect(DEFAULT_APP_PORT).toBe(3000);
    expect(DEFAULT_LOOPBACK_ORIGIN).toBe(
      `http://${LOOPBACK_IPV4}:${DEFAULT_APP_PORT}`,
    );
    expect(isValidTcpPort(TCP_PORT_MIN)).toBe(true);
    expect(isValidTcpPort(TCP_PORT_MAX)).toBe(true);
    expect(isValidTcpPort(0)).toBe(false);
    expect(isValidTcpPort(TCP_PORT_MAX + 1)).toBe(false);
  });

  test("resolves a valid PORT override and ignores junk", () => {
    expect(resolvePortFromEnv({ PORT: "8787" }, DEFAULT_APP_PORT)).toBe(8787);
    expect(resolvePortFromEnv({ PORT: "not-a-port" }, DEFAULT_APP_PORT)).toBe(
      DEFAULT_APP_PORT,
    );
    expect(resolvePortFromEnv({}, DEFAULT_APP_PORT)).toBe(DEFAULT_APP_PORT);
  });
});
