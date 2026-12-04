import { describe, expect, test } from "bun:test";

import { parseOpEnv, verifyOpEnv } from "../lib/op_env.ts";

const header = `# 1Password template
F402_ALLOW_ENV_CREDENTIALS=1
`;

describe("parseOpEnv", () => {
  test("accepts comments, blanks, literals and op:// references", () => {
    const parsed = parseOpEnv(`${header}
F402_AGENT_ID=op://SportsDesk/Fantasy402/agent_id
F402_PASSWORD="literal-pass"
R2_BUCKET_NAME=sportsdesk-ops-reports
`);
    expect(parsed.problems).toEqual([]);
    expect(parsed.entries).toEqual([
      { name: "F402_ALLOW_ENV_CREDENTIALS", value: "1", reference: false },
      {
        name: "F402_AGENT_ID",
        value: "op://SportsDesk/Fantasy402/agent_id",
        reference: true,
      },
      { name: "F402_PASSWORD", value: "literal-pass", reference: false },
      {
        name: "R2_BUCKET_NAME",
        value: "sportsdesk-ops-reports",
        reference: false,
      },
    ]);
  });

  test("reports duplicate keys and malformed lines", () => {
    const parsed = parseOpEnv(`F402_AGENT_ID=a
F402_AGENT_ID=b
not an assignment
`);
    expect(parsed.problems).toEqual([
      { name: "F402_AGENT_ID", detail: "duplicate key" },
      { name: "line 3", detail: "expected KEY=value" },
    ]);
  });
});

describe("verifyOpEnv", () => {
  test("passes when every reference resolves and the policy flag is literal 1", async () => {
    const report = await verifyOpEnv(
      `${header}
F402_AGENT_ID=op://v/i/agent
F402_PASSWORD=op://v/i/password
`,
      async () => "resolved",
    );
    expect(report.ok).toBe(true);
    expect(report.checks.every((check) => check.ok)).toBe(true);
  });

  test("fails when a reference resolves empty", async () => {
    const report = await verifyOpEnv(
      `${header}
F402_AGENT_ID=op://v/i/agent
F402_PASSWORD=op://v/i/password
`,
      async (reference) => (reference.endsWith("agent") ? "agent" : ""),
    );
    expect(report.ok).toBe(false);
    expect(report.problems).toContainEqual({
      name: "F402_PASSWORD",
      detail: "reference resolved empty",
    });
  });

  test("requires the literal F402_ALLOW_ENV_CREDENTIALS=1", async () => {
    const report = await verifyOpEnv(
      `F402_AGENT_ID=agent
F402_PASSWORD=password
`,
      async () => "x",
    );
    expect(report.ok).toBe(false);
    expect(report.problems[0]?.name).toBe("F402_ALLOW_ENV_CREDENTIALS");
  });

  test("requires both F402 keys", async () => {
    const report = await verifyOpEnv(
      `F402_ALLOW_ENV_CREDENTIALS=1\n`,
      async () => "x",
    );
    expect(report.ok).toBe(false);
    expect(report.problems.map((problem) => problem.name).sort()).toEqual([
      "F402_AGENT_ID",
      "F402_PASSWORD",
    ]);
  });
});
