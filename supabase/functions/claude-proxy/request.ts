export type ChatMessage = { role: "user" | "assistant"; content: string };

/**
 * Reads the request body, or returns null if it is over the limit.
 *
 * It counts the bytes as they arrive: the Content-Length header can be missing
 * or wrong, and reading the whole body first would defeat the limit.
 */
export async function readBody(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns the conversation, or null if the request isn't valid.
 *
 * `messages` is the only setting a client may send, and each message is rebuilt
 * from its role and text. Nothing else the client sends can reach Claude.
 */
export function parseMessages(body: Uint8Array): ChatMessage[] | null {
  let data: unknown;
  try {
    // Without `fatal`, each invalid byte becomes a 3-byte character, so Claude
    // could be sent more text than was reserved for.
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return null;
  }

  if (!isRecord(data) || Object.keys(data).some((key) => key !== "messages")) return null;
  if (!Array.isArray(data.messages)) return null;

  const messages: ChatMessage[] = [];
  for (const message of data.messages as unknown[]) {
    if (!isRecord(message)) return null;
    const { role, content } = message;
    if (role !== "user" && role !== "assistant") return null;
    if (typeof content !== "string" || content.trim() === "") return null;
    messages.push({ role, content });
  }

  // A conversation starts and ends with the user. This also rejects empty ones.
  if (messages.at(0)?.role !== "user" || messages.at(-1)?.role !== "user") return null;
  return messages;
}
