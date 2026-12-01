// Runs the real entry point with Supabase's real sign-in check. Only the network
// is replaced: database calls go to a local Postgres, and Claude's reply is fake.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { ALICE, BOB, createDatabase } from "./helpers/database.ts";
import { callRpc, claudeReply, jsonResponse, type RpcArgs } from "./helpers/fakes.ts";

const SUPABASE_URL = "http://supabase.test";
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };
const realFetch = globalThis.fetch;

let db: PGlite;
let projectKey: CryptoKey;
let strangerKey: CryptoKey;
let claudeCalls: Array<{ headers: Headers; body: Record<string, unknown> }>;
let app: { fetch(request: Request): Promise<Response> };

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

async function token(claims: Record<string, unknown>, key = projectKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = [
    encode({ alg: "ES256", typ: "JWT", kid: "test" }),
    encode({
      iss: `${SUPABASE_URL}/auth/v1`, aud: "authenticated", role: "authenticated",
      iat: now - 10, exp: now + 600, ...claims,
    }),
  ].join(".");
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${Buffer.from(signature).toString("base64url")}`;
}

function call(headers: Record<string, string>): Promise<Response> {
  return app.fetch(new Request("http://localhost/claude-proxy", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hi" }] }),
  }));
}

before(async () => {
  const project = await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
  const stranger = await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
  projectKey = project.privateKey;
  strangerKey = stranger.privateKey;
  const publicKey = await crypto.subtle.exportKey("jwk", project.publicKey);

  const env: Record<string, string> = {
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: "sb_publishable_test" }),
    SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_test" }),
    SUPABASE_JWKS: JSON.stringify({
      keys: [{ ...publicKey, kid: "test", alg: "ES256", use: "sig" }],
    }),
    ANTHROPIC_API_KEY: "anthropic-test-key",
  };
  Object.assign(process.env, env);
  Object.assign(globalThis, { Deno: { env: { get: (name: string) => process.env[name] } } });

  db = await createDatabase();
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.host === "api.anthropic.com") {
      claudeCalls.push({
        headers: request.headers,
        body: await request.json() as Record<string, unknown>,
      });
      return jsonResponse(claudeReply());
    }
    const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (url.origin === SUPABASE_URL && rpc && request.headers.get("apikey") === "sb_secret_test") {
      return jsonResponse(await callRpc(db, rpc[1]!, await request.json() as RpcArgs));
    }
    throw new Error(`Unexpected network call: ${request.method} ${request.url}`);
  };
  app = (await import("../supabase/functions/claude-proxy/index.ts")).default;
});

beforeEach(async () => {
  claudeCalls = [];
  await db.exec("delete from public.ai_requests");
});

after(async () => {
  globalThis.fetch = realFetch;
  await db.close();
});

test("a signed-in user gets a reply, and the usage is recorded as theirs", async () => {
  const response = await call({ authorization: `Bearer ${await token({ sub: BOB })}` });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: "Hello!", stopReason: "end_turn" });
  assert.equal(claudeCalls[0]!.headers.get("authorization"), "Bearer anthropic-test-key");

  const { rows } = await db.query("select user_id, used_tokens from public.ai_requests");
  assert.deepEqual(rows, [{ user_id: BOB, used_tokens: 20 }]);
});

test("makes only one attempt with the default settings, so the reservation covers it", async () => {
  await call({ authorization: `Bearer ${await token({ sub: ALICE })}` });
  assert.equal(claudeCalls.length, 1);
  assert.equal("fallbacks" in claudeCalls[0]!.body, false);
});

test("rejects callers without a valid, current sign-in from this project", async () => {
  const now = Math.floor(Date.now() / 1000);
  const callers: Array<[string, Record<string, string>]> = [
    ["no credentials", {}],
    ["only the public API key", { apikey: "sb_publishable_test" }],
    ["the public API key as a token", { authorization: "Bearer sb_publishable_test" }],
    ["only the secret API key", { apikey: "sb_secret_test" }],
    ["an invalid token", { authorization: "Bearer not-a-token" }],
    ["a token signed by someone else", {
      authorization: `Bearer ${await token({ sub: ALICE }, strangerKey)}`,
    }],
    ["an expired token", {
      authorization: `Bearer ${await token({ sub: ALICE, iat: now - 7200, exp: now - 3600 })}`,
    }],
  ];
  for (const [name, headers] of callers) {
    assert.equal((await call(headers)).status, 401, name);
  }
  assert.equal(claudeCalls.length, 0);
});

test("rejects anonymous sign-ins", async () => {
  const response = await call({
    authorization: `Bearer ${await token({ sub: ALICE, is_anonymous: true })}`,
  });
  assert.equal(response.status, 403);
  assert.equal(claudeCalls.length, 0);
});

test("lets web apps on other sites send requests and read the replies", async () => {
  const preflight = await app.fetch(new Request("http://localhost/claude-proxy", {
    method: "OPTIONS",
    headers: { origin: "https://app.example", "access-control-request-method": "POST" },
  }));
  assert.ok(preflight.ok);
  assert.match(preflight.headers.get("access-control-allow-headers")!, /authorization/i);

  const reply = await call({ authorization: `Bearer ${await token({ sub: ALICE })}` });
  assert.ok(reply.headers.get("access-control-allow-origin"));
});
