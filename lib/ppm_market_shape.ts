/**
 * @file lib/ppm_market_shape.ts
 * @description Shared template-parent (`tp`) shape rules for Pandora / PPM markets.
 *
 * Market wire shape in `eventCoefficients.<eventId>` and HTTP `getUpdates` is
 * determined by each wagerType's `tp` (template parent), never by its
 * `marketId`:
 *
 * - `tp ∈ {5, 6, 7, 8}` → `{ kind: "line-keyed" }` (totals, spread, team totals)
 * - everything else (including missing/non-numeric `tp`) → `{ kind: "other" }`
 *
 * Root template entries (`5`, `6`, `7`, `8`, `30`, ...) omit `tp` on Pandora's
 * wire catalog (`prematch.wagerTypes` / `live.wagerTypes`) because they are
 * their own template root; {@link parsePpmWagerTypeCatalog} resolves `raw.tp ===
 * undefined` to `marketId` while preserving invalid/non-numeric `tp` values as
 * missing so callers detect and count them.
 *
 * Zero runtime/Bun/Node dependencies so both Bun tooling (`lib/ppm_bootstrap.ts`)
 * and Cloudflare Workers (`workers/ppm-live-ticks/src/spandora_wire.ts`) share
 * one source of truth.
 */

/** Template-parent (`tp`) ids whose `o` map is keyed by line rather than selection id. */
export const PPM_LINE_KEYED_TP: ReadonlySet<number> = new Set([5, 6, 7, 8]);

export type PpmMarketShape =
  { readonly kind: "line-keyed" } | { readonly kind: "other" };

export interface PpmWagerTypeRef {
  readonly tp?: number | undefined;
  readonly po?: string | boolean | undefined;
}

export interface PpmWagerTypeEntry extends PpmWagerTypeRef {
  readonly mcId?: number | undefined;
  readonly bId?: number | undefined;
  readonly name?: string | undefined;
}

export type PpmWagerTypeCatalog = ReadonlyMap<number, PpmWagerTypeEntry>;

export const PPM_MARKET_SHAPE_METRIC_NAMES = Object.freeze({
  lineKeyed: "ppm_market_shape_classified_line_keyed_total",
  other: "ppm_market_shape_classified_other_total",
  tpMissing: "ppm_market_shape_tp_missing_total",
} as const);

export interface PpmMarketShapeCounters {
  readonly ppm_market_shape_classified_line_keyed_total: number;
  readonly ppm_market_shape_classified_other_total: number;
  readonly ppm_market_shape_tp_missing_total: number;
}

export interface PpmMarketShapeLogEvent {
  readonly event: "ppm_market_tp_missing" | "ppm_market_tp_topic_divergence";
  readonly message: string;
  readonly count?: number | undefined;
  readonly marketIds?: readonly number[] | undefined;
  readonly marketId?: number | undefined;
  readonly prematchTp?: number | null | undefined;
  readonly liveTp?: number | null | undefined;
}

export type PpmMarketShapeLogger = (entry: PpmMarketShapeLogEvent) => void;

export type PpmCatalogTopicFlavor = "live" | "prematch";

const SHAPE_LINE_KEYED: PpmMarketShape = Object.freeze({ kind: "line-keyed" });
const SHAPE_OTHER: PpmMarketShape = Object.freeze({ kind: "other" });
const EMPTY_CATALOG: PpmWagerTypeCatalog = new Map();
const MAX_MISSING_SAMPLE_IDS = 20;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultShapeLogger(entry: PpmMarketShapeLogEvent): void {
  console.warn(JSON.stringify(entry));
}

function hasValidNumericTp(
  wagerType: PpmWagerTypeRef | null | undefined,
): wagerType is PpmWagerTypeRef & { readonly tp: number } {
  return (
    wagerType !== null &&
    wagerType !== undefined &&
    typeof wagerType.tp === "number" &&
    Number.isFinite(wagerType.tp)
  );
}

/**
 * Classifies a Pandora/PPM wagerType entry strictly from its template parent
 * (`wagerType.tp`). Accepts only a wagerType object (never a bare `marketId`)
 * so a `marketId` cannot be passed by mistake.
 *
 * Discovery (D6) confirmed `po: "bb"` shares the identical wire shape as non-bb
 * markets, so `po` does not fork a separate line-keyed kind.
 */
export function classifyPpmMarket(
  wagerType: PpmWagerTypeRef | null | undefined,
): PpmMarketShape {
  if (!hasValidNumericTp(wagerType)) return SHAPE_OTHER;
  return PPM_LINE_KEYED_TP.has(wagerType.tp) ? SHAPE_LINE_KEYED : SHAPE_OTHER;
}

/**
 * Tracks per-snapshot classification counters and emits at most one log event
 * per snapshot when any evaluated market lacks a valid numeric `tp`.
 */
export class PpmMarketShapeTracker {
  private readonly logger: PpmMarketShapeLogger;
  private lineKeyedCount = 0;
  private otherCount = 0;
  private tpMissingCount = 0;
  private readonly missingTpIds = new Set<number>();
  private loggedMissingTp = false;

  constructor(logger?: PpmMarketShapeLogger) {
    this.logger = logger ?? defaultShapeLogger;
  }

  classify(
    marketId: number,
    wagerType: PpmWagerTypeRef | null | undefined,
    options?: {
      readonly lineKeyedOverride?: boolean | undefined;
      readonly suppressMissingTp?: boolean | undefined;
    },
  ): PpmMarketShape {
    if (!hasValidNumericTp(wagerType) && !options?.suppressMissingTp) {
      this.tpMissingCount += 1;
      if (this.missingTpIds.size < MAX_MISSING_SAMPLE_IDS) {
        this.missingTpIds.add(marketId);
      }
    }
    const shape =
      options?.lineKeyedOverride !== undefined
        ? options.lineKeyedOverride
          ? SHAPE_LINE_KEYED
          : SHAPE_OTHER
        : classifyPpmMarket(wagerType);
    if (shape.kind === "line-keyed") {
      this.lineKeyedCount += 1;
    } else {
      this.otherCount += 1;
    }
    return shape;
  }

  flushLogs(): void {
    if (this.tpMissingCount > 0 && !this.loggedMissingTp) {
      this.loggedMissingTp = true;
      this.logger({
        event: "ppm_market_tp_missing",
        message: `ppm market(s) classified as other due to missing or non-numeric tp (${this.tpMissingCount})`,
        count: this.tpMissingCount,
        marketIds: [...this.missingTpIds].sort((a, b) => a - b),
      });
    }
  }

  snapshot(): PpmMarketShapeCounters {
    return {
      [PPM_MARKET_SHAPE_METRIC_NAMES.lineKeyed]: this.lineKeyedCount,
      [PPM_MARKET_SHAPE_METRIC_NAMES.other]: this.otherCount,
      [PPM_MARKET_SHAPE_METRIC_NAMES.tpMissing]: this.tpMissingCount,
    };
  }
}

/**
 * Parses a Pandora/PPM wagerType catalog object (`prematch.wagerTypes`,
 * `live.wagerTypes`, or `eventsMetadata.wagertypes`) into a `Map<marketId, entry>`.
 * Root template entries whose wire `tp` is omitted (`undefined`) resolve `tp =
 * marketId`; explicitly present non-numeric `tp` values stay `undefined` so
 * callers treat them as missing `tp`.
 */
export function parsePpmWagerTypeCatalog(
  payload: unknown,
): Map<number, PpmWagerTypeEntry> {
  const catalog = new Map<number, PpmWagerTypeEntry>();
  if (!isPlainObject(payload)) return catalog;

  for (const [key, raw] of Object.entries(payload)) {
    if (!/^[1-9]\d*$/.test(key) || !isPlainObject(raw)) {
      continue;
    }
    const marketId = Number(key);
    if (!Number.isSafeInteger(marketId) || marketId <= 0) {
      continue;
    }
    let tp: number | undefined;
    if (raw.tp === undefined) {
      tp = marketId;
    } else if (typeof raw.tp === "number" && Number.isSafeInteger(raw.tp)) {
      tp = raw.tp;
    }

    const mcId =
      typeof raw.mcId === "number" && Number.isSafeInteger(raw.mcId)
        ? raw.mcId
        : undefined;
    const bId =
      typeof raw.bId === "number" && Number.isSafeInteger(raw.bId)
        ? raw.bId
        : undefined;
    const trimmedName = typeof raw.n === "string" ? raw.n.trim() : "";
    const name = trimmedName.length > 0 ? trimmedName : undefined;
    const po =
      typeof raw.po === "string" || typeof raw.po === "boolean"
        ? raw.po
        : undefined;

    catalog.set(marketId, {
      ...(tp !== undefined ? { tp } : {}),
      ...(mcId !== undefined ? { mcId } : {}),
      ...(bId !== undefined ? { bId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(po !== undefined ? { po } : {}),
    });
  }

  return catalog;
}

/** Extracts `"live"` or `"prematch"` from a Spandora topic string or flavor token. */
export function topicFlavorFromPpmTopic(
  topicOrFlavor: string,
): PpmCatalogTopicFlavor | null {
  const normalized = topicOrFlavor.trim().toLowerCase();
  if (normalized === "live" || normalized.startsWith("live.")) {
    return "live";
  }
  if (normalized === "prematch" || normalized.startsWith("prematch.")) {
    return "prematch";
  }
  return null;
}

/**
 * Maintains separate `prematch.wagerTypes` and `live.wagerTypes` catalogs so
 * markets whose `tp` differs by flavor resolve per topic and emit one log event
 * per divergent marketId.
 */
export class PpmTopicWagerTypeStore {
  private prematch = new Map<number, PpmWagerTypeEntry>();
  private live = new Map<number, PpmWagerTypeEntry>();
  private readonly loggedDivergenceIds = new Set<number>();

  updateTopic(
    flavor: PpmCatalogTopicFlavor,
    catalog: PpmWagerTypeCatalog,
    logger?: PpmMarketShapeLogger,
  ): readonly PpmMarketShapeLogEvent[] {
    const copy = new Map<number, PpmWagerTypeEntry>(catalog);
    if (flavor === "live") {
      this.live = copy;
    } else {
      this.prematch = copy;
    }

    const log = logger ?? defaultShapeLogger;
    const emitted: PpmMarketShapeLogEvent[] = [];
    for (const [marketId, pmEntry] of this.prematch) {
      const lvEntry = this.live.get(marketId);
      if (!lvEntry) continue;
      const prematchTp = hasValidNumericTp(pmEntry) ? pmEntry.tp : null;
      const liveTp = hasValidNumericTp(lvEntry) ? lvEntry.tp : null;
      if (prematchTp !== liveTp && !this.loggedDivergenceIds.has(marketId)) {
        this.loggedDivergenceIds.add(marketId);
        const event: PpmMarketShapeLogEvent = {
          event: "ppm_market_tp_topic_divergence",
          message: `ppm market ${marketId} diverges in tp between prematch (${String(prematchTp)}) and live (${String(liveTp)})`,
          marketId,
          prematchTp,
          liveTp,
        };
        log(event);
        emitted.push(event);
      }
    }
    return emitted;
  }

  catalogForTopic(topicOrFlavor: string): PpmWagerTypeCatalog {
    const flavor = topicFlavorFromPpmTopic(topicOrFlavor);
    if (flavor === "live") return this.live;
    if (flavor === "prematch") return this.prematch;
    return EMPTY_CATALOG;
  }

  sizeFor(flavor: PpmCatalogTopicFlavor): number {
    return flavor === "live" ? this.live.size : this.prematch.size;
  }

  getDivergentMarketIds(): readonly number[] {
    const active: number[] = [];
    for (const [marketId, pmEntry] of this.prematch) {
      const lvEntry = this.live.get(marketId);
      if (!lvEntry) continue;
      const prematchTp = hasValidNumericTp(pmEntry) ? pmEntry.tp : null;
      const liveTp = hasValidNumericTp(lvEntry) ? lvEntry.tp : null;
      if (prematchTp !== liveTp) {
        active.push(marketId);
      }
    }
    active.sort((a, b) => a - b);
    return active;
  }
}
