# Deploy / edge infra

| Path                                                       | Role                                                                                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `pages/_headers`                                           | Cloudflare Pages security headers copied into `dist/` by `bun run docs:stage`                                                        |
| `launchd/com.bookdeskops.sportsdesk.daemon.plist`          | macOS LaunchAgent template: webview and reporting daemon (`services/sportsdesk_webview_server.ts`, loopback port 4020, via `op run`) |
| `launchd/com.bookdeskops.sportsdesk.session-refresh.plist` | macOS LaunchAgent template: F402 session refresher (`scripts/f402_session_refresh.ts`, every 5 minutes, keychain-direct)             |
| `launchd/com.bookdeskops.sportsdesk.session-watch.plist`   | macOS LaunchAgent template: silence watchdog (`scripts/f402_session_watch.ts`, every 5 minutes, keychain-direct)                     |

The `launchd/` files are templates with `__PLACEHOLDER__` tokens, not loadable plists. `scripts/install_session_refresh_agent.sh` substitutes the machine paths and writes them to `~/Library/LaunchAgents/` (see `docs/runbooks/f402_session_refresh.md`).
