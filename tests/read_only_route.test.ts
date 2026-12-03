import { expect, test } from "bun:test";
import type { BunRequest } from "bun";
import { readOnlyRoute } from "../packages/api/src/read_only_route.ts";

test("native Bun routes preserve parameters, HEAD, and JSON method rejection", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/docs/:name": readOnlyRoute((request: BunRequest<"/docs/:name">) =>
        Response.json(
          { name: request.params.name },
          { headers: { "Cache-Control": "no-store" } },
        ),
      ),
    },
  });
  try {
    const url = new URL("/docs/example", server.url);
    const get = await fetch(url);
    expect(await get.json()).toEqual({ name: "example" });
    const head = await fetch(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe(
      get.headers.get("content-type"),
    );
    expect(await head.text()).toBe("");
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const response = await fetch(url, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
      expect(await response.json()).toEqual({ error: "Method Not Allowed" });
    }
  } finally {
    await server.stop(true);
  }
});
