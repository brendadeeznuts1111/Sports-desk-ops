#!/usr/bin/env bash
# Answer "can this change affect the code-mode job?" so the one heavy job skips unrelated PRs.
#
# Why this exists: `ci.yml` no longer filters `pull_request` by path. Branch protection requires
# `market-index` and `verify-changed`, and a workflow that never triggers reports neither, so a
# `.mailmap`-only (or docs-only) PR sat at "Expected — waiting for status to be reported" and
# could not merge. Always triggering is the fix; this script keeps the cost of that honest by
# letting `code-mode` skip a PR that touches none of its inputs instead of re-introducing a
# trigger filter. The inputs come from `scripts/ci/code_mode_scope.ts` (import closure of the
# Code Mode suites plus the files they read at runtime).
#
# FAIL-OPEN BY CONSTRUCTION: a wrong "skip" would hide a real gate, a wrong "run" only costs
# runner minutes, so every unknown — a diff error, a shallow base, a scope-script failure —
# resolves to run=true.
#
# Emits `run=true|false` to $GITHUB_OUTPUT when set (GitHub Actions step output); always prints
# the decision and the files that forced it, so a reviewer can check the call in the job log.
set -uo pipefail

ROOT=$(git -C "${BASH_SOURCE%/*}/../.." rev-parse --show-toplevel) || {
  echo "changed-code: not a git checkout; treating as code"
  exit 0
}
cd "$ROOT" || exit 0

emit() {
  local run="$1"
  echo "changed-code: run=$run range=${RANGE:-none}"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "run=$run" >>"$GITHUB_OUTPUT"
  fi
}

# Same range resolution as scripts/ci/test-changed-plugins.sh: PR base ref, else the push's
# previous tip, else the parent commit for a local run.
if [[ -n "${GITHUB_BASE_REF:-}" ]]; then
  git fetch origin "$GITHUB_BASE_REF" --depth=1 2>/dev/null || true
  RANGE="origin/${GITHUB_BASE_REF}...HEAD"
elif [[ -n "${GITHUB_EVENT_BEFORE:-}" && ! "${GITHUB_EVENT_BEFORE}" =~ ^0+$ ]] \
  && git rev-parse --verify -q "${GITHUB_EVENT_BEFORE}^{commit}" >/dev/null; then
  RANGE="${GITHUB_EVENT_BEFORE}..HEAD"
elif git rev-parse --verify -q 'HEAD^' >/dev/null; then
  RANGE="HEAD^..HEAD"
else
  echo "changed-code: no base to diff against; treating as code"
  emit true
  exit 0
fi

if ! CHANGED=$(git diff --name-only "$RANGE" 2>/dev/null); then
  echo "changed-code: git diff failed for $RANGE; treating as code"
  emit true
  exit 0
fi

if [[ -z "${CHANGED//[[:space:]]/}" ]]; then
  echo "changed-code: no files changed; nothing to run"
  emit false
  exit 0
fi

HITS=$(printf '%s\n' "$CHANGED" | bun scripts/ci/code_mode_scope.ts)
scope=$?
case "$scope" in
  0)
    echo "changed-code: Code Mode input(s) changed:"
    printf '%s\n' "$HITS" | sed 's/^/  /'
    emit true
    ;;
  10)
    echo "changed-code: no Code Mode input changed"
    emit false
    ;;
  *)
    echo "changed-code: scope script failed (exit $scope); treating as code"
    emit true
    ;;
esac
