import {
  F402_KEYCHAIN_NAMES,
  SecretsService,
  type SecretsProvider,
} from "./secrets.ts";

/** Background workers can be suspended past the 500 ms interactive lookup deadline. */
export async function readReportAgentId(reader: SecretsProvider = Bun.secrets) {
  const id = await SecretsService.get(
    reader,
    F402_KEYCHAIN_NAMES.agentId,
    5000,
  );
  return id?.trim() || null;
}
