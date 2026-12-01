import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "./config.ts";
import type { ChatMessage } from "./request.ts";

export type ClaudeReply = {
  text: string;
  stopReason: string | null;
  /** Total tokens across every attempt, or null if the figures can't be trusted. */
  tokens: number | null;
};

export type AskClaude = (messages: ChatMessage[]) => Promise<ClaudeReply>;

/** A failed call. The message is safe to log: it never includes Anthropic's own text. */
export class ClaudeError extends Error {
  /** True only if Anthropic rejected the request before running it. */
  readonly unused: boolean;

  constructor(message: string, unused: boolean) {
    super(message);
    this.name = "ClaudeError";
    this.unused = unused;
  }
}

/**
 * Statuses that mean the request was rejected before Claude ran. Anything else,
 * such as a timeout or a server error, might still have used tokens.
 */
const REJECTED_STATUSES = new Set([400, 401, 403, 404, 413, 429]);

/** Below the 150 seconds Supabase allows before a request has to respond. */
const TIMEOUT_MS = 120_000;

type TokenCounts = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
};

function countTokens(usage: Anthropic.Beta.BetaUsage): number | null {
  // If a fallback model runs, the top-level figures cover only the final
  // attempt. `iterations` lists every attempt, so use it when it's there.
  const attempts: TokenCounts[] = usage.iterations?.length ? usage.iterations : [usage];

  let total = 0;
  for (const attempt of attempts) {
    const counts = [
      attempt.input_tokens,
      attempt.output_tokens,
      attempt.cache_creation_input_tokens ?? 0,
      attempt.cache_read_input_tokens ?? 0,
    ];
    for (const count of counts) {
      if (!Number.isSafeInteger(count) || count < 0) return null;
      total += count;
    }
  }
  return total;
}

export function createClaude(
  client: Anthropic,
  config: Config,
  timeoutMs = TIMEOUT_MS,
): AskClaude {
  return async (messages) => {
    try {
      const response = await client.beta.messages.create(
        {
          model: config.model,
          max_tokens: config.maxOutputTokens,
          messages,
          // If this is turned on and Claude's safety checks decline a request,
          // Anthropic can try another model. Only one attempt is reserved for,
          // so this can take a user over their daily cap.
          ...(config.useFallbacks && {
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default" as const,
          }),
        },
        {
          // Each retry could use more tokens than were reserved, so don't retry.
          maxRetries: 0,
          // The SDK's own timeout stops once a reply starts arriving. The signal
          // also covers a reply that stalls partway through.
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      // A refused reply can contain part of an answer, which shouldn't be shown.
      const text = response.stop_reason === "refusal" ? "" : response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");

      return { text, stopReason: response.stop_reason, tokens: countTokens(response.usage) };
    } catch (error) {
      if (error instanceof Anthropic.APIError && error.status !== undefined) {
        throw new ClaudeError(
          `Anthropic returned status ${error.status}`,
          REJECTED_STATUSES.has(error.status),
        );
      }
      throw new ClaudeError("No usable response from Anthropic", false);
    }
  };
}
