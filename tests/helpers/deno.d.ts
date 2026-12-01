// The only Deno feature the function uses, so it can be type-checked without Deno.
declare const Deno: { env: { get(name: string): string | undefined } };
