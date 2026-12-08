/**
 * @file lib/workspace_path_guard.ts
 * @description Shared fail-closed path confinement for read-only MCP and Code Mode
 * file bindings (`read_json_file`, `sportsdesk_terminal_profile`, etc.).
 *
 * Enforces:
 *  - No null bytes, URI schemes, or `..` traversal segments
 *  - Explicit extension allowlist (e.g. `.json`, `.sqlite`, `.db`)
 *  - Explicit secret/credential filename denial (`.env*`, `.pem`, `.key`, `id_rsa`,
 *    `*secret*`, `*token*`, `*credential*`, `*password*`, `*keychain*`, `*cookie*`,
 *    `*session*`, `*service-account*`, `*auth*`, `.npmrc`, `.netrc`)
 *  - Workspace directory allowlist containment
 *  - Target AND nearest-existing-ancestor `realpathSync` symlink containment
 *    (so even non-existent leaves inside a symlinked parent directory fail closed)
 */

import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export const FORBIDDEN_SECRET_FILENAME_PATTERN =
  /(?:^|\/)(?:\.env(?:\.|$)|cloudflare\.env$|\.npmrc$|\.netrc$|id_rsa(?:\.|$)|id_ed25519(?:\.|$)|.*(?:secret|token|credential|password|keychain|cookie|session|service[-_]?account|auth).*|.*\.(?:pem|key|p12|pfx)$)/iu;

export interface WorkspacePathGuardOptions {
  readonly repoRoot: string;
  readonly allowedDirs: readonly string[];
  readonly allowedExtensions: readonly string[];
  readonly bindingName: string;
  readonly errorCode: string;
}

function isInsideAllowedDirs(
  relPosixPath: string,
  allowedDirs: readonly string[],
): boolean {
  return allowedDirs.some(
    (dir) => relPosixPath === dir || relPosixPath.startsWith(`${dir}/`),
  );
}

function nearestExistingAncestor(candidatePath: string): string | null {
  let current = candidatePath;
  for (let depth = 0; depth < 64; depth += 1) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** Static-only SSOT path confinement helper for workspace file-reading bindings. */
export class WorkspacePathGuard {
  private constructor() {}

  /**
   * Validate and resolve a caller-supplied path against explicit allowlisted
   * workspace directories and file extensions. Fails closed on traversal,
   * symlink escapes (including non-existent leaves under symlinked parents),
   * disallowed extensions, and credential-shaped filenames.
   */
  static resolveAllowlistedPath(
    rawPath: string,
    options: WorkspacePathGuardOptions,
  ): string {
    const { repoRoot, allowedDirs, allowedExtensions, bindingName, errorCode } =
      options;
    const trimmed = rawPath.trim();
    if (
      trimmed === "" ||
      trimmed.includes("\0") ||
      /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    ) {
      throw new Error(
        `${errorCode}: Invalid file path supplied to ${bindingName}.`,
      );
    }

    const posixTrimmed = trimmed.replaceAll("\\", "/");
    if (posixTrimmed.split("/").includes("..")) {
      throw new Error(
        `${errorCode}: Path traversal ('..') is forbidden in ${bindingName}.`,
      );
    }

    const lower = posixTrimmed.toLowerCase();
    const hasAllowedExt = allowedExtensions.some((ext) =>
      lower.endsWith(ext.toLowerCase()),
    );
    if (!hasAllowedExt) {
      throw new Error(
        `${errorCode}: ${bindingName} only permits extensions (${allowedExtensions.join(", ")}).`,
      );
    }

    if (FORBIDDEN_SECRET_FILENAME_PATTERN.test(posixTrimmed)) {
      throw new Error(
        `${errorCode}: Credential- or secret-named paths are forbidden in ${bindingName}.`,
      );
    }

    const rootReal = realpathSync(repoRoot);
    const candidate = isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(rootReal, trimmed);
    const relCandidate = relative(rootReal, candidate).replaceAll("\\", "/");
    if (
      relCandidate === "" ||
      relCandidate.startsWith("..") ||
      isAbsolute(relCandidate) ||
      !isInsideAllowedDirs(relCandidate, allowedDirs)
    ) {
      throw new Error(
        `${errorCode}: Path must resolve inside allowlisted directories (${allowedDirs.join(", ")}).`,
      );
    }

    if (existsSync(candidate)) {
      const resolvedReal = realpathSync(candidate);
      const relReal = relative(rootReal, resolvedReal).replaceAll("\\", "/");
      if (
        relReal === "" ||
        relReal.startsWith("..") ||
        isAbsolute(relReal) ||
        !isInsideAllowedDirs(relReal, allowedDirs) ||
        FORBIDDEN_SECRET_FILENAME_PATTERN.test(relReal)
      ) {
        throw new Error(
          `${errorCode}: Symlink target escapes allowlisted directories for ${bindingName}.`,
        );
      }
      return resolvedReal;
    }

    const ancestor = nearestExistingAncestor(dirname(candidate));
    if (ancestor !== null) {
      const ancestorReal = realpathSync(ancestor);
      const relAncestor = relative(rootReal, ancestorReal).replaceAll(
        "\\",
        "/",
      );
      if (
        relAncestor.startsWith("..") ||
        isAbsolute(relAncestor) ||
        (relAncestor !== "" && !isInsideAllowedDirs(relAncestor, allowedDirs))
      ) {
        throw new Error(
          `${errorCode}: Symlink ancestor escapes allowlisted directories for ${bindingName}.`,
        );
      }
    }

    return candidate;
  }
}
