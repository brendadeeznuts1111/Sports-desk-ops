/**
 * @file env.d.ts
 * @description Bun Environment Variable Type Declarations via Interface Merging.
 *
 * Extends `Bun.Env` and `process.env` with typed SportsDesk & Fantasy402 variables
 * following official Bun environment documentation.
 */

declare module "bun" {
  interface Env {
    // Runtime & Network Configuration
    readonly PORT?: string;
    readonly HOST?: string;
    readonly HOSTNAME?: string;
    readonly NODE_ENV?: "production" | "development" | "test";
    readonly NO_PROXY?: string;
    readonly HTTP_PROXY?: string;
    readonly HTTPS_PROXY?: string;
    readonly ALL_PROXY?: string;
    readonly BUN_CONFIG_MAX_HTTP_REQUESTS?: string;
    /** Native Bun DNS cache TTL override in seconds (default: 30). */
    readonly BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS?: string;
    readonly BUN_SOCKET?: string;

    // PostgreSQL & Operator Authentication Database
    readonly PGUSER?: string;
    readonly PGPASSWORD?: string;
    readonly PGHOST?: string;
    readonly PGPORT?: string;
    readonly PGDATABASE?: string;
    readonly SPORTSDESK_DB_TLS?: string;
    readonly DATABASE_URL?: string;
    readonly TRUST_PROXY?: string;
    readonly SPORTSDESK_AUTH_REQUIRED?: string;
    readonly SPORTSDESK_AUTH_DISABLED?: string;
    readonly SPORTSDESK_CSRF_SECRET?: string;
    readonly SPORTSDESK_CURSOR_SECRET?: string;
    readonly SPORTSDESK_AUDIT_DIR?: string;
    readonly SPORTSDESK_AUDIT_MAX_BYTES?: string;
    readonly SPORTSDESK_AUDIT_RETENTION_DAYS?: string;
    readonly SPORTSDESK_ALERT_MAX_ATTEMPTS?: string;

    // Fantasy402 Portal Gateway
    readonly F402_BASE_URL?: string;
    /** Bun fetch: log request/response headers (`1` or `curl`). */
    readonly F402_FETCH_VERBOSE?: string;
    /** Comma-separated activity JSONL paths for bridge weblog rollup `--from`. */
    readonly F402_WEBLOG_FROM?: string;
    readonly F402_AGENT_ID?: string;
    /** @deprecated Use secrets:f402 or TTY; only if F402_ALLOW_ENV_CREDENTIALS=1 */
    readonly F402_PASSWORD?: string;
    readonly F402_ALLOW_ENV_CREDENTIALS?: string;
    readonly F402_OFFLINE_ONLY?: string;
    readonly F402_INITIAL_WATERMARK?: string;
    /** `off` | `projected` | `full` — default `off` for getListAgenstByAgent PLAYERS */
    readonly F402_PLAYERS_MODE?: string;
    readonly F402_PROBE_HOST?: string;
    readonly F402_RRO?: string;
    readonly RRO?: string;
    readonly F402_CAPTURE_LOG?: string;
    readonly F402_AUDIT_DB?: string;
    readonly F402_PINNED_MANAGER_BUST?: string;
    /** @deprecated Use F402_WEBVIEW_PROFILE + WebView login or F402_SESSION_FILE. */
    readonly F402_COOKIE?: string;
    /** Minted Fantasy402 JWT; environment only (see lib/secret_manifest.ts). */
    readonly F402_BEARER_TOKEN?: string;
    readonly F402_WEBVIEW_PROFILE?: string;
    readonly F402_REPLAY_PROXY_URL?: string;
    /** Shared auth token for the replay proxy (see lib/secret_manifest.ts). */
    readonly F402_REPLAY_PROXY_TOKEN?: string;
    /** document-proxy origin (default `http://127.0.0.1:3100`); plain http only on loopback. */
    readonly DOCPROXY_BASE_URL?: string;
    /** document-proxy app Bearer for `/api/f402/*`; wins over `F402_API_TOKEN`. */
    readonly DOCPROXY_API_TOKEN?: string;
    /** document-proxy's own name for the same Bearer; read only as the fallback. */
    readonly F402_API_TOKEN?: string;
    readonly F402_PORTAL_DRIFT_CRON?: string;
    readonly PRETEST_SKIP?: string;
    readonly DEBUG_TRACE?: string;

    // Manager Tools partner config (white-label) — the GSID session cookie's value, see scripts/fetch-config.ts
    readonly GSLIVE_SESSION_ID?: string;
    /** Pre-rename name of `GSLIVE_SESSION_ID`: still read, never written. */
    readonly GSID?: string;
    /** A full `GSID=...` cookie header or a bare id; wins over the keychain. */
    readonly GSID_COOKIE?: string;
    /** Optional second gate for GSLive `ajax.php`; sent as `x-gs-session`, see fetch-bet-tally.ts */
    readonly GS_SESSION?: string;
    /** Ganchrow Scientific Diffusion feed URL for `@ganchrowsci/gs-sdk` (vendor-supplied). */
    readonly GS_DIFFUSION_URL?: string;
    /** Diffusion feed username paired with `GS_DIFFUSION_PASSWORD`. */
    readonly GS_DIFFUSION_USERNAME?: string;
    /** Diffusion feed password; read only by the team-name probe. */
    readonly GS_DIFFUSION_PASSWORD?: string;
    /** Chrome `--user-data-dir` signed in to Manager Tools; preferred over stored secrets */
    readonly GSLIVE_WEBVIEW_PROFILE?: string;
    /** Optional Google Analytics cookie fragment appended to the GSID cookie header */
    readonly GA?: string;

    /** Ledger writers also support the dedicated bookdeskops-mcp keychain service. */
    readonly LEDGER_WRITE_TOKEN?: string;
    /** Graph sync reads its dedicated bookdeskops-search-graph service when unset. */
    readonly SEARCH_MCP_TOKEN?: string;

    // Cloudflare API & R2 Storage
    readonly CLOUDFLARE_ACCOUNT_ID?: string;
    readonly CLOUDFLARE_API_TOKEN?: string;
    readonly R2_ACCESS_KEY_ID?: string;
    readonly R2_SECRET_ACCESS_KEY?: string;
    readonly R2_ENDPOINT?: string;
    readonly R2_BUCKET_NAME?: string;
    readonly R2_PUBLIC_URL?: string;
    /** Generic S3/AWS fallbacks accepted by lib/r2_s3_client.ts. */
    readonly S3_ACCESS_KEY_ID?: string;
    readonly S3_SECRET_ACCESS_KEY?: string;
    readonly S3_REGION?: string;
    readonly S3_ENDPOINT?: string;
    readonly S3_BUCKET?: string;
    readonly S3_SESSION_TOKEN?: string;
    readonly AWS_ACCESS_KEY_ID?: string;
    readonly AWS_SECRET_ACCESS_KEY?: string;
    readonly AWS_REGION?: string;
    readonly AWS_SESSION_TOKEN?: string;
    readonly AWS_BUCKET?: string;
    readonly AWS_ENDPOINT?: string;
    /** Legacy alias accepted by the resolver. */
    readonly AWS_ENDPOINT_URL_S3?: string;
    /** Cloudflare R2 API token id/value; value is hashed to the S3 secret. */
    readonly CLOUDFLARE_R2_TOKEN_ID?: string;
    readonly CLOUDFLARE_R2_API_TOKEN?: string;
    /** Bearer token for the hardened blob/live-bets gateway. */
    readonly BLOB_API_TOKEN?: string;
    /** HMAC secret for short-lived WebSocket tickets. */
    readonly BLOB_TICKET_SECRET?: string;
    readonly BLOB_MAX_UPLOAD_BYTES?: string;
    readonly BLOB_MAX_PIXELS?: string;
    readonly BLOB_PORT?: string;
    /** Base URL of the blob/live-bets gateway used by the wagers publish sink. */
    readonly BLOB_GATEWAY_URL?: string;
    readonly BLOB_HEALTH_URL?: string;
    readonly WEBVIEW_HEALTH_URL?: string;

    // Telegram Bot & Mini App Integration
    readonly TELEGRAM_BOT_TOKEN?: string;
    readonly TELEGRAM_BOT_USERNAME?: string;
    readonly TELEGRAM_CHAT_ID?: string;
    readonly TELEGRAM_ADMIN_CHAT_IDS?: string;
    readonly SPORTSDESK_ADMIN_TOKEN?: string;
    readonly TELEGRAM_MINIAPP_URL?: string;
    readonly TELEGRAM_WEBHOOK_URL?: string;
    readonly TELEGRAM_WEBHOOK_SECRET?: string;
    readonly TELEGRAM_ACTIVITY_LOG?: string;
    readonly TELEGRAM_ALERT_THRESHOLD_CENTS?: string;
    /** Dedicated live-bet ticker bot (separate from the shared desk bot above). */
    readonly TELEGRAM_TICKER_BOT_TOKEN?: string;
    readonly TELEGRAM_TICKER_CHAT_ID?: string;
    /** Comma-separated ticker logins to alert on, e.g. `LOGIN1,LOGIN2`. */
    readonly TELEGRAM_TICKER_WATCH_LOGINS?: string;
    readonly TELEGRAM_TICKER_INTERVAL_MS?: string;

    // CLI Runtime Control & Offline Probe Flags
    /** Extra `bun run` flags injected before the script target by `bin/dx` and `dx_run_control.ts`. */
    readonly DX_BUN_FLAGS?: string;
    /** Skip network probes in `./bin/dx status` and `./bin/dx monitor`. */
    readonly DX_STATUS_OFFLINE?: string;
    /** Workspace root containing sibling desk checkouts (default: `$HOME/code`). */
    readonly CODE_ROOT?: string;
    /** Probe corpus checkout root override (default: `~/code/4c-odds-integration`, legacy `~/4c-odds-intergration`). */
    readonly FOURC_ROOT?: string;
  }
}

declare global {
  namespace NodeJS {
    interface ProcessEnv extends Bun.Env {}
  }
}
