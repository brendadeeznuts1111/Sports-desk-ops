import { describe, expect, test } from "bun:test";

import worker, {
  type Fantasy402BetIngestEnv,
} from "../workers/fantasy402-bet-ingest/src/index.ts";

function env(): Fantasy402BetIngestEnv {
  return {
    ANALYTICS: {
      writeDataPoint() {},
    },
    BETS_BUCKET: {
      async get() {
        return null;
      },
      async put() {
        return undefined;
      },
    },
  };
}

describe("fantasy402-bet-ingest worker stub", () => {
  test("serves /health", async () => {
    const response = await worker.fetch(
      new Request("https://fantasy402-bet-ingest.example/health"),
      env(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      worker: string;
    };
    expect(body).toMatchObject({ ok: true, worker: "fantasy402-bet-ingest" });
  });

  test("returns 404 for unknown routes", async () => {
    const response = await worker.fetch(
      new Request("https://fantasy402-bet-ingest.example/ingest", {
        method: "POST",
      }),
      env(),
    );
    expect(response.status).toBe(404);
  });
});
