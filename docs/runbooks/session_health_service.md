# Loopback session health

Run `bun --no-env-file scripts/serve_session_health.ts` from the checkout. The listener
binds only `127.0.0.1:4020`. An occupied port fails startup. It serves only `GET /health`.
Set the listener's `F402_BASE_URL` to the renewal service's HTTPS origin. For launchd,
copy just this public value to the listener's `EnvironmentVariables` and keep
`--no-env-file`. Leave `F402_PROBE_HOST` unset. A missing base URL or conflicting
override returns `unverified` with source `host-config` before any account request.
Recheck both jobs when changing domains. The listener never loads renewal credentials.
Use an existing `F402_SESSION_FILE` (or the default session cache) and `F402_AGENT_ID`
for the authorized account (the existing approved Keychain agent ID is the fallback).
Provision them through the existing operator configuration.
Never copy credentials into commands or logs.

The first request immediately returns unverified evidence and starts one asynchronous
read. Repeat `curl --max-time 1.5 --silent http://127.0.0.1:4020/health` after the read.
Inspect `checks.auth.f402.status` and `checks.auth.gslive.status`. Top-level `status`
describes the listener only. Cached evidence is refreshed on demand every two minutes.
There are no interval jobs, publishers, message delivery, login, renewal or session writes.

F402 success requires a fresh successful `getAccountInfoOwner` response with the configured
account identity, through `createF402ReplayTransport` with remint disabled. A locally
present session alone is never success. Reads have a five-second network deadline and
one-MiB body limit. HTTP authentication rejection is reported separately as expired.
Invalid responses or network failures are unverified. Account data is never returned.

GSLive evidence is the existing private report receipt at
`~/.local/state/sportsdesk/gslive-session-health.json`. Both its check and last successful
report must be at most ten minutes old, never future dated. A recent login-required
receipt reports expired. Missing, stale, malformed or inaccessible evidence cannot report
success. This listener does not start the separate collector or bootstrap a session.
Pipeline publication health is deliberately absent (`checks.pipelines: null`).

Stop this foreground process with Ctrl-C. Do not launch the full webview server to
recover this listener. Unit tests inject transport and evidence. They never read credentials.
