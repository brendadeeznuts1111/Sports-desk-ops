/**
 * @file tests/telegram_bot_identity.test.ts
 * @description Pins the deployed Telegram bot identity across the places that hardcode it.
 *
 * Measured 2026-12-08: https://t.me/DeskByOps_bot resolves to the live bot "Desk OPS"
 * (@DeskByOps_bot). The previous handle (@demodevdeskbot) was stale in the deploy env, dashboard,
 * CLI footer, DNS label, canonical links, runbook and .env.example at the same time, so this test
 * keeps them in lockstep and keeps the retired handle from coming back.
 */

import { describe, expect, test } from "bun:test";

import { CANONICAL_DOMAINS } from "../lib/canonical_osc8_links.ts";

const BOT_USERNAME = "DeskByOps_bot";
const BOT_URL = `https://t.me/${BOT_USERNAME}`;
const RETIRED_HANDLE = "demodevdeskbot";

async function read(relPath: string): Promise<string> {
  return Bun.file(relPath).text();
}

describe("Telegram bot identity", () => {
  test("canonical links name the live bot and its Mini App", () => {
    expect(CANONICAL_DOMAINS.TELEGRAM_BOT).toBe(BOT_URL);
    expect(CANONICAL_DOMAINS.TELEGRAM_MINIAPP).toBe(`${BOT_URL}/app`);
  });

  test(".env.example and the deploy script agree on one handle", async () => {
    const envExample = await read(".env.example");
    expect(envExample).toMatch(/^TELEGRAM_BOT_USERNAME=DeskByOps_bot$/m);

    const deploy = await read("scripts/deploy/deploy_to_vps.sh");
    expect(deploy).toContain(
      'BOT_USERNAME="${TELEGRAM_BOT_USERNAME:-DeskByOps_bot}"',
    );
    expect(deploy).toContain("TELEGRAM_BOT_USERNAME=${BOT_USERNAME}");
    // An existing .env must be upserted on redeploy, not left with the previous handle.
    expect(deploy).toContain("sed -i.bak -E");
    expect(deploy).toContain("https://t.me/${BOT_USERNAME}");
  });

  test("docs, dashboard and CLI point at the live bot without the retired handle", async () => {
    const files = {
      "dashboard.md": await read("dashboard.md"),
      "cli/sportsdesk_cli.ts": await read("cli/sportsdesk_cli.ts"),
      "docs/runbooks/vps_domain_setup_runbook.md": await read(
        "docs/runbooks/vps_domain_setup_runbook.md",
      ),
      "lib/bun_dns.ts": await read("lib/bun_dns.ts"),
      "lib/canonical_osc8_links.ts": await read("lib/canonical_osc8_links.ts"),
      "scripts/deploy/deploy_to_vps.sh": await read(
        "scripts/deploy/deploy_to_vps.sh",
      ),
      ".env.example": await read(".env.example"),
    };
    for (const [name, text] of Object.entries(files)) {
      expect(text, name).not.toContain(RETIRED_HANDLE);
    }
    expect(files["dashboard.md"]).toContain(BOT_URL);
    expect(files["dashboard.md"]).toContain("Desk OPS");
    expect(files["cli/sportsdesk_cli.ts"]).toContain(BOT_URL);
    expect(files["docs/runbooks/vps_domain_setup_runbook.md"]).toContain(
      `@${BOT_USERNAME}`,
    );
    expect(files["lib/bun_dns.ts"]).toContain(`@${BOT_USERNAME}`);
  });
});
