// Code shapes only: no values are assigned to any name here.
declare const process: { env: Record<string, string | undefined> };
declare const env: Record<string, string | undefined>;
declare function use(...args: unknown[]): void;

use(process.env.FIXTURE_PROCESS_TOKEN);
use(process.env["FIXTURE_PROCESS_BRACKET_KEY"]);
use(Bun.env.FIXTURE_BUN_SECRET);
use(import.meta.env.FIXTURE_META_TOKEN);
use(import.meta.env["FIXTURE_META_BRACKET_KEY"]);

const { FIXTURE_DESTRUCTURED_TOKEN, FIXTURE_RENAMED_KEY: renamed } =
  process.env;
use(FIXTURE_DESTRUCTURED_TOKEN, renamed);

use(env["FIXTURE_PARAM_PASSWORD"]);

declare const SecretsService: {
  get(store: unknown, name: string): Promise<string | null>;
};
use(
  Bun.secrets.get({ service: "fixture.service", name: "FIXTURE_SECRET_NAME" }),
);
use(SecretsService.get(Bun.secrets, "FIXTURE_SERVICE_CLASS_TOKEN"));
