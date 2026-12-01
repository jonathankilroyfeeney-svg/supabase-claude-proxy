import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = new URL("../../supabase/migrations/", import.meta.url);

export const ALICE = "00000000-0000-4000-8000-00000000000a";
export const BOB = "00000000-0000-4000-8000-00000000000b";

/**
 * A fresh Postgres with the parts of a Supabase project the migrations rely on.
 *
 * Some projects automatically give Supabase's API roles access to anything new
 * in `public`, and newer ones don't. With `defaultGrants` on, the tests catch a
 * missing revoke. With it off, they catch a missing grant.
 */
export async function createDatabase({ defaultGrants = true } = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    create schema auth;
    grant usage on schema auth to anon, authenticated, service_role;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    insert into auth.users (id) values ('${ALICE}'), ('${BOB}');
  `);
  if (defaultGrants) {
    await db.exec(`
      alter default privileges in schema public
        grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public
        grant execute on functions to anon, authenticated, service_role;
    `);
  }
  for (const file of readdirSync(MIGRATIONS).sort()) {
    await db.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  }
  return db;
}

/** Puts the database back to how it started. Faster than creating a new one per test. */
export async function resetDatabase(db: PGlite): Promise<void> {
  await db.exec(`
    reset role;
    reset time zone;
    delete from public.ai_requests;
    delete from auth.users;
    insert into auth.users (id) values ('${ALICE}'), ('${BOB}');
  `);
}

/** Runs `work` with the same role and user ID the Supabase API would use. */
export async function as<T>(
  db: PGlite,
  role: "anon" | "authenticated" | "service_role",
  userId: string | null,
  work: () => Promise<T>,
): Promise<T> {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? ""]);
  await db.exec(`set role ${role}`);
  try {
    return await work();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}
