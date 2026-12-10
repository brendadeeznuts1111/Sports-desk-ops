/**
 * @file packages/sportsdesk-ops/src/dashboard/bun_types_kind_pack.ts
 * @description One-byte index kind: high nibble = catalog domain, low nibble =
 * symbol kind. This is the on-wire contract consumed by the dashboard client.
 */

/** High-nibble domains. 0x0-0x4 are allocated; 0x5-0xf are reserved. */
export const DOMAIN_SOA_DIM = 0 as const;
export const DOMAIN_BUN_NATIVE = 1 as const;
export const DOMAIN_WEB_GLOBALS = 2 as const;
export const DOMAIN_NODE_CORE = 3 as const;
export const DOMAIN_NODE_NEXT = 4 as const;

/** Low-nibble symbol kinds. 0 is the module/SoA root, not a catalog kind. */
export const SYM_MODULE = 0 as const;
export const SYM_FUNCTION = 1 as const;
export const SYM_CLASS = 2 as const;
export const SYM_INTERFACE = 3 as const;
export const SYM_TYPE = 4 as const;
export const SYM_NAMESPACE = 5 as const;
export const SYM_CONST = 6 as const;

declare const packedKindBrand: unique symbol;

/** Branded byte so an unpacked number cannot be passed where a packed kind is required. */
export type PackedKind = number & { readonly [packedKindBrand]: true };

function assertNibble(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0x0f) {
    throw new RangeError(`${label} must be a nibble (0-15), got ${value}`);
  }
}

/** Pack `(domain << 4) | kind`; both halves must fit a nibble. */
export function packKindByte(domain: number, kind: number): PackedKind {
  assertNibble(domain, "domain");
  assertNibble(kind, "kind");
  return ((domain << 4) | kind) as PackedKind;
}

export function unpackDomain(packed: PackedKind): number {
  return (packed >> 4) & 0x0f;
}

export function unpackKind(packed: PackedKind): number {
  return packed & 0x0f;
}
