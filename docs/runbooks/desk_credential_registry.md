# Desk credential registry

`config/desk-credential-registry.json` is the names-only list of every key and credential the
active desk repos use: which repo reads it, which store holds it, and who may rotate it. It holds
no values. Nothing that reads it touches the keychain, the environment or any secret store.

## Who owns what

- **Brenda owns every secret store.** No bot owns the keychain, 1Password, the browser sign-in
  vault, GitHub Actions secrets, the VPS env files or the box environment. Bots may use a
  credential only for the job Brenda gave them. They may not rotate, copy, move or delete one.
- `rotation: "owner-only"` marks every credential and identifier. `"not-applicable"` marks
  config flags that sit in `lib/secret_manifest.ts` but are not secrets.
- Browser sign-in for Fantasy402, PLIVE and Manager Tools stays vault-only (`vault:browser-sign-in`).

## Stores

| Store id                                                                          | What it is                                                                              |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `keychain:com.bookdeskops.sportsdesk`                                             | Canonical SDO `Bun.secrets` service since #558                                          |
| `keychain:sportsdesk-ops`                                                         | Legacy SDO service, read-only fallback. Still holds `f402-agent-id` and `f402-password` |
| `keychain:com.bookdeskops.document-proxy`                                         | Canonical document-proxy service; intended home for F402 API/CLI session automation     |
| `keychain:io.github.bw496915-cmyk.document-proxy`, `keychain:document-proxy.f402` | Legacy document-proxy services, read-only                                               |
| `keychain:com.sportsdesk.telegram`                                                | `surveillance-bot-token`, read by document-proxy                                        |
| `1password:SportsDesk`                                                            | `op://` refs in `.env.op`; `.1password/environments.toml` mounts `.env`                 |
| `actions-secret:<repo>`                                                           | Repository Actions secrets; `updatedAt` is GitHub's last-updated time                   |
| `vps:/opt/sportsdesk-ops/.env`                                                    | Hostinger VPS env file                                                                  |
| `worker-secret:<worker>`                                                          | Cloudflare Worker secret (`wrangler secret put`)                                        |
| `box-env`                                                                         | Grok Bot box environment                                                                |
| `env-only`                                                                        | Process environment only, never stored by the repo                                      |

## Repos covered

brendadeeznuts1111: 4c-odds-integration, bookdeskops, deepseek-chat, dotfiles, platform,
sharp-crossref, turbo-cap-valley-lion. bw496915-cmyk: Sports-desk-ops, document-proxy,
sportsdesk-cloudflare-ops. Names come from env reads, workflow `secrets.*`, `.env*` example keys,
`wrangler secret put`, and `Bun.secrets` service/name pairs on each default branch, excluding tests
and fixtures. bookdeskops was read through GitHub code search.

## The check

```sh
bun run check:credential-registry
bun test tests/credential_registry.test.ts
```

It fails with `CredentialRegistryDriftError` when any `envName` or `keychainName` in
`lib/secret_manifest.ts` is missing or different in the registry, when an entry claims the manifest
but is not in it, when a store is undeclared, when keys or lists are not sorted, or when a property
named `value`, `secret`, `token` or `password` appears. `bun run verify:fast` runs it when
`lib/secret_manifest.ts`, `lib/credential_registry.ts` or the registry changes.

Adding a secret: add it to `lib/secret_manifest.ts` as AGENTS.md says, then add the same name here
with its stores. Keep keys and lists sorted by code unit.

## Open owner actions (Brenda only)

These cannot be resolved in code.

1. **`TELEGRAM_BOT_TOKEN` rotation (#672).** The bot API has returned 401 since 2026-12-05. The
   Actions secret on Sports-desk-ops was last updated 2026-11-04. Copies to update together: the
   Actions secret, the Mac keychain entry, 1Password, `/opt/sportsdesk-ops/.env`, and any other VPS
   env copies.
2. **Q004 F402 keychain.** Set `f402-password` (and confirm `f402-agent-id`) in the Mac keychain,
   then remove `F402_PASSWORD` and `F402_AGENT_ID` from the box environment.
3. **Fork PR #1 (`cursor/f402-bun-secrets`)** stays held for Brenda; it moves F402 session storage
   to `Bun.secrets`.
4. **`PLATFORM_DEPLOY_KEY`.** AGENTS.md says it left SDO CI on 2026-11-09, but the Actions secret is
   still on Sports-desk-ops (and on 4c-odds-integration, dotfiles and turbo-cap-valley-lion).
   Deleting it is Brenda's decision.
5. **`NPM_TOKEN`.** `publish-contracts.yml` references `secrets.NPM_TOKEN`, but Sports-desk-ops has
   no such Actions secret.
