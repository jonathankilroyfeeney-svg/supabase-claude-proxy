import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../supabase/functions/claude-proxy/config.ts";

const load = (env: Record<string, string>) =>
  loadConfig((name) => ({ ANTHROPIC_API_KEY: "test-key", ...env })[name]);

test("works with only an API key, and turns every limit on", () => {
  const config = load({});
  assert.equal(config.apiKey, "test-key");
  for (const limit of [
    config.requestsPerMinute, config.tokensPerDay, config.maxInputBytes, config.maxOutputTokens,
  ]) {
    assert.ok(Number.isSafeInteger(limit) && limit > 0);
  }
});

test("uses the values it is given", () => {
  const config = load({
    CLAUDE_MODEL: "some-model", CLAUDE_FALLBACKS: "off", REQUESTS_PER_MINUTE: "3",
    TOKENS_PER_DAY: "50000", MAX_INPUT_BYTES: "1000", MAX_OUTPUT_TOKENS: "2000",
  });
  assert.deepEqual(config, {
    apiKey: "test-key", model: "some-model", useFallbacks: false, requestsPerMinute: 3,
    tokensPerDay: 50000, maxInputBytes: 1000, maxOutputTokens: 2000,
  });
});

test("refuses to start without an API key", () => {
  for (const key of ["", "   "]) {
    assert.throws(() => load({ ANTHROPIC_API_KEY: key }), /ANTHROPIC_API_KEY/);
  }
});

test("refuses to start if a limit is not a positive whole number the database can store", () => {
  const names = ["REQUESTS_PER_MINUTE", "TOKENS_PER_DAY", "MAX_INPUT_BYTES", "MAX_OUTPUT_TOKENS"];
  for (const name of names) {
    for (const value of ["0", "-1", "1.5", "ten", "10abc", "1e3", "Infinity", "2147483648"]) {
      assert.throws(() => load({ [name]: value }), new RegExp(name), `${name}=${value}`);
    }
  }
});

test("keeps the fallback off unless it is turned on", () => {
  assert.equal(load({}).useFallbacks, false);
  assert.equal(load({ CLAUDE_FALLBACKS: "off" }).useFallbacks, false);
  assert.equal(load({ CLAUDE_FALLBACKS: "default" }).useFallbacks, true);
});

test("refuses a fallback setting it does not recognise", () => {
  assert.throws(() => load({ CLAUDE_FALLBACKS: "flase" }), /CLAUDE_FALLBACKS/);
});

test("refuses a daily cap too small for one full-size request", () => {
  const sizes = { MAX_INPUT_BYTES: "1000", MAX_OUTPUT_TOKENS: "2000" };
  // 1000 (input) + 500 (message formatting) + 2000 (reply) = 3500
  assert.doesNotThrow(() => load({ ...sizes, TOKENS_PER_DAY: "3500" }));
  assert.throws(() => load({ ...sizes, TOKENS_PER_DAY: "3499" }), /TOKENS_PER_DAY/);
});
