import { describe, expect, test } from "bun:test";
import { buildAgentDirectoryFeed } from "../lib/agent_directory_feed.ts";

const observedAt = "2026-01-01T00:00:00.000Z";
const row = (id: string, level: number, login = id) => ({
  AgentID: id,
  Login: login,
  Level: level,
  AgentType: "A",
  SeqNumber: level,
});
const envelope = (rows: unknown[]) =>
  JSON.stringify({
    GENERAL: rows,
    PLAYERS: [{ Password: "must-not-escape" }],
    EXTRA: false,
  });

describe("agent directory feed", () => {
  test("publishes matching AgentID-keyed v1 artifacts with generic provenance", async () => {
    const result = await buildAgentDirectoryFeed(
      envelope([
        row(" root1 ", 1, "different-login"),
        row("CHILD", 2),
        row("ROOT2", 1),
      ]),
      "OWNER",
      observedAt,
    );
    const tree = JSON.parse(result.tree);
    const index = JSON.parse(result.index);
    expect(result.agentCount).toBe(3);
    expect(result.rootCount).toBe(2);
    expect(tree.roots).toEqual(["ROOT1", "ROOT2"]);
    expect(tree.collisions).toBe(0);
    expect(tree.nodes.CHILD).toEqual({ l: 2, p: "ROOT1", t: "A" });
    expect(index.agents.ROOT1).toEqual({ i: "root1", l: 1, t: "A", s: 1 });
    expect(Object.keys(tree.nodes).sort()).toEqual(
      Object.keys(index.agents).sort(),
    );
    expect(tree.agentCount).toBe(index.agentCount);
    expect(tree.observedAt).toBe(observedAt);
    expect(index.generatedAt).toBe(tree.generatedAt);
    expect(tree.source).toBe("getListAgenstByAgent");
    expect(result.tree + result.index).not.toContain("must-not-escape");
    expect(result.tree + result.index).not.toContain("OWNER");
    expect(result.tree + result.index).not.toContain("different-login");
  });
  test("retains all levels past twelve and resets the stack for siblings and new roots", async () => {
    const rows = Array.from({ length: 18 }, (_, index) =>
      row(`A${index + 1}`, index + 1),
    );
    rows.push(row("SIBLING", 2), row("SECOND_ROOT", 1), row("SECOND_CHILD", 2));
    const result = await buildAgentDirectoryFeed(
      envelope(rows),
      "OWNER",
      observedAt,
    );
    const tree = JSON.parse(result.tree);
    expect(result.agentCount).toBe(21);
    expect(tree.nodes.A18).toEqual({ l: 18, p: "A17", t: "A" });
    expect(tree.nodes.SIBLING.p).toBe("A1");
    expect(tree.nodes.SECOND_CHILD.p).toBe("SECOND_ROOT");
    expect(JSON.parse(result.index).agentCount).toBe(21);
  });
  test("duplicate logins remain distinct AgentID identities", async () => {
    const result = await buildAgentDirectoryFeed(
      envelope([
        row("ROOT", 1, "same"),
        row("CHILD", 2, "same"),
        row("SIBLING", 2, "same"),
      ]),
      "OWNER",
      observedAt,
    );
    const tree = JSON.parse(result.tree);
    expect(result.agentCount).toBe(3);
    expect(tree.nodes.CHILD.p).toBe("ROOT");
    expect(tree.nodes.SIBLING.p).toBe("ROOT");
    expect(tree.collisions).toBe(0);
    expect(tree.nodes.CHILD.a).toBeUndefined();
  });
  test("rejects duplicate identifiers and depth jumps without returning partial feeds", async () => {
    await expect(
      buildAgentDirectoryFeed(
        envelope([row("ROOT", 1), row("root", 2)]),
        "OWNER",
        observedAt,
      ),
    ).rejects.toThrow("DUPLICATE_ID");
    await expect(
      buildAgentDirectoryFeed(envelope([row("CHILD", 2)]), "OWNER", observedAt),
    ).rejects.toThrow("LEVEL_JUMP");
    await expect(
      buildAgentDirectoryFeed(
        envelope([row("ROOT", 1), row("CHILD", 3)]),
        "OWNER",
        observedAt,
      ),
    ).rejects.toThrow("LEVEL_JUMP");
    await expect(
      buildAgentDirectoryFeed(
        envelope([row("R1", 1), row("C", 2), row("R2", 1), row("BAD", 3)]),
        "OWNER",
        observedAt,
      ),
    ).rejects.toThrow("LEVEL_JUMP");
  });
  test("rejects invalid levels, sequences and malformed rows", async () => {
    for (const level of [0, -1, 1.5]) {
      await expect(
        buildAgentDirectoryFeed(
          envelope([row("ROOT", level)]),
          "OWNER",
          observedAt,
        ),
      ).rejects.toThrow("LEVEL");
    }
    for (const sequence of [undefined, null, "1", -1, 1.5]) {
      await expect(
        buildAgentDirectoryFeed(
          envelope([{ ...row("ROOT", 1), SeqNumber: sequence }]),
          "OWNER",
          observedAt,
        ),
      ).rejects.toThrow("SEQUENCE");
    }
    await expect(
      buildAgentDirectoryFeed(envelope([null]), "OWNER", observedAt),
    ).rejects.toThrow("INVALID_ENVELOPE");
  });
  test("rejects empty input and invalid observations without echoing private data", async () => {
    await expect(
      buildAgentDirectoryFeed(envelope([]), "OWNER", observedAt),
    ).rejects.toThrow("ROW_COUNT");
    await expect(
      buildAgentDirectoryFeed("private-non-json", "OWNER", observedAt),
    ).rejects.toThrow("ERR_AGENT_DIRECTORY_INVALID_ENVELOPE");
    await expect(
      buildAgentDirectoryFeed(
        envelope([row("ROOT", 1)]),
        "OWNER",
        "2999-01-01T00:00:00Z",
      ),
    ).rejects.toThrow("OBSERVATION_TIME");
  });
});
