import { type AskClaude, ClaudeError, type ClaudeReply } from "./claude.ts";
import { type Config, estimateTokens } from "./config.ts";
import type { Limits, Reservation } from "./limits.ts";
import { parseMessages, readBody } from "./request.ts";

export type Caller = { id: string; isAnonymous: boolean };

export type Dependencies = {
  config: Config;
  limits: Limits;
  askClaude: AskClaude;
  /** Must only be given messages that are safe to store: no prompts, replies or keys. */
  log: (message: string) => void;
};

const DENIED_MESSAGES = {
  rate_limit: "Too many requests. Please wait a moment and try again.",
  daily_cap: "You don't have enough of today's allowance left for this request.",
};

function fail(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): Response {
  return Response.json({ error: { code, message } }, { status, headers });
}

export async function handleRequest(
  req: Request,
  caller: Caller | null,
  { config, limits, askClaude, log }: Dependencies,
): Promise<Response> {
  if (req.method !== "POST") {
    return fail(405, "method_not_allowed", "Use POST.", { Allow: "POST" });
  }
  if (!caller) return fail(401, "unauthorized", "Please sign in.");
  // Anyone can create any number of anonymous accounts, and each would get its
  // own allowance.
  if (caller.isAnonymous) {
    return fail(403, "account_required", "Please sign in with a full account.");
  }

  const body = await readBody(req, config.maxInputBytes);
  if (!body) return fail(413, "too_large", "That request is too long.");

  const messages = parseMessages(body);
  if (!messages) {
    return fail(
      400,
      "invalid_request",
      'Send {"messages": [{"role": "user", "content": "..."}]}, starting and ending with a user message.',
    );
  }

  // If the limits can't be checked, stop here: never call Claude without them.
  let reservation: Reservation;
  try {
    reservation = await limits.reserve(caller.id, estimateTokens(body.byteLength, config));
  } catch (error) {
    log(error instanceof Error && error.message.startsWith("Could not check limits")
      ? error.message
      : "Could not check limits (unexpected error; check the Supabase URL and secret key)");
    return fail(503, "limits_unavailable", "Please try again shortly.");
  }
  if (!reservation.allowed) {
    const { reason, retryAfterSeconds } = reservation;
    return fail(429, reason, DENIED_MESSAGES[reason], {
      "Retry-After": String(retryAfterSeconds),
      // Browsers hide this header from web apps on other sites unless it's listed.
      "Access-Control-Expose-Headers": "Retry-After",
    });
  }

  // If saving the real total fails, the estimate keeps counting. That's the
  // safe side to be wrong on, so it doesn't stop the user getting their reply.
  const { id } = reservation;
  const settle = async (tokens: number) => {
    try {
      await limits.settle(id, caller.id, tokens);
    } catch {
      log(`Could not confirm usage was saved for reservation ${id}; its estimate may still count`);
    }
  };

  let reply: ClaudeReply;
  try {
    reply = await askClaude(messages);
  } catch (error) {
    const known = error instanceof ClaudeError;
    log(known ? error.message : "Unexpected error while calling Claude");
    if (known && error.unused) await settle(0);
    return fail(502, "claude_unavailable", "Claude couldn't answer. Please try again shortly.");
  }

  if (reply.tokens === null) {
    log(`No usable token count for reservation ${id}, so its estimate still counts`);
  } else {
    await settle(reply.tokens);
  }
  return Response.json({ text: reply.text, stopReason: reply.stopReason });
}
