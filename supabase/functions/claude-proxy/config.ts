export type Config = {
  apiKey: string;
  model: string;
  useFallbacks: boolean;
  requestsPerMinute: number;
  tokensPerDay: number;
  maxInputBytes: number;
  maxOutputTokens: number;
};

/** Allowance for the tokens Anthropic adds around messages, such as role markers. */
const FORMATTING_TOKENS = 500;

/** The largest value a Postgres `integer` can hold. */
const MAX_INTEGER = 2_147_483_647;

/**
 * The most tokens one attempt at a reply is expected to use.
 *
 * A token normally covers at least one byte of text, so the size of the request
 * in bytes is a deliberately high estimate of its input tokens. The unused part
 * is given back once the real total is known.
 */
export function estimateTokens(inputBytes: number, config: Config): number {
  return inputBytes + FORMATTING_TOKENS + config.maxOutputTokens;
}

/** Reads the settings, and throws if any are invalid so a typo can't switch off a limit. */
export function loadConfig(getEnv: (name: string) => string | undefined): Config {
  const read = (name: string) => getEnv(name)?.trim() || undefined;

  const positiveInteger = (name: string, fallback: number): number => {
    const text = read(name);
    if (text === undefined) return fallback;
    const value = Number(text);
    if (!/^\d+$/.test(text) || value < 1 || value > MAX_INTEGER) {
      throw new Error(`${name} must be a whole number from 1 to ${MAX_INTEGER}`);
    }
    return value;
  };

  const apiKey = read("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");

  // Off unless it's turned on: a fallback can make more than one attempt, but
  // only one is reserved for, so users could go over their daily cap.
  const fallbacks = read("CLAUDE_FALLBACKS") ?? "off";
  if (fallbacks !== "default" && fallbacks !== "off") {
    throw new Error('CLAUDE_FALLBACKS must be "default" or "off"');
  }

  const config: Config = {
    apiKey,
    model: read("CLAUDE_MODEL") ?? "claude-opus-5-5",
    useFallbacks: fallbacks === "default",
    requestsPerMinute: positiveInteger("REQUESTS_PER_MINUTE", 10),
    tokensPerDay: positiveInteger("TOKENS_PER_DAY", 200_000),
    maxInputBytes: positiveInteger("MAX_INPUT_BYTES", 32_000),
    maxOutputTokens: positiveInteger("MAX_OUTPUT_TOKENS", 4_096),
  };

  const largestRequest = estimateTokens(config.maxInputBytes, config);
  if (config.tokensPerDay < largestRequest) {
    throw new Error(
      `TOKENS_PER_DAY must be at least ${largestRequest}, enough for one full-size request`,
    );
  }
  return config;
}
