export type UiRole =
  | "surface"
  | "border"
  | "border_hairline"
  | "border_interactive"
  | "focus"
  | "text";

export const ROUTE_THRESHOLD_KINDS = [
  "consensus_lag",
  "bayes_shrinkage",
  "liquidity_depth",
  "composite_risk_gate",
] as const;

export type RouteThresholdKind = (typeof ROUTE_THRESHOLD_KINDS)[number];

const UI_ROLES: readonly UiRole[] = [
  "surface",
  "border",
  "border_hairline",
  "border_interactive",
  "focus",
  "text",
];

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export type TokensMeta = {
  schema?: string;
  version: string;
  author?: string;
  updated_at?: string;
};

export type TokensGatesToml = {
  readonly min_body_contrast_ratio_milli: number;
  readonly min_aaa_slate_contrast_milli: number;
  readonly min_ui_component_contrast_milli: number;
  readonly min_cross_state_delta_e00_milli: number;
  readonly min_fresh_vs_stale_delta_e00_milli: number;
  readonly min_adjacent_channel_delta_e00_milli?: number;
};

export type TokensLayoutToml = {
  readonly grid_unit_px: number;
  readonly card_padding_px: number;
  readonly row_height_compact_px: number;
  readonly row_height_comfortable_px: number;
  readonly border_hairline_px: number;
  readonly border_interactive_px: number;
  readonly focus_ring_width_px: number;
  readonly focus_ring_offset_px: number;
  readonly radius_badge_px: number;
  readonly radius_card_px: number;
  readonly radius_modal_px: number;
};

export type TokensMotionToml = {
  readonly aria_live_coalesce_ms: number;
  readonly tooltip_delay_ms: number;
  readonly drawer_transition_ms: number;
  readonly pulse_critical_period_ms: number;
};

export type CasStateToml = {
  readonly key: string;
  readonly state_id: string;
  readonly token_name: string;
  readonly fg_hex: string;
  readonly bg_hex: string;
  readonly border_hex: string;
  readonly glyph: string;
  readonly description: string;
};

export type TomlAnsiProfile = {
  readonly profile_id: string;
  readonly colors: boolean;
  readonly columns: number;
  readonly hyperlinks: boolean;
  readonly kitty_graphics: boolean;
  readonly light: boolean;
};

export type TomlAnsiContract = {
  readonly surface_token: string;
  readonly max_dark_surface_l_star_milli: number;
  readonly forbid_ambient_colorfgbg: boolean;
  readonly forbid_kitty_disk_io_in_ci: boolean;
  readonly ascii_fallback_profile: string;
};

export type SurfaceToml = {
  layer_id: "SURFACE.DOM" | "SURFACE.CLI";
  token_name: string;
  hex: string;
  surface_name: string;
  role: string;
  viewport: string;
  protocol: string;
  color_depth: string;
};

export type SlaStateToml = {
  readonly key: string;
  readonly state_id: string;
  readonly token_name: string;
  readonly fg_hex: string;
  readonly bg_hex: string;
  readonly border_hex: string;
  readonly border_style?: string;
  readonly glyph?: string;
  readonly description: string;
};

export type IngestionSlaToml =
  { sla_kind: "latency"; sla_ms: number } | { sla_kind: "sentinel_drop" };

export type IngestionChannelToml = {
  channel_id: number;
  source_bridge_id: number;
  canonical_provenance: string;
  layer_id: string;
  token_name: string;
  legacy_token_name?: string;
  hex: string;
  legacy_wire_hex?: string;
  glyph?: string;
  channel_code: string;
  wire_aliases: readonly string[];
  signal_tier: string;
  transport_uri: string;
  channel_status: string;
  volume_rule: string;
  operational_role: string;
  sla_tens_of_ms: number;
} & IngestionSlaToml;

export type RouteThresholdToml =
  | {
      threshold_kind: "consensus_lag";
      max_lag_ms: number;
    }
  | {
      threshold_kind: "bayes_shrinkage";
      tau_star_basis_points: number;
      min_tickets: number;
    }
  | {
      threshold_kind: "liquidity_depth";
      min_depth_cents: number;
    }
  | {
      threshold_kind: "composite_risk_gate";
      min_toxicity_score: number;
      max_hold_rate_basis_points: number;
      max_deficit_cents: number;
    };

export type RouteToml = {
  route_id: number;
  layer_id: string;
  token_name: string;
  hex: string;
  route_name: string;
  move_flag: string;
  trigger_kind: string;
  mitigation_kind: string;
  operational_role: string;
} & RouteThresholdToml;

export type UiTokenToml = {
  token_name: string;
  hex: string;
  role: UiRole;
  state_slot?: string;
  description: string;
};

export type BitmasksToml = {
  readonly bet_legs: Readonly<Record<string, number>>;
  readonly ui_state: Readonly<Record<string, number>>;
};

export type KeymapSlotToml = {
  readonly key: string;
  readonly slot_index: number;
  readonly bit_mask: number;
  readonly key_code: string;
  readonly keycap: string;
  readonly forensic_mode: number;
  readonly label: string;
};

/** One `:root` alias. Never emitted as an `@property`; never introduces a color. */
export type AliasToml = {
  /** `--kebab-case` custom property emitted as `<alias>: var(<target>);`. */
  readonly alias: string;
  /** Canonical `--sd-*` token the alias resolves to. */
  readonly target: string;
};

export type TokenAliasesToml = {
  /** Emitted into every generated stylesheet (dashboard + static snapshots). */
  readonly legacy: readonly AliasToml[];
  /** Emitted into `src/dashboard/tokens.generated.css` only. */
  readonly dashboard: readonly AliasToml[];
  /** Optional `@media (prefers-contrast: more)` alias overrides. */
  readonly accessibility?: readonly AliasToml[];
};

/**
 * `[palette]`: primitive colours (`--sd-palette-<name>`) that UI aliases and
 * components resolve to when no canonical chrome token carries the value.
 * A palette value may never repeat a `[surfaces.*]` or `[ui.*]` hex: those
 * semantic tokens are the only name for their colour.
 */
export type PaletteToml = Readonly<Record<string, string>>;

/** `[typography]`: font stacks emitted as `--sd-font-<name>` (system fonts only). */
export type TypographyToml = Readonly<Record<string, string>>;

/** `[z_index]`: integer stacking scale emitted as `--sd-z-<name>`. */
export type ZIndexToml = Readonly<Record<string, number>>;

/**
 * `[themes.<name>]`: opt-in theme overrides, `<token> = "--sd-palette-<name>"`.
 * Only `light` exists; it renders as `:root[data-theme="light"]` in the dashboard
 * CSS and never changes the dark `:root` default.
 */
export type ThemesToml = {
  readonly light?: Readonly<Record<string, string>>;
};

export type TokensSsot = {
  meta: TokensMeta;
  palette?: PaletteToml;
  typography?: TypographyToml;
  z_index?: ZIndexToml;
  themes?: ThemesToml;
  gates: TokensGatesToml;
  layout?: TokensLayoutToml;
  motion?: TokensMotionToml;
  surfaces: SurfaceToml[];
  ui: UiTokenToml[];
  sla: SlaStateToml[];
  cas_states?: CasStateToml[];
  cli_ansi_profiles?: Readonly<Record<string, TomlAnsiProfile>>;
  ansi_contract?: TomlAnsiContract;
  bridges: Readonly<Record<string, number>>;
  ingestion: IngestionChannelToml[];
  routes: RouteToml[];
  aliases: TokenAliasesToml;
  bitmasks: BitmasksToml;
  keymap: KeymapSlotToml[];
  tokens: Readonly<Record<string, string>>;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function scanNoFloats(node: unknown, path: string): void {
  if (typeof node === "number" && !Number.isInteger(node)) {
    throw new Error(`ERR_SPEC_FLOAT_THRESHOLD_FORBIDDEN: ${path}=${node}`);
  }
  if (node !== null && typeof node === "object") {
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      scanNoFloats(val, `${path}.${key}`);
    }
  }
}

function reqString(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): string {
  const v = obj[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`[tokens_ssot] ${ctx}: missing or invalid string ${key}`);
  }
  return v;
}

function reqHex(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): string {
  const v = reqString(obj, key, ctx);
  if (!HEX_COLOR_RE.test(v)) {
    throw new Error(
      `[tokens_ssot] ${ctx}: invalid #RRGGBB hex for ${key}: ${v}`,
    );
  }
  return v;
}

function optHex(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !HEX_COLOR_RE.test(v)) {
    throw new Error(
      `[tokens_ssot] ${ctx}: invalid optional #RRGGBB hex for ${key}: ${String(v)}`,
    );
  }
  return v;
}

function optTokenName(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !v.startsWith("--sd-")) {
    throw new Error(
      `[tokens_ssot] ${ctx}: invalid optional --sd-* token for ${key}: ${String(v)}`,
    );
  }
  return v;
}

function reqInt(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new Error(`[tokens_ssot] ${ctx}: missing or invalid integer ${key}`);
  }
  return v;
}

function reqPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): number {
  const v = reqInt(obj, key, ctx);
  if (v <= 0) {
    throw new Error(`[tokens_ssot] ${ctx}: ${key} must be > 0 (got ${v})`);
  }
  return v;
}

function reqIntRange(
  obj: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  ctx: string,
): number {
  const v = reqInt(obj, key, ctx);
  if (v < min || v > max) {
    throw new Error(
      `[tokens_ssot] ${ctx}: ${key} must be in [${min}, ${max}] (got ${v})`,
    );
  }
  return v;
}

function reqStringArray(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): readonly string[] {
  const raw = obj[key];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `[tokens_ssot] ${ctx}: ${key} must be a non-empty string[]`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string" || item.length === 0) {
      throw new Error(
        `[tokens_ssot] ${ctx}: ${key}[${i}] must be a non-empty string`,
      );
    }
    out.push(item);
  }
  return out;
}

function parseMeta(raw: unknown): TokensMeta {
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] meta must be a table");
  }
  const version = reqString(raw, "version", "meta");
  const out: TokensMeta = { version };
  if (typeof raw.schema === "string" && raw.schema.length > 0) {
    out.schema = raw.schema;
  }
  if (typeof raw.author === "string" && raw.author.length > 0) {
    out.author = raw.author;
  }
  if (typeof raw.updated_at === "string" && raw.updated_at.length > 0) {
    out.updated_at = raw.updated_at;
  }
  return out;
}

function optString(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): string | undefined {
  const raw = obj[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(
      `[tokens_ssot] ${ctx}: ${key} must be a non-empty string if provided`,
    );
  }
  return raw;
}

function optPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): number | undefined {
  if (obj[key] === undefined) return undefined;
  return reqPositiveInt(obj, key, ctx);
}

function parseGates(raw: unknown): TokensGatesToml {
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] gates must be a table");
  }
  const minAdjChannel = optPositiveInt(
    raw,
    "min_adjacent_channel_delta_e00_milli",
    "gates",
  );
  return {
    min_body_contrast_ratio_milli: reqPositiveInt(
      raw,
      "min_body_contrast_ratio_milli",
      "gates",
    ),
    min_aaa_slate_contrast_milli: reqPositiveInt(
      raw,
      "min_aaa_slate_contrast_milli",
      "gates",
    ),
    min_ui_component_contrast_milli: reqPositiveInt(
      raw,
      "min_ui_component_contrast_milli",
      "gates",
    ),
    min_cross_state_delta_e00_milli: reqPositiveInt(
      raw,
      "min_cross_state_delta_e00_milli",
      "gates",
    ),
    min_fresh_vs_stale_delta_e00_milli: reqPositiveInt(
      raw,
      "min_fresh_vs_stale_delta_e00_milli",
      "gates",
    ),
    ...(minAdjChannel !== undefined
      ? { min_adjacent_channel_delta_e00_milli: minAdjChannel }
      : {}),
  };
}

function parseLayout(raw: unknown): TokensLayoutToml | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] layout must be a table");
  }
  return {
    grid_unit_px: reqPositiveInt(raw, "grid_unit_px", "layout"),
    card_padding_px: reqPositiveInt(raw, "card_padding_px", "layout"),
    row_height_compact_px: reqPositiveInt(
      raw,
      "row_height_compact_px",
      "layout",
    ),
    row_height_comfortable_px: reqPositiveInt(
      raw,
      "row_height_comfortable_px",
      "layout",
    ),
    border_hairline_px: reqPositiveInt(raw, "border_hairline_px", "layout"),
    border_interactive_px: reqPositiveInt(
      raw,
      "border_interactive_px",
      "layout",
    ),
    focus_ring_width_px: reqPositiveInt(raw, "focus_ring_width_px", "layout"),
    focus_ring_offset_px: reqPositiveInt(raw, "focus_ring_offset_px", "layout"),
    radius_badge_px: reqPositiveInt(raw, "radius_badge_px", "layout"),
    radius_card_px: reqPositiveInt(raw, "radius_card_px", "layout"),
    radius_modal_px: reqPositiveInt(raw, "radius_modal_px", "layout"),
  };
}

function parseMotion(raw: unknown): TokensMotionToml | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] motion must be a table");
  }
  return {
    aria_live_coalesce_ms: reqPositiveInt(
      raw,
      "aria_live_coalesce_ms",
      "motion",
    ),
    tooltip_delay_ms: reqPositiveInt(raw, "tooltip_delay_ms", "motion"),
    drawer_transition_ms: reqPositiveInt(raw, "drawer_transition_ms", "motion"),
    pulse_critical_period_ms: reqPositiveInt(
      raw,
      "pulse_critical_period_ms",
      "motion",
    ),
  };
}

function parseSurface(key: string, raw: unknown): SurfaceToml {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] surfaces.${key}: expected table`);
  }
  const layer_id = reqString(raw, "layer_id", `surfaces.${key}`);
  if (layer_id !== "SURFACE.DOM" && layer_id !== "SURFACE.CLI") {
    throw new Error(
      `[tokens_ssot] surfaces.${key}: unknown layer_id ${layer_id}`,
    );
  }
  return {
    layer_id,
    token_name: reqString(raw, "token_name", `surfaces.${key}`),
    hex: reqHex(raw, "hex", `surfaces.${key}`),
    surface_name: reqString(raw, "surface_name", `surfaces.${key}`),
    role: reqString(raw, "role", `surfaces.${key}`),
    viewport: reqString(raw, "viewport", `surfaces.${key}`),
    protocol: reqString(raw, "protocol", `surfaces.${key}`),
    color_depth: reqString(raw, "color_depth", `surfaces.${key}`),
  };
}

function parseSlaEntry(key: string, raw: unknown): SlaStateToml {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] sla.${key}: expected table`);
  }
  const border_style = optString(raw, "border_style", `sla.${key}`);
  const glyph = optString(raw, "glyph", `sla.${key}`);
  return {
    key,
    state_id: reqString(raw, "state_id", `sla.${key}`),
    token_name: reqString(raw, "token_name", `sla.${key}`),
    fg_hex: reqHex(raw, "fg_hex", `sla.${key}`),
    bg_hex: reqHex(raw, "bg_hex", `sla.${key}`),
    border_hex: reqHex(raw, "border_hex", `sla.${key}`),
    ...(border_style !== undefined ? { border_style } : {}),
    ...(glyph !== undefined ? { glyph } : {}),
    description: reqString(raw, "description", `sla.${key}`),
  };
}

function parseCasStateEntry(key: string, raw: unknown): CasStateToml {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] cas_states.${key}: expected table`);
  }
  return {
    key,
    state_id: reqString(raw, "state_id", `cas_states.${key}`),
    token_name: reqString(raw, "token_name", `cas_states.${key}`),
    fg_hex: reqHex(raw, "fg_hex", `cas_states.${key}`),
    bg_hex: reqHex(raw, "bg_hex", `cas_states.${key}`),
    border_hex: reqHex(raw, "border_hex", `cas_states.${key}`),
    glyph: reqString(raw, "glyph", `cas_states.${key}`),
    description: reqString(raw, "description", `cas_states.${key}`),
  };
}

function parseBridges(raw: unknown): Readonly<Record<string, number>> {
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] bridges must be a table");
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw new Error("[tokens_ssot] bridges must define at least one bridge ID");
  }
  const out: Record<string, number> = {};
  const seen = new Uint8Array(4);
  for (const [k, v] of entries) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 3) {
      throw new Error(
        `[tokens_ssot] bridges.${k}: SourceBridgeId2 must be integer 0..3 (got ${String(v)})`,
      );
    }
    if (seen[v] !== 0) {
      throw new Error(
        `[tokens_ssot] bridges.${k}: duplicate SourceBridgeId2 ${v}`,
      );
    }
    seen[v] = 1;
    out[k] = v;
  }
  return out;
}

function parseIngestionSla(
  key: string,
  raw: Record<string, unknown>,
): IngestionSlaToml {
  const sla_kind = reqString(raw, "sla_kind", `ingestion.${key}`);
  if (sla_kind === "latency") {
    return {
      sla_kind: "latency",
      sla_ms: reqPositiveInt(raw, "sla_ms", `ingestion.${key}`),
    };
  }
  if (sla_kind === "sentinel_drop") {
    return { sla_kind: "sentinel_drop" };
  }
  throw new Error(
    `[tokens_ssot] ingestion.${key}: unknown sla_kind ${JSON.stringify(sla_kind)}`,
  );
}

function parseIngestion(
  key: string,
  raw: unknown,
  seenChannelIds: Uint8Array,
): IngestionChannelToml {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] ingestion.${key}: expected table`);
  }
  const sla = parseIngestionSla(key, raw);
  const channel_id = reqIntRange(raw, "channel_id", 0, 15, `ingestion.${key}`);
  if (seenChannelIds[channel_id] !== 0) {
    throw new Error(
      `[tokens_ssot] ingestion.${key}: duplicate channel_id ${channel_id}`,
    );
  }
  seenChannelIds[channel_id] = 1;

  const source_bridge_id = reqIntRange(
    raw,
    "source_bridge_id",
    0,
    3,
    `ingestion.${key}`,
  );
  const sla_tens_of_ms = reqIntRange(
    raw,
    "sla_tens_of_ms",
    0,
    255,
    `ingestion.${key}`,
  );
  if (sla.sla_kind === "latency" && sla.sla_ms !== sla_tens_of_ms * 10) {
    throw new Error(
      `[tokens_ssot] ingestion.${key}: sla_ms (${sla.sla_ms}) must equal sla_tens_of_ms * 10 (${sla_tens_of_ms * 10})`,
    );
  }
  if (sla.sla_kind === "sentinel_drop" && sla_tens_of_ms !== 0) {
    throw new Error(
      `[tokens_ssot] ingestion.${key}: sentinel_drop channel must have sla_tens_of_ms=0 (got ${sla_tens_of_ms})`,
    );
  }

  const legacy_wire_hex = optHex(raw, "legacy_wire_hex", `ingestion.${key}`);
  const legacy_token_name = optTokenName(
    raw,
    "legacy_token_name",
    `ingestion.${key}`,
  );
  const glyph = optString(raw, "glyph", `ingestion.${key}`);

  const base: IngestionChannelToml = {
    channel_id,
    source_bridge_id,
    canonical_provenance: reqString(
      raw,
      "canonical_provenance",
      `ingestion.${key}`,
    ),
    layer_id: reqString(raw, "layer_id", `ingestion.${key}`),
    token_name: reqString(raw, "token_name", `ingestion.${key}`),
    ...(legacy_token_name !== undefined ? { legacy_token_name } : {}),
    hex: reqHex(raw, "hex", `ingestion.${key}`),
    ...(legacy_wire_hex !== undefined ? { legacy_wire_hex } : {}),
    ...(glyph !== undefined ? { glyph } : {}),
    channel_code: reqString(raw, "channel_code", `ingestion.${key}`),
    wire_aliases: reqStringArray(raw, "wire_aliases", `ingestion.${key}`),
    signal_tier: reqString(raw, "signal_tier", `ingestion.${key}`),
    transport_uri: reqString(raw, "transport_uri", `ingestion.${key}`),
    channel_status: reqString(raw, "channel_status", `ingestion.${key}`),
    volume_rule: reqString(raw, "volume_rule", `ingestion.${key}`),
    operational_role: reqString(raw, "operational_role", `ingestion.${key}`),
    sla_tens_of_ms,
    ...sla,
  };
  return base;
}

function parseRouteThreshold(
  key: string,
  raw: Record<string, unknown>,
): RouteThresholdToml {
  const kind = reqString(raw, "threshold_kind", `routes.${key}`);
  if (!isRouteThresholdKind(kind)) {
    throw new Error(
      `[tokens_ssot] routes.${key}: unknown threshold_kind ${JSON.stringify(kind)}`,
    );
  }
  switch (kind) {
    case "consensus_lag":
      return {
        threshold_kind: kind,
        max_lag_ms: reqPositiveInt(raw, "max_lag_ms", `routes.${key}`),
      };
    case "bayes_shrinkage":
      return {
        threshold_kind: kind,
        tau_star_basis_points: reqIntRange(
          raw,
          "tau_star_basis_points",
          1,
          10000,
          `routes.${key}`,
        ),
        min_tickets: reqPositiveInt(raw, "min_tickets", `routes.${key}`),
      };
    case "liquidity_depth":
      return {
        threshold_kind: kind,
        min_depth_cents: reqPositiveInt(
          raw,
          "min_depth_cents",
          `routes.${key}`,
        ),
      };
    case "composite_risk_gate":
      return {
        threshold_kind: kind,
        min_toxicity_score: reqInt(raw, "min_toxicity_score", `routes.${key}`),
        max_hold_rate_basis_points: reqInt(
          raw,
          "max_hold_rate_basis_points",
          `routes.${key}`,
        ),
        max_deficit_cents: reqInt(raw, "max_deficit_cents", `routes.${key}`),
      };
  }
}

function isRouteThresholdKind(k: string): k is RouteThresholdKind {
  return (
    k === "consensus_lag" ||
    k === "bayes_shrinkage" ||
    k === "liquidity_depth" ||
    k === "composite_risk_gate"
  );
}

function parseRoute(
  key: string,
  raw: unknown,
  seenRouteIds: Uint8Array,
): RouteToml {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] routes.${key}: expected table`);
  }
  const threshold = parseRouteThreshold(key, raw);
  const route_id = reqIntRange(raw, "route_id", 0, 3, `routes.${key}`);
  if (seenRouteIds[route_id] !== 0) {
    throw new Error(
      `[tokens_ssot] routes.${key}: duplicate route_id ${route_id}`,
    );
  }
  seenRouteIds[route_id] = 1;

  return {
    route_id,
    layer_id: reqString(raw, "layer_id", `routes.${key}`),
    token_name: reqString(raw, "token_name", `routes.${key}`),
    hex: reqHex(raw, "hex", `routes.${key}`),
    route_name: reqString(raw, "route_name", `routes.${key}`),
    move_flag: reqString(raw, "move_flag", `routes.${key}`),
    trigger_kind: reqString(raw, "trigger_kind", `routes.${key}`),
    mitigation_kind: reqString(raw, "mitigation_kind", `routes.${key}`),
    operational_role: reqString(raw, "operational_role", `routes.${key}`),
    ...threshold,
  };
}

function parseUi(key: string, raw: unknown): UiTokenToml {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] ui.${key}: expected table`);
  }
  const roleRaw = reqString(raw, "role", `ui.${key}`);
  if (!UI_ROLES.includes(roleRaw as UiRole)) {
    throw new Error(
      `[tokens_ssot] ui.${key}: role must be surface|border|border_hairline|border_interactive|focus|text, got ${JSON.stringify(roleRaw)}`,
    );
  }
  const state_slot =
    typeof raw.state_slot === "string" && raw.state_slot.length > 0
      ? raw.state_slot
      : undefined;
  return {
    token_name: reqString(raw, "token_name", `ui.${key}`),
    hex: reqHex(raw, "hex", `ui.${key}`),
    role: roleRaw as UiRole,
    ...(state_slot !== undefined ? { state_slot } : {}),
    description: reqString(raw, "description", `ui.${key}`),
  };
}

function parseBitmaskGroup(
  raw: unknown,
  ctx: string,
): Readonly<Record<string, number>> {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] ${ctx} must be a table`);
  }
  const out: Record<string, number> = {};
  const seenBits = new Uint8Array(31);
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 30) {
      throw new Error(
        `[tokens_ssot] ${ctx}.${k}: BitSet32 bit position must be integer 0..30 (got ${String(v)})`,
      );
    }
    if (seenBits[v] !== 0) {
      throw new Error(`[tokens_ssot] ${ctx}.${k}: duplicate bit position ${v}`);
    }
    seenBits[v] = 1;
    out[k] = v;
  }
  return out;
}

function parseBitmasks(raw: unknown): BitmasksToml {
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] bitmasks must be a table");
  }
  return {
    bet_legs: parseBitmaskGroup(raw.bet_legs, "bitmasks.bet_legs"),
    ui_state: parseBitmaskGroup(raw.ui_state, "bitmasks.ui_state"),
  };
}

function parseKeymap(raw: unknown): KeymapSlotToml[] {
  const entries = tableValues("keymap", raw);
  if (entries.length !== 10) {
    throw new Error(
      `ERR_A11Y_FOCUS_TRAP_LOOP: keymap must have 10 slots (got ${entries.length})`,
    );
  }
  let unionMask32 = 0;
  const seenKeys = new Uint8Array(256);
  const seenModes = new Uint16Array(16);
  const slots: KeymapSlotToml[] = [];

  for (const [k, v] of entries) {
    if (!isRecord(v)) {
      throw new Error(`[tokens_ssot] keymap.${k}: expected table`);
    }
    const slot_index = reqInt(v, "slot_index", `keymap.${k}`);
    const bit_mask = reqInt(v, "bit_mask", `keymap.${k}`);
    const key_code = reqString(v, "key_code", `keymap.${k}`);
    const keycap = reqString(v, "keycap", `keymap.${k}`);
    const forensic_mode = reqIntRange(v, "forensic_mode", 1, 10, `keymap.${k}`);
    const label = reqString(v, "label", `keymap.${k}`);

    const expectedMask = (1 << slot_index) >>> 0;
    if (slot_index < 0 || slot_index > 9 || bit_mask !== expectedMask) {
      throw new Error("ERR_A11Y_FOCUS_TRAP_LOOP");
    }
    if ((unionMask32 & expectedMask) !== 0) {
      throw new Error("ERR_A11Y_FOCUS_TRAP_LOOP");
    }
    unionMask32 = (unionMask32 | expectedMask) >>> 0;

    const charCode = keycap.charCodeAt(0);
    if (
      keycap.length !== 1 ||
      seenKeys[charCode] !== 0 ||
      seenModes[forensic_mode] !== 0
    ) {
      throw new Error("ERR_SPEC_KEYMAP_COLLISION");
    }
    seenKeys[charCode] = 1;
    seenModes[forensic_mode] = 1;

    slots.push({
      key: k,
      slot_index,
      bit_mask,
      key_code,
      keycap,
      forensic_mode,
      label,
    });
  }

  if (unionMask32 !== 0x03ff) {
    throw new Error("ERR_A11Y_FOCUS_TRAP_LOOP");
  }
  slots.sort((a, b) => a.slot_index - b.slot_index);
  return slots;
}

const SCALE_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function parsePalette(raw: unknown): PaletteToml | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error("[tokens_ssot] palette must be a table");
  const out: Record<string, string> = {};
  const seen = new Map<string, string>();
  for (const [name, v] of Object.entries(raw)) {
    if (!SCALE_NAME_RE.test(name)) {
      throw new Error(`[tokens_ssot] palette.${name}: name must be kebab-case`);
    }
    if (
      typeof v !== "string" ||
      !HEX_COLOR_RE.test(v) ||
      v !== v.toLowerCase()
    ) {
      throw new Error(
        `[tokens_ssot] palette.${name}: invalid lowercase #rrggbb hex (${String(v)})`,
      );
    }
    const dup = seen.get(v);
    if (dup !== undefined) {
      throw new Error(
        `ERR_TOKEN_PALETTE_DUPLICATE: palette.${name} repeats palette.${dup} (${v})`,
      );
    }
    seen.set(v, name);
    out[name] = v;
  }
  return out;
}

function parseTypography(raw: unknown): TypographyToml | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw))
    throw new Error("[tokens_ssot] typography must be a table");
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(raw)) {
    if (!SCALE_NAME_RE.test(name)) {
      throw new Error(
        `[tokens_ssot] typography.${name}: name must be kebab-case`,
      );
    }
    if (
      typeof v !== "string" ||
      v.trim().length === 0 ||
      /[;{}]|url\(/u.test(v)
    ) {
      throw new Error(
        `[tokens_ssot] typography.${name}: font stack must be a plain family list (no url(), ;, {, })`,
      );
    }
    out[name] = v;
  }
  return out;
}

function parseZIndex(raw: unknown): ZIndexToml | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error("[tokens_ssot] z_index must be a table");
  const out: Record<string, number> = {};
  for (const [name, v] of Object.entries(raw)) {
    if (!SCALE_NAME_RE.test(name)) {
      throw new Error(`[tokens_ssot] z_index.${name}: name must be kebab-case`);
    }
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1000) {
      throw new Error(
        `[tokens_ssot] z_index.${name}: integer 0..1000 required (${String(v)})`,
      );
    }
    out[name] = v;
  }
  return out;
}

const THEME_NAMES = new Set(["light"]);
const CSS_CUSTOM_PROPERTY_RE = /^--sd-[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parseThemes(raw: unknown): ThemesToml | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error("[tokens_ssot] themes must be a table");
  let light: Record<string, string> | undefined;
  for (const [theme, table] of Object.entries(raw)) {
    if (!THEME_NAMES.has(theme)) {
      throw new Error(
        `ERR_TOKEN_THEME_UNKNOWN: themes.${theme} (supported: ${[...THEME_NAMES].join(", ")})`,
      );
    }
    if (!isRecord(table)) {
      throw new Error(`[tokens_ssot] themes.${theme} must be a table`);
    }
    const out: Record<string, string> = {};
    for (const [token, target] of Object.entries(table)) {
      if (!CSS_CUSTOM_PROPERTY_RE.test(token)) {
        throw new Error(
          `[tokens_ssot] themes.${theme}: key ${token} must be an --sd-* custom property`,
        );
      }
      if (typeof target !== "string" || !CSS_CUSTOM_PROPERTY_RE.test(target)) {
        throw new Error(
          `[tokens_ssot] themes.${theme}.${token}: value must be an --sd-* token name`,
        );
      }
      out[token] = target;
    }
    light = out;
  }
  return light !== undefined ? { light } : {};
}

function parseTokensMap(raw: unknown): Readonly<Record<string, string>> {
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] tokens must be a table");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string" || !HEX_COLOR_RE.test(v)) {
      throw new Error(
        `[tokens_ssot] tokens.${k}: invalid #RRGGBB hex (${String(v)})`,
      );
    }
    out[k] = v;
  }
  return out;
}

const CUSTOM_PROPERTY_RE = /^--[a-z0-9][a-z0-9-]*$/;

function parseAliasGroup(raw: unknown, ctx: string): AliasToml[] {
  if (raw === undefined) return [];
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] ${ctx} must be a table`);
  }
  const out: AliasToml[] = [];
  for (const [alias, target] of Object.entries(raw)) {
    if (!CUSTOM_PROPERTY_RE.test(alias)) {
      throw new Error(
        `[tokens_ssot] ${ctx}: alias must be a --kebab-case custom property (got ${JSON.stringify(alias)})`,
      );
    }
    if (typeof target !== "string" || !CUSTOM_PROPERTY_RE.test(target)) {
      throw new Error(
        `[tokens_ssot] ${ctx}.${alias}: target must be a --kebab-case token name (got ${String(target)})`,
      );
    }
    out.push({ alias, target });
  }
  return out;
}

/** Every custom property the generator can emit as a canonical token. */
function canonicalTokenNames(ssot: TokensSsot): ReadonlySet<string> {
  const names = new Set<string>();
  for (const surface of ssot.surfaces) names.add(surface.token_name);
  for (const uiToken of ssot.ui) names.add(uiToken.token_name);
  for (const slaState of ssot.sla) {
    names.add(slaState.token_name);
    names.add(`${slaState.token_name}-bg`);
    names.add(`${slaState.token_name}-border`);
  }
  for (const channel of ssot.ingestion) names.add(channel.token_name);
  for (const route of ssot.routes) names.add(route.token_name);
  for (const name of Object.keys(ssot.palette ?? {})) {
    names.add(`--sd-palette-${name}`);
  }
  return names;
}

/** A palette primitive must never shadow the value of a semantic chrome token. */
function validatePalette(ssot: TokensSsot): void {
  const chrome = new Map<string, string>();
  for (const t of [...ssot.surfaces, ...ssot.ui]) {
    chrome.set(t.hex.toLowerCase(), t.token_name);
  }
  for (const [name, hex] of Object.entries(ssot.palette ?? {})) {
    const owner = chrome.get(hex);
    if (owner !== undefined) {
      throw new Error(
        `ERR_TOKEN_PALETTE_SHADOWS_CHROME: palette.${name} (${hex}) duplicates ${owner}; reference ${owner} instead`,
      );
    }
  }
}

/** `[cas_states]` colour custom properties (`-glyph` is a string, so not themable). */
function casColourTokenNames(ssot: TokensSsot): string[] {
  return (ssot.cas_states ?? []).flatMap((c) => [
    c.token_name,
    `${c.token_name}-bg`,
    `${c.token_name}-border`,
  ]);
}

/**
 * A theme must cover every themable colour (otherwise dark values leak into it), may
 * only point at palette primitives, and must not override aliases that already follow
 * a canonical token (they inherit the theme through their target).
 */
function validateThemes(ssot: TokensSsot): void {
  const light = ssot.themes?.light;
  if (light === undefined) return;
  const canonical = canonicalTokenNames(ssot);
  const palette = new Set(
    Object.keys(ssot.palette ?? {}).map((n) => `--sd-palette-${n}`),
  );
  const themableTokens = new Set(
    [...canonical, ...casColourTokenNames(ssot)].filter((n) => !palette.has(n)),
  );
  const aliasTargets = new Map<string, string>();
  for (const a of [...ssot.aliases.legacy, ...ssot.aliases.dashboard]) {
    aliasTargets.set(a.alias, a.target);
  }
  for (const [token, target] of Object.entries(light)) {
    const aliasTarget = aliasTargets.get(token);
    if (aliasTarget !== undefined && !palette.has(aliasTarget)) {
      throw new Error(
        `ERR_TOKEN_THEME_ALIAS_FOLLOWS_TARGET: themes.light.${token} aliases ${aliasTarget}; theme ${aliasTarget} instead`,
      );
    }
    if (!themableTokens.has(token) && aliasTarget === undefined) {
      throw new Error(
        `ERR_TOKEN_THEME_UNKNOWN_TOKEN: themes.light.${token} is not a themable token`,
      );
    }
    if (!palette.has(target)) {
      throw new Error(
        `ERR_TOKEN_THEME_TARGET_NOT_PALETTE: themes.light.${token} -> ${target} (values must be --sd-palette-* primitives)`,
      );
    }
  }
  const required = [
    ...themableTokens,
    ...[...aliasTargets].filter(([, t]) => palette.has(t)).map(([a]) => a),
  ];
  const missing = required.filter((n) => !(n in light));
  if (missing.length > 0) {
    throw new Error(
      `ERR_TOKEN_THEME_INCOMPLETE: themes.light leaves ${missing.length} token(s) on dark values: ${missing.join(", ")}`,
    );
  }
}

function validateAliases(ssot: TokensSsot): void {
  const canonical = canonicalTokenNames(ssot);
  const seen = new Set<string>();
  const groups = [
    ["legacy", ssot.aliases.legacy],
    ["dashboard", ssot.aliases.dashboard],
  ] as const;
  for (const [groupName, group] of groups) {
    for (const entry of group) {
      if (canonical.has(entry.alias)) {
        throw new Error(
          `ERR_TOKEN_ALIAS_SHADOWS_TOKEN: aliases.${groupName}.${entry.alias} collides with a canonical token`,
        );
      }
      if (!canonical.has(entry.target)) {
        throw new Error(
          `ERR_TOKEN_ALIAS_TARGET_UNKNOWN: aliases.${groupName}.${entry.alias} -> ${entry.target}`,
        );
      }
      if (seen.has(entry.alias)) {
        throw new Error(
          `ERR_TOKEN_ALIAS_DUPLICATE: aliases define ${entry.alias} more than once`,
        );
      }
      seen.add(entry.alias);
    }
  }
  for (const entry of ssot.aliases.accessibility ?? []) {
    if (canonical.has(entry.alias)) {
      throw new Error(
        `ERR_TOKEN_ALIAS_SHADOWS_TOKEN: aliases.accessibility.${entry.alias} collides with a canonical token`,
      );
    }
    if (!canonical.has(entry.target)) {
      throw new Error(
        `ERR_TOKEN_ALIAS_TARGET_UNKNOWN: aliases.accessibility.${entry.alias} -> ${entry.target}`,
      );
    }
  }
  for (const channel of ssot.ingestion) {
    const legacyToken = channel.legacy_token_name;
    if (legacyToken === undefined) continue;
    const alias = ssot.aliases.legacy.find(
      (entry) => entry.alias === legacyToken,
    );
    if (alias === undefined) {
      throw new Error(
        `ERR_TOKEN_LEGACY_ALIAS_MISSING: ingestion ${channel.layer_id} declares ${legacyToken} but aliases.legacy does not define it`,
      );
    }
    if (alias.target !== channel.token_name) {
      throw new Error(
        `ERR_TOKEN_LEGACY_ALIAS_MISMATCH: aliases.legacy.${legacyToken} -> ${alias.target}, ingestion ${channel.layer_id} -> ${channel.token_name}`,
      );
    }
  }
}

function tableValues(section: string, raw: unknown): [string, unknown][] {
  if (!isRecord(raw)) {
    throw new Error(`[tokens_ssot] ${section} must be a table`);
  }
  return Object.entries(raw);
}

/**
 * Zero-allocation byte preflight before `Bun.TOML.parse`: rejects UTF-8 BOM (`0xEF 0xBB 0xBF`)
 * and UTF-8 non-breaking space (`0xC2 0xA0`), which fail strict TOML v1.0 whitespace rules.
 */
export function assertCleanTomlBytes(buf: Uint8Array): void {
  if (
    buf.length >= 3 &&
    buf[0] === 0xef &&
    buf[1] === 0xbb &&
    buf[2] === 0xbf
  ) {
    throw new Error("ERR_SPEC_TOML_BOM_BYTE at offset 0");
  }
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0xc2 && buf[i + 1] === 0xa0) {
      throw new Error(`ERR_SPEC_TOML_NBSP_BYTE at offset ${i}`);
    }
  }
}

const ANSI_PROFILE_KEYS = [
  "colors",
  "columns",
  "hyperlinks",
  "kitty_graphics",
  "light",
  "profile_id",
] as const;

function parseLabLightnessMilli(hex: string): number {
  const labStr = Bun.color(hex, "lab");
  if (!labStr) {
    throw new Error(`ERR_SPEC_INVALID_HEX: surfaces.cli (${hex})`);
  }
  const m = labStr.match(/^lab\(\s*([+-]?\d+(?:\.\d+)?)%?\s+/);
  if (!m) {
    throw new Error(`ERR_SPEC_INVALID_LAB: ${labStr}`);
  }
  return Math.round(Number(m[1]) * 1000);
}

export function validateAnsiThemeProfiles(
  cliCanvasHex: string,
  profiles: Readonly<Record<string, TomlAnsiProfile>>,
  contract: TomlAnsiContract,
): void {
  const surfaceLStarMilli = parseLabLightnessMilli(cliCanvasHex);
  const expectedLight =
    surfaceLStarMilli > contract.max_dark_surface_l_star_milli;

  const fallback = profiles[contract.ascii_fallback_profile];
  if (
    !fallback ||
    fallback.colors !== false ||
    fallback.hyperlinks !== false ||
    fallback.columns !== 0
  ) {
    throw new Error(
      `ERR_SPEC_ANSI_FALLBACK_INVALID: ${contract.ascii_fallback_profile} must set colors=false, hyperlinks=false, columns=0`,
    );
  }

  for (const [name, p] of Object.entries(profiles)) {
    const actualKeys = Object.keys(p).sort();
    if (
      actualKeys.length !== ANSI_PROFILE_KEYS.length ||
      actualKeys.some((k, idx) => k !== ANSI_PROFILE_KEYS[idx])
    ) {
      throw new Error(
        `ERR_SPEC_NON_UNIFORM_ANSI_PROFILE: [cli.markdown_ansi.${name}]`,
      );
    }
    if (contract.forbid_ambient_colorfgbg && typeof p.light !== "boolean") {
      throw new Error(
        `ERR_SPEC_AMBIENT_COLORFGBG_RISK: [cli.markdown_ansi.${name}].light must be explicit`,
      );
    }
    if (p.light !== expectedLight) {
      throw new Error(
        `ERR_A11Y_ANSI_POLARITY_MISMATCH: [cli.markdown_ansi.${name}].light=${String(p.light)} contradicts ${cliCanvasHex} (L*=${(surfaceLStarMilli / 1000).toFixed(2)})`,
      );
    }
    if (!Number.isInteger(p.columns) || p.columns < 0 || p.columns > 512) {
      throw new Error(
        `ERR_SPEC_ANSI_COLUMNS_RANGE: [cli.markdown_ansi.${name}].columns=${String(p.columns)}`,
      );
    }
    if (contract.forbid_kitty_disk_io_in_ci && p.kitty_graphics !== false) {
      throw new Error(
        `ERR_SPEC_KITTY_LOCAL_DISK_FORBIDDEN: [cli.markdown_ansi.${name}].kitty_graphics must be false`,
      );
    }
  }
}

function parseBoolField(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): boolean {
  const v = obj[key];
  if (typeof v !== "boolean") {
    throw new Error(
      `[tokens_ssot] ${ctx}: ${key} must be a boolean (got ${String(v)})`,
    );
  }
  return v;
}

function parseAnsiProfiles(
  rawCli: unknown,
): Record<string, TomlAnsiProfile> | undefined {
  if (rawCli === undefined) return undefined;
  if (!isRecord(rawCli)) {
    throw new Error("[tokens_ssot] cli must be a table");
  }
  if (rawCli.markdown_ansi === undefined) return undefined;
  const entries = tableValues("cli.markdown_ansi", rawCli.markdown_ansi);
  const profiles: Record<string, TomlAnsiProfile> = {};
  for (const [name, raw] of entries) {
    if (!isRecord(raw)) {
      throw new Error(
        `[tokens_ssot] cli.markdown_ansi.${name}: expected table`,
      );
    }
    profiles[name] = {
      profile_id: reqString(raw, "profile_id", `cli.markdown_ansi.${name}`),
      colors: parseBoolField(raw, "colors", `cli.markdown_ansi.${name}`),
      columns: reqIntRange(raw, "columns", 0, 512, `cli.markdown_ansi.${name}`),
      hyperlinks: parseBoolField(
        raw,
        "hyperlinks",
        `cli.markdown_ansi.${name}`,
      ),
      kitty_graphics: parseBoolField(
        raw,
        "kitty_graphics",
        `cli.markdown_ansi.${name}`,
      ),
      light: parseBoolField(raw, "light", `cli.markdown_ansi.${name}`),
    };
  }
  return profiles;
}

function parseAnsiContract(
  rawContracts: unknown,
): TomlAnsiContract | undefined {
  if (rawContracts === undefined) return undefined;
  if (!isRecord(rawContracts)) {
    throw new Error("[tokens_ssot] contracts must be a table");
  }
  const raw = rawContracts.ansi_theme;
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new Error("[tokens_ssot] contracts.ansi_theme must be a table");
  }
  return {
    surface_token: reqString(raw, "surface_token", "contracts.ansi_theme"),
    max_dark_surface_l_star_milli: reqPositiveInt(
      raw,
      "max_dark_surface_l_star_milli",
      "contracts.ansi_theme",
    ),
    forbid_ambient_colorfgbg: parseBoolField(
      raw,
      "forbid_ambient_colorfgbg",
      "contracts.ansi_theme",
    ),
    forbid_kitty_disk_io_in_ci: parseBoolField(
      raw,
      "forbid_kitty_disk_io_in_ci",
      "contracts.ansi_theme",
    ),
    ascii_fallback_profile: reqString(
      raw,
      "ascii_fallback_profile",
      "contracts.ansi_theme",
    ),
  };
}

export function parseTokensToml(tomlText: string): TokensSsot {
  assertCleanTomlBytes(new TextEncoder().encode(tomlText));
  const parsed: unknown = Bun.TOML.parse(tomlText);
  return parseTokensTomlFromParsed(parsed);
}

export function parseTokensTomlFromParsed(parsed: unknown): TokensSsot {
  if (!isRecord(parsed)) {
    throw new Error("[tokens_ssot] root must be a TOML table");
  }
  if (parsed.gates !== undefined) scanNoFloats(parsed.gates, "gates");
  if (parsed.layout !== undefined) scanNoFloats(parsed.layout, "layout");
  if (parsed.motion !== undefined) scanNoFloats(parsed.motion, "motion");
  if (parsed.cli !== undefined) scanNoFloats(parsed.cli, "cli");
  if (parsed.contracts !== undefined)
    scanNoFloats(parsed.contracts, "contracts");
  if (parsed.z_index !== undefined) scanNoFloats(parsed.z_index, "z_index");
  if (parsed.bridges !== undefined) scanNoFloats(parsed.bridges, "bridges");
  if (parsed.ingestion !== undefined)
    scanNoFloats(parsed.ingestion, "ingestion");
  if (parsed.routes !== undefined) scanNoFloats(parsed.routes, "routes");
  if (parsed.bitmasks !== undefined) scanNoFloats(parsed.bitmasks, "bitmasks");
  if (parsed.keymap !== undefined) scanNoFloats(parsed.keymap, "keymap");

  const meta = parseMeta(parsed.meta);
  const surfaces = tableValues("surfaces", parsed.surfaces).map(([k, v]) =>
    parseSurface(k, v),
  );
  const seenChannelIds = new Uint8Array(16);
  const ingestion = tableValues("ingestion", parsed.ingestion).map(([k, v]) =>
    parseIngestion(k, v, seenChannelIds),
  );
  const seenRouteIds = new Uint8Array(4);
  const routes = tableValues("routes", parsed.routes).map(([k, v]) =>
    parseRoute(k, v, seenRouteIds),
  );
  const ui = tableValues("ui", parsed.ui ?? {}).map(([k, v]) => parseUi(k, v));

  const gates = parseGates(parsed.gates);
  const layout = parseLayout(parsed.layout);
  const motion = parseMotion(parsed.motion);
  const sla = tableValues("sla", parsed.sla).map(([k, v]) =>
    parseSlaEntry(k, v),
  );
  const cas_states =
    parsed.cas_states === undefined
      ? undefined
      : tableValues("cas_states", parsed.cas_states).map(([k, v]) =>
          parseCasStateEntry(k, v),
        );
  const cli_ansi_profiles = parseAnsiProfiles(parsed.cli);
  const ansi_contract = parseAnsiContract(parsed.contracts);
  if (cli_ansi_profiles !== undefined && ansi_contract !== undefined) {
    const cliSurface = surfaces.find(
      (s) => s.token_name === ansi_contract.surface_token,
    );
    if (!cliSurface) {
      throw new Error(
        `ERR_SPEC_ANSI_SURFACE_MISSING: ${ansi_contract.surface_token}`,
      );
    }
    validateAnsiThemeProfiles(cliSurface.hex, cli_ansi_profiles, ansi_contract);
  }
  const bridges = parseBridges(parsed.bridges);
  const bitmasks = parseBitmasks(parsed.bitmasks);
  const keymap = parseKeymap(parsed.keymap);
  const tokens = parseTokensMap(parsed.tokens);
  const palette = parsePalette(parsed.palette);
  const typography = parseTypography(parsed.typography);
  const z_index = parseZIndex(parsed.z_index);
  const themes = parseThemes(parsed.themes);
  const rawAliases = parsed.aliases;
  if (rawAliases !== undefined && !isRecord(rawAliases)) {
    throw new Error("[tokens_ssot] aliases must be a table");
  }
  const accessibilityAliases =
    isRecord(rawAliases) && rawAliases.accessibility !== undefined
      ? parseAliasGroup(rawAliases.accessibility, "aliases.accessibility")
      : undefined;
  const aliases: TokenAliasesToml = {
    legacy: parseAliasGroup(
      isRecord(rawAliases) ? rawAliases.legacy : undefined,
      "aliases.legacy",
    ),
    dashboard: parseAliasGroup(
      isRecord(rawAliases) ? rawAliases.dashboard : undefined,
      "aliases.dashboard",
    ),
    ...(accessibilityAliases !== undefined
      ? { accessibility: accessibilityAliases }
      : {}),
  };

  const ssot: TokensSsot = {
    meta,
    ...(palette !== undefined ? { palette } : {}),
    ...(typography !== undefined ? { typography } : {}),
    ...(z_index !== undefined ? { z_index } : {}),
    ...(themes !== undefined ? { themes } : {}),
    gates,
    ...(layout !== undefined ? { layout } : {}),
    ...(motion !== undefined ? { motion } : {}),
    surfaces,
    ui,
    sla,
    ...(cas_states !== undefined ? { cas_states } : {}),
    ...(cli_ansi_profiles !== undefined ? { cli_ansi_profiles } : {}),
    ...(ansi_contract !== undefined ? { ansi_contract } : {}),
    bridges,
    ingestion,
    routes,
    aliases,
    bitmasks,
    keymap,
    tokens,
  };
  validatePalette(ssot);
  validateAliases(ssot);
  validateThemes(ssot);
  return ssot;
}

/** Row shape accepted by formatRouteThreshold (threshold fields only). */
export type RouteThresholdRow = RouteThresholdToml;
