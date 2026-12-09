import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../scripts/deploy/deploy_to_vps.sh");
const source = readFileSync(SCRIPT, "utf8");

/** The webhook-secret + .env section, lifted out so it runs without root, apt or systemd. */
function envSection(): string {
  const start = source.indexOf("# Webhook secret:");
  const endMarker = 'umask "$PREV_UMASK"';
  const end = source.indexOf(endMarker);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + endMarker.length);
}

function runEnvSection(extraEnv: Record<string, string>, repoEnv?: string) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-env-"));
  const appDir = join(dir, "app");
  const repoDir = join(dir, "repo");
  Bun.spawnSync(["mkdir", "-p", appDir, repoDir]);
  if (repoEnv !== undefined) writeFileSync(join(repoDir, ".env"), repoEnv);
  const script = [
    "set -euo pipefail",
    'RED=""; BLUE=""; BOLD=""; NC=""',
    `APP_DIR="${appDir}"`,
    `REPO_ROOT="${repoDir}"`,
    'BOT_TOKEN="fake-bot-token-0123456789-fixture"',
    'BOT_USERNAME="FixtureBot"',
    'WEBHOOK_SECRET="${TELEGRAM_WEBHOOK_SECRET:-}"',
    'WEBHOOK_SECRET_SOURCE="environment"',
    envSection(),
    'echo "mode=$(stat -c %a "$APP_DIR/.env" 2>/dev/null || stat -f %Lp "$APP_DIR/.env")"',
  ].join("\n");
  const proc = Bun.spawnSync(["bash", "-c", script], {
    env: { PATH: Bun.env.PATH ?? "", ...extraEnv },
  });
  const envText = readFileSync(join(appDir, ".env"), "utf8");
  const mode = statSync(join(appDir, ".env")).mode & 0o777;
  rmSync(dir, { recursive: true, force: true });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    envText,
    mode,
  };
}

describe("deploy_to_vps.sh secret handling", () => {
  test("secrets are not taken from or defaulted via arguments", () => {
    expect(source).not.toMatch(/\$\{2[:}-]/);
    expect(source).not.toMatch(/\$\{3[:}-]/);
    expect(source).not.toContain("deskops_secure_secret_token");
    expect(source).toContain("openssl rand -hex 32");
  });

  test("the webhook secret and full token are never echoed", () => {
    for (const line of source.split("\n")) {
      if (/^\s*(echo|printf)\b/.test(line) && !line.includes(">>")) {
        expect(line).not.toMatch(/\$\{?WEBHOOK_SECRET\}?(?!_SOURCE)/);
        expect(line).not.toMatch(/\$\{?BOT_TOKEN\}?(?![:}])/);
      }
    }
  });

  test("a generated secret is random, stored 0600 and not printed", () => {
    const a = runEnvSection({});
    const b = runEnvSection({});
    expect(a.code).toBe(0);
    const secretA = /^TELEGRAM_WEBHOOK_SECRET=(.+)$/m.exec(a.envText)?.[1];
    const secretB = /^TELEGRAM_WEBHOOK_SECRET=(.+)$/m.exec(b.envText)?.[1];
    expect(secretA).toMatch(/^[0-9a-f]{64}$/);
    expect(secretA).not.toBe(secretB);
    expect(a.stdout).not.toContain(secretA ?? "unreachable");
    expect(a.stdout).toContain("generated");
    expect(a.mode).toBe(0o600);
    expect(a.stdout).toContain("mode=600");
  });

  test("an environment secret is used as given and still not printed", () => {
    const fake = "fake-webhook-secret-fixture-1234";
    const r = runEnvSection({ TELEGRAM_WEBHOOK_SECRET: fake });
    expect(r.envText).toContain(`TELEGRAM_WEBHOOK_SECRET=${fake}`);
    expect(r.stdout + r.stderr).not.toContain(fake);
    expect(r.mode).toBe(0o600);
  });

  test("a copied .env is created 0600 and gains the registered secret", () => {
    const r = runEnvSection({}, "FOO=bar\n");
    expect(r.mode).toBe(0o600);
    expect(r.envText).toMatch(/^TELEGRAM_WEBHOOK_SECRET=[0-9a-f]{64}$/m);
  });

  test("a copied .env that already has a secret keeps it", () => {
    const fake = "fake-copied-secret-fixture-5678";
    const r = runEnvSection({}, `TELEGRAM_WEBHOOK_SECRET=${fake}\n`);
    expect(r.envText.match(/TELEGRAM_WEBHOOK_SECRET=/g)?.length).toBe(1);
    expect(r.envText).toContain(fake);
    expect(r.stdout).not.toContain(fake);
  });
});
