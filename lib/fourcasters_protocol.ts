/**
 * @file lib/fourcasters_protocol.ts
 * @description Wire protocol types, Zod boundary schemas, framing codecs, and pure helpers
 * for the 4casters Upgraded Price Feed (wss://streaming-api.4casters.io/) and REST Markets API
 * (https://api.4casters.io).
 *
 * Reference: https://docs.4casters.io/pages/streaming/upgraded-price-feed
 */

import { z } from "zod";

export const FOURCASTERS_STREAM_URL = "wss://streaming-api.4casters.io/";
export const FOURCASTERS_REST_BASE_URL = "https://api.4casters.io";

export const FOURCASTERS_MAX_SUBSCRIPTIONS = 5_000;
export const FOURCASTERS_MAX_PENDING_COMMANDS = 2_000;
export const FOURCASTERS_MAX_SCOPE_COMMAND_BYTES = 2_048;
export const FOURCASTERS_MAX_URL_SUBSCRIPTIONS = 100;
export const FOURCASTERS_SERVER_PING_INTERVAL_MS = 25_000;

export const FOURCASTERS_CLOSE_CODE_SERVER_SHUTTING_DOWN = 1001;
export const FOURCASTERS_CLOSE_CODE_SLOW_CONSUMER = 4008;
export const FOURCASTERS_CLOSE_CODE_SUBSCRIPTION_LIMIT_OR_LOST = 4009;

const OBJECT_ID_HEX_RE = /^[0-9a-fA-F]{24}$/;
const FOURCASTERS_KEY_PREFIX_RE = /^(4ck_[A-Za-z0-9]+)_.+$/;

export const FourcastersParticipantSchema = z
  .object({
    id: z.string(),
    longName: z.string(),
    shortName: z.string(),
    homeAway: z.string().optional(),
    rotationNumber: z.union([z.string(), z.number()]).optional(),
    mainPitcher: z.string().nullable().optional(),
    futuresSide: z.string().nullable().optional(),
  })
  .passthrough();

export type FourcastersParticipant = z.infer<
  typeof FourcastersParticipantSchema
>;

export const FourcastersGameSchema = z
  .object({
    id: z.string().min(1),
    parentGameID: z.string().nullable().optional(),
    cheapDataUID: z.string().nullable().optional(),
    league: z.string(),
    sport: z.string(),
    start: z.string().optional(),
    live: z.boolean().default(false),
    ended: z.boolean().default(false),
    featured: z.boolean().optional(),
    eventName: z.string().nullable().optional(),
    tournamentName: z.string().nullable().optional(),
    periodName: z.string().optional(),
    isSpecials: z.boolean().optional(),
    liveDelayMs: z.number().nonnegative().optional(),
    messageType: z.string().optional(),
    participants: z.array(FourcastersParticipantSchema).default([]),
  })
  .passthrough();

export type FourcastersGame = z.infer<typeof FourcastersGameSchema>;

export const FourcastersMainLinesSchema = z
  .object({
    mainHomeSpread: z.number().nullable().optional(),
    mainAwaySpread: z.number().nullable().optional(),
    mainTotal: z.number().nullable().optional(),
  })
  .passthrough();

export type FourcastersMainLines = z.infer<typeof FourcastersMainLinesSchema>;

export const FourcastersGameEntrySchema = z.object({
  game: FourcastersGameSchema,
  mainLines: FourcastersMainLinesSchema.default({}),
});

export type FourcastersGameEntry = z.infer<typeof FourcastersGameEntrySchema>;

export const FourcastersPriceLevelSchema = z.object({
  odds: z.number().finite(),
  volume: z.number().finite().nonnegative(),
});

export type FourcastersPriceLevel = z.infer<typeof FourcastersPriceLevelSchema>;

export const FourcastersOrderbookSideSchema = z
  .object({
    gameID: z.string().min(1),
    type: z.string().min(1),
    participantID: z.string().default(""),
    OU: z.enum(["over", "under"]).optional(),
    total: z.number().finite().optional(),
    spread: z.number().finite().optional(),
    market: z.string().optional(),
    side: z.enum(["yes", "no"]).optional(),
  })
  .passthrough();

export type FourcastersOrderbookSide = z.infer<
  typeof FourcastersOrderbookSideSchema
>;

export const FourcastersSideEntrySchema = z.object({
  side: FourcastersOrderbookSideSchema,
  priceLevels: z.array(FourcastersPriceLevelSchema),
});

export type FourcastersSideEntry = z.infer<typeof FourcastersSideEntrySchema>;

export const FourcastersSubscriptionScopeSchema = z.discriminatedUnion(
  "scope",
  [
    z.object({
      scope: z.literal("game"),
      gameID: z.string().min(1),
      resumeToken: z.string().min(1).optional(),
    }),
    z.object({
      scope: z.literal("league"),
      league: z.string().min(1),
      resumeToken: z.string().min(1).optional(),
    }),
    z.object({
      scope: z.literal("sport"),
      sport: z.string().min(1),
      resumeToken: z.string().min(1).optional(),
    }),
    z.object({
      scope: z.literal("all"),
      resumeToken: z.string().min(1).optional(),
    }),
  ],
);

export type FourcastersSubscriptionScope = z.infer<
  typeof FourcastersSubscriptionScopeSchema
>;

export interface FourcastersListSubscribeCommand {
  readonly gameIDs?: readonly string[];
  readonly leagueIDs?: readonly string[];
  readonly sportIDs?: readonly string[];
  readonly replace?: boolean;
  readonly resumeToken?: string;
}

export interface FourcastersListUnsubscribeCommand {
  readonly gameIDs?: readonly string[];
  readonly leagueIDs?: readonly string[];
  readonly sportIDs?: readonly string[];
}

export type FourcastersSubscribeCommand =
  FourcastersSubscriptionScope | FourcastersListSubscribeCommand;

export type FourcastersUnsubscribeCommand =
  FourcastersSubscriptionScope | FourcastersListUnsubscribeCommand;

const SnapshotPayloadSchema = z.object({
  resumeToken: z.string().min(1),
  time: z.string().min(1),
  scope: FourcastersSubscriptionScopeSchema,
  games: z.array(FourcastersGameEntrySchema),
  sides: z.array(FourcastersSideEntrySchema),
});

const SideUpdatePayloadSchema = z.object({
  resumeToken: z.string().min(1),
  time: z.string().min(1),
  side: FourcastersOrderbookSideSchema,
  priceLevels: z.array(FourcastersPriceLevelSchema),
  mainLines: FourcastersMainLinesSchema.default({}),
});

const GameUpdatePayloadSchema = z.object({
  resumeToken: z.string().min(1),
  time: z.string().min(1),
  game: FourcastersGameSchema,
  mainLines: FourcastersMainLinesSchema.default({}),
});

const MatchedVolumeUpdatePayloadSchema = z
  .object({
    gameID: z.string().min(1),
    rootGameID: z.string().min(1),
    league: z.string(),
    sport: z.string(),
    matchedVolume: z.number().finite().nonnegative(),
    rootGameMatchedVolumeIncludingChildren: z.number().finite().nonnegative(),
    market: z
      .object({ type: z.string().min(1) })
      .passthrough()
      .nullable(),
    marketMatchedVolume: z.number().finite().nonnegative().optional(),
  })
  .passthrough();

const UnsubscribedPayloadSchema = z.object({
  resumeToken: z.string().min(1),
  time: z.string().min(1),
  scope: FourcastersSubscriptionScopeSchema,
});

const SubscribeFailedPayloadSchema = z.object({
  scope: FourcastersSubscriptionScopeSchema,
  reason: z.string().min(1),
});

const ErrorPayloadSchema = z.object({
  reason: z.string().min(1),
});

const NotSubscribedPayloadSchema = z.object({
  message: z.string().min(1),
});

const HeartbeatPayloadSchema = z.object({
  resumeToken: z.string().min(1),
  time: z.string().min(1),
});

const HelloPayloadSchema = z
  .object({
    connectionId: z.string().min(1),
  })
  .passthrough();

export type FourcastersSnapshotPayload = z.infer<typeof SnapshotPayloadSchema>;
export type FourcastersSideUpdatePayload = z.infer<
  typeof SideUpdatePayloadSchema
>;
export type FourcastersGameUpdatePayload = z.infer<
  typeof GameUpdatePayloadSchema
>;
export type FourcastersMatchedVolumeUpdatePayload = z.infer<
  typeof MatchedVolumeUpdatePayloadSchema
>;
export type FourcastersUnsubscribedPayload = z.infer<
  typeof UnsubscribedPayloadSchema
>;
export type FourcastersSubscribeFailedPayload = z.infer<
  typeof SubscribeFailedPayloadSchema
>;
export type FourcastersErrorPayload = z.infer<typeof ErrorPayloadSchema>;
export type FourcastersNotSubscribedPayload = z.infer<
  typeof NotSubscribedPayloadSchema
>;
export type FourcastersHeartbeatPayload = z.infer<
  typeof HeartbeatPayloadSchema
>;
export type FourcastersHelloPayload = z.infer<typeof HelloPayloadSchema>;

export type FourcastersServerMessage =
  | {
      readonly type: "snapshot-subscribed";
      readonly payload: FourcastersSnapshotPayload;
    }
  | { readonly type: "snapshot"; readonly payload: FourcastersSnapshotPayload }
  | {
      readonly type: "sideUpdate";
      readonly payload: FourcastersSideUpdatePayload;
    }
  | {
      readonly type: "gameUpdate";
      readonly payload: FourcastersGameUpdatePayload;
    }
  | {
      readonly type: "matchedVolumeUpdate";
      readonly payload: FourcastersMatchedVolumeUpdatePayload;
    }
  | {
      readonly type: "unsubscribed";
      readonly payload: FourcastersUnsubscribedPayload;
    }
  | {
      readonly type: "subscribeFailed";
      readonly payload: FourcastersSubscribeFailedPayload;
    }
  | { readonly type: "error"; readonly payload: FourcastersErrorPayload }
  | {
      readonly type: "notSubscribed";
      readonly payload: FourcastersNotSubscribedPayload;
    }
  | {
      readonly type: "heartbeat";
      readonly payload: FourcastersHeartbeatPayload;
    }
  | { readonly type: "hello"; readonly payload: FourcastersHelloPayload }
  | {
      readonly type: "unknown";
      readonly rawType: string;
      readonly payload: unknown;
    };

export type FourcastersFrameParseResult =
  | { readonly ok: true; readonly message: FourcastersServerMessage }
  | { readonly ok: false; readonly reason: string };

const TupleFrameSchema = z.tuple([z.string().min(1), z.unknown()]);

export class FourcastersProtocol {
  static resolveAuthToken(
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): string | null {
    const apiKey = env.FOURCASTERS_API_KEY?.trim();
    if (apiKey && apiKey.length > 0) return apiKey;
    const token = env.FOURCASTERS_TOKEN?.trim();
    if (token && token.length > 0) return token;
    return null;
  }

  /**
   * Returns a safe log representation of a 4casters credential.
   * API keys have a non-secret Key ID prefix (e.g. 4ck_Wk15VXFX); everything else is redacted.
   */
  static redactToken(token: string | null | undefined): string {
    if (!token) return "[MISSING]";
    const match = FOURCASTERS_KEY_PREFIX_RE.exec(token.trim());
    if (match?.[1]) return `${match[1]}_[REDACTED]`;
    return "[REDACTED]";
  }

  static isValidObjectId(id: string): boolean {
    return OBJECT_ID_HEX_RE.test(id);
  }

  static scopeKey(scope: FourcastersSubscriptionScope): string {
    switch (scope.scope) {
      case "all":
        return "all";
      case "game":
        return `game:${scope.gameID}`;
      case "league":
        return `league:${scope.league.toUpperCase()}`;
      case "sport":
        return `sport:${scope.sport.toLowerCase()}`;
    }
  }

  static isSingleScope(
    command: FourcastersSubscribeCommand | FourcastersUnsubscribeCommand,
  ): command is FourcastersSubscriptionScope {
    return "scope" in command;
  }

  static expandSubscribeScopes(
    command: FourcastersSubscribeCommand,
  ): readonly FourcastersSubscriptionScope[] {
    if (FourcastersProtocol.isSingleScope(command)) {
      return [command];
    }
    const scopes: FourcastersSubscriptionScope[] = [];
    for (const gameID of command.gameIDs ?? []) {
      scopes.push(
        command.resumeToken
          ? { scope: "game", gameID, resumeToken: command.resumeToken }
          : { scope: "game", gameID },
      );
    }
    for (const league of command.leagueIDs ?? []) {
      scopes.push(
        command.resumeToken
          ? { scope: "league", league, resumeToken: command.resumeToken }
          : { scope: "league", league },
      );
    }
    for (const sport of command.sportIDs ?? []) {
      scopes.push(
        command.resumeToken
          ? { scope: "sport", sport, resumeToken: command.resumeToken }
          : { scope: "sport", sport },
      );
    }
    return scopes;
  }

  static sideKey(side: FourcastersOrderbookSide): string {
    const base = `${side.gameID}|${side.type}`;
    if (side.type === "moneyline1x2") {
      return `${base}|${side.market ?? ""}|${side.side ?? ""}`;
    }
    const parts: string[] = [base, side.participantID];
    if (side.OU !== undefined) parts.push(side.OU);
    if (side.total !== undefined) parts.push(`t:${side.total}`);
    if (side.spread !== undefined) parts.push(`s:${side.spread}`);
    if (side.market !== undefined) parts.push(`m:${side.market}`);
    if (side.side !== undefined) parts.push(`sd:${side.side}`);
    return parts.join("|");
  }

  static parseIsoTimestampMs(iso: string): number | null {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }

  static americanOddsToImpliedProbability(odds: number): number | null {
    if (!Number.isFinite(odds) || odds === 0) return null;
    if (odds > 0) return 100 / (odds + 100);
    return -odds / (-odds + 100);
  }

  static sortPriceLevelsDescending(
    levels: readonly FourcastersPriceLevel[],
  ): FourcastersPriceLevel[] {
    return [...levels].sort((a, b) => b.odds - a.odds);
  }

  static encodeSubscribe(command: FourcastersSubscribeCommand): string {
    FourcastersProtocol.validateSubscribeCommand(command);
    const frame = JSON.stringify(["priceFeedSubscribe", command]);
    if (
      FourcastersProtocol.isSingleScope(command) &&
      new TextEncoder().encode(frame).byteLength >
        FOURCASTERS_MAX_SCOPE_COMMAND_BYTES
    ) {
      throw new RangeError(
        `4casters priceFeedSubscribe single-scope command exceeds ${FOURCASTERS_MAX_SCOPE_COMMAND_BYTES} bytes`,
      );
    }
    return frame;
  }

  static encodeUnsubscribe(command: FourcastersUnsubscribeCommand): string {
    FourcastersProtocol.validateUnsubscribeCommand(command);
    const frame = JSON.stringify(["priceFeedUnsubscribe", command]);
    if (
      FourcastersProtocol.isSingleScope(command) &&
      new TextEncoder().encode(frame).byteLength >
        FOURCASTERS_MAX_SCOPE_COMMAND_BYTES
    ) {
      throw new RangeError(
        `4casters priceFeedUnsubscribe single-scope command exceeds ${FOURCASTERS_MAX_SCOPE_COMMAND_BYTES} bytes`,
      );
    }
    return frame;
  }

  static buildStreamUrl(
    baseUrl: string = FOURCASTERS_STREAM_URL,
    subscriptions: readonly FourcastersSubscriptionScope[] = [],
    resumeToken?: string,
  ): string {
    if (subscriptions.length > FOURCASTERS_MAX_URL_SUBSCRIPTIONS) {
      throw new RangeError(
        `4casters URL subscribe parameters exceed limit of ${FOURCASTERS_MAX_URL_SUBSCRIPTIONS} (got ${subscriptions.length})`,
      );
    }
    const url = new URL(baseUrl);
    for (const sub of subscriptions) {
      url.searchParams.append("subscribe", FourcastersProtocol.scopeKey(sub));
    }
    if (resumeToken && resumeToken.trim().length > 0) {
      url.searchParams.set("resumeToken", resumeToken.trim());
    }
    return url.toString();
  }

  static parseServerFrame(
    raw: string | ArrayBuffer | Uint8Array,
  ): FourcastersFrameParseResult {
    const text =
      typeof raw === "string"
        ? raw
        : new TextDecoder().decode(
            raw instanceof Uint8Array ? raw : new Uint8Array(raw),
          );

    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch (err) {
      return {
        ok: false,
        reason: `invalid_json: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const tupleRes = TupleFrameSchema.safeParse(decoded);
    if (!tupleRes.success) {
      return { ok: false, reason: "frame_not_2_tuple" };
    }

    const [msgType, rawPayload] = tupleRes.data;
    switch (msgType) {
      case "snapshot-subscribed": {
        const parsed = SnapshotPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? {
              ok: true,
              message: { type: "snapshot-subscribed", payload: parsed.data },
            }
          : {
              ok: false,
              reason: `invalid_snapshot_subscribed: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "snapshot": {
        const parsed = SnapshotPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? { ok: true, message: { type: "snapshot", payload: parsed.data } }
          : {
              ok: false,
              reason: `invalid_snapshot: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "sideUpdate": {
        const parsed = SideUpdatePayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? { ok: true, message: { type: "sideUpdate", payload: parsed.data } }
          : {
              ok: false,
              reason: `invalid_sideUpdate: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "gameUpdate": {
        const parsed = GameUpdatePayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? { ok: true, message: { type: "gameUpdate", payload: parsed.data } }
          : {
              ok: false,
              reason: `invalid_gameUpdate: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "matchedVolumeUpdate": {
        const parsed = MatchedVolumeUpdatePayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? {
              ok: true,
              message: { type: "matchedVolumeUpdate", payload: parsed.data },
            }
          : {
              ok: false,
              reason: `invalid_matchedVolumeUpdate: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "unsubscribed": {
        const parsed = UnsubscribedPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? {
              ok: true,
              message: { type: "unsubscribed", payload: parsed.data },
            }
          : {
              ok: false,
              reason: `invalid_unsubscribed: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "subscribeFailed": {
        const parsed = SubscribeFailedPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? {
              ok: true,
              message: { type: "subscribeFailed", payload: parsed.data },
            }
          : {
              ok: false,
              reason: `invalid_subscribeFailed: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "error": {
        const parsed = ErrorPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? { ok: true, message: { type: "error", payload: parsed.data } }
          : {
              ok: false,
              reason: `invalid_error: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "notSubscribed": {
        const parsed = NotSubscribedPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? {
              ok: true,
              message: { type: "notSubscribed", payload: parsed.data },
            }
          : {
              ok: false,
              reason: `invalid_notSubscribed: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "heartbeat": {
        const parsed = HeartbeatPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? { ok: true, message: { type: "heartbeat", payload: parsed.data } }
          : {
              ok: false,
              reason: `invalid_heartbeat: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      case "hello": {
        const parsed = HelloPayloadSchema.safeParse(rawPayload);
        return parsed.success
          ? { ok: true, message: { type: "hello", payload: parsed.data } }
          : {
              ok: false,
              reason: `invalid_hello: ${parsed.error.issues[0]?.message ?? "schema"}`,
            };
      }
      default:
        return {
          ok: true,
          message: { type: "unknown", rawType: msgType, payload: rawPayload },
        };
    }
  }

  private static validateSubscribeCommand(
    command: FourcastersSubscribeCommand,
  ): void {
    const raw = command as unknown as Record<string, unknown>;
    const hasScope = "scope" in raw && raw.scope !== undefined;
    const hasLists =
      raw.gameIDs !== undefined ||
      raw.leagueIDs !== undefined ||
      raw.sportIDs !== undefined ||
      raw.replace !== undefined;

    if (hasScope && hasLists) {
      throw new TypeError(
        "4casters priceFeedSubscribe cannot mix scope with gameIDs/leagueIDs/sportIDs/replace",
      );
    }
    if (hasScope) {
      FourcastersProtocol.validateSingleScope(
        command as FourcastersSubscriptionScope,
      );
      return;
    }
    if (!hasLists) {
      throw new TypeError(
        "4casters priceFeedSubscribe requires either scope or at least one list/replace field",
      );
    }
    FourcastersProtocol.validateStringList("gameIDs", raw.gameIDs);
    FourcastersProtocol.validateStringList("leagueIDs", raw.leagueIDs);
    FourcastersProtocol.validateStringList("sportIDs", raw.sportIDs);
    if (raw.replace !== undefined && typeof raw.replace !== "boolean") {
      throw new TypeError(
        "4casters priceFeedSubscribe replace must be a boolean",
      );
    }
  }

  private static validateUnsubscribeCommand(
    command: FourcastersUnsubscribeCommand,
  ): void {
    const raw = command as unknown as Record<string, unknown>;
    if (raw.replace !== undefined) {
      throw new TypeError(
        "4casters priceFeedUnsubscribe does not allow replace",
      );
    }
    const hasScope = "scope" in raw && raw.scope !== undefined;
    const hasLists =
      raw.gameIDs !== undefined ||
      raw.leagueIDs !== undefined ||
      raw.sportIDs !== undefined;
    if (hasScope && hasLists) {
      throw new TypeError(
        "4casters priceFeedUnsubscribe cannot mix scope with gameIDs/leagueIDs/sportIDs",
      );
    }
    if (hasScope) {
      FourcastersProtocol.validateSingleScope(
        command as FourcastersSubscriptionScope,
      );
      return;
    }
    if (!hasLists) {
      throw new TypeError(
        "4casters priceFeedUnsubscribe requires either scope or at least one list",
      );
    }
    FourcastersProtocol.validateStringList("gameIDs", raw.gameIDs);
    FourcastersProtocol.validateStringList("leagueIDs", raw.leagueIDs);
    FourcastersProtocol.validateStringList("sportIDs", raw.sportIDs);
  }

  private static validateSingleScope(
    scope: FourcastersSubscriptionScope,
  ): void {
    const parsed = FourcastersSubscriptionScopeSchema.safeParse(scope);
    if (!parsed.success) {
      throw new TypeError(
        `4casters subscription scope invalid: ${parsed.error.issues[0]?.message ?? "schema"}`,
      );
    }
    if (
      parsed.data.scope === "game" &&
      !FourcastersProtocol.isValidObjectId(parsed.data.gameID)
    ) {
      throw new TypeError(
        `4casters game subscription gameID must be a 24-hex ObjectID (got "${parsed.data.gameID}")`,
      );
    }
  }

  private static validateStringList(name: string, value: unknown): void {
    if (value === undefined) return;
    if (
      !Array.isArray(value) ||
      value.some((item) => typeof item !== "string" || item.trim().length === 0)
    ) {
      throw new TypeError(
        `4casters ${name} must be an array of non-empty strings`,
      );
    }
  }
}
