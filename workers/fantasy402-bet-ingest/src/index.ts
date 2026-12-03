export interface Fantasy402BetIngestAnalytics {
  writeDataPoint(event: {
    readonly blobs?: string[];
    readonly doubles?: number[];
    readonly indexes?: string[];
  }): void;
}

export interface Fantasy402BetIngestBucket {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
}

export interface Fantasy402BetIngestEnv {
  readonly ANALYTICS: Fantasy402BetIngestAnalytics;
  readonly BETS_BUCKET: Fantasy402BetIngestBucket;
}

export default {
  async fetch(
    request: Request,
    env: Fantasy402BetIngestEnv,
  ): Promise<Response> {
    const startMonoMs = performance.now();
    const wallEpochMs = Date.now();
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      env.ANALYTICS.writeDataPoint({
        blobs: ["health", "ok"],
        doubles: [performance.now() - startMonoMs],
        indexes: ["fantasy402-bet-ingest"],
      });
      return Response.json({
        ok: true,
        worker: "fantasy402-bet-ingest",
        bindings: {
          analytics: Boolean(env.ANALYTICS),
          betsBucket: Boolean(env.BETS_BUCKET),
        },
        wallEpochMs,
      });
    }

    return Response.json(
      { error: "Not Found", path: url.pathname },
      { status: 404 },
    );
  },
};
