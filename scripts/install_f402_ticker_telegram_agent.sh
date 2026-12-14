#!/usr/bin/env bash
# Install, remove, or inspect the dedicated F402 live-bet Telegram watcher LaunchAgent.
#
# The agent runs `scripts/f402_ticker_telegram_daemon.ts` with an explicit 0600 env file
# (default ~/.local/state/sportsdesk/f402-ticker-telegram.env) carrying:
#   TELEGRAM_TICKER_BOT_TOKEN, TELEGRAM_TICKER_CHAT_ID,
#   TELEGRAM_TICKER_WATCH_LOGINS, F402_AGENT_ID, F402_BASE_URL
# The installer creates that file from your interactive shell only when it is missing
# (prompting without echoing), refuses to install without it, and never prints a value.
# Nothing calls `op` or the Keychain at runtime; the F402 session is refreshed by the
# separate session-refresh agent.
#
# Usage:
#   scripts/install_f402_ticker_telegram_agent.sh install [--repo-path <dir>] [--env-file <path>]
#   scripts/install_f402_ticker_telegram_agent.sh uninstall
#   scripts/install_f402_ticker_telegram_agent.sh status
#
# `--print` / `--dry-run` never write or load; `--no-load` writes without bootstrapping.
# `--create-env` never overwrites an existing env file; edit values in place instead.

set -euo pipefail

REPO_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.bookdeskops.sportsdesk.f402-ticker-telegram"
ENV_FILE="${HOME}/.local/state/sportsdesk/f402-ticker-telegram.env"
ACTION=""
PRINT_ONLY=0
DRY_RUN=0
NO_LOAD=0
CREATE_ENV=0

usage() {
  cat >&2 <<'USAGE'
install_f402_ticker_telegram_agent.sh install|uninstall|status [options]

  install    Render the plist template, chmod 0600 the runtime env file, lint with
             plutil, and launchctl bootstrap. Requires the env file (run with
             --create-env first, or create it by hand at 0600).
  uninstall  launchctl bootout the agent and remove the installed plist (env file kept).
  status     Print launchctl state for the agent.

Options:
  --repo-path <dir>   Checkout the agent should run (default: this script's parent repo).
  --env-file <path>   Runtime env file (default: ~/.local/state/sportsdesk/f402-ticker-telegram.env).
  --create-env        Prompt for the four values and write the env file at 0600 (never overwrites).
  --print             Render the plist to stdout and exit; writes and loads nothing.
  --dry-run           Validate and print the install plan; writes and loads nothing.
  --no-load           Write the plist but skip launchctl bootstrap.
USAGE
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      install|uninstall|status)
        [[ -z "${ACTION}" ]] || { echo "error: duplicate action '$1'" >&2; exit 2; }
        ACTION="$1"; shift ;;
      --repo-path)
        [[ $# -ge 2 ]] || { echo "error: --repo-path requires a directory" >&2; exit 2; }
        REPO_PATH="$(cd "$2" && pwd -P)"; shift 2 ;;
      --repo-path=*) REPO_PATH="$(cd "${1#--repo-path=}" && pwd -P)"; shift ;;
      --env-file)
        [[ $# -ge 2 ]] || { echo "error: --env-file requires a path" >&2; exit 2; }
        ENV_FILE="$2"; shift 2 ;;
      --env-file=*) ENV_FILE="${1#--env-file=}"; shift ;;
      --create-env) CREATE_ENV=1; shift ;;
      --print) PRINT_ONLY=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      --no-load) NO_LOAD=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) echo "error: unknown argument '$1'" >&2; usage; exit 2 ;;
    esac
  done
  [[ -n "${ACTION}" ]] || { usage; exit 2; }
}

resolve_bun_bin() {
  local bun_bin
  bun_bin="$(command -v bun || true)"
  [[ -n "${bun_bin}" && -x "${bun_bin}" ]] || bun_bin="${HOME}/.bun/bin/bun"
  [[ -x "${bun_bin}" ]] || { echo "error: 'bun' not found; install Bun 1.4.5+ first" >&2; exit 1; }
  printf '%s' "${bun_bin}"
}

validate_target_repo() {
  local daemon="${REPO_PATH}/scripts/f402_ticker_telegram_daemon.ts"
  [[ -f "${daemon}" ]] || {
    echo "error: ${daemon} not found; --repo-path must point at a sportsdesk-ops checkout with the ticker bot" >&2
    exit 1
  }
  if git -C "${REPO_PATH}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    local branch dirty
    branch="$(git -C "${REPO_PATH}" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
    [[ "${branch}" == "main" ]] || echo "warning: ${REPO_PATH} is on branch '${branch}', not main; the agent will run that tree" >&2
    dirty="$(git -C "${REPO_PATH}" status --porcelain 2>/dev/null || true)"
    [[ -z "${dirty}" ]] || echo "warning: ${REPO_PATH} has uncommitted changes; the agent will run that tree" >&2
  fi
}

# Presence check only: prints which keys are set, never their values.
env_file_missing_keys() {
  local missing=() key
  for key in TELEGRAM_TICKER_BOT_TOKEN TELEGRAM_TICKER_CHAT_ID TELEGRAM_TICKER_WATCH_LOGINS F402_AGENT_ID F402_BASE_URL; do
    grep -qE "^${key}=.+" "${ENV_FILE}" 2>/dev/null || missing+=("${key}")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then printf '%s\n' "${missing[@]}"; fi
}

# Tighten the env file's directory to 0700 when it is the installer's own state
# directory (under ~/.local/state, or a */sportsdesk dir). A pre-existing 0755
# state dir keeps its listing visible to other local users otherwise; a custom
# --env-file in a shared directory is left alone. The file itself is 0600 either way.
tighten_env_dir() {
  local env_dir
  env_dir="$(dirname "${ENV_FILE}")"
  case "${env_dir}" in
    "${HOME}/.local/state/"*|*/sportsdesk)
      # Tolerate a chmod failure (e.g. a matching dir owned by another user):
      # warn and continue rather than aborting under set -e — the env file
      # itself is still installed 0600, which is the protection that matters.
      chmod 700 "${env_dir}" || echo "warning: could not chmod 700 ${env_dir}; directory tightening skipped" >&2
      ;;
  esac
}

create_env_file() {
  if [[ -f "${ENV_FILE}" ]]; then
    echo "error: ${ENV_FILE} already exists; edit it in place (chmod 0600) instead of overwriting" >&2
    exit 1
  fi
  # umask before mkdir so a freshly created state directory is 0700, not 0755;
  # the env file inside it then lands 0600 regardless of the caller's umask.
  umask 077
  mkdir -p "$(dirname "${ENV_FILE}")"
  tighten_env_dir
  local token chat_id watch agent_id base_url
  read -rsp "dedicated bot token (hidden): " token; echo
  read -rp "chat id (numeric; --discover-chat prints it): " chat_id
  read -rp "watched logins (comma-separated, e.g. LOGIN1,LOGIN2): " watch
  read -rp "F402 agent id (e.g. YOURAGENT): " agent_id
  # The portal origin is required: a wrong default silently 403s every poll
  # while the session was minted for another host (2026-12-13 incident).
  read -rp "F402 portal origin [https://www.fantasy402.net]: " base_url
  base_url="${base_url:-https://www.fantasy402.net}"
  # Bare origin only: a path or query would be spliced into /cloud/api/... and
  # poll an endpoint the session was minted for nowhere near (2026-12-13).
  [[ "${base_url}" =~ ^https?://[^/?#]+$ ]] || {
    echo "error: F402_BASE_URL must be a bare http(s) origin (no path or query); nothing written" >&2; exit 1
  }
  [[ -n "${token}" && -n "${chat_id}" && -n "${watch}" && -n "${agent_id}" && -n "${base_url}" ]] || {
    echo "error: all five values are required; nothing written" >&2; exit 1
  }
  {
    printf 'TELEGRAM_TICKER_BOT_TOKEN=%s\n' "${token}"
    printf 'TELEGRAM_TICKER_CHAT_ID=%s\n' "${chat_id}"
    printf 'TELEGRAM_TICKER_WATCH_LOGINS=%s\n' "${watch}"
    printf 'F402_AGENT_ID=%s\n' "${agent_id}"
    printf 'F402_BASE_URL=%s\n' "${base_url}"
  } > "${ENV_FILE}"
  chmod 0600 "${ENV_FILE}"
  echo "wrote ${ENV_FILE} (0600); values were not printed"
}

require_env_file() {
  [[ -f "${ENV_FILE}" ]] || {
    echo "error: ${ENV_FILE} is missing" >&2
    echo "  create it: scripts/install_f402_ticker_telegram_agent.sh install --create-env" >&2
    echo "  or by hand at 0600 with TELEGRAM_TICKER_BOT_TOKEN, TELEGRAM_TICKER_CHAT_ID," >&2
    echo "  TELEGRAM_TICKER_WATCH_LOGINS, F402_AGENT_ID, F402_BASE_URL (see docs/runbooks/f402_ticker_telegram.md)" >&2
    exit 1
  }
  chmod 0600 "${ENV_FILE}"
  tighten_env_dir
  local missing
  missing="$(env_file_missing_keys || true)"
  if [[ -n "${missing}" ]]; then
    echo "error: ${ENV_FILE} is missing values for: $(printf '%s' "${missing}" | tr '\n' ' ')" >&2
    exit 1
  fi
}

render_plist() {
  local bun_bin="$1" mode="$2" target="$3"
  RENDER_MODE="${mode}" \
  RENDER_TEMPLATE="${REPO_PATH}/infra/launchd/${LABEL}.plist" \
  RENDER_TARGET="${target}" \
  RENDER_HOME="${HOME}" \
  RENDER_REPO="${REPO_PATH}" \
  RENDER_BUN_BIN="${bun_bin}" \
  RENDER_BUN_BIN_DIR="$(dirname "${bun_bin}")" \
  RENDER_RUNTIME_ENV_FILE="${ENV_FILE}" \
    "${bun_bin}" --no-env-file -e '
      import { chmodSync, readFileSync, writeFileSync } from "node:fs";
      const escapeXml = (v) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const env = process.env;
      let xml = readFileSync(env.RENDER_TEMPLATE ?? "", "utf8");
      for (const [token, value] of [
        ["__OPERATOR_HOME__", env.RENDER_HOME],
        ["__REPO_PATH__", env.RENDER_REPO],
        ["__BUN_BIN_DIR__", env.RENDER_BUN_BIN_DIR],
        ["__BUN_BIN__", env.RENDER_BUN_BIN],
        ["__RUNTIME_ENV_FILE__", env.RENDER_RUNTIME_ENV_FILE],
      ]) {
        xml = xml.replaceAll(token, escapeXml(value ?? ""));
      }
      if (env.RENDER_MODE === "stdout") process.stdout.write(xml);
      else { writeFileSync(env.RENDER_TARGET ?? "", xml, { encoding: "utf8", mode: 0o600 }); chmodSync(env.RENDER_TARGET ?? "", 0o600); }
    '
}

cmd_install() {
  validate_target_repo
  local bun_bin uid
  bun_bin="$(resolve_bun_bin)"
  uid="$(id -u)"
  local template="${REPO_PATH}/infra/launchd/${LABEL}.plist"
  [[ -f "${template}" ]] || { echo "error: template missing at ${template}" >&2; exit 1; }

  if [[ "${PRINT_ONLY}" -eq 1 ]]; then
    render_plist "${bun_bin}" stdout /dev/null
    return 0
  fi

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "dry-run: repo=${REPO_PATH}"
    echo "dry-run: bun=${bun_bin}"
    echo "dry-run: label=${LABEL}"
    echo "dry-run: env_file=${ENV_FILE} exists=$([[ -f "${ENV_FILE}" ]] && echo yes || echo no)"
    [[ -f "${ENV_FILE}" ]] && echo "dry-run: missing_keys=$(env_file_missing_keys | tr '\n' ' ')"
    [[ "${NO_LOAD}" -eq 1 ]] && echo "dry-run: --no-load would skip launchctl bootstrap" || echo "dry-run: would launchctl bootstrap gui/${uid}/${LABEL}"
    return 0
  fi

  if [[ "${CREATE_ENV}" -eq 1 ]]; then create_env_file; fi
  require_env_file

  mkdir -p "${HOME}/Library/LaunchAgents" "${REPO_PATH}/scratch"
  local target_plist="${HOME}/Library/LaunchAgents/${LABEL}.plist"
  render_plist "${bun_bin}" file "${target_plist}"
  if command -v plutil >/dev/null 2>&1; then plutil -lint "${target_plist}" >/dev/null; fi

  if [[ "${NO_LOAD}" -eq 1 ]]; then
    echo "written (not loaded): ${target_plist}"
    echo "  load: launchctl bootstrap gui/${uid} ${target_plist}"
  else
    launchctl bootout "gui/${uid}/${LABEL}" 2>/dev/null || true
    # launchd answers EIO ("Bootstrap failed: 5: Input/output error") when the
    # job is bootstrapped in the same breath as its bootout — observed twice on
    # 2026-12-13, and each time it left the desk with no watcher loaded. Retry,
    # then fail loudly rather than report an install that is not running.
    local attempt err
    for attempt in 1 2 3 4 5; do
      if err="$(launchctl bootstrap "gui/${uid}" "${target_plist}" 2>&1)"; then break; fi
      if [[ "${attempt}" -eq 5 ]]; then
        echo "error: launchctl bootstrap failed after ${attempt} attempts: ${err}" >&2
        echo "  the agent is NOT loaded; re-run 'install' or 'launchctl bootstrap gui/${uid} ${target_plist}'" >&2
        exit 1
      fi
      sleep "${attempt}"
    done
    launchctl print "gui/${uid}/${LABEL}" >/dev/null 2>&1 || {
      echo "error: ${LABEL} is not loaded after bootstrap; check plutil -lint ${target_plist}" >&2
      exit 1
    }
    echo "installed: ${target_plist}"
  fi
  echo "logs: tail -f ${REPO_PATH}/scratch/f402-ticker-telegram.stderr.log"
}

cmd_uninstall() {
  local uid target_plist
  uid="$(id -u)"
  target_plist="${HOME}/Library/LaunchAgents/${LABEL}.plist"
  launchctl bootout "gui/${uid}/${LABEL}" 2>/dev/null || true
  if [[ -f "${target_plist}" ]]; then
    rm -f "${target_plist}"
    echo "removed: ${target_plist} (env file kept at ${ENV_FILE})"
  else
    echo "nothing to remove at ${target_plist}"
  fi
}

cmd_status() {
  local uid
  uid="$(id -u)"
  echo "=== ${LABEL} ==="
  if launchctl print "gui/${uid}/${LABEL}" >/dev/null 2>&1; then
    launchctl print "gui/${uid}/${LABEL}" | grep -E 'state =|pid =|last exit code =|path =' || true
  else
    echo "not loaded"
  fi
  echo "env_file: ${ENV_FILE} exists=$([[ -f "${ENV_FILE}" ]] && echo yes || echo no)"
}

parse_args "$@"
case "${ACTION}" in
  install) cmd_install ;;
  uninstall) cmd_uninstall ;;
  status) cmd_status ;;
esac
