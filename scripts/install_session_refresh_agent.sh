#!/usr/bin/env bash
# Install, remove, or inspect the SportsDesk LaunchAgents (`session-refresh` + its silence
# watchdog, and/or `daemon`).
#
# `session-refresh` (the refresher and its watchdog) runs Bun directly with `--no-env-file` and
# takes its credentials from the login keychain. It does not require `.env.op`, `op`, or
# `OP_SERVICE_ACCOUNT_TOKEN`.
#
# `session-refresh-op` keeps the same labels but runs the refresher through
# `op run --env-file=__REPO_PATH__/.env.op -- __BUN_BIN__ ...`, so F402 credentials come from the
# injected environment and never from a per-item Keychain ACL. It requires `.env.op` plus
# `OP_SERVICE_ACCOUNT_TOKEN`.
#
# `session-refresh-env` resolves `.env.op` once at install time and writes a 0600 runtime env file
# that the installed plist passes to Bun. Use it when `op` itself cannot run under launchd.
#
# `daemon` still uses the op wrapper (`op run --env-file=__REPO_PATH__/.env.op -- __BUN_BIN__
# --no-env-file run ...`) with `OP_SERVICE_ACCOUNT_TOKEN` stored inside a `chmod 0600`
# LaunchAgent plist, so an unattended boot never blocks on the `.env` 1Password Desktop FIFO.
#
# Usage:
#   scripts/install_session_refresh_agent.sh install [options]
#   scripts/install_session_refresh_agent.sh uninstall [--target session-refresh|daemon|both]
#   scripts/install_session_refresh_agent.sh status [--target session-refresh|daemon|both]
#
# `install --repo-path <dir>` installs the agent for another checkout (for example a clean
# worktree of main): the plist's WorkingDirectory becomes that path, so the 5-minute refresher
# runs that tree's code. `--print` / `--dry-run` never write or load; `--no-load` writes without
# bootstrapping.
#
# Defaults to `--target session-refresh` so existing runbooks continue to work unchanged.
# `--target daemon` (or `both`) requires `.env.op` in the repo root and
# `OP_SERVICE_ACCOUNT_TOKEN` exported in the calling interactive shell. No secret is printed or
# passed via command-line argv.

set -euo pipefail

REPO_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SESSION_REFRESH_LABEL="com.bookdeskops.sportsdesk.session-refresh"
SESSION_WATCH_LABEL="com.bookdeskops.sportsdesk.session-watch"
DAEMON_LABEL="com.bookdeskops.sportsdesk.daemon"
RUNTIME_ENV_FILE="${HOME}/.local/state/sportsdesk/f402-session.env"
TARGET="session-refresh"
ACTION=""
REPO_PATH_OVERRIDE=""
PRINT_ONLY=0
DRY_RUN=0
NO_LOAD=0

usage() {
  cat >&2 <<'USAGE'
install_session_refresh_agent.sh install|uninstall|status [options]

  install    Render the selected templates, write chmod 0600 plist(s) to
             ~/Library/LaunchAgents/, lint them when `plutil` is available, and
             `launchctl bootstrap` them.
             `--target session-refresh` installs the keychain-direct refresher and its
             independent watchdog; no `.env.op`/op token is needed.
             `--target session-refresh-op` installs the same refresher/watchdog pair but
             runs the refresher through `op run --env-file=.env.op`; requires `.env.op`
             plus `OP_SERVICE_ACCOUNT_TOKEN`.
             `--target session-refresh-env` resolves `.env.op` once, writes the refresher's
             keys to a 0600 runtime file, and runs Bun with an explicit env file; use it when
             the 1Password CLI cannot execute under launchd. Requires `.env.op` plus
             `OP_SERVICE_ACCOUNT_TOKEN` at install time only.
             `--target daemon` (or `both`) also installs the op-wrapped webview daemon and
             requires `${REPO_PATH}/.env.op` plus `OP_SERVICE_ACCOUNT_TOKEN`.
  uninstall  `launchctl bootout` the selected agent(s) and remove the installed plist(s).
  status     Print `launchctl print` / `launchctl list` state for the selected agent(s).

Options:
  --target session-refresh|session-refresh-op|session-refresh-env|daemon|both   Which templates (default: session-refresh).
  --repo-path <dir>                      Checkout the agent should run (default: this script's
                                         parent repo). The plist's WorkingDirectory is this path;
                                         it must contain the code the refresher should execute.
  --print                                Render the plist(s) to stdout and exit; writes and loads
                                         nothing.
  --dry-run                              Validate and print the install plan; writes and loads
                                         nothing.
  --no-load                              Write the plist(s) but skip launchctl bootstrap.
USAGE
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      install|uninstall|status)
        if [[ -n "${ACTION}" ]]; then
          echo "error: duplicate action '$1'" >&2
          usage
          exit 2
        fi
        ACTION="$1"
        shift
        ;;
      --target)
        if [[ $# -lt 2 ]]; then
          echo "error: --target requires a value (session-refresh|daemon|both)" >&2
          exit 2
        fi
        TARGET="$2"
        shift 2
        ;;
      --target=*)
        TARGET="${1#--target=}"
        shift
        ;;
      --repo-path)
        if [[ $# -lt 2 ]]; then
          echo "error: --repo-path requires a directory" >&2
          exit 2
        fi
        REPO_PATH_OVERRIDE="$2"
        shift 2
        ;;
      --repo-path=*)
        REPO_PATH_OVERRIDE="${1#--repo-path=}"
        shift
        ;;
      --print)
        PRINT_ONLY=1
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --no-load)
        NO_LOAD=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "error: unknown argument '$1'" >&2
        usage
        exit 2
        ;;
    esac
  done

  if [[ -z "${ACTION}" ]]; then
    usage
    exit 2
  fi

  case "${TARGET}" in
    session-refresh|session-refresh-op|session-refresh-env|daemon|both) ;;
    *)
      echo "error: invalid --target '${TARGET}' (expected session-refresh, daemon, or both)" >&2
      exit 2
      ;;
  esac

  if [[ -n "${REPO_PATH_OVERRIDE}" ]]; then
    if [[ ! -d "${REPO_PATH_OVERRIDE}" ]]; then
      echo "error: --repo-path '${REPO_PATH_OVERRIDE}' is not a directory" >&2
      exit 2
    fi
    REPO_PATH="$(cd "${REPO_PATH_OVERRIDE}" && pwd -P)"
  fi
}

selected_labels() {
  case "${TARGET}" in
    session-refresh|session-refresh-op|session-refresh-env)
      printf '%s\n%s\n' "${SESSION_REFRESH_LABEL}" "${SESSION_WATCH_LABEL}"
      ;;
    daemon) printf '%s\n' "${DAEMON_LABEL}" ;;
    both)
      printf '%s\n%s\n%s\n' "${DAEMON_LABEL}" "${SESSION_REFRESH_LABEL}" "${SESSION_WATCH_LABEL}"
      ;;
  esac
}

# The op-backed refresher shares the session-refresh label but ships a separate template.
template_for_label() {
  local label="$1"
  if [[ "${TARGET}" == "session-refresh-op" && "${label}" == "${SESSION_REFRESH_LABEL}" ]]; then
    printf '%s' "${REPO_PATH}/infra/launchd/${SESSION_REFRESH_LABEL}.op.plist"
    return
  fi
  if [[ "${TARGET}" == "session-refresh-env" && "${label}" == "${SESSION_REFRESH_LABEL}" ]]; then
    printf '%s' "${REPO_PATH}/infra/launchd/${SESSION_REFRESH_LABEL}.env.plist"
    return
  fi
  printf '%s' "${REPO_PATH}/infra/launchd/${label}.plist"
}

# The agent runs whatever tree its plist WorkingDirectory names. Refuse a directory that does
# not look like this repo, and warn when that tree predates browser-free renewal or is a moving
# branch — the 2026-11-28 failure mode (a shared checkout later switched branches).
validate_target_repo() {
  local refresh_script="${REPO_PATH}/scripts/f402_session_refresh.ts"
  if [[ ! -f "${refresh_script}" ]]; then
    echo "error: ${refresh_script} not found; --repo-path must point at a sportsdesk-ops checkout" >&2
    exit 1
  fi
  if ! grep -q 'renewF402Session' "${refresh_script}"; then
    echo "warning: ${REPO_PATH} predates browser-free renewal (no renewF402Session); install from a checkout of main" >&2
  fi
  if git -C "${REPO_PATH}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    local branch dirty
    branch="$(git -C "${REPO_PATH}" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
    if [[ "${branch}" != "main" ]]; then
      echo "warning: ${REPO_PATH} is on branch '${branch}', not main; the agent will run that tree" >&2
    fi
    dirty="$(git -C "${REPO_PATH}" status --porcelain 2>/dev/null || true)"
    if [[ -n "${dirty}" ]]; then
      echo "warning: ${REPO_PATH} has uncommitted changes; the agent will run that tree" >&2
    fi
  fi
}

# True when any selected template still uses the op wrapper. Keychain-direct templates do not,
# so `session-refresh` needs no `.env.op`, `op`, or service-account token.
templates_need_op() {
  local label template
  while IFS= read -r label; do
    template="$(template_for_label "${label}")"
    if [[ -f "${template}" ]] && grep -qE '__OP_BIN__|__OP_SERVICE_ACCOUNT_TOKEN__' "${template}"; then
      return 0
    fi
  done < <(selected_labels)
  return 1
}

resolve_bun_bin() {
  local bun_bin
  bun_bin="$(command -v bun || true)"
  if [[ -z "${bun_bin}" && -x "${HOME}/.bun/bin/bun" ]]; then
    bun_bin="${HOME}/.bun/bin/bun"
  fi
  if [[ -z "${bun_bin}" ]]; then
    echo "error: 'bun' not found; install Bun 1.4.5+ before running install" >&2
    exit 1
  fi
  printf '%s' "${bun_bin}"
}

resolve_op_bin() {
  local op_bin
  op_bin="$(command -v op || true)"
  if [[ -z "${op_bin}" && -x "/opt/homebrew/bin/op" ]]; then
    op_bin="/opt/homebrew/bin/op"
  fi
  if [[ -z "${op_bin}" && -x "/usr/local/bin/op" ]]; then
    op_bin="/usr/local/bin/op"
  fi
  if [[ -z "${op_bin}" ]]; then
    echo "error: 1Password CLI ('op') not found on PATH or /opt/homebrew/bin/op" >&2
    exit 1
  fi
  printf '%s' "${op_bin}"
}

render_plist_from_env() {
  local bun_bin="$1"
  local template_plist="$2"
  local target_plist="$3"

  # Pass token/paths via environment variables (never CLI args) and XML-escape replacements so
  # special characters (`&`, `<`, `>`) cannot produce invalid plist XML.
  RENDER_TEMPLATE="${template_plist}" \
  RENDER_TARGET="${target_plist}" \
    "${bun_bin}" --no-env-file -e '
      import { chmodSync, readFileSync, writeFileSync } from "node:fs";
      const escapeXml = (value) =>
        value
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
      const templatePath = process.env.RENDER_TEMPLATE ?? "";
      const targetPath = process.env.RENDER_TARGET ?? "";
      const replacements = new Map([
        ["__OPERATOR_HOME__", process.env.RENDER_HOME ?? ""],
        ["__REPO_PATH__", process.env.RENDER_REPO ?? ""],
        ["__OP_BIN__", process.env.RENDER_OP_BIN ?? ""],
        ["__BUN_BIN__", process.env.RENDER_BUN_BIN ?? ""],
        ["__BUN_BIN_DIR__", process.env.RENDER_BUN_BIN_DIR ?? ""],
        ["__RUNTIME_ENV_FILE__", process.env.RENDER_RUNTIME_ENV_FILE ?? ""],
        ["__ENV_FILE__", process.env.RENDER_RUNTIME_ENV_FILE ?? ""],
        ["__OP_SERVICE_ACCOUNT_TOKEN__", process.env.OP_SERVICE_ACCOUNT_TOKEN ?? ""],
      ]);
      let xml = readFileSync(templatePath, "utf8");
      for (const [token, value] of replacements) {
        xml = xml.replaceAll(token, escapeXml(value));
      }
      if (process.env.RENDER_MODE === "stdout") {
        process.stdout.write(xml);
      } else {
        writeFileSync(targetPath, xml, { encoding: "utf8", mode: 0o600 });
        chmodSync(targetPath, 0o600);
      }
    '
}

cmd_install() {
  validate_target_repo

  local needs_op=0
  if templates_need_op; then needs_op=1; fi
  # The materialized-env target needs `op` at install time to resolve `.env.op`, even though the
  # installed agent never runs it.
  if [[ "${TARGET}" == "session-refresh-env" ]]; then needs_op=1; fi

  local bun_bin bun_bin_dir uid op_bin
  bun_bin="$(resolve_bun_bin)"
  bun_bin_dir="$(dirname "${bun_bin}")"
  uid="$(id -u)"

  if [[ "${PRINT_ONLY}" -eq 1 ]]; then
    local label template_plist
    while IFS= read -r label; do
      template_plist="$(template_for_label "${label}")"
      if [[ ! -f "${template_plist}" ]]; then
        echo "error: template missing at ${template_plist}" >&2
        exit 1
      fi
      printf '<!-- %s -->\n' "${label}"
      RENDER_MODE=stdout \
      RENDER_HOME="${HOME}" \
      RENDER_REPO="${REPO_PATH}" \
      RENDER_OP_BIN="" \
      RENDER_BUN_BIN="${bun_bin}" \
      RENDER_BUN_BIN_DIR="${bun_bin_dir}" \
      RENDER_RUNTIME_ENV_FILE="${RUNTIME_ENV_FILE}" \
        render_plist_from_env "${bun_bin}" "${template_plist}" "/dev/null"
    done < <(selected_labels)
    return 0
  fi

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "dry-run: repo=${REPO_PATH}"
    echo "dry-run: bun=${bun_bin}"
    echo "dry-run: target=${TARGET}"
    echo "dry-run: labels=$(selected_labels | tr '\n' ',' | sed 's/,$//')"
    echo "dry-run: would write to ${HOME}/Library/LaunchAgents/"
    if [[ "${needs_op}" -eq 1 ]]; then
      if [[ -n "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]]; then
        echo "dry-run: op token present; op-backed templates can be installed"
      else
        echo "dry-run: OP_SERVICE_ACCOUNT_TOKEN is unset; a real install of this target would stop"
      fi
    fi
    if [[ "${NO_LOAD}" -eq 1 ]]; then
      echo "dry-run: --no-load would skip launchctl bootstrap"
    else
      echo "dry-run: would launchctl bootstrap the selected labels"
    fi
    return 0
  fi

  local env_op_file="${REPO_PATH}/.env.op"
  if [[ "${needs_op}" -eq 1 ]]; then
    if [[ ! -f "${env_op_file}" ]]; then
      echo "error: ${env_op_file} is missing; copy .env.op.example to .env.op and fill op:// refs" >&2
      exit 1
    fi
    chmod 0600 "${env_op_file}"

    if [[ -z "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]]; then
      echo "error: OP_SERVICE_ACCOUNT_TOKEN is unset; export your 1Password service-account token first" >&2
      exit 1
    fi
    op_bin="$(resolve_op_bin)"
    if ! OP_BIN="${op_bin}" "${bun_bin}" --no-env-file run scripts/verify_op_env.ts --file "${env_op_file}" >/dev/null; then
      echo "error: ${env_op_file} did not resolve through 1Password; run 'bun run secrets:op:check' and fix the refs" >&2
      exit 1
    fi
    if [[ "${TARGET}" == "session-refresh-env" ]]; then
      if ! "${op_bin}" run --env-file="${env_op_file}" -- \
        "${bun_bin}" --no-env-file run scripts/write_runtime_env.ts --out "${RUNTIME_ENV_FILE}"; then
        echo "error: could not materialize ${RUNTIME_ENV_FILE} from ${env_op_file}" >&2
        exit 1
      fi
      chmod 0600 "${RUNTIME_ENV_FILE}"
    fi
  else
    op_bin=""
  fi

  mkdir -p "${HOME}/Library/LaunchAgents" "${REPO_PATH}/scratch"

  local label template_plist target_plist
  while IFS= read -r label; do
    template_plist="$(template_for_label "${label}")"
    target_plist="${HOME}/Library/LaunchAgents/${label}.plist"
    if [[ ! -f "${template_plist}" ]]; then
      echo "error: template missing at ${template_plist}" >&2
      exit 1
    fi

    RENDER_MODE=file \
    RENDER_HOME="${HOME}" \
    RENDER_REPO="${REPO_PATH}" \
    RENDER_OP_BIN="${op_bin}" \
    RENDER_BUN_BIN="${bun_bin}" \
    RENDER_BUN_BIN_DIR="${bun_bin_dir}" \
    RENDER_RUNTIME_ENV_FILE="${RUNTIME_ENV_FILE}" \
      render_plist_from_env "${bun_bin}" "${template_plist}" "${target_plist}"

    if command -v plutil >/dev/null 2>&1; then
      plutil -lint "${target_plist}" >/dev/null
    else
      echo "warning: plutil not found; skipped plist lint for ${target_plist}" >&2
    fi
    if [[ "${NO_LOAD}" -eq 1 ]]; then
      echo "written (not loaded): ${target_plist}"
      echo "  load: launchctl bootstrap gui/${uid} ${target_plist}"
    else
      launchctl bootout "gui/${uid}/${label}" 2>/dev/null || true
      launchctl bootstrap "gui/${uid}" "${target_plist}"
      echo "installed: ${target_plist}"
    fi
  done < <(selected_labels)

  if [[ "${TARGET}" == "session-refresh" || "${TARGET}" == "session-refresh-env" || "${TARGET}" == "both" ]]; then
    echo "next: tail -f ${REPO_PATH}/scratch/f402-session-refresh.jsonl"
    echo "watch: tail -f ${REPO_PATH}/scratch/f402-session-watch.stderr.log"
  fi
  if [[ "${TARGET}" == "daemon" || "${TARGET}" == "both" ]]; then
    echo "next: curl -fsS http://127.0.0.1:4020/health"
  fi
}

cmd_uninstall() {
  local uid label target_plist
  uid="$(id -u)"
  while IFS= read -r label; do
    target_plist="${HOME}/Library/LaunchAgents/${label}.plist"
    launchctl bootout "gui/${uid}/${label}" 2>/dev/null || true
    if [[ -f "${target_plist}" ]]; then
      rm -f "${target_plist}"
      echo "removed: ${target_plist}"
    else
      echo "nothing to remove at ${target_plist}"
    fi
  done < <(selected_labels)
  if [[ "${TARGET}" == "session-refresh-env" && -f "${RUNTIME_ENV_FILE}" ]]; then
    rm -f "${RUNTIME_ENV_FILE}"
    echo "removed: ${RUNTIME_ENV_FILE}"
  fi
}

cmd_status() {
  local uid label
  uid="$(id -u)"
  while IFS= read -r label; do
    echo "=== ${label} ==="
    if launchctl print "gui/${uid}/${label}" >/dev/null 2>&1; then
      launchctl print "gui/${uid}/${label}" | grep -E 'state =|pid =|last exit code =|path =' || true
    else
      echo "not loaded"
    fi
  done < <(selected_labels)
}

parse_args "$@"
case "${ACTION}" in
  install) cmd_install ;;
  uninstall) cmd_uninstall ;;
  status) cmd_status ;;
esac
