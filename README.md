# supabase-claude-proxy

A small [Supabase Edge Function](https://supabase.com/docs/guides/functions) template that lets signed-in users of your app talk to Claude. It keeps your Anthropic API key on the server and limits how much each user can use.

## Why

If you put an Anthropic API key in an app, anyone can extract it and spend your money. Moving the key to a server fixes that, but one user could still run up a large bill. This template does both jobs: it hides the key and gives each user their own limits.

## What it does

- **Requires a signed-in user.** API keys on their own and anonymous accounts are rejected.
- **Limits requests per minute** for each user.
- **Limits tokens per day** for each user. The cap resets at midnight UTC.
- **Keeps control on the server.** Clients can only send messages. They can't choose the model, the reply length or a system prompt.
- **Fails safely.** If the limits can't be checked, Claude isn't called. If a request's real cost is unknown, its estimate still counts.
- **Keeps conversations private.** Messages and replies aren't stored or logged by this code.

## How it works

```mermaid
flowchart TB
    App["Your app"] -->|"user token and messages"| Check["Check sign-in and request"]
    Check --> Reserve["Check limits and reserve tokens"]
    Reserve --> Claude["Call Claude"]
    Claude --> Settle["Record the real token count"]
    Reserve -.-> DB[("Postgres")]
    Settle -.-> DB
```

The proxy can't know a request's exact cost in advance, so it **reserves** a deliberately high estimate and corrects it afterwards:

1. The estimate covers one attempt: the request size in bytes, plus 500 tokens for message formatting, plus the longest reply allowed.
2. One database function checks both limits and saves the reservation. It takes a lock for that user, so simultaneous requests are checked one at a time.
3. When Claude replies, the estimate is replaced with the real total. This includes prompt cache tokens and, if you've turned on fallback, every attempt.

| What happens | What counts towards the daily cap |
| --- | --- |
| Claude replies or refuses | The real total |
| Anthropic rejects the request (status 400, 401, 403, 404, 413 or 429) | Nothing |
| There's a timeout, dropped connection or any other error | The estimate |
| The real total is missing, or can't be saved | The estimate |
| Saving the real total times out | The estimate, unless the save finishes later |

Once a request is allowed, it counts towards the per-minute limit even if it then fails. Failed calls aren't retried automatically, because each retry could cost more than was reserved.

Users can read their own rows in `ai_requests`, for example to show how much they've used. Row-level security hides everyone else's, and only the server can change the table or call the limit functions.

## Setup

You'll need a Supabase project, the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started) and an [Anthropic API key](https://platform.claude.com/).

Your project must use Supabase's newer [API keys](https://supabase.com/docs/guides/api/api-keys) (`sb_publishable_...` and `sb_secret_...`) and [JWT signing keys](https://supabase.com/docs/guides/auth/signing-keys). The sign-in check rejects the older `anon` and `service_role` keys, and user tokens signed with the legacy JWT secret.

1. Copy `.env.example` to `supabase/functions/.env` and add your Anthropic API key. This repo's `.gitignore` keeps the copy out of Git.

   ```sh
   cp .env.example supabase/functions/.env
   ```

2. Sign in, connect your project, then create the table and functions. `db push` changes your live database, so try it on a test project first.

   ```sh
   supabase login
   supabase link --project-ref <your-project-ref>
   supabase db push
   ```

3. Save the settings as secrets and deploy the function.

   ```sh
   supabase secrets set --env-file supabase/functions/.env
   supabase functions deploy claude-proxy
   ```

4. **Set a spending limit in the Claude Console.** The limits here are per user, so your total cost can still grow as more people sign up.

### Adding it to an existing project

Do this instead of step 1, then continue from step 2.

1. **Before adding your API key**, make sure your project's `.gitignore` covers `supabase/functions/.env`. This command should print the path. If it prints nothing, add the path to your `.gitignore` first.

   ```sh
   git check-ignore supabase/functions/.env
   ```

2. Copy in the `supabase/functions/claude-proxy` folder, the migration and `.env.example`. If you already have an `.env.example`, keep it and add these settings to it.
3. Before you apply the migration for the first time, rename it so its timestamp is newer than your latest migration. Otherwise, `db push` can refuse to run it.
4. Add the `[functions.claude-proxy]` section to your `config.toml`.
5. Create `supabase/functions/.env` from the example and add your key. If you already have that file, add these settings to it instead of replacing it.

### Settings

| Name | Default | What it does |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | none (required) | Your Anthropic API key |
| `CLAUDE_MODEL` | `claude-opus-5-5` | The model to use |
| `CLAUDE_FALLBACKS` | `off` | `default` lets Anthropic try another model if Claude's safety checks decline a request. **This can take users over their daily cap** (see [Good to know](#good-to-know)). It uses a beta feature that not every model supports. |
| `REQUESTS_PER_MINUTE` | `10` | Requests each user can make in any 60 seconds |
| `TOKENS_PER_DAY` | `200000` | Tokens each user can use per day (UTC) |
| `MAX_INPUT_BYTES` | `32000` | Largest request body, in bytes |
| `MAX_OUTPUT_TOKENS` | `4096` | Most tokens for each attempt at a reply, including any used for thinking |

If a setting is invalid, the function won't start. `TOKENS_PER_DAY` must be enough for at least one full-size request.

## Usage

[`examples/client.ts`](examples/client.ts) is a small example you can copy. It calls the function with `supabase-js`, which sends the user's token for you:

```ts
const { data, error } = await supabase.functions.invoke("claude-proxy", {
  body: { messages: [{ role: "user", content: "Hello!" }] },
});
// data: { text: "Hi there!", stopReason: "end_turn" }
```

To continue a conversation, send the earlier messages too. A conversation must start and end with a `user` message, and only text is supported.

Check `stopReason` before using the reply:

- `refusal` means Claude declined, and `text` is empty.
- `max_tokens` means the reply was cut short, or that thinking used all of the tokens and `text` is empty.

Most errors look like `{ "error": { "code": "...", "message": "..." } }`. Sign-in errors (401) come from Supabase and can look different.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | The request isn't in the right format |
| 401 | varies | The user isn't signed in, or their session has expired |
| 403 | `account_required` | The user is signed in anonymously |
| 405 | `method_not_allowed` | The request didn't use `POST` |
| 413 | `too_large` | The request is over `MAX_INPUT_BYTES` |
| 429 | `rate_limit` | Too many requests in the last minute |
| 429 | `daily_cap` | There isn't enough daily allowance left for this request's estimate |
| 502 | `claude_unavailable` | The call to Claude failed |
| 503 | `limits_unavailable` | The limits couldn't be checked, so Claude wasn't called |

Both 429 errors include a `Retry-After` header, in seconds. For `daily_cap`, it counts down to midnight UTC, but a shorter request might still fit today.

## Tests

You'll need Node.js 22.18 or later. You don't need a Supabase project, Docker, Deno or an API key, and the tests never call the real Claude API.

```sh
npm ci
npm test
npm run typecheck
```

- **Database tests** run the real migration in [PGlite](https://pglite.dev/), a small version of Postgres. They cover projects that automatically grant access to new tables and functions, and projects that don't.
- **Function tests** use the real Anthropic SDK. A small adapter stands in for the Supabase client and usually runs the real SQL, while some tests make it return errors on purpose. Claude's replies are fake, and the timeout tests use a real local server.
- **Sign-in tests** run the real entry point, with Supabase's own token check and client. They use throwaway signing keys and a fake network, and the SQL runs in PGlite.

**Not covered:** PGlite uses a single connection, so these tests can't prove that the per-user lock works when requests arrive at the same time. The tests also run in Node.js rather than Supabase's Edge Runtime, and they don't go through Supabase's `verify_jwt` check. Before you go live, deploy to a test project and try simultaneous requests, as well as a request from a real signed-in user.

## Good to know

- **The daily cap relies on an estimate.** The estimate is deliberately high, but it isn't a guarantee. If a request uses more and the real total is saved, the extra still counts, and later requests are refused once the user reaches the cap. If the total can't be read or saved, for example after a timeout, only the estimate counts.
- **Turning on fallback weakens the daily cap.** It's off by default. When it's on, one request can make more than one attempt, but the estimate only covers one. Anthropic's `default` option has no maximum number of attempts in the documentation checked for this project, so the proxy can't reserve enough for all of them. Someone could trigger fallbacks on purpose to go over their cap. If a call times out after a fallback starts, any usage above the estimate is never counted.
- **The cap counts tokens, not money.** Input, output and cached tokens have different prices, but each counts as one token. If you change the model, review the cap too.
- **Extra accounts mean extra allowance.** Someone with several accounts gets a separate allowance for each. Deleting an account also deletes its usage records. If sign-up is open to everyone, consider email confirmation and a CAPTCHA.
- **Sign-outs aren't instant.** A user's token can keep working until it expires, even after they sign out.
- **Old records aren't deleted automatically.** Only the current UTC day and the last minute affect the limits, so you can safely delete rows more than two days old. [Supabase Cron](https://supabase.com/docs/guides/cron) can do this on a schedule.
- **Any website can call the function, but only with a valid user token.** The sign-in wrapper allows requests from any site by default. To allow only your own, set its `cors` option in `index.ts`. Your headers replace all the defaults, so start with `corsHeaders` from `@supabase/supabase-js/cors` and change only `Access-Control-Allow-Origin`.
- **Replies aren't streamed.** Each one is sent when it's complete. A call to Claude times out after 2 minutes, and each database call after 10 seconds. If checking the limits times out, Claude isn't called, but the request may still count towards both limits. If saving the real total times out, the user still gets the reply.

## License

[MIT](LICENSE)
