import Anthropic from "@anthropic-ai/sdk";
import { withSupabase } from "@supabase/server";
import { createClaude } from "./claude.ts";
import { loadConfig } from "./config.ts";
import { handleRequest } from "./handler.ts";
import { createLimits } from "./limits.ts";

// Invalid settings stop the function from starting, so it never runs with a
// limit missing.
const config = loadConfig((name) => Deno.env.get(name));
const askClaude = createClaude(new Anthropic({ apiKey: config.apiKey }), config);

export default {
  // withSupabase handles CORS, and only lets through requests with a valid user
  // token. An API key on its own is rejected.
  fetch: withSupabase({ auth: "user" }, (req, { userClaims, jwtClaims, supabaseAdmin }) => {
    const caller = userClaims && {
      id: userClaims.id,
      isAnonymous: jwtClaims?.is_anonymous === true,
    };
    return handleRequest(req, caller, {
      config,
      // The admin client bypasses row-level security. It's only used for the two
      // limit functions, and always with the verified caller's ID.
      limits: createLimits(supabaseAdmin, config),
      askClaude,
      log: (message) => console.error(message),
    });
  }),
};
