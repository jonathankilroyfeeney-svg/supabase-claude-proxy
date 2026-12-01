// Example: calling the proxy from an app. The user must already be signed in.
// The app only needs your Supabase URL and publishable key, never the Anthropic key.
import { FunctionsHttpError, type SupabaseClient } from "@supabase/supabase-js";

type ChatMessage = { role: "user" | "assistant"; content: string };
type Reply = { text: string; stopReason: string | null };

export async function askClaude(
  supabase: SupabaseClient,
  messages: ChatMessage[],
): Promise<Reply> {
  // invoke() sends the signed-in user's token automatically.
  const { data, error } = await supabase.functions.invoke<Reply>("claude-proxy", {
    body: { messages },
  });

  if (error instanceof FunctionsHttpError) {
    const response = error.context as Response;
    const details = await response.json().catch(() => null);
    throw new Error(details?.error?.message ?? `Request failed (${response.status})`);
  }
  if (error) throw error;
  if (!data) throw new Error("The reply was empty");
  return data;
}

// Usage:
//
//   const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
//   // ...after the user signs in:
//   const { text, stopReason } = await askClaude(supabase, [
//     { role: "user", content: "Explain row-level security in one sentence." },
//   ]);
//
// Check stopReason before using text: "refusal" means Claude declined (text is
// empty), and "max_tokens" means the reply was cut short.
