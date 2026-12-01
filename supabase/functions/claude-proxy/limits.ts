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

/**
 * How long to wait for each database call. Supabase allows 150 seconds before a
 * request has to respond: two of these plus a 2-minute Claude call is 140.
 */
const DATABASE_TIMEOUT_MS = 10_000;

/**
 * Stops waiting after the time limit, but doesn't cancel the database call. A
 * slow save may still finish, which records the real total, not the estimate.
 */
async function withTimeout<T>(call: PromiseLike<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createLimits(
  database: RpcClient,
  config: Config,
  timeoutMs = DATABASE_TIMEOUT_MS,
): Limits {
  return {
    async reserve(userId, tokens) {
      const call = database.rpc("reserve_ai_request", {
        p_user_id: userId,
        p_tokens: tokens,
        p_requests_per_minute: config.requestsPerMinute,
        p_tokens_per_day: config.tokensPerDay,
      });
      const { data, error } = await withTimeout(
        call,
        timeoutMs,
        "Could not check limits (timed out)",
      );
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
      const call = database.rpc("settle_ai_request", {
        p_reservation_id: reservationId,
        p_user_id: userId,
        p_used_tokens: tokens,
      });
      const { data, error } = await withTimeout(
        call,
        timeoutMs,
        "Could not save usage (timed out)",
      );
      if (error) throw new Error(`Could not save usage (${error.code})`);
      if (data !== true) throw new Error("Could not save usage (reservation not open)");
    },
  };
}
