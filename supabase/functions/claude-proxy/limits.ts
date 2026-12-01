import type { Config } from "./config.ts";

/** The one part of the Supabase client used here. It must be the admin client. */
export type RpcClient = {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string; code: string } | null }>;
};

export type Reservation =
  | { allowed: true; id: string }
  | { allowed: false; reason: "rate_limit" | "daily_cap"; retryAfterSeconds: number };

export type Limits = {
  /** Checks both limits and reserves tokens. Throws if it can't get a clear answer. */
  reserve(userId: string, tokens: number): Promise<Reservation>;
  /** Replaces the estimate with the real total. Throws if it can't be saved. */
  settle(reservationId: string, userId: string, tokens: number): Promise<void>;
};

export function createLimits(database: RpcClient, config: Config): Limits {
  return {
    async reserve(userId, tokens) {
      const { data, error } = await database.rpc("reserve_ai_request", {
        p_user_id: userId,
        p_tokens: tokens,
        p_requests_per_minute: config.requestsPerMinute,
        p_tokens_per_day: config.tokensPerDay,
      });
      // Network failures come back with an empty code. Don't use the message:
      // this gets logged, and the message could contain private details.
      if (error) {
        throw new Error(`Could not check limits (${error.code || "database unreachable"})`);
      }

      const row = Array.isArray(data) ? data[0] : undefined;
      if (typeof row?.reservation_id === "string") {
        return { allowed: true, id: row.reservation_id };
      }
      if (row?.denied_reason === "rate_limit" || row?.denied_reason === "daily_cap") {
        return {
          allowed: false,
          reason: row.denied_reason,
          retryAfterSeconds: row.retry_after_seconds,
        };
      }
      throw new Error("Could not check limits (unexpected result)");
    },

    async settle(reservationId, userId, tokens) {
      const { data, error } = await database.rpc("settle_ai_request", {
        p_reservation_id: reservationId,
        p_user_id: userId,
        p_used_tokens: tokens,
      });
      if (error) throw new Error(`Could not save usage (${error.code})`);
      if (data !== true) throw new Error("Could not save usage (reservation not open)");
    },
  };
}
