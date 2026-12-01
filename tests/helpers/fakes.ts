import type { PGlite } from "@electric-sql/pglite";
import { as } from "./database.ts";

export type RpcArgs = Record<string, unknown>;

/**
 * Calls a database function the way Supabase's API does: as `service_role`, with
 * arguments matched by NAME. A misspelled argument fails here, as it would live.
 */
export async function callRpc(db: PGlite, name: string, args: RpcArgs): Promise<unknown> {
  const names = Object.keys(args);
  const list = names.map((arg, i) => `${arg} => $${i + 1}`).join(", ");
  return await as(db, "service_role", null, async () => {
    const { rows } = await db.query<Record<string, unknown>>(
      `select * from public.${name}(${list})`,
      Object.values(args),
    );
    // Table functions come back as a list of rows, and single values as-is.
    return rows.length === 1 && name in rows[0]! ? rows[0]![name] : rows;
  });
}

export function rpcClient(db: PGlite) {
  return {
    async rpc(name: string, args: RpcArgs) {
      try {
        return { data: await callRpc(db, name, args), error: null };
      } catch (error) {
        const { message, code } = error as { message: string; code?: string };
        return { data: null, error: { message, code: code ?? "unknown" } };
      }
    },
  };
}

type Attempt = {
  type: "message" | "fallback_message";
  model: string;
  input: number;
  output: number;
  cacheWrite?: number;
  cacheRead?: number;
};

function usageFields(attempt: Attempt) {
  return {
    input_tokens: attempt.input,
    output_tokens: attempt.output,
    cache_creation: null,
    cache_creation_input_tokens: attempt.cacheWrite ?? 0,
    cache_read_input_tokens: attempt.cacheRead ?? 0,
  };
}

/** A Messages API reply. As in the real API, top-level usage covers only the last attempt. */
export function claudeReply(options: {
  text?: string;
  stopReason?: string;
  attempts?: Attempt[];
  withoutIterations?: boolean;
} = {}) {
  const attempts = options.attempts ??
    [{ type: "message", model: "claude-opus-5-5", input: 12, output: 8 } as Attempt];
  const last = attempts.at(-1)!;
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: last.model,
    container: null,
    context_management: null,
    content: [
      { type: "thinking", thinking: "", signature: "test" },
      { type: "text", text: options.text ?? "Hello!", citations: null },
    ],
    stop_reason: options.stopReason ?? "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: {
      ...usageFields(last),
      fallback_credit: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: "standard",
      speed: "standard",
      iterations: options.withoutIterations ? null : attempts.map((attempt) => ({
        type: attempt.type,
        model: attempt.model,
        ...usageFields(attempt),
      })),
    },
  };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function apiError(status: number): Response {
  return jsonResponse(
    { type: "error", error: { type: "test_error", message: "SECRET-UPSTREAM-DETAIL" } },
    status,
  );
}
